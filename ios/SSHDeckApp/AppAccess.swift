import CommonCrypto
import CryptoKit
import Foundation
import LocalAuthentication
import SSHDeckCore

@MainActor
final class AppAccess {
    private let vault: KeychainVault
    private let settings: UserDefaults
    private let account = "app-lock-fallback-v1"
    private var attempts = 0
    private var retryAt: ContinuousClock.Instant?

    init(vault: KeychainVault, settings: UserDefaults) {
        self.vault = vault
        self.settings = settings
    }

    var enabled: Bool { settings.bool(forKey: "lockEnabled") }

    var hasBiometrics: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    }

    var hasSystemPasscode: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    var hasPIN: Bool { (try? vault.read(account)) != nil }

    func localAuthentication() async -> Bool {
        let context = LAContext()
        context.localizedCancelTitle = "取消"
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return false }
        return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解锁 Soleil")) == true
    }

    func enable(pin: String?) async throws {
        guard !enabled else { throw AppError.lockFailed }
        if let pin, !pin.isEmpty {
            let salt = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
            let output = try await Self.derive(pin, saltData: salt)
            try vault.write(salt + output, for: account)
        } else if !enabled {
            guard await localAuthentication() else { throw AppError.lockFailed }
        }
        settings.set(true, forKey: "lockEnabled")
    }

    func verify(_ pin: String) async throws -> Bool {
        guard retryAt.map({ .now >= $0 }) ?? true, let saved = try vault.read(account), saved.count == 48 else {
            throw AppError.lockFailed
        }
        let digest = try await Self.derive(pin, saltData: saved.prefix(16))
        let equal = zip(digest, saved.suffix(32)).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
        if equal {
            attempts = 0
            retryAt = nil
        } else {
            attempts += 1
            if attempts >= 5 { retryAt = .now.advanced(by: .seconds(20)) }
        }
        return equal
    }

    func disable(pin: String?) async throws {
        if let pin, !pin.isEmpty {
            guard try await verify(pin) else { throw AppError.lockFailed }
        } else {
            guard await localAuthentication() else { throw AppError.lockFailed }
        }
        try vault.delete(account)
        settings.set(false, forKey: "lockEnabled")
    }

    private static func derive(_ pin: String, saltData: Data) async throws -> Data {
        guard pin.wholeMatch(of: /[0-9]{6,12}/) != nil else { throw AppError.pinInvalid }
        return try await Task.detached(priority: .userInitiated) {
            var bytes = Data(count: 32)
            let count = bytes.count
            let status = bytes.withUnsafeMutableBytes { destination in
                saltData.withUnsafeBytes { salt in
                    CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), pin, pin.utf8.count,
                                        salt.bindMemory(to: UInt8.self).baseAddress, salt.count,
                                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), 150_000,
                                        destination.bindMemory(to: UInt8.self).baseAddress, count)
                }
            }
            guard status == kCCSuccess else { throw AppError.lockFailed }
            return bytes
        }.value
    }
}
