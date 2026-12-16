import Foundation
import NIOCore
import NIOSSH

public struct HostTrustPrompt: Codable, Sendable {
    public let address: String
    public let title: String
    public let type: String
    public let fingerprint: String
}

public typealias HostTrustDecision = @Sendable (HostTrustPrompt) async -> Bool

// Created before connection and then confined to the SSH channel's event loop.
final class ClientAuthentication: NIOSSHClientUserAuthenticationDelegate, @unchecked Sendable {
    private let username: String
    private var key: ClientPrivateKey?
    private var password: String?
    private var rsaAttemptedSHA512 = false

    init(configuration: DeckConfiguration, host: HostProfile) async throws {
        guard let username = host.username, !username.isEmpty else { throw SSHFailure.hostInvalid }
        self.username = username

        if host.auth != "key" { password = try await configuration.credential(.password, for: host.id) }
        if host.auth != "password", let privateKey = try await configuration.credential(.privateKey, for: host.id) {
            let passphrase = try await configuration.credential(.passphrase, for: host.id)
            do {
                key = try await Task.detached(priority: .userInitiated) {
                    try ClientPrivateKey.parse(privateKey, passphrase: passphrase)
                }.value
            } catch {
                if password == nil { throw error }
            }
        }
        guard key != nil || password != nil else { throw SSHFailure.noCredential }
    }

    func nextAuthenticationType(
        availableMethods: NIOSSHAvailableUserAuthenticationMethods,
        nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
    ) {
        do {
            let offer: NIOSSHUserAuthenticationOffer.Offer
            if let key, availableMethods.contains(.publicKey) {
                switch key {
                case .nio(let value):
                    self.key = nil
                    offer = .privateKey(.init(privateKey: value))
                case .rsa(let value):
                    let algo: NIOSSHRSAPrivateKeyOffer.Algorithm = rsaAttemptedSHA512 ? .sha256 : .sha512
                    if rsaAttemptedSHA512 { self.key = nil }
                    rsaAttemptedSHA512 = true
                    offer = .rsaPrivateKey(try .init(key: value, algorithm: algo))
                }
            } else if let password, availableMethods.contains(.password) {
                self.password = nil
                offer = .password(.init(password: password))
            } else { throw SSHFailure.authenticationFailed }
            nextChallengePromise.succeed(.init(username: username, serviceName: "ssh-connection", offer: offer))
        } catch {
            nextChallengePromise.fail(error)
        }
    }
}

struct ServerAuthentication: NIOSSHClientServerAuthenticationDelegate {
    let configuration: DeckConfiguration
    let host: HostProfile
    let decide: HostTrustDecision

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        let fields = String(openSSHPublicKey: hostKey).split(separator: " ", maxSplits: 2)
        guard fields.count >= 2 else {
            validationCompletePromise.fail(SSHFailure.invalidData)
            return
        }
        let pin = HostKeyPin(type: String(fields[0]), key: String(fields[1]))
        Task { [configuration, host, decide] in
            do {
                if let expected = await configuration.pin(for: host.address) {
                    guard expected == pin else { throw ConfigError.pinChanged }
                } else {
                    let prompt = HostTrustPrompt(address: host.address, title: host.title, type: pin.type, fingerprint: pin.fingerprint)
                    guard await decide(prompt) else { throw SSHFailure.untrustedHost }
                    try await configuration.trust(pin, address: host.address)
                }
                validationCompletePromise.succeed(())
            } catch {
                validationCompletePromise.fail(error)
            }
        }
    }
}

final class SSHHandshake: ChannelInboundHandler {
    typealias InboundIn = ByteBuffer
    private var ready: EventLoopPromise<Void>?

    init(ready: EventLoopPromise<Void>) { self.ready = ready }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is UserAuthSuccessEvent { finish(.success(())) }
        context.fireUserInboundEventTriggered(event)
    }

    func channelInactive(context: ChannelHandlerContext) {
        finish(.failure(SSHFailure.connectionFailed))
        context.fireChannelInactive()
    }

    func errorCaught(context: ChannelHandlerContext, error: any Error) {
        finish(.failure(error))
        context.close(promise: nil)
    }

    private func finish(_ result: Result<Void, any Error>) {
        let promise = ready
        ready = nil
        promise?.completeWith(result)
    }
}
