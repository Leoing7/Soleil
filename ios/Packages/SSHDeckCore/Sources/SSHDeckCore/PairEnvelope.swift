import CryptoKit
import Foundation

enum PairEnvelope {
    static let maxBytes = 4 * 1024 * 1024

    private struct Envelope: Decodable {
        let v: Int
        let cipher: String
        let iv: String
        let tag: String
        let data: String
    }

    static func open(_ bytes: Data, using secret: SymmetricKey) throws -> Data {
        guard bytes.count <= maxBytes else { throw PairingError.responseTooLarge }
        guard secret.bitCount == 256, let shape = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              Set(shape.keys) == Set(["v", "cipher", "iv", "tag", "data"]),
              let envelope = try? JSONDecoder().decode(Envelope.self, from: bytes),
              envelope.v == 1, envelope.cipher == "aes-256-gcm",
              let nonce = canonicalBase64(envelope.iv), nonce.count == 12,
              let tag = canonicalBase64(envelope.tag), tag.count == 16,
              let cipher = canonicalBase64(envelope.data) else { throw PairingError.invalidEnvelope }
        do {
            let box = try AES.GCM.SealedBox(nonce: .init(data: nonce), ciphertext: cipher, tag: tag)
            return try AES.GCM.open(box, using: secret)
        } catch {
            throw PairingError.invalidEnvelope
        }
    }

    static func canonicalBase64(_ value: String) -> Data? {
        guard !value.isEmpty, let bytes = Data(base64Encoded: value),
              bytes.base64EncodedString() == value else { return nil }
        return bytes
    }
}
