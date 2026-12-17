@main
enum DockProxyLeaseTests {
    static func main() {
        let second: UInt64 = 1_000_000_000
        var lease = DockProxyLease(started: 10 * second)
        precondition(!lease.expired(at: 15 * second, awaitingColdLaunch: false))
        precondition(lease.expired(at: 16 * second, awaitingColdLaunch: false))
        lease.awaitingColdLaunch(at: 15 * second)
        precondition(!lease.expired(at: 39 * second, awaitingColdLaunch: true))
        precondition(lease.expired(at: 40 * second, awaitingColdLaunch: true))

        lease.receivedReply(at: 100 * second)
        precondition(!lease.expired(at: 101 * second, awaitingColdLaunch: false))
        precondition(!lease.expired(at: 107 * second, awaitingColdLaunch: false))
        precondition(lease.expired(at: 108 * second, awaitingColdLaunch: false))
        lease.receivedReply(at: 107 * second)
        precondition(!lease.expired(at: 108 * second, awaitingColdLaunch: false))
        precondition(lease.expired(at: 115 * second, awaitingColdLaunch: false))
        precondition(DockIPC.ExitReason.userQuit.suppressesRestart)
        precondition(!DockIPC.ExitReason.connectionLost.suppressesRestart)
        print("Dock proxy leases use the latest successful heartbeat and honor user quit")
    }
}
