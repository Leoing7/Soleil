public struct PixelAlignment: Equatable, Sendable {
    public struct Size: Equatable, Sendable {
        public let width: Int
        public let height: Int
    }

    public let remote: Size
    public let window: Size

    public var needsCorrection: Bool { remote != window }

    public init?(pixelDensity: DisplayOptions.PixelDensity?, remoteWidth: Int?, remoteHeight: Int?,
                 engine: EngineStats?) {
        guard pixelDensity == .retina, let remoteWidth, let remoteHeight,
              let winW = engine?.winW, let winH = engine?.winH,
              remoteWidth > 0, remoteHeight > 0, winW > 0, winH > 0 else { return nil }
        remote = Size(width: remoteWidth, height: remoteHeight)
        window = Size(width: winW, height: winH)
    }
}
