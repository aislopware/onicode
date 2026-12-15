import Foundation
import OniApproverCore

private struct CliSuccess<T: Encodable>: Encodable {
    let ok = true
    let data: T
}

private struct CliError: Encodable {
    let ok = false
    let code: String
    let error: String
    let two_factor_providers: [UInt8]?
}

private func printJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
        print(text)
    }
}

private func failAndExit(_ error: Error, exitCode: Int32 = 1) -> Never {
    if let vaultErr = error as? VaultCoreError {
        printJSON(
            CliError(
                code: vaultErr.code ?? "vault_core_error",
                error: vaultErr.message,
                two_factor_providers: vaultErr.twoFactorProviders
            )
        )
    } else if let keychainErr = error as? ApproverKeychainError {
        let code: String
        switch keychainErr {
        case .userCancelled: code = "user_cancelled"
        case .biometryUnavailable: code = "biometry_unavailable"
        default: code = "keychain_error"
        }
        printJSON(CliError(code: code, error: keychainErr.localizedDescription, two_factor_providers: nil))
    } else if let stateErr = error as? ApproverStateStoreError {
        let code: String
        switch stateErr {
        case .tamperedState: code = "state_tampered"
        case .insecureStateDirectory: code = "insecure_state_dir"
        case .keyProtectionChanged: code = "key_protection_changed"
        default: code = "state_error"
        }
        printJSON(CliError(code: code, error: stateErr.localizedDescription, two_factor_providers: nil))
    } else if let engineErr = error as? ApproverEngineError {
        let code: String
        switch engineErr {
        case .brokerNotPinned: code = "broker_not_pinned"
        case .brokerIdMismatch: code = "broker_id_mismatch"
        case .boundCipherMismatch: code = "bound_cipher_mismatch"
        case .boundFieldMismatch: code = "bound_field_mismatch"
        case .boundItemNotInScope: code = "bound_item_not_in_scope"
        case .missingVaultScope: code = "missing_vault_scope"
        case .missingPairingChallenge: code = "missing_pairing_challenge"
        case .invalidVerdict: code = "invalid_verdict"
        case .invalidAdminAction: code = "invalid_admin_action"
        case .invalidBase64: code = "invalid_base64"
        }
        printJSON(CliError(code: code, error: engineErr.localizedDescription, two_factor_providers: nil))
    } else {
        printJSON(CliError(code: "approver_error", error: error.localizedDescription, two_factor_providers: nil))
    }
    exit(exitCode)
}

private func readStdinJSON<T: Decodable>(_ type: T.Type) throws -> T {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty else {
        throw ApproverEngineError.invalidAdminAction("expected JSON request payload on stdin")
    }
    return try JSONDecoder().decode(T.self, from: data)
}

private func flagValue(_ flag: String, in args: [String]) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

@main
struct OnicodeApproverCli {
    static func main() async {
        let rawArgs = Array(CommandLine.arguments.dropFirst())
        // LaunchServices passes `-psn_...` when launched as a macOS `.app` bundle.
        let args = rawArgs.filter { !$0.hasPrefix("-psn_") }
        let strict = args.contains("--strict")
        let useUi = args.contains("--ui")

        let stateDirOverride = flagValue("--state-dir", in: args)
        #if !DEBUG
        if stateDirOverride != nil {
            printJSON(
                CliError(
                    code: "forbidden_flag",
                    error: "--state-dir override is disabled in release builds",
                    two_factor_providers: nil
                )
            )
            exit(2)
        }
        let keychainService = BiometricKeychain.serviceName
        #else
        let keychainService = stateDirOverride != nil
            ? BiometricKeychain.debugServiceName
            : BiometricKeychain.serviceName
        #endif

        let keychain = BiometricKeychain(strictBiometryOnly: strict, service: keychainService)
        let store: ApproverStateStore
        if let stateDirOverride {
            store = ApproverStateStore(
                stateDir: URL(fileURLWithPath: stateDirOverride, isDirectory: true),
                stateMacKeyProvider: { try keychain.loadOrCreateStateMacKey() }
            )
        } else {
            store = ApproverStateStore(
                stateMacKeyProvider: { try keychain.loadOrCreateStateMacKey() }
            )
        }
        let engine = ApproverEngine(signer: keychain, bridge: .shared, store: store, strict: strict)

        let isAppBundle = Bundle.main.bundlePath.hasSuffix(".app")
        let command = args.first ?? (isAppBundle ? "ui" : "probe")

        switch command {
        case "probe":
            do {
                let includeKeys = !args.contains("--no-keys")
                let result = try engine.probe(includePublicKeys: includeKeys)
                printJSON(result)
            } catch {
                failAndExit(error)
            }

        case "version":
            print("onicode-approver \(ApproverEngine.approverVersion) (pure-swift, oni-vault-core abi=\(OniVaultCoreBridge.shared.abiVersion()))")

        case "ui":
            await MainActor.run {
                runMenuBarApp(engine: engine, openWindowImmediately: !args.contains("--background"))
            }

        case "pair":
            do {
                struct PairStdin: Decodable {
                    let uri: String
                    let device_label: String?
                }
                let uri: String
                let label: String?
                if let cliUri = flagValue("--uri", in: args) {
                    uri = cliUri
                    label = flagValue("--label", in: args)
                } else {
                    let req = try readStdinJSON(PairStdin.self)
                    uri = req.uri
                    label = req.device_label
                }
                let res = try await engine.pair(uri: uri, deviceLabel: label, requireBiometric: true)
                printJSON(CliSuccess(data: res))
            } catch {
                failAndExit(error)
            }

        case "unpin-broker":
            do {
                let normalized = flagValue("--broker-id", in: args)?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased() ?? ""
                guard !normalized.isEmpty else {
                    throw ApproverEngineError.invalidAdminAction("missing --broker-id <hex>")
                }
                try await engine.unpinBroker(brokerIdHex: normalized, requireBiometric: true)
                printJSON(CliSuccess(data: ["unpinned": normalized]))
            } catch {
                failAndExit(error)
            }

        case "verify":
            do {
                struct VerifyStdin: Decodable {
                    let broker_id_hex: String?
                    let signed_descriptor_b64: String
                    let allow_dev_tag: Bool?
                }
                let req = try readStdinJSON(VerifyStdin.self)
                let (_, verified) = try engine.verifyDescriptor(
                    brokerIdHex: req.broker_id_hex,
                    signedDescriptorB64: req.signed_descriptor_b64,
                    allowDevTag: req.allow_dev_tag ?? false
                )
                printJSON(CliSuccess(data: verified))
            } catch {
                failAndExit(error)
            }

        case "sync-vault":
            do {
                let req = try readStdinJSON(SyncVaultInput.self)
                let res = try await engine.syncVault(req, requireBiometricForPublish: true)
                printJSON(CliSuccess(data: res))
            } catch {
                failAndExit(error)
            }

        case "list-scope":
            do {
                let items = try engine.listScopeItems()
                printJSON(CliSuccess(data: items))
            } catch {
                failAndExit(error)
            }

        case "set-pins":
            do {
                struct SetPinsStdin: Decodable {
                    let collection_pins: [String: CollectionScopePin]?
                    let item_pins: [String: ItemScopePin]?
                }
                let req = try readStdinJSON(SetPinsStdin.self)
                let updated = try await engine.setScopePins(
                    collectionPins: req.collection_pins,
                    itemPins: req.item_pins,
                    requireBiometric: true
                )
                printJSON(CliSuccess(data: [
                    "collection_pin_count": updated.collectionPins.count,
                    "item_pin_count": updated.itemPins.count,
                ]))
            } catch {
                failAndExit(error)
            }

        case "approve":
            do {
                let req = try readStdinJSON(ApproveDescriptorInput.self)
                if useUi {
                    let preview = try engine.previewDescriptor(
                        brokerIdHex: req.brokerIdHex,
                        signedDescriptorB64: req.signedDescriptorB64,
                        selectedCipherId: req.selectedCipherId,
                        allowDevTag: req.allowDevTag ?? false
                    )
                    let items = (try? engine.listScopeItems()) ?? []
                    let res = try await MainActor.run {
                        ApprovalSheetController()
                    }.runModalApproval(
                        engine: engine,
                        input: req,
                        preview: preview,
                        scopeItems: items
                    )
                    printJSON(CliSuccess(data: res))
                } else {
                    let res = try await engine.approveDescriptor(req, requireBiometric: true)
                    printJSON(CliSuccess(data: res))
                }
            } catch {
                failAndExit(error)
            }

        case "sign-admin":
            do {
                let req = try readStdinJSON(SignAdminActionInput.self)
                let res = try await engine.signAdminAction(req, requireBiometric: true)
                printJSON(CliSuccess(data: res))
            } catch {
                failAndExit(error)
            }

        case "create-overnight-pass":
            do {
                struct OvernightStdin: Decodable {
                    let broker_id_hex: String?
                    let max_secs: UInt64
                }
                let req = try readStdinJSON(OvernightStdin.self)
                let res = try await engine.createOvernightPass(
                    brokerIdHex: req.broker_id_hex,
                    maxSecs: req.max_secs,
                    requireBiometric: true
                )
                printJSON(CliSuccess(data: res))
            } catch {
                failAndExit(error)
            }

        default:
            fputs(
                """
                Usage: onicode-approver <command> [options]
                  probe [--strict] [--no-keys]
                  version
                  ui [--background]
                  pair [--uri <onicode://broker-pair?...>] [--label <name>]
                  unpin-broker --broker-id <hex>
                  verify            (JSON on stdin)
                  sync-vault        (JSON on stdin)
                  list-scope
                  set-pins          (JSON on stdin)
                  approve [--ui]    (JSON on stdin)
                  sign-admin        (JSON on stdin)
                  create-overnight-pass (JSON on stdin)
                """,
                stderr
            )
            exit(2)
        }
    }
}
