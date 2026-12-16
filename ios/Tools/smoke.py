#!/usr/bin/env python3
"""Run the iOS companion's loopback screenshots and/or Xcode UI tests headlessly."""

import argparse
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import tempfile
import subprocess
import time


IOS = Path(__file__).resolve().parent.parent
APP_ID = "dev.sshdeck.ios"
SCREENS = [
    (page, theme)
    for theme in ("dark", "light")
    for page in ("hosts", "terminal", "quick", "parameters", "inspect", "files", "notebook",
                 "tunnels", "privacy", "image", "pair", "devices", "traffic", "disks", "ssh-preview", "settings", "lite", "lite-hosts")
]
METRIC = re.compile(r"SSHDECK_LAUNCH_METRICS elapsed_ms=(\d+) footprint_bytes=(\d+)")


def sim(udid, command, *args):
    return ["xcrun", "simctl", command, udid, *map(str, args)]


def end(process):
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=4)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def fixture(node_path):
    command = ["node", str(IOS / "Fixtures/loopback.cjs")]
    return subprocess.Popen(command, stdout=subprocess.PIPE,
                            env={**os.environ, "NODE_PATH": str(node_path)})


def screenshots(args, port, screens):
    app_path = args.derived / "Build/Products/Debug-iphonesimulator/SSHDeckApp.app"
    subprocess.run(sim(args.sim, "install", app_path), check=True, timeout=30)
    metrics = []
    scratch = Path(tempfile.mkdtemp(prefix="sshdeck-sim-shots-"))
    for page, theme in screens:
        process = subprocess.Popen(
            ["xcrun", "simctl", "launch", "--terminate-running-process", "--console", args.sim, APP_ID,
             "-sshdeck-fixture-port", str(port), "-sshdeck-smoke-screen", page, "-sshdeck-smoke-theme", theme],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        shot = args.out / f"{page}-{theme}.png"
        succeeded = False
        output = ""
        try:
            with selectors.DefaultSelector() as ready:
                ready.register(process.stdout, selectors.EVENT_READ)
                deadline = time.monotonic() + 35
                while time.monotonic() < deadline:
                    if not ready.select(timeout=max(0.01, deadline - time.monotonic())):
                        break
                    part = os.read(process.stdout.fileno(), 16384)
                    if not part:
                        break
                    output = (output + part.decode("utf-8", errors="replace"))[-65536:]
                    if f"SSHDECK_SMOKE_DONE {page}" in output:
                        succeeded = True
                        break
                    if f"SSHDECK_SMOKE_ERROR {page}" in output:
                        break
            temporary_shot = scratch / shot.name
            subprocess.run(sim(args.sim, "io", "screenshot", temporary_shot), check=True, timeout=20)
            if not succeeded:
                shutil.move(temporary_shot, args.out / f"failed-{page}-{theme}.png")
                for line in output.splitlines():
                    if line.startswith(("SSHDECK_SMOKE_", "SSHDECK_LAUNCH_")):
                        print(line, flush=True)
                raise RuntimeError(f"The {page} view did not finish loading. See its failure screenshot.")
            shutil.move(temporary_shot, shot)
            match = METRIC.search(output)
            if not match or re.search(r"sshdeck://pair\?|BEGIN [A-Z ]*PRIVATE KEY|Fatal error:|Terminating app due to", output, re.I):
                raise RuntimeError("Launch metrics missing or unsafe simulator output")
            row = {"page": page, "theme": theme, "elapsed_ms": int(match[1]), "footprint_bytes": int(match[2])}
            if page == "settings":
                row["fallback_pin_verified"] = "SSHDECK_FIXTURE_PIN_VERIFIED" in output
                if not row["fallback_pin_verified"]:
                    raise RuntimeError("PIN verification failed")
            if page == "traffic":
                live = re.search(r"SOLEIL_LOOPBACK down=(\d+) up=(\d+) active=(\d+)", output)
                if not live or not all(int(n) > 0 for n in live.groups()):
                    raise RuntimeError("Missing live loopback traffic")
                row["loopback"] = dict(zip(("down", "up", "active"), map(int, live.groups())))
            metrics.append(row)
            print(f"Captured {shot.name}", flush=True)
        finally:
            subprocess.run(sim(args.sim, "terminate", APP_ID), stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=20)
            end(process)
    (args.out / "launch-metrics.json").write_text(json.dumps(metrics, indent=2) + "\n")


def test(args, port):
    environment = {**os.environ, "TEST_RUNNER_SSHDECK_FIXTURE_PORT": str(port),
                   "GIT_ALLOW_PROTOCOL": "file", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0"}
    command = ["xcodebuild", "test", "-project", str(IOS / "SSHDeck.xcodeproj"), "-scheme", "SSHDeck",
               "-destination", f"platform=iOS Simulator,id={args.sim}", "-parallel-testing-enabled", "NO",
               "-derivedDataPath", str(args.derived), "CODE_SIGNING_ALLOWED=NO",
               "-onlyUsePackageVersionsFromResolvedFile", "-skipPackageUpdates", "-disableAutomaticPackageResolution"]
    if args.packages:
        command += ["-clonedSourcePackagesDirPath", str(args.packages)]
    log = args.out / "xcode-test.log"
    with log.open("w") as handle:
        status = subprocess.run(command, env=environment, stdout=handle, stderr=subprocess.STDOUT, timeout=600)
    if status.returncode:
        raise RuntimeError(f"xcodebuild test failed. See {log}.")
    container = subprocess.check_output(sim(args.sim, "get_app_container", APP_ID, "data"), text=True).strip()
    if any((Path(container) / "tmp/soleil-rdp").glob("*.rdp")):
        raise RuntimeError("RDP handoff left a temporary profile behind")
    print(f"xcodebuild test passed. Log {log}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sim", required=True)
    parser.add_argument("--derived", type=Path, required=True)
    parser.add_argument("--packages", type=Path)
    parser.add_argument("--node-path", type=Path, default=IOS.parent / "node_modules")
    parser.add_argument("--out", type=Path, default=IOS / "smoke-out")
    parser.add_argument("--only", choices=[k for k, _ in SCREENS])
    parser.add_argument("--xcode-test", action="store_true")
    parser.add_argument("--test-only", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    service = fixture(args.node_path)
    try:
        with selectors.DefaultSelector() as ready:
            ready.register(service.stdout, selectors.EVENT_READ)
            if not ready.select(timeout=15):
                raise RuntimeError("Local SSH fixture did not start.")
            port = json.loads(service.stdout.readline())["port"]
        if args.xcode_test or args.test_only:
            test(args, port)
        if not args.test_only:
            selected = {args.only}
            if args.only == "lite-hosts":
                selected.add("lite")
            screens = [screen for screen in SCREENS if not args.only or screen[0] in selected]
            screenshots(args, port, screens)
    finally:
        end(service)


if __name__ == "__main__":
    main()
