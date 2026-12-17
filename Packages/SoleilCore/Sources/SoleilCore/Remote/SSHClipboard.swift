import CryptoKit
import Foundation

extension ConnectionProfile {
    /// The clipboard goes over SSH: chosen, the device has an SSH server (tunnel or not) that is
    /// the RDP server itself, and that server is a Mac or not yet known. Otherwise the RDP
    /// clipboard stays in use.
    public var usesSSHClipboard: Bool {
        devices.clipboardTransport == .ssh && devices.clipboard != .off && offersSSHClipboard
    }

    /// Whether the editor offers the SSH clipboard for this device.
    public var offersSSHClipboard: Bool {
        RDPServiceRescue.applies(to: self) && (remoteSystem ?? .macOS) == .macOS
    }
}

/// Text and files copied between the Mac and a Mac server over the session tunnel's SSH login.
/// Text and archives travel on ssh's stdin and stdout only: never in a command line or log.
public enum SSHClipboard {
    /// Larger texts are not synchronized.
    public static let textLimit = 2 * 1024 * 1024

    static let environment = "LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 "
    /// Files copied with the pasteboard go as one tar archive; larger copies are not synchronized.
    public static let fileLimit = 512 * 1024 * 1024

    /// JavaScript for Automation shared by the scripts: the pasteboard (`SOLEIL_PASTEBOARD` names
    /// a private one, for tests) and the file URLs on it.
    static let boardJS = """
    ObjC.import("AppKit");
    var env = $.NSProcessInfo.processInfo.environment;
    var named = env.objectForKey("SOLEIL_PASTEBOARD");
    var pb = named.isNil() ? $.NSPasteboard.generalPasteboard : $.NSPasteboard.pasteboardWithName(named);
    function fileURLs() {
      var options = $.NSMutableDictionary.dictionary;
      options.setObjectForKey($.NSNumber.numberWithBool(true), "NSPasteboardURLReadingFileURLsOnlyKey");
      var found = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), options);
      return found.isNil() ? [] : found.js;
    }
    """

    static func osascript(_ body: String, then: String = "") -> String {
        "/usr/bin/osascript -l JavaScript " + then + "<<\"SOLEILJS\"\n" + boardJS + "\n" + body + "\nSOLEILJS\n"
    }

    /// The folder for files that came with the pasteboard, on the server; copies older than
    /// 12 hours are removed.
    static let cacheFolder = """
    B="$HOME/Library/Caches/Soleil-Clipboard"
    /bin/mkdir -p "$B" && /bin/chmod 700 "$B" || exit 1
    /usr/bin/find "$B" -mindepth 1 -maxdepth 1 -mmin +720 -exec /bin/rm -rf {} + 2>/dev/null

    """

    /// Puts stdin's text on the server's pasteboard; prints the pasteboard's change count.
    public static let pushScript = RemoteScript.posix(
        environment + "/usr/bin/pbcopy || exit 1\n" + osascript("String(pb.changeCount);", then: "2>/dev/null ")
            + "exit 0\n")

    /// Unpacks stdin's tar archive into a new folder and puts its items on the server's
    /// pasteboard as files; prints the pasteboard's change count.
    public static let pushFilesScript = RemoteScript.posix(cacheFolder + """
    D=$(/usr/bin/mktemp -d "$B/in.XXXXXX") || exit 1
    /usr/bin/tar -xf - -C "$D" || exit 1
    export D

    """ + osascript("""
    var dir = env.objectForKey("D").js;
    var names = $.NSFileManager.defaultManager.contentsOfDirectoryAtPathError(dir, null).js;
    var urls = $.NSMutableArray.array;
    names.map(function (n) { return n.js; }).sort().forEach(function (n) {
      urls.addObject($.NSURL.fileURLWithPath(dir + "/" + n));
    });
    pb.clearContents;
    pb.writeObjects(urls);
    String(pb.changeCount);
    """))

    /// A first line `SOLEIL-CLIP-V1 <change count> <files>`, then the server pasteboard's text
    /// when it holds no files. Without JavaScript for Automation it reports `0 0`: text only.
    public static let pullScript = RemoteScript.posix("""
    H=$(\(osascript("pb.changeCount + \" \" + fileURLs().length;", then: "2>/dev/null "))) || H="0 0"
    case "$H" in
    [0-9]*" "[0-9]*) ;;
    *) H="0 0" ;;
    esac
    echo "SOLEIL-CLIP-V1 $H"
    case "$H" in
    *" 0") \(environment)exec /usr/bin/pbpaste -Prefer txt ;;
    esac
    """)

    /// The files on the server's pasteboard as one tar archive on stdout (exit 3: none). Each
    /// item is linked by its name into a fresh folder and archived from there, following only
    /// those links.
    public static let pullFilesScript = RemoteScript.posix(cacheFolder + """
    S=$(/usr/bin/mktemp -d "$B/out.XXXXXX") || exit 1
    export S

    """ + osascript("""
    var dir = env.objectForKey("S").js;
    var fm = $.NSFileManager.defaultManager;
    var used = Object.create(null);
    fileURLs().forEach(function (u) {
      var name = u.lastPathComponent.js;
      var key = name;
      var i = 2;
      while (used[key]) { key = name + " (" + i + ")"; i += 1; }
      used[key] = true;
      fm.createSymbolicLinkAtPathWithDestinationPathError(dir + "/" + key, u.path, null);
    });
    "";
    """, then: ">/dev/null ") + """
    cd "$S" || exit 1
    set --
    for f in * .[!.]* ..?*; do
      if [ -L "$f" ]; then set -- "$@" "./$f"; fi
    done
    if [ $# -eq 0 ]; then cd /; /bin/rm -rf "$S"; exit 3; fi
    /usr/bin/tar -cHf - "$@"
    R=$?
    cd /
    /bin/rm -rf "$S"
    exit $R
    """)

    /// What the pull script found on the server.
    public struct Probe: Equatable, Sendable {
        public let changeCount: Int
        public let fileCount: Int
        public let text: Data

        public init?(_ output: Data) {
            guard let newline = output.firstIndex(of: 0x0A),
                  let header = String(data: output[output.startIndex..<newline], encoding: .utf8) else { return nil }
            let parts = header.split(separator: " ")
            guard parts.count == 3, parts[0] == "SOLEIL-CLIP-V1",
                  let count = Int(parts[1]), let files = Int(parts[2]) else { return nil }
            changeCount = count
            fileCount = files
            text = Data(output[output.index(after: newline)...])
        }
    }

    /// The server pasteboard's change count a push script printed.
    public static func changeCount(_ output: Data) -> Int? {
        String(data: output, encoding: .utf8).flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }

    /// Pasteboard types password managers and similar apps mark private or temporary
    /// content with (nspasteboard.org); such content stays on this Mac.
    public static let privateTypes: Set<String> = [
        "org.nspasteboard.ConcealedType",
        "org.nspasteboard.TransientType",
        "org.nspasteboard.AutoGeneratedType",
        "com.agilebits.onepassword",
    ]

    public static func isPrivate(_ types: [String]) -> Bool {
        types.contains { privateTypes.contains($0) }
    }

    /// What has gone each way, so a text is sent once, never bounces back, and the server's
    /// text reaches the Mac only after the server's pasteboard actually changed.
    public struct State: Sendable {
        /// The Mac pasteboard's change count already on the server (sent, written by the bridge,
        /// or nothing to send).
        private var handledChangeCount: Int?
        /// What the server's pasteboard is known to hold, as a digest; nil until first seen.
        private var serverDigest: SHA256.Digest?
        /// The server pasteboard's change count when last seen; files come back only after it moved.
        private var serverChangeCount: Int?

        public init() {}

        private static let noText = SHA256.hash(data: Data())

        /// Whether the server's pasteboard has not been seen yet, so a pull should only record it.
        public var needsServerBaseline: Bool { serverDigest == nil || serverChangeCount == nil }

        /// Whether the files on the Mac pasteboard at `changeCount` should go to the server.
        public func filesToPush(changeCount: Int, types: [String]) -> Bool {
            changeCount != handledChangeCount && !isPrivate(types)
        }

        /// After the server took the Mac pasteboard's files (`serverChangeCount`: what the server's
        /// pasteboard reported afterwards).
        public mutating func pushedFiles(changeCount: Int, serverChangeCount: Int?) {
            handledChangeCount = changeCount
            // The server's text is a file name now; any text copied there later counts as new.
            serverDigest = Self.noText
            if let serverChangeCount { self.serverChangeCount = serverChangeCount }
        }

        /// A Mac copy that is not sent (too large, unreadable): not tried again.
        public mutating func skip(changeCount: Int) {
            handledChangeCount = changeCount
        }

        /// What a pull brings back.
        public enum Pulled: Equatable, Sendable {
            case nothing, text(String), files
        }

        /// Records what the server holds. Files come back only when the server's pasteboard
        /// changed since it was last seen; text follows `takePulled`.
        public mutating func take(_ probe: Probe) -> Pulled {
            let previous = serverChangeCount
            serverChangeCount = probe.changeCount
            if probe.fileCount > 0 {
                // The server's text is a file name now; a later copied text counts as new.
                serverDigest = Self.noText
                guard let previous, previous != probe.changeCount else { return .nothing }
                return .files
            }
            return takePulled(probe.text).map(Pulled.text) ?? .nothing
        }

        /// The text to send for the Mac pasteboard as it is now, or nil. Nothing is recorded
        /// for a text to send until `pushed` confirms it, so a failed send is tried again.
        public mutating func textToPush(changeCount: Int, types: [String], text: String?) -> String? {
            guard changeCount != handledChangeCount else { return nil }
            guard !isPrivate(types), let text, !text.isEmpty, text.utf8.count <= textLimit,
                  SHA256.hash(data: Data(text.utf8)) != serverDigest else {
                handledChangeCount = changeCount
                return nil
            }
            return text
        }

        /// After the server took `text` from the Mac pasteboard at `changeCount`.
        public mutating func pushed(_ text: String, changeCount: Int, serverChangeCount: Int? = nil) {
            serverDigest = SHA256.hash(data: Data(text.utf8))
            handledChangeCount = changeCount
            if let serverChangeCount { self.serverChangeCount = serverChangeCount }
        }

        /// Records what the server holds and returns the text to put on the Mac pasteboard:
        /// only a change since the server was last seen, never the first look.
        public mutating func takePulled(_ data: Data) -> String? {
            let digest = SHA256.hash(data: data)
            let previous = serverDigest
            serverDigest = digest
            guard let previous, previous != digest, !data.isEmpty, data.count <= textLimit,
                  let text = String(data: data, encoding: .utf8) else { return nil }
            return text
        }

        /// After writing the server's text to the Mac pasteboard, now at `changeCount`.
        public mutating func wrote(changeCount: Int) {
            handledChangeCount = changeCount
        }
    }
}
