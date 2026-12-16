import Foundation
import os
import Security

public protocol CredentialVault: Sendable {
    func read(_ account: String) throws -> Data?
    func write(_ bytes: Data, for account: String) throws
    func delete(_ account: String) throws
}

public struct KeychainVault: CredentialVault {
    public let service: String

    public init(service: String = "dev.sshdeck.ios.credentials") {
        self.service = service
    }

    private func query(_ account: String) -> [String: Any] {
        var result: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
        #if os(macOS)
        result[kSecUseDataProtectionKeychain as String] = true
        #endif
        return result
    }

    public func read(_ account: String) throws -> Data? {
        var request = query(account)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try requireSuccess(status)
        guard let bytes = result as? Data else { throw VaultError.unexpectedValue }
        return bytes
    }

    public func write(_ bytes: Data, for account: String) throws {
        let request = query(account)
        let changes: [String: Any] = [
            kSecValueData as String: bytes,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(request as CFDictionary, changes as CFDictionary)
        if status == errSecItemNotFound {
            let result = SecItemAdd(request.merging(changes) { _, newValue in newValue } as CFDictionary, nil)
            if result == errSecDuplicateItem {
                try requireSuccess(SecItemUpdate(request as CFDictionary, changes as CFDictionary))
            } else {
                try requireSuccess(result)
            }
        } else {
            try requireSuccess(status)
        }
    }

    public func delete(_ account: String) throws {
        let result = SecItemDelete(query(account) as CFDictionary)
        if result != errSecItemNotFound { try requireSuccess(result) }
    }

    private func requireSuccess(_ status: OSStatus) throws {
        if status != errSecSuccess { throw VaultError.keychain(status) }
    }
}

public enum VaultError: LocalizedError, Sendable {
    case keychain(OSStatus), unexpectedValue
    public var errorDescription: String? { "无法访问本机凭据库" }
}

public final class MemoryVault: CredentialVault {
    private let data = OSAllocatedUnfairLock(initialState: [String: Data]())
    public init() {}
    public func read(_ account: String) -> Data? { data.withLock { $0[account] } }
    public func write(_ bytes: Data, for account: String) { data.withLock { $0[account] = bytes } }
    public func delete(_ account: String) { data.withLock { _ = $0.removeValue(forKey: account) } }
}
