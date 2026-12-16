import CommonCrypto
import CryptoExtras
import CryptoKit
import Foundation
import NIOSSH
import OpenSSHBcrypt

enum ClientPrivateKey: Sendable {
    case nio(NIOSSHPrivateKey)
    case rsa(_RSA.Signing.PrivateKey)

    static func parse(_ pem: String, passphrase: String?) throws -> Self {
        guard pem.utf8.count <= 128 * 1024 else { throw SSHFailure.invalidKey }
        let lines = pem.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isNewline)
        guard let start = lines.first, let end = lines.last, lines.count >= 3,
              start.hasPrefix("-----BEGIN "), end == start.replacingOccurrences(of: "BEGIN", with: "END")
        else { throw SSHFailure.invalidKey }
        do {
            let body = lines.dropFirst().dropLast()
            if start == "-----BEGIN OPENSSH PRIVATE KEY-----" {
                guard let key = Data(base64Encoded: body.joined()) else { throw SSHFailure.invalidKey }
                return try readOpenSSH(key, passphrase: passphrase)
            }
            if start == "-----BEGIN ENCRYPTED PRIVATE KEY-----" { throw SSHFailure.unsupportedKey }

            if body.first == "Proc-Type: 4,ENCRYPTED" {
                guard let passphrase, !passphrase.isEmpty else { throw SSHFailure.passphraseRequired }
                return try decryptLegacyPEM(start: start, end: end, body: body, passphrase: passphrase)
            }
            return try parseUnencryptedPEM(pem, header: start)
        } catch let error as SSHFailure {
            throw error
        } catch {
            throw SSHFailure.invalidKey
        }
    }

    private static func parseUnencryptedPEM(_ pem: String, header: Substring) throws -> Self {
        let normalized = pem.trimmingCharacters(in: .whitespacesAndNewlines)
        if let rsa = try? _RSA.Signing.PrivateKey(pemRepresentation: normalized) { return .rsa(rsa) }
        if let ec = try? P256.Signing.PrivateKey(pemRepresentation: normalized) { return .nio(.init(p256Key: ec)) }
        if let ec = try? P384.Signing.PrivateKey(pemRepresentation: normalized) { return .nio(.init(p384Key: ec)) }
        if let ec = try? P521.Signing.PrivateKey(pemRepresentation: normalized) { return .nio(.init(p521Key: ec)) }
        if header == "-----BEGIN PRIVATE KEY-----" {
            let content = normalized.split(whereSeparator: \.isNewline).dropFirst().dropLast().joined()
            if let bytes = Data(base64Encoded: content),
               bytes.count == 48,
               bytes.prefix(16).elementsEqual([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]) {
                return .nio(.init(ed25519Key: try .init(rawRepresentation: bytes.suffix(32))))
            }
        }
        throw SSHFailure.unsupportedKey
    }

    private static func readOpenSSH(_ bytes: Data, passphrase: String?) throws -> Self {
        let magic = Data("openssh-key-v1\0".utf8)
        guard bytes.starts(with: magic) else { throw SSHFailure.invalidKey }
        var outer = KeyFields(Data(bytes.dropFirst(magic.count)))
        let cipher = try outer.text()
        let kdf = try outer.text()
        let options = try outer.field()
        guard try outer.number() == 1 else { throw SSHFailure.unsupportedKey }
        let publicBlob = try outer.field()
        var privateBlob = try outer.field()
        defer { privateBlob.resetBytes(in: privateBlob.startIndex..<privateBlob.endIndex) }
        guard outer.remaining == 0 else { throw SSHFailure.unsupportedKey }

        let encrypted = cipher != "none"
        if encrypted {
            guard let passphrase, !passphrase.isEmpty else { throw SSHFailure.passphraseRequired }
            guard kdf == "bcrypt" else { throw SSHFailure.unsupportedKey }
            privateBlob = try decryptOpenSSH(privateBlob, cipher: cipher, options: options, passphrase: passphrase)
        } else if kdf != "none" || !options.isEmpty {
            throw SSHFailure.invalidKey
        }
        var input = KeyFields(privateBlob)
        let check = try input.number()
        guard try check == input.number() else { throw encrypted ? SSHFailure.keyDecryption : SSHFailure.invalidKey }
        let kind = try input.text()
        var publicFields = KeyFields(publicBlob)
        guard try publicFields.text() == kind else { throw SSHFailure.invalidKey }
        let key: Self
        switch kind {
        case "ssh-ed25519":
            let pub = try input.field()
            let privateBytes = try input.field()
            guard pub.count == 32, privateBytes.count == 64, Data(privateBytes.suffix(32)) == pub else {
                throw SSHFailure.invalidKey
            }
            let signing = try Curve25519.Signing.PrivateKey(rawRepresentation: privateBytes.prefix(32))
            guard signing.publicKey.rawRepresentation == pub, try publicFields.field() == pub else { throw SSHFailure.invalidKey }
            key = .nio(.init(ed25519Key: signing))
        case "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521":
            let curve = try input.text()
            let point = try input.field()
            let secret = try input.mpint()
            guard "ecdsa-sha2-\(curve)" == kind, try publicFields.text() == curve,
                  try publicFields.field() == point else { throw SSHFailure.invalidKey }
            switch curve {
            case "nistp256":
                let k = try P256.Signing.PrivateKey(rawRepresentation: leftPad(secret, to: 32))
                guard k.publicKey.x963Representation == point else { throw SSHFailure.invalidKey }
                key = .nio(.init(p256Key: k))
            case "nistp384":
                let k = try P384.Signing.PrivateKey(rawRepresentation: leftPad(secret, to: 48))
                guard k.publicKey.x963Representation == point else { throw SSHFailure.invalidKey }
                key = .nio(.init(p384Key: k))
            default:
                let k = try P521.Signing.PrivateKey(rawRepresentation: leftPad(secret, to: 66))
                guard k.publicKey.x963Representation == point else { throw SSHFailure.invalidKey }
                key = .nio(.init(p521Key: k))
            }
        case "ssh-rsa":
            let n = try input.mpint()
            let e = try input.mpint()
            let d = try input.mpint()
            _ = try input.mpint() // CRT coefficient is derived by CryptoExtras.
            let p = try input.mpint()
            let q = try input.mpint()
            guard n.count <= 1024, try publicFields.mpint() == e, try publicFields.mpint() == n else { throw SSHFailure.invalidKey }
            key = .rsa(try .init(n: n, e: e, d: d, p: p, q: q))
        default:
            throw SSHFailure.unsupportedKey
        }
        guard publicFields.remaining == 0 else { throw SSHFailure.invalidKey }
        _ = try input.field() // Comment.
        guard input.remaining <= 16,
              input.rest.enumerated().allSatisfy({ $0.element == UInt8($0.offset + 1) }) else {
            throw SSHFailure.invalidKey
        }
        return key
    }

    private static func leftPad(_ bytes: Data, to width: Int) throws -> Data {
        guard bytes.count <= width else { throw SSHFailure.invalidKey }
        return Data(count: width - bytes.count) + bytes
    }

    private static func decryptOpenSSH(_ bytes: Data, cipher: String, options: Data, passphrase: String) throws -> Data {
        guard let match = cipher.wholeMatch(of: /aes(128|192|256)-(ctr|cbc)/), let bits = Int(match.1),
              bytes.count >= 16, bytes.count.isMultiple(of: 16)
        else { throw SSHFailure.unsupportedKey }
        var opts = KeyFields(options)
        let salt = try opts.field()
        let rounds = try opts.number()
        guard (8...64).contains(salt.count), (1...1024).contains(rounds), opts.remaining == 0 else {
            throw SSHFailure.invalidKey
        }
        var pass = Data(passphrase.utf8)
        defer { pass.resetBytes(in: pass.startIndex..<pass.endIndex) }
        let keyLength = bits / 8
        let length = keyLength + 16
        var output = Data(count: length)
        defer { output.resetBytes(in: output.startIndex..<output.endIndex) }
        let result = pass.withUnsafeBytes { password in
            salt.withUnsafeBytes { saltBuffer in
                output.withUnsafeMutableBytes { target in
                    sshdeck_bcrypt_pbkdf(password.bindMemory(to: UInt8.self).baseAddress, password.count,
                                         saltBuffer.bindMemory(to: UInt8.self).baseAddress, saltBuffer.count,
                                         target.bindMemory(to: UInt8.self).baseAddress, length, rounds)
                }
            }
        }
        guard result == 0 else { throw SSHFailure.keyDecryption }
        let mode = match.2 == "ctr" ? CCMode(kCCModeCTR) : CCMode(kCCModeCBC)
        return try decrypt(bytes, key: output.prefix(keyLength), iv: output.suffix(16),
                           algorithm: CCAlgorithm(kCCAlgorithmAES), mode: mode, padding: CCPadding(ccNoPadding))
    }

    private static func decryptLegacyPEM(start: Substring, end: Substring, body: ArraySlice<Substring>,
                                         passphrase: String) throws -> Self {
        let header = body.dropFirst().first ?? ""
        guard let fields = header.wholeMatch(of: /DEK-Info: ([A-Z0-9-]+),([0-9A-Fa-f]+)/),
              let iv = Data(hex: fields.2) else { throw SSHFailure.invalidKey }
        let algorithm: CCAlgorithm
        let length: Int
        switch fields.1 {
        case "AES-128-CBC": (algorithm, length) = (CCAlgorithm(kCCAlgorithmAES), 16)
        case "AES-192-CBC": (algorithm, length) = (CCAlgorithm(kCCAlgorithmAES), 24)
        case "AES-256-CBC": (algorithm, length) = (CCAlgorithm(kCCAlgorithmAES), 32)
        case "DES-EDE3-CBC": (algorithm, length) = (CCAlgorithm(kCCAlgorithm3DES), 24)
        default: throw SSHFailure.unsupportedKey
        }
        guard iv.count == (algorithm == CCAlgorithm(kCCAlgorithm3DES) ? 8 : 16),
              let bytes = Data(base64Encoded: body.dropFirst(2).joined()) else { throw SSHFailure.invalidKey }
        var pass = Data(passphrase.utf8)
        pass.append(iv.prefix(8))
        defer { pass.resetBytes(in: pass.startIndex..<pass.endIndex) }
        var first = Data(Insecure.MD5.hash(data: pass))
        var second = Data(Insecure.MD5.hash(data: first + pass))
        defer {
            first.resetBytes(in: first.startIndex..<first.endIndex)
            second.resetBytes(in: second.startIndex..<second.endIndex)
        }
        do {
            var clear = try decrypt(bytes, key: (first + second).prefix(length), iv: iv,
                                    algorithm: algorithm, mode: CCMode(kCCModeCBC), padding: CCPadding(ccPKCS7Padding))
            defer { clear.resetBytes(in: clear.startIndex..<clear.endIndex) }
            let wrapped = "\(start)\n\(clear.base64EncodedString(options: .lineLength64Characters))\n\(end)"
            return try parseUnencryptedPEM(wrapped, header: start)
        } catch {
            throw SSHFailure.keyDecryption
        }
    }

    private static func decrypt(_ bytes: Data, key: Data, iv: Data, algorithm: CCAlgorithm,
                                mode: CCMode, padding: CCPadding) throws -> Data {
        var ref: CCCryptorRef?
        let options = mode == CCMode(kCCModeCTR) ? CCModeOptions(kCCModeOptionCTR_BE) : 0
        let begin = key.withUnsafeBytes { key in
            iv.withUnsafeBytes { iv in
                CCCryptorCreateWithMode(CCOperation(kCCDecrypt), mode, algorithm, padding,
                                        iv.baseAddress, key.baseAddress, key.count, nil, 0, 0, options, &ref)
            }
        }
        guard begin == kCCSuccess, let ref else { throw SSHFailure.keyDecryption }
        defer { CCCryptorRelease(ref) }
        let capacity = CCCryptorGetOutputLength(ref, bytes.count, true)
        var clear = Data(count: capacity)
        var moved = 0
        var tail = 0
        let code = clear.withUnsafeMutableBytes { target in
            bytes.withUnsafeBytes { data -> CCCryptorStatus in
                let update = CCCryptorUpdate(ref, data.baseAddress, data.count, target.baseAddress, target.count, &moved)
                if update != kCCSuccess { return update }
                return CCCryptorFinal(ref, target.baseAddress?.advanced(by: moved), target.count - moved, &tail)
            }
        }
        guard code == kCCSuccess else {
            clear.resetBytes(in: clear.startIndex..<clear.endIndex)
            throw SSHFailure.keyDecryption
        }
        clear.count = moved + tail
        return clear
    }
}

private struct KeyFields {
    private var bytes: Data
    private var readIndex = 0
    init(_ bytes: Data) { self.bytes = Data(bytes) }
    var remaining: Int { bytes.count - readIndex }
    var rest: Data { bytes.dropFirst(readIndex) }

    mutating func number() throws -> UInt32 {
        guard remaining >= 4 else { throw SSHFailure.invalidKey }
        let index = readIndex
        readIndex += 4
        return bytes[index..<readIndex].reduce(0) { $0 << 8 | UInt32($1) }
    }

    mutating func field() throws -> Data {
        let length = Int(try number())
        guard length <= remaining else { throw SSHFailure.invalidKey }
        let index = readIndex
        readIndex += length
        return Data(bytes[index..<readIndex])
    }

    mutating func text() throws -> String {
        guard let value = String(data: try field(), encoding: .ascii), value.utf8.count <= 80 else {
            throw SSHFailure.invalidKey
        }
        return value
    }

    mutating func mpint() throws -> Data {
        let value = try field()
        guard let head = value.first, head < 128 else { throw SSHFailure.invalidKey }
        return Data(value.drop(while: { $0 == 0 }))
    }
}

private extension Data {
    init?(hex: Substring) {
        guard hex.count.isMultiple(of: 2) else { return nil }
        self.init()
        var i = hex.startIndex
        while i < hex.endIndex {
            let next = hex.index(i, offsetBy: 2)
            guard let digit = UInt8(hex[i..<next], radix: 16) else { return nil }
            append(digit)
            i = next
        }
    }
}
