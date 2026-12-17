# macOS 15 dependency audit

The bundled engine and its libraries target macOS 15.0 on arm64. The build
and local verification used Xcode 27.2 (27B52), the macOS 27.2 SDK, and a Mac
running macOS 27.2. The library inventory uses `otool -L` for direct dependencies
and `LC_BUILD_VERSION` for the recorded minimum OS.

## Previous package

The reference is `Soleil-R2-4e84185.zip`, containing FreeRDP `4e84185386a2`.
It contains 18 non-system dylibs, 15 from Homebrew and three built from the
patched FreeRDP tree. In the table, **helper** is `sdl3-freerdp`, **client**
is `libfreerdp-client3.3.dylib`, **FreeRDP** is `libfreerdp3.3.dylib`,
and **WinPR** is `libwinpr3.3.dylib`.

| Dylib | Release | minos | Source | Direct users |
| --- | ---: | ---: | --- | --- |
| `libSDL3.0.dylib` | 3.4.20 | 27.2 | Homebrew `sdl3` | SDL3_ttf, helper |
| `libSDL3_ttf.0.dylib` | 3.2.2 | 27.0 | Homebrew `sdl3_ttf` | helper |
| `libbrotlicommon.1.dylib` | 1.2.1 | 27.0 | Homebrew `brotli` | Brotli decoder |
| `libbrotlidec.1.dylib` | 1.2.1 | 27.0 | Homebrew `brotli` | FreeType |
| `libcrypto.4.dylib` | 4.1.0 | 27.0 | Homebrew `openssl@4` | client, FreeRDP, libssl, WinPR |
| `libfreerdp-client3.3.dylib` | 3.33.1 | 15.0 | FreeRDP `4e84185` | helper |
| `libfreerdp3.3.dylib` | 3.33.1 | 15.0 | FreeRDP `4e84185` | client, helper |
| `libfreetype.6.dylib` | 2.15.0 | 27.2 | Homebrew `freetype` | SDL3_ttf, HarfBuzz |
| `libglib-2.0.0.dylib` | 2.90.1 | 27.0 | Homebrew `glib` | HarfBuzz |
| `libgraphite2.3.dylib` | 1.3.15 | 27.0 | Homebrew `graphite2` | HarfBuzz |
| `libharfbuzz.0.dylib` | 15.1.0 | 27.2 | Homebrew `harfbuzz` | SDL3_ttf |
| `libintl.8.dylib` | 1.0 | 27.0 | Homebrew `gettext` | GLib |
| `libjansson.4.dylib` | 2.15.1 | 27.0 | Homebrew `jansson` | WinPR, helper |
| `libpcre2-8.0.dylib` | 10.49 | 27.0 | Homebrew `pcre2` | GLib |
| `libpng16.16.dylib` | 1.6.59 | 27.0 | Homebrew `libpng` | FreeType |
| `libssl.4.dylib` | 4.1.0 | 27.0 | Homebrew `openssl@4` | client, FreeRDP, WinPR |
| `liburiparser.1.dylib` | 1.0.3 | 27.2 | Homebrew `uriparser` | WinPR |
| `libwinpr3.3.dylib` | 3.33.1 | 15.0 | FreeRDP `4e84185` | client, FreeRDP, helper |

FreeRDP's `WITH_JPEG=ON` stays enabled. The reference also had
`WINPR_UTILS_IMAGE_JPEG=OFF`, so it did not ship a libjpeg-turbo dylib.

## Locked releases

The retained third-party libraries use the same versions as the reference:
SDL 3.4.20, SDL_ttf 3.2.2, FreeType 2.15.0, OpenSSL 4.1.0 and Jansson 2.15.1.
The source lock also records HarfBuzz 15.1.0 and uriparser 1.0.3 for the
comparison profiles. Each archive is checked against its SHA-256 before
extraction. The upstream release asset digests were checked for SDL, HarfBuzz,
Jansson and uriparser, as was OpenSSL's published SHA-256 file. FreeType's 2.15.0
announcement lists the digest for the Savannah tarball. [SDL](https://github.com/libsdl-org/SDL/releases/tag/release-3.4.20), [HarfBuzz](https://github.com/harfbuzz/harfbuzz/releases/tag/15.1.0), [Jansson](https://github.com/akheron/jansson/releases/tag/v2.15.1), [uriparser](https://github.com/uriparser/uriparser/releases/tag/uriparser-1.0.3), [OpenSSL](https://openssl-library.org/source/), [FreeType announcement](https://www.mail-archive.com/freetype-announce@nongnu.org/msg00147.html)

For the SDL_ttf 3.2.2 asset, GitHub's release metadata has an empty digest
field. The publisher's detached signature was verified against SDL's public
key `1528635D8053A57F77D1E08630A59377A7763BE6`. The historical signature uses
DSA/SHA-1. The lock pins the archive's SHA-256, which also agrees with the
Homebrew formula. [SDL_ttf 3.2.2](https://github.com/libsdl-org/SDL_ttf/releases/tag/release-3.2.2), [SDL signing keys](https://www.libsdl.org/signing-keys.php)

OpenSSL builds only the needed shared libraries with `no-apps no-docs no-tests`.
`no-module` compiles the legacy provider into libcrypto for WinPR. The default
certificate path is macOS's `/etc/ssl/cert.pem`. An offline probe confirmed the
legacy MD4 and RC4 implementations and that the TLS context could read system
root certificates.

## Removed dylibs

| Dylib | Why it was removed | Verification |
| --- | --- | --- |
| `libglib-2.0.0` | Only HarfBuzz's GLib integration used it. | Absent from the with-URI and release dependency closures. |
| `libpcre2-8.0` | Only GLib used it. | Absent from both closures. |
| `libintl.8` | Only GLib used it. | Absent from both closures. |
| `libgraphite2.3` | HarfBuzz's optional Graphite shaping backend. | Absent from both closures. |
| `libbrotlidec.1` | FreeType's WOFF2 decompression path. The SDL fallback dialogs use TrueType/OpenType fonts. | FreeType built with Brotli off and SDL_ttf rendered English and Chinese text in memory. |
| `libbrotlicommon.1` | The Brotli decoder's common library. | Absent from both closures after the decoder was removed. |
| `libpng16.16` | FreeType's optional PNG bitmap glyph support. | FreeType built with PNG off and SDL_ttf rendered English and Chinese text in memory. |
| `libharfbuzz.0` | SDL_ttf serves the fallback dialogs, which can render basic text through FreeType. Shaping for complex scripts is reduced in those dialogs. | The with-URI build removed HarfBuzz and passed the full package checks and the offline text probe. |
| `liburiparser.1` | Only WinPR's string utilities linked it. No RDP or RemoteApp feature in this tree calls those exported URL validation functions. | The release uses the macOS POSIX regex fallback. The complete package, the upstream WinPR `TestString` suite and the offline probes passed. |

FreeType also disables BZip2, HarfBuzz and the optional macOS HVF driver.
BZip2 was an Apple system dylib in the reference. The optional shaping
configuration disables HarfBuzz's GLib, Graphite and ICU integrations.

The upstream POSIX regex probe inherits `-lrt`, which is absent from macOS.
A standalone arm64 15.0-targeted compile and execution of `regcomp`, `regexec`
and `regfree` confirmed the expected symbols in libSystem. The release
configuration explicitly enables that WinPR fallback.

## Package checks

`verify_bundle.sh` retains checks a–h and adds i. Check i examines all Mach-O
load commands, compares system framework names against
[`macos15-frameworks.txt`](../scripts/macos15-frameworks.txt), and prints
weak frameworks and symbol imports. The framework names come from the
bundle's 33 direct public framework links and are available on macOS 15.
The release lists 84 weak symbol import entries and two weak frameworks,
`CoreHaptics` and `UniformTypeIdentifiers`, both linked by SDL3. Synthetic dylibs
confirmed that i rejects unlisted WebKit, an `LC_RPATH` under `/opt/homebrew`,
and an `LC_ID_DYLIB` under `/usr/local`. [Apple system frameworks reference](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/OSX_Technology_Overview/SystemFrameworks/SystemFrameworks.html), [Apple WWDC22 frameworks](https://developer.apple.com/documentation/updates/wwdc2022)

The Swift suite and a–i passed for both the intermediate build
(`SOLEIL_DEPS_PROFILE=with-uri`) and the release. Each ran 481 Swift tests,
with three skipped and zero failures. A fresh extraction of the release ZIP
passed a–i again. Both builds passed the offline text, OpenSSL and WinPR probes.
A mismatched SDL archive was rejected by the source lock. The build and local
tests ran on macOS 27.2.

| Package | Dylibs (third-party) | Bundle file bytes | Zip bytes | Maximum minos |
| --- | ---: | ---: | ---: | ---: |
| Reference `4e84185` | 18 (15) | 41,599,366 | 16,006,625 | 27.2 |
| No HarfBuzz, uriparser retained | 10 (7) | 38,503,151 | 14,962,778 | 15.0 |
| Release | 9 (6) | 38,339,520 | 14,922,730 | 15.0 |

Bundle byte counts sum the sizes of regular files inside the bundle. The local
build logs and dynamic library inventories are under `build/s5-checks/deps/`.
The release ZIP SHA-256 is
`8d43d9285a24432592481b78e1984be75b7d66f4116fbaa0f0aec212ecd3ac24`.
WORKPC full desktop and RemoteApp smoke testing is coordinated by the stage lead.
macOS 15 runtime validation remains pending.

## Dylib SHA-256

The reduction from 18 to nine dylibs preserves the source releases shown above
for the remaining libraries. Every release dylib has `minos 15.0`. The digests
below refer to the actual staged, signed dylibs.

| Dylib | Reference SHA-256 | Release SHA-256 |
| --- | --- | --- |
| `libSDL3.0.dylib` | `7e1f80e86421da353ac0cf673def341d8e60153d298cd48baa85795e984d112a` | `791a808f50f35e9b4c8ed6ba81bef3803d40873b77547110d66d312114615ea6` |
| `libSDL3_ttf.0.dylib` | `cb85d7a5402f0cb0ffc553651c39a35faf1493ba99de447c2b23422203a4b289` | `243a0d9cb2484c8e8a89626c89c79b0fb3011b8f601a3137ecddd45cfcb23ada` |
| `libbrotlicommon.1.dylib` | `3d33ed33fa6795e21a615fb9555fc352a6d5b7c998da4ac1c0793a5fde9e82c4` | Removed |
| `libbrotlidec.1.dylib` | `402b1422a032eeca6981cf562f7b8badd987ae39995d609abb54e25cb29e22e5` | Removed |
| `libcrypto.4.dylib` | `b629e9d7c7f470e95fd4fdb28211a7416dab5bdfb3373c2b259062fb2ad80348` | `9670ac353468c685877843b18a70fc8f5dd25e0ab39eb36be44dd8c1a3b5e034` |
| `libfreerdp-client3.3.dylib` | `53a7ab8f82c358dd8598578d1d164eed722fc00667020a68f5192a39064a6393` | `004e6e1ab1e1f9789d9902a3394c3f12ab105acc62aee550e3423d67f3293131` |
| `libfreerdp3.3.dylib` | `3b912518ba3f6f6452e05487635e113940157b4ca12ae6d7a188817210d0144b` | `eef9cd07a3c73ae885833a6468f87c781a29c767b830b40502384b579426f04d` |
| `libfreetype.6.dylib` | `25753ff95f14a03f8f8dde2fc4d17d10994ae52ca451ababe405cff77a4f5454` | `2708564b30120cbe94af4129065080fe1984ec553b8e3aae1c9ddc5a39ddd003` |
| `libglib-2.0.0.dylib` | `34e91fce68b07b46b2694a0ea35887074b9ee2b9c360f9a3298a2d50ea44feaa` | Removed |
| `libgraphite2.3.dylib` | `57ab14a3df377546b2e7fb9e9bf2933f7f7c63bed4669f75ba62e2850be989e9` | Removed |
| `libharfbuzz.0.dylib` | `3701888a948c66cd7e88ac014f4fce6ff2b099a0280f58d46319a6c3a47fdb84` | Removed |
| `libintl.8.dylib` | `c92a344d7050a9b80ab1be4fb26189b0e237da50dbbd4418325f826b41a36126` | Removed |
| `libjansson.4.dylib` | `4bf8602723d196457f6105fa78913ea6dfcf13bf9c61691fd81e26b3eab3836a` | `6e3f89b5f8ab2daae8447122ae73dcde1d85c917a206c4482c2273bed3249848` |
| `libpcre2-8.0.dylib` | `a8c3dee97ad10c51e3f551c29031a3b1bb96407454e812332bf79a878a796e99` | Removed |
| `libpng16.16.dylib` | `e1500db4faa34865351443459a24643bcea7edaf44958ab535b349416155b879` | Removed |
| `libssl.4.dylib` | `bb0842c74bb8cc249ec7b252f857f87cc13060c0105db2224ac49fb808fc0dc2` | `09d3b8d3d9d892a3c8243c73d66068483c8bf7212fae8fb0f0d2f6ccce72b9ab` |
| `liburiparser.1.dylib` | `413eb426ce223858b89679256790b68ca9192bcdf9ae804068421f77f795047d` | Removed |
| `libwinpr3.3.dylib` | `d68f900eecc56220c66023575ed12a019b0af7a94d7d4bfe5ad237ed69981eb0` | `e51c9de0517dc8ff13c11718152c35da444d384e9adf6f7c3fa14b0a1873be60` |
