# SwiftTerm (vendored)

Soleil's built-in SSH terminal uses SwiftTerm by Miguel de Icaza, MIT licensed (`LICENSE`).

- Source: https://github.com/migueldeicaza/SwiftTerm, tag `v1.99.6`, commit `2ac12e98beadedc67cd56e622285a38f369075b8`.
- Kept: `Sources/SwiftTerm` without the iOS folder and the DocC catalog.
- `Sources/SwiftTerm/Generated/` is what the upstream `SwiftTermBuildInfoPlugin` generated at that tag.
- `Package.swift` is Soleil's own, a single macOS target with no dependencies.

To update: clone the new tag, `swift build --target SwiftTerm`, copy `Sources/SwiftTerm`
and the plugin's `Generated/*.swift` from `.build/plugins/outputs/`, and drop `iOS/` and `Documentation.docc/`.

Soleil additions (not upstream): `Sources/SwiftTerm/SoleilAdditions.swift`, and `becomeFirstResponder` in `Mac/MacTerminalView.swift` is `open` (panes track focus).
