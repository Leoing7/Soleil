import Foundation

/// A Mac program Soleil opens as its own windows on this Mac (crop mode, `MacWindows`).
public struct MacApp: Codable, Hashable, Sendable, Identifiable {
    public var name: String
    /// `com.apple.TextEdit`; checked by `MacAppCatalog.isBundleID` before it reaches a script.
    public var bundleID: String
    /// The program's icon from the scan (PNG, 48 px).
    public var icon: Data?

    public var id: String { bundleID }

    public init(name: String, bundleID: String, icon: Data? = nil) {
        self.name = name
        self.bundleID = bundleID
        self.icon = icon
    }

    enum CodingKeys: String, CodingKey { case name, bundleID, icon }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        bundleID = try c.decodeIfPresent(String.self, forKey: .bundleID) ?? ""
        icon = try c.decodeIfPresent(Data.self, forKey: .icon)
    }

    public var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? bundleID : trimmed
    }
}

/// The programs installed on a Mac, read over SSH, and opening one there.
public enum MacAppCatalog {
    static let header = "SOLEIL-MACAPPS-V1"
    static let footer = "SOLEIL-MACAPPS-END"
    /// About 7 KB per program with its icon.
    public static let outputLimit = 8 << 20

    /// Letters, digits, dots and hyphens, as macOS bundle identifiers are; nothing a shell reads.
    public static func isBundleID(_ text: String) -> Bool {
        guard (1...255).contains(text.utf8.count), let first = text.unicodeScalars.first,
              CharacterSet.alphanumerics.contains(first), !text.contains("..") else { return false }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-")
        return text.unicodeScalars.allSatisfy { allowed.contains($0) }
    }

    /// Opens the program, or brings it to the front when it runs (`open -b`).
    public static func openScript(_ bundleID: String) -> RemoteScript? {
        guard isBundleID(bundleID) else { return nil }
        return .posix("exec /usr/bin/open -b " + bundleID)
    }

    /// Programs in the Applications folders (one level of subfolders), without menu bar and
    /// background-only ones: `app <tab> name <tab> bundle id <tab> path <tab> 48 px PNG (Base64)`.
    /// The JavaScript has no single quotes or backslashes (see `RemoteScript.command`).
    public static let listScript = RemoteScript.posix("""
    /usr/bin/osascript -l JavaScript - <<"SOLEIL_JXA"
    ObjC.import("AppKit");
    function run(argv) {
      var nl = String.fromCharCode(10);
      var tab = String.fromCharCode(9);
      var fm = $.NSFileManager.defaultManager;
      var home = ObjC.unwrap($.NSHomeDirectory());
      var roots = ["/Applications", "/Applications/Utilities", "/System/Applications",
        "/System/Applications/Utilities", home + "/Applications"];
      var seen = {};
      var lines = ["\(header)"];
      var clean = function (text) { return text.split(tab).join(" ").split(nl).join(" "); };
      var visit = function (dir, depth) {
        var names = fm.contentsOfDirectoryAtPathError(dir, null);
        if (names.isNil()) return;
        for (var i = 0; i < names.count; i++) {
          var name = ObjC.unwrap(names.objectAtIndex(i));
          if (name.indexOf(".") === 0) continue;
          var path = dir + "/" + name;
          if (name.slice(-4) !== ".app") {
            if (depth === 0 && roots.indexOf(path) < 0) visit(path, 1);
            continue;
          }
          var bundle = $.NSBundle.bundleWithPath(path);
          if (bundle.isNil()) continue;
          var id = ObjC.unwrap(bundle.bundleIdentifier);
          if (!id || seen[id]) continue;
          var info = bundle.infoDictionary;
          if (ObjC.unwrap(info.objectForKey("LSUIElement")) || ObjC.unwrap(info.objectForKey("LSBackgroundOnly"))) continue;
          seen[id] = true;
          var shown = ObjC.unwrap(fm.displayNameAtPath(path));
          if (shown.slice(-4) === ".app") shown = shown.slice(0, -4);
          var icon = "";
          try {
            var image = $.NSWorkspace.sharedWorkspace.iconForFile(path);
            var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 48, 48, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
            $.NSGraphicsContext.saveGraphicsState;
            $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
            image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 48, 48), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
            $.NSGraphicsContext.restoreGraphicsState;
            icon = ObjC.unwrap(rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0));
          } catch (e) { icon = ""; }
          lines.push(["app", clean(shown), id, clean(path), icon].join(tab));
        }
      };
      for (var r = 0; r < roots.length; r++) visit(roots[r], 0);
      lines.push("\(footer)");
      return lines.join(nl);
    }
    SOLEIL_JXA
    """)

    /// The programs by name, or nil when the output is not a complete listing.
    public static func parse(_ text: String) -> [MacApp]? {
        let lines = text.split(whereSeparator: \.isNewline).map(String.init)
        guard lines.first == header, lines.last == footer else { return nil }
        var apps: [MacApp] = []
        var seen = Set<String>()
        for line in lines.dropFirst().dropLast() {
            let fields = line.components(separatedBy: "\t")
            guard fields.count >= 4, fields[0] == "app", isBundleID(fields[2]),
                  seen.insert(fields[2].lowercased()).inserted else { continue }
            let name = fields[1].trimmingCharacters(in: .whitespaces)
            let icon = fields.count > 4 && !fields[4].isEmpty ? Data(base64Encoded: fields[4]) : nil
            apps.append(MacApp(name: name.isEmpty ? fields[2] : name, bundleID: fields[2], icon: icon))
        }
        return apps.sorted { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
    }
}
