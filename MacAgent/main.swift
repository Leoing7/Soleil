// Soleil Agent: runs on a Mac whose programs Soleil shows as windows of their own.
// Soleil installs it over SSH into ~/Library/Application Support/Soleil/Agent and starts it with
// `open -n --stdout <fifo>`, so it is its own process for macOS permissions, not sshd's.
//
//   SoleilAgent stream --watch <pid> [--fps <n>] [--kbps <n>] <bundle id>
//       Every window of the program as H.264, input back on stdin (Stream.swift). Ends when <pid>
//       (the SSH side's shell) does.
//   SoleilAgent status      {"agent":1,"version":"…","trusted":true|false,"screen":true|false}
//   SoleilAgent authorize   asks macOS for Screen Recording and Accessibility, then status.
//   SoleilAgent echo --watch <pid>   echoes stdin lines (checks Soleil's stdin and stdout path).
//
// Built by scripts/build_mac_agent.sh; Swift 5 mode, no dependencies.

import AppKit
import ApplicationServices

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

/// An accessibility window's window number (private, used by every window manager on macOS).
func axWindowNumber(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError {
    _AXUIElementGetWindow(element, id)
}

private let agentVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"

private struct Status: Encodable {
    var agent = 1
    var version = agentVersion
    /// Accessibility (input, moving windows).
    var trusted = AXIsProcessTrusted()
    /// Screen Recording (the picture).
    var screen = CGPreflightScreenCaptureAccess()

    func printLine() {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(self) else { return }
        FileHandle.standardOutput.write(data + Data("\n".utf8))
    }
}

private func usage() -> Never {
    FileHandle.standardError.write(Data("usage: SoleilAgent stream --watch <pid> [--fps <n>] [--kbps <n>] <bundle id>\n       SoleilAgent status | authorize | echo --watch <pid>\n".utf8))
    exit(64)
}

private func isBundleID(_ text: String) -> Bool {
    !text.isEmpty && text.count <= 255 && text.first != "." && text.first != "-"
        && text.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || "-._".unicodeScalars.contains($0) }
}

signal(SIGPIPE, SIG_IGN)
let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
var arguments = Array(CommandLine.arguments.dropFirst())
guard let mode = arguments.first else { usage() }
arguments.removeFirst()

switch mode {
case "status":
    Status().printLine()
    exit(0)
case "authorize":
    // Both system prompts, on the Mac's own screen; the person there allows them.
    // Stays up to a minute (the prompts belong to this process), or until both are allowed.
    if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(options)
    let asked = Date()
    let poll = Timer(timeInterval: 1, repeats: true) { _ in
        let done = AXIsProcessTrusted() && CGPreflightScreenCaptureAccess()
        guard done || Date().timeIntervalSince(asked) > 60 else { return }
        Status().printLine()
        exit(0)
    }
    RunLoop.main.add(poll, forMode: .common)
    withExtendedLifetime(poll) { application.run() }
case "echo":
    // Checks the stdin and stdout path Soleil uses: echoes input lines until <pid> ends.
    guard arguments.count == 2, arguments[0] == "--watch", let watched = pid_t(arguments[1]), watched > 1 else { usage() }
    let source = DispatchSource.makeProcessSource(identifier: watched, eventMask: .exit, queue: .main)
    source.setEventHandler { exit(0) }
    source.resume()
    Thread.detachNewThread {
        while let line = readLine() { print("echo " + line); fflush(stdout) }
    }
    withExtendedLifetime(source) { application.run() }
case "stream":
    var watched: pid_t?
    var fps = 60
    var kbps = 8000
    var id: String?
    while !arguments.isEmpty {
        let argument = arguments.removeFirst()
        switch argument {
        case "--watch", "--fps", "--kbps":
            guard let value = arguments.first.flatMap({ Int($0) }), value > 0 else { usage() }
            arguments.removeFirst()
            switch argument {
            case "--watch": watched = pid_t(value)
            case "--fps": fps = min(value, 120)
            default: kbps = min(max(value, 300), 100_000)
            }
        default:
            guard isBundleID(argument), id == nil else { usage() }
            id = argument
        }
    }
    guard let watched, watched > 1, let id else { usage() }
    let streamer = ProgramStreamer(bundleID: id, fps: fps, kbps: kbps, watched: watched)
    DispatchQueue.main.async { streamer.start() }
    withExtendedLifetime(streamer) { application.run() }
default:
    usage()
}
