import Crypto
import CryptoExtras
import NIOCore

/// RFC 8332 RSA-SHA2 client authentication. The public blob retains its ssh-rsa wire format.
public struct NIOSSHRSAPrivateKeyOffer: Sendable {
    public enum Algorithm: Hashable, Sendable {
        case sha512, sha256

        var wireName: String {
            switch self {
            case .sha512: "rsa-sha2-512"
            case .sha256: "rsa-sha2-256"
            }
        }
    }

    private let privateKey: _RSA.Signing.PrivateKey
    let algorithm: Algorithm
    let publicBlob: ByteBuffer

    public init(key: _RSA.Signing.PrivateKey, algorithm: Algorithm) throws {
        self.privateKey = key
        self.algorithm = algorithm
        let parts = try key.publicKey.getKeyPrimitives()
        var blob = ByteBuffer()
        blob.writeSSHString("ssh-rsa".utf8)
        blob.writePositiveMPInt(parts.publicExponent)
        blob.writePositiveMPInt(parts.modulus)
        self.publicBlob = blob
    }

    func sign(_ payload: ByteBuffer) throws -> ByteBuffer {
        let signature: _RSA.Signing.RSASignature
        switch algorithm {
        case .sha512:
            signature = try privateKey.signature(for: SHA512.hash(data: payload.readableBytesView), padding: .insecurePKCS1v1_5)
        case .sha256:
            signature = try privateKey.signature(for: SHA256.hash(data: payload.readableBytesView), padding: .insecurePKCS1v1_5)
        }
        var bytes = ByteBuffer()
        bytes.writeBytes(signature.rawRepresentation)
        return bytes
    }
}
