import Foundation

public struct SessionPowerState: Equatable, Sendable {
    public var lowPowerMode: Bool
    public var onBattery: Bool
    public var batteryFraction: Double?

    public init(lowPowerMode: Bool = false, onBattery: Bool = false, batteryFraction: Double? = nil) {
        self.lowPowerMode = lowPowerMode
        self.onBattery = onBattery
        self.batteryFraction = batteryFraction
    }
}

public struct PowerQualityPolicy: Equatable, Sendable {
    public var enabled: Bool
    public var forLowPowerMode: Bool
    public var onBattery: Bool
    public var forLowBattery: Bool

    public init(enabled: Bool = false, forLowPowerMode: Bool = true, onBattery: Bool = false,
                forLowBattery: Bool = false) {
        self.enabled = enabled
        self.forLowPowerMode = forLowPowerMode
        self.onBattery = onBattery
        self.forLowBattery = forLowBattery
    }

    public func usesPowerQuality(for state: SessionPowerState) -> Bool {
        enabled && ((forLowPowerMode && state.lowPowerMode)
                    || (onBattery && state.onBattery)
                    || (forLowBattery && state.batteryFraction.map { $0 < 0.2 } == true))
    }
}

extension ConnectionProfile {
    /// Applies the remembered preference after resolving the route, followed by the power override.
    public func applyingSessionQuality(powerSaving: Bool) -> ConnectionProfile {
        var resolved = self
        if powerSaving {
            resolved.display.pixelDensity = .standard
            resolved.display.codec = .avc420
            resolved.display.dynamicResolution = false
            return resolved
        }

        switch qualityPreset {
        case .qualityFirst:
            resolved.display.pixelDensity = .retina
            resolved.display.codec = .avc444
            resolved.experience.visualEffects = VisualEffects(preset: .bestQuality)
        case .balanced:
            break
        case .performanceFirst:
            resolved.display.pixelDensity = .standard
            resolved.display.codec = .avc420
            resolved.display.dynamicResolution = false
            resolved.experience.visualEffects = VisualEffects(preset: .lowBandwidth)
        }
        return resolved
    }
}
