import Foundation

/// One reading of the tracked programs' windows on the Mac (`MacWindows.trackScript`),
/// in macOS global points (top left of the main display).
public struct MacWindowSnapshot: Decodable, Equatable, Sendable {
    public struct Display: Decodable, Equatable, Sendable {
        public var id: Int
        public var x: Int
        public var y: Int
        public var w: Int
        public var h: Int
        /// Pixels.
        public var pw: Int
        public var ph: Int

        public init(id: Int, x: Int, y: Int, w: Int, h: Int, pw: Int, ph: Int) {
            self.id = id
            self.x = x
            self.y = y
            self.w = w
            self.h = h
            self.pw = pw
            self.ph = ph
        }
    }

    public struct Window: Decodable, Equatable, Sendable {
        public var id: UInt32
        /// Index into the tracked bundle identifiers.
        public var app: Int
        /// 0 for normal windows; menus, popovers and tooltips are higher.
        public var layer: Int
        public var x: Int
        public var y: Int
        public var w: Int
        public var h: Int

        public init(id: UInt32, app: Int, layer: Int, x: Int, y: Int, w: Int, h: Int) {
            self.id = id
            self.app = app
            self.layer = layer
            self.x = x
            self.y = y
            self.w = w
            self.h = h
        }
    }

    /// Per tracked program, whether it runs.
    public var running: [Bool]
    /// The tracked program in front on the Mac, -1 when another one is.
    public var front: Int
    /// The main display first.
    public var displays: [Display]
    /// Front to back.
    public var windows: [Window]

    public init(running: [Bool], front: Int, displays: [Display], windows: [Window]) {
        self.running = running
        self.front = front
        self.displays = displays
        self.windows = windows
    }
}

/// Where the RDP desktop sits on this Mac: desktop pixel 0,0 at `x`,`y` (SDL points, top left
/// of the primary display), `scale` points per desktop pixel.
public struct CropPlacement: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var scale: Double

    public init(x: Double, y: Double, scale: Double) {
        self.x = x
        self.y = y
        self.scale = scale
    }
}

/// One remote window cut out of the desktop, in desktop pixels (`crop-windows`).
public struct CropWindow: Codable, Equatable, Sendable {
    public var id: UInt32
    public var x: Int
    public var y: Int
    public var w: Int
    public var h: Int
    public var popup: Bool

    public init(id: UInt32, x: Int, y: Int, w: Int, h: Int, popup: Bool) {
        self.id = id
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.popup = popup
    }
}

/// Crop mode for Macs, whose RDP servers have no RemoteApp. Soleil opens a desktop
/// session the size of this Mac's usable screen, hides its window, and shows each window of the
/// chosen programs as its own borderless window here (engine `soleil_crop`), placed where the
/// remote window sits. The windows come from `trackScript`, read over SSH without any
/// permission on the Mac (owner, layer and frame only; titles would need screen recording).
public enum MacWindows {
    public static let maximumWindows = 64
    public static let maximumPrograms = 16
    /// Seconds between readings while windows change, and when they are still.
    static let busyDelay = 0.08
    static let calmDelay = 0.25

    /// Streams one JSON line per change (and the same line again every two seconds or so, so
    /// the script ends with SIGPIPE soon after ssh goes away). Nil for unusable identifiers.
    public static func trackScript(bundleIDs: [String]) -> RemoteScript? {
        guard !bundleIDs.isEmpty, bundleIDs.count <= maximumPrograms,
              bundleIDs.allSatisfy(MacAppCatalog.isBundleID) else { return nil }
        return .posix("""
        /usr/bin/osascript -l JavaScript - \(bundleIDs.joined(separator: " ")) <<"SOLEIL_JXA"
        ObjC.import("AppKit");
        ObjC.import("CoreGraphics");
        function num(v) { var n = ObjC.unwrap(v); return (typeof n === "number") ? Math.round(n) : 0; }
        function run(argv) {
          var out = $.NSFileHandle.fileHandleWithStandardOutput;
          var nl = String.fromCharCode(10);
          var last = "";
          var quiet = 0;
          var calm = 0;
          while (true) {
            var owner = {};
            var running = [];
            for (var a = 0; a < argv.length; a++) {
              var apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[a]);
              running.push(apps.count > 0);
              for (var i = 0; i < apps.count; i++) owner[apps.objectAtIndex(i).processIdentifier] = a;
            }
            var front = -1;
            var top = $.NSWorkspace.sharedWorkspace.frontmostApplication;
            if (!top.isNil() && owner[top.processIdentifier] !== undefined) front = owner[top.processIdentifier];
            var screens = $.NSScreen.screens;
            var mainHeight = 0;
            var displays = [];
            for (var s = 0; s < screens.count; s++) {
              var screen = screens.objectAtIndex(s);
              var f = screen.frame;
              if (s === 0) mainHeight = f.size.height;
              var k = screen.backingScaleFactor;
              displays.push({ id: num(screen.deviceDescription.objectForKey("NSScreenNumber")),
                x: Math.round(f.origin.x), y: Math.round(mainHeight - f.origin.y - f.size.height),
                w: Math.round(f.size.width), h: Math.round(f.size.height),
                pw: Math.round(f.size.width * k), ph: Math.round(f.size.height * k) });
            }
            var windows = [];
            var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0));
            for (var j = 0; j < list.count && windows.length < \(maximumWindows); j++) {
              var w = list.objectAtIndex(j);
              var app = owner[num(w.objectForKey("kCGWindowOwnerPID"))];
              if (app === undefined) continue;
              var layer = num(w.objectForKey("kCGWindowLayer"));
              if (layer < 0 || layer === 25 || layer >= 1000) continue;
              if (!(ObjC.unwrap(w.objectForKey("kCGWindowAlpha")) > 0)) continue;
              var b = w.objectForKey("kCGWindowBounds");
              var r = { id: num(w.objectForKey("kCGWindowNumber")), app: app, layer: layer,
                x: num(b.objectForKey("X")), y: num(b.objectForKey("Y")),
                w: num(b.objectForKey("Width")), h: num(b.objectForKey("Height")) };
              if (r.w < 2 || r.h < 2) continue;
              windows.push(r);
            }
            var line = JSON.stringify({ running: running, front: front, displays: displays, windows: windows });
            if (line !== last) calm = 0; else calm++;
            if (line !== last || ++quiet >= 8) {
              out.writeData($(line + nl).dataUsingEncoding($.NSUTF8StringEncoding));
              last = line;
              quiet = 0;
            }
            delay(calm < 25 ? \(busyDelay) : \(calmDelay));
          }
        }
        SOLEIL_JXA
        """)
    }

    public static func parse(line: String) -> MacWindowSnapshot? {
        guard line.utf8.count <= 1 << 20, let data = line.data(using: .utf8),
              let snapshot = try? JSONDecoder().decode(MacWindowSnapshot.self, from: data) else { return nil }
        return snapshot
    }

    /// The display the RDP desktop shows: the one of the desktop's pixel size (the server's
    /// virtual display), else the main one.
    public static func display(in snapshot: MacWindowSnapshot, desktopWidth: Int,
                               desktopHeight: Int) -> MacWindowSnapshot.Display? {
        snapshot.displays.first { $0.pw == desktopWidth && $0.ph == desktopHeight }
            ?? snapshot.displays.first { $0.w == desktopWidth && $0.h == desktopHeight }
            ?? snapshot.displays.first
    }

    /// The windows in desktop pixels, front to back, cut to the desktop.
    public static func cropWindows(_ snapshot: MacWindowSnapshot, desktopWidth: Int,
                                   desktopHeight: Int) -> [CropWindow] {
        guard desktopWidth > 0, desktopHeight > 0,
              let display = display(in: snapshot, desktopWidth: desktopWidth, desktopHeight: desktopHeight),
              display.w > 0, display.h > 0 else { return [] }
        let sx = Double(desktopWidth) / Double(display.w)
        let sy = Double(desktopHeight) / Double(display.h)
        var result: [CropWindow] = []
        var seen = Set<UInt32>()
        for window in snapshot.windows where window.id != 0 && seen.insert(window.id).inserted {
            let left = max(0, Int((Double(window.x - display.x) * sx).rounded()))
            let top = max(0, Int((Double(window.y - display.y) * sy).rounded()))
            let right = min(desktopWidth, Int((Double(window.x + window.w - display.x) * sx).rounded()))
            let bottom = min(desktopHeight, Int((Double(window.y + window.h - display.y) * sy).rounded()))
            guard right - left >= 2, bottom - top >= 2 else { continue }
            result.append(CropWindow(id: window.id, x: left, y: top, w: right - left, h: bottom - top,
                                     popup: window.layer != 0))
            if result.count == maximumWindows { break }
        }
        return result
    }
}

/// How a crop-mode session is opened: a desktop of this Mac's usable screen, in pixels of
/// the device's density, shown through `crop-windows` only.
public struct CropLaunch: Equatable, Sendable {
    public static let environmentVariable = "SOLEIL_CROP_WINDOWS"

    public var desktopWidth: Int
    public var desktopHeight: Int
    public var placement: CropPlacement

    public init(desktopWidth: Int, desktopHeight: Int, placement: CropPlacement) {
        self.desktopWidth = desktopWidth
        self.desktopHeight = desktopHeight
        self.placement = placement
    }

    /// `visible` is the usable screen area in SDL points (top left of the primary display);
    /// `pixelsPerPoint` 1 for 标准尺寸, the backing scale for Retina.
    public init(visibleX: Double, visibleY: Double, visibleWidth: Double, visibleHeight: Double,
                pixelsPerPoint: Double) {
        let density = max(1, min(pixelsPerPoint, 4))
        let widths = ResolutionOption.widthRange
        let heights = ResolutionOption.heightRange
        // Even sizes; FreeRDP and some codecs refuse odd ones.
        let width = min(max(Int(visibleWidth * density) & ~1, widths.lowerBound), widths.upperBound)
        let height = min(max(Int(visibleHeight * density) & ~1, heights.lowerBound), heights.upperBound)
        self.init(desktopWidth: width, desktopHeight: height,
                  placement: CropPlacement(x: visibleX, y: visibleY, scale: 1 / density))
    }

    /// The desktop arguments without full screen, smart sizing, a size or dynamic resolution,
    /// plus the crop desktop's size. Works on the real and the preview arguments alike.
    public func arguments(_ desktop: [String]) -> [String] {
        desktop.filter { argument in
            argument != "/f" && !argument.hasPrefix("/smart-sizing") && !argument.hasPrefix("/size:")
                && argument != "+dynamic-resolution" && argument != "-dynamic-resolution"
                && argument != "/dynamic-resolution"
        } + ["/size:\(desktopWidth)x\(desktopHeight)", "-dynamic-resolution"]
    }
}
