import SoleilCore

extension DeviceReachability {
    /// What the 在线 section lists: the device's dot is green (a session is up, or its RDP or
    /// SSH entry answered and the remote desktop is not reported down).
    var appearsOnline: Bool {
        if state == .connected { return true }
        return latestResult?.isReachable == true && !remoteDesktopNotResponding
    }
}
