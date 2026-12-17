import Foundation

/// 逐跳诊断: logs in to each jump host in turn (through the hops before it), then the host,
/// with keys only (`BatchMode`), and explains the first failure.
public enum SSHHostDiagnosis {
    public struct Step: Identifiable, Equatable, Sendable {
        public enum Outcome: Equatable, Sendable {
            case waiting
            case running
            case ok(milliseconds: Int)
            case failed(title: String, detail: String)
            /// Not tried because an earlier hop failed.
            case skipped
        }

        public var id: Int
        public var name: String
        public var outcome: Outcome
    }

    /// `user@host:port` hops become `ssh://user@host:port`; aliases stay.
    static func destination(_ hop: String) -> String {
        if hop.hasPrefix("ssh://") || hop.hasPrefix("[") { return hop }
        return hop.filter { $0 == ":" }.count == 1 ? "ssh://" + hop : hop
    }

    /// Arguments for one step: hop `index` of `hops` (the last one is the host itself).
    public static func arguments(hops: [String], index: Int, additionalOptions: [String] = []) -> [String] {
        var args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                    "-o", "StrictHostKeyChecking=accept-new", "-o", "ControlMaster=no", "-o", "ControlPath=none"]
            + additionalOptions
        let before = hops.prefix(index)
        if !before.isEmpty { args += ["-J", before.joined(separator: ",")] }
        return args + ["--", destination(hops[index]), "exit"]
    }

    /// The hops for an alias: its jump hosts, then the alias.
    public static func hops(for record: SSHHostRecord) -> [String] {
        SSHConfigEntry(alias: record.alias, proxyJump: record.resolvedJump).jumpHops + [record.alias]
    }

    public static func run(hops: [String], additionalOptions: [String] = [],
                           executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath),
                           update: @escaping @Sendable @MainActor ([Step]) -> Void) async {
        var steps = hops.enumerated().map { Step(id: $0.offset, name: $0.element, outcome: .waiting) }
        await update(steps)
        for index in hops.indices {
            steps[index].outcome = .running
            await update(steps)
            let start = ContinuousClock.now
            do {
                let output = try await RemoteCommandRunner.run(
                    arguments: arguments(hops: hops, index: index, additionalOptions: additionalOptions),
                    timeout: .seconds(25), executableURL: executableURL)
                if output.succeeded {
                    let elapsed = ContinuousClock.now - start
                    steps[index].outcome = .ok(milliseconds: Int(elapsed.components.seconds * 1000
                        + elapsed.components.attoseconds / 1_000_000_000_000_000))
                } else {
                    let failure = SSHTunnelFailure.describe(stderr: output.stderr, exitStatus: output.status,
                                                            server: hops[index])
                    let detail = failure.passwordRejected
                        ? "\(hops[index]) 不接受密钥登录（需要密码或公钥没装上）。"
                        : failure.detail
                    steps[index].outcome = .failed(title: failure.title, detail: detail)
                }
            } catch {
                steps[index].outcome = .failed(title: "无法运行 ssh", detail: error.message)
            }
            if case .failed = steps[index].outcome {
                for later in steps.indices where later > index { steps[later].outcome = .skipped }
                await update(steps)
                return
            }
            await update(steps)
        }
    }
}

extension RemoteCommandError: LocalizedError {
    public var errorDescription: String? { message }
}
