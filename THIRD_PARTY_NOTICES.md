# Third-party notices

The macOS app bundles or builds on the following projects. Each keeps its own license; the
full texts are in the upstream source archives listed in `scripts/deps.lock`, and in
`Vendor/SwiftTerm/LICENSE` for SwiftTerm.

| Component | Version | License | Use |
| --- | --- | --- | --- |
| [FreeRDP](https://github.com/FreeRDP/FreeRDP) | 3.33.1, **modified** | Apache-2.0 | Session engine (SDL3 client). The changes are the patches in `patches/`. |
| [SDL](https://github.com/libsdl-org/SDL) | 3.4.20 | zlib | Windowing and input for the engine |
| [SDL_ttf](https://github.com/libsdl-org/SDL_ttf) | 3.2.2 | zlib | Text rendering for the engine |
| [FreeType](https://freetype.org) | 2.15.0 | FreeType License (FTL), used under the FTL | Font rasterizing |
| [HarfBuzz](https://github.com/harfbuzz/harfbuzz) | 15.1.0 | MIT ("Old MIT") | Text shaping |
| [OpenSSL](https://www.openssl.org) | 4.1.0 | Apache-2.0 | TLS and cryptography for the engine |
| [Jansson](https://github.com/akheron/jansson) | 2.15.1 | MIT | JSON for the engine |
| [uriparser](https://github.com/uriparser/uriparser) | 1.0.3 | BSD-3-Clause | URI parsing for the engine |
| [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm) | vendored in `Vendor/SwiftTerm` | MIT | Terminal emulator |

Portions of this software are copyright © The FreeType Project (www.freetype.org). All
rights reserved.

## Changes to FreeRDP

As required by section 4(b) of the Apache License 2.0: the FreeRDP files changed by this
project are those touched by the patches in `patches/`. Each patch states what it changes.
