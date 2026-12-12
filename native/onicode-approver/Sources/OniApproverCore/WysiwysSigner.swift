import CryptoKit
import Foundation

public struct VerifiedDescriptorSummary: Sendable, Codable, Equatable {
    public let requestId: String
    public let itemLabel: String
    public let hosts: [String]
    public let exposure: String
    public let lifetime: String
    public let maxRequests: UInt32
    /// Always rendered separately in UI as unverified server-supplied context; NEVER placed in LAContext.localizedReason.
    public let unverifiedAgentNote: String?

    public init(
        requestId: String,
        itemLabel: String,
        hosts: [String],
        exposure: String,
        lifetime: String,
        maxRequests: UInt32,
        unverifiedAgentNote: String? = nil
    ) {
        self.requestId = requestId
        self.itemLabel = itemLabel
        self.hosts = hosts
        self.exposure = exposure
        self.lifetime = lifetime
        self.maxRequests = maxRequests
        self.unverifiedAgentNote = unverifiedAgentNote
    }
}

public enum WysiwysFormatter {
    public static let maxLocalizedReasonChars = 150

    /// Formats the compact WYSIWYS string passed directly to `LAContext.localizedReason` (coreauthd).
    /// Strictly includes ONLY broker-signed facts (item label, pinned hosts, exposure, lifetime).
    /// Unverified server/agent reasons are intentionally excluded to prevent Touch ID prompt spoofing.
    public static func formatCoreAuthReason(from summary: VerifiedDescriptorSummary) -> String {
        let hostText = summary.hosts.isEmpty ? "no-external-hosts" : summary.hosts.joined(separator: ",")
        let raw = "Approve \(summary.itemLabel) [\(summary.exposure)] -> \(hostText) (\(summary.lifetime), max \(summary.maxRequests))"
        if raw.count <= maxLocalizedReasonChars {
            return raw
        }
        let prefixLen = maxLocalizedReasonChars - 1
        return String(raw.prefix(prefixLen)) + "…"
    }

    /// Computes domain-separated signing payload `tag || 0x00 || cborPayload`.
    public static func domainSeparatedPayload(tag: String, payload: Data) -> Data {
        var out = Data(tag.utf8)
        out.append(0x00)
        out.append(payload)
        return out
    }

    /// Verifies a broker's Ed25519 signature over a domain-separated descriptor payload.
    public static func verifyBrokerEd25519Signature(
        brokerPublicKeyRaw: Data,
        domainTag: String,
        cborPayload: Data,
        signature: Data
    ) -> Bool {
        guard let pubKey = try? Curve25519.Signing.PublicKey(rawRepresentation: brokerPublicKeyRaw) else {
            return false
        }
        let msg = domainSeparatedPayload(tag: domainTag, payload: cborPayload)
        return pubKey.isValidSignature(signature, for: msg)
    }
}
