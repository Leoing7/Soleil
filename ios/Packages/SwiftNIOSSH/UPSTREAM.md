# SwiftNIO SSH

The library source comes from Apple SwiftNIO SSH 0.15.0 at
3ec281496f28a3b6581afd946b759e2642f5cd8d under Apache-2.0. The app uses the
tag's client transport, channels and host-key checks.

The local package adds an outgoing RFC 8332 RSA-SHA2 authentication offer
and the associated request serialization. CryptoExtras performs RSA
signing. The client offers SHA-512 first and can retry with SHA-256.
Server host-key negotiation uses the algorithms in the upstream release.

Upstream source https://github.com/apple/swift-nio-ssh/tree/0.15.0
