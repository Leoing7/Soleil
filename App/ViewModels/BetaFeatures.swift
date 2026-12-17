import Foundation

/// Features that are not ready for everyone yet. They stay out of the interface unless turned on
/// from Terminal:
///
///     defaults write io.github.leoing7.soleil betaRemotePrograms -bool YES
///
/// Saved programs are kept while a feature is off; they come back when it is turned on again.
enum BetaFeatures {
    static let remoteProgramsKey = "betaRemotePrograms"

    /// Programs as windows of their own: Windows programs (RemoteApp) and Mac programs.
    static var remotePrograms: Bool { UserDefaults.standard.bool(forKey: remoteProgramsKey) }
}
