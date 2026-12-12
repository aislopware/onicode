import Foundation
import OniApproverCore

@main
struct OnicodeApproverCli {
    static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        let command = args.first ?? "probe"
        let strict = args.contains("--strict")
        let keychain = BiometricKeychain(strictBiometryOnly: strict)

        switch command {
        case "probe":
            let availability = keychain.probeAvailability()
            let payload: [String: String] = [
                "availability": availability.rawValue,
                "strict": strict ? "true" : "false",
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let text = String(data: data, encoding: .utf8) {
                print(text)
            }
        case "version":
            print("onicode-approver 0.1.0 (pure-swift)")
        default:
            fputs("Usage: onicode-approver [probe|version] [--strict]\n", stderr)
            exit(2)
        }
    }
}
