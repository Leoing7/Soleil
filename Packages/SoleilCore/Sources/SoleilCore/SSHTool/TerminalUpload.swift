import Foundation

/// Files dropped on a terminal: the directory and name go on stdin as two lines, then the bytes.
/// The script writes a hidden part file, renames it to a free name (`name (2).ext`) and never overwrites.
/// No single quotes or backslashes (fish reads the script inside single quotes).
public enum TerminalUpload {
    public static let maximumSize = 512 * 1024 * 1024

    public static let script = RemoteScript.posix("""
    IFS= read -r dir || exit 2
    IFS= read -r name || exit 2
    case $dir in "~"|"") dir=$HOME ;; "~/"*) dir=$HOME/${dir#??} ;; esac
    cd -- "$dir" || exit 3
    case $name in ""|*/*|.|..) exit 2 ;; esac
    part=".$name.soleil-part"
    umask 022
    cat > "$part" || { rm -f -- "$part"; exit 4; }
    base=$name
    ext=
    case $name in ?*.*) base=${name%.*}; ext=.${name##*.} ;; esac
    target=$name
    i=2
    while [ -e "$target" ]; do target="$base ($i)$ext"; i=$((i + 1)); done
    mv -- "$part" "$target" || { rm -f -- "$part"; exit 5; }
    echo "SOLEIL-UP $target"

    """)

    public static func input(directory: String, name: String, data: Data) -> Data {
        var input = Data((directory + "\n" + name + "\n").utf8)
        input.append(data)
        return input
    }

    public static func storedName(_ output: RemoteCommandOutput) -> String? {
        guard output.succeeded else { return nil }
        return output.text.split(separator: "\n").last { $0.hasPrefix("SOLEIL-UP ") }
            .map { String($0.dropFirst("SOLEIL-UP ".count)) }
    }

    /// The tmux session's active pane directory; the session name comes on stdin.
    public static let tmuxPathScript = RemoteScript.posix("""
    IFS= read -r session || exit 2
    tmux display-message -p -t "$session" "#{pane_current_path}"

    """)
}
