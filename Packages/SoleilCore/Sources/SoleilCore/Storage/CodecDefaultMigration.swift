import Foundation

/// AVC444 replaced AVC420 as the default codec on 2026-12-03. Devices that still have the former
/// default and were last changed before then move to AVC444 once on each Mac; an AVC420 chosen
/// later is the user's choice and stays. AVC444 still lets the server pick AVC420.
public enum CodecDefaultMigration {
    public static let defaultsKey = "codecDefaultAVC444Applied"
    /// 2026-12-04 00:00 UTC
    public static let cutoff = Date(timeIntervalSince1970: 1_796_342_400)

    /// The devices with their codec moved, or nil when none needed it. Moved devices are
    /// stamped `now`, so the change wins when copies are merged.
    public static func migrated(_ profiles: [ConnectionProfile], now: Date = Date()) -> [ConnectionProfile]? {
        var changed = false
        let result = profiles.map { profile -> ConnectionProfile in
            guard profile.display.codec == .avc420, (profile.modifiedAt ?? .distantPast) < cutoff else {
                return profile
            }
            var moved = profile
            moved.display.codec = .avc444
            moved.modifiedAt = now
            changed = true
            return moved
        }
        return changed ? result : nil
    }
}
