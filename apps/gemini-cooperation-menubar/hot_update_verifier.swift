import CryptoKit
import Foundation

/// Shared Ed25519 hot-update manifest verifier extracted from main.swift.
/// Keys are base64-encoded raw 32-byte Ed25519 public keys (supports rotation).
/// Empty key list keeps legacy transition compatibility until a release bakes a key.
enum HotUpdateVerifier {
    static let bakedPublicKeysB64: [String] = []

    static func verifyManifestSignature(
        version: String,
        build: String,
        sha256: String,
        signatureB64: String,
        publicKeysB64: [String] = bakedPublicKeysB64
    ) -> Bool {
        let activeKeys = publicKeysB64
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !activeKeys.isEmpty else { return true }

        guard let sigData = Data(base64Encoded: signatureB64.trimmingCharacters(in: .whitespacesAndNewlines)),
              !sigData.isEmpty else {
            return false
        }

        let payload = Data("\(version)\n\(build)\n\(sha256)".utf8)
        for keyB64 in activeKeys {
            guard let keyData = Data(base64Encoded: keyB64),
                  let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: keyData) else {
                continue
            }
            if publicKey.isValidSignature(sigData, for: payload) {
                return true
            }
        }
        return false
    }
}
