import AppKit
import Foundation
import OniApproverCore
import SwiftUI

@MainActor
final class ApprovalSheetController {
    private var continuation: CheckedContinuation<ApproveDescriptorResult, Error>?
    private var window: NSWindow?

    func runModalApproval(
        engine: ApproverEngine,
        input: ApproveDescriptorInput,
        verified: VerifyDescriptorResponse,
        scopeItems: [CatalogItemSummary]
    ) async throws -> ApproveDescriptorResult {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)

        return try await withCheckedThrowingContinuation { cont in
            self.continuation = cont
            let view = WysiwysApprovalView(
                verified: verified,
                scopeItems: scopeItems,
                initialCipherId: input.selectedCipherId ?? scopeItems.first?.itemId,
                keyProtection: engine.signer.probeKeyProtection(),
                onDecision: { [weak self] verdict, selectedCipherId, acknowledgeChanged in
                    guard let self else { return }
                    Task { @MainActor in
                        do {
                            let resolvedInput = ApproveDescriptorInput(
                                brokerIdHex: input.brokerIdHex,
                                signedDescriptorB64: input.signedDescriptorB64,
                                verdict: verdict,
                                selectedCipherId: selectedCipherId,
                                selectedFieldNames: input.selectedFieldNames,
                                acknowledgeChanged: acknowledgeChanged,
                                allowDevTag: input.allowDevTag
                            )
                            let result = try await engine.approveDescriptor(resolvedInput, requireBiometric: true)
                            self.finish(with: .success(result))
                        } catch {
                            self.finish(with: .failure(error))
                        }
                    }
                },
                onCancel: { [weak self] in
                    self?.finish(with: .failure(ApproverKeychainError.userCancelled))
                }
            )
            let hosting = NSHostingController(rootView: view)
            let win = NSWindow(contentViewController: hosting)
            win.title = "Onicode Approver"
            win.styleMask = [.titled, .closable]
            win.isReleasedWhenClosed = false
            win.level = .floating
            win.center()
            self.window = win
            win.makeKeyAndOrderFront(nil)
            app.activate(ignoringOtherApps: true)
            app.run()
        }
    }

    private func finish(with result: Result<ApproveDescriptorResult, Error>) {
        guard let cont = continuation else { return }
        continuation = nil
        window?.close()
        window = nil
        NSApplication.shared.stop(nil)
        // Post a synthetic event so NSApplication.run() exits promptly.
        let event = NSEvent.otherEvent(
            with: .applicationDefined,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            subtype: 0,
            data1: 0,
            data2: 0
        )
        if let event {
            NSApplication.shared.postEvent(event, atStart: true)
        }
        cont.resume(with: result)
    }
}

struct WysiwysApprovalView: View {
    let verified: VerifyDescriptorResponse
    let scopeItems: [CatalogItemSummary]
    let keyProtection: KeyProtectionLevel
    let onDecision: (UInt8, String?, Bool) -> Void
    let onCancel: () -> Void

    @State private var selectedCipherId: String
    @State private var acknowledgeChanged: Bool = false
    @State private var busy: Bool = false

    init(
        verified: VerifyDescriptorResponse,
        scopeItems: [CatalogItemSummary],
        initialCipherId: String?,
        keyProtection: KeyProtectionLevel,
        onDecision: @escaping (UInt8, String?, Bool) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.verified = verified
        self.scopeItems = scopeItems
        self.keyProtection = keyProtection
        self.onDecision = onDecision
        self.onCancel = onCancel
        _selectedCipherId = State(initialValue: initialCipherId ?? "")
    }

    private var selectedItem: CatalogItemSummary? {
        scopeItems.first(where: { $0.itemId == selectedCipherId })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center) {
                Image(systemName: "lock.shield.fill")
                    .font(.title2)
                    .foregroundStyle(.primary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Approve Zero-Exposure Secret Lease")
                        .font(.headline)
                    Text("Verified by pinned Onicode Broker (\(verified.brokerMode))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                ProtectionBadge(level: keyProtection)
            }

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                LabeledRow(label: "Exposure", value: verified.exposureLabel)
                LabeledRow(label: "Lifetime", value: verified.lifetimeLabel)
                LabeledRow(
                    label: "Allowed Hosts",
                    value: verified.verifiedHosts.isEmpty ? "None" : verified.verifiedHosts.joined(separator: ", ")
                )
                if !verified.verifiedItems.isEmpty {
                    LabeledRow(label: "Verified Item", value: verified.verifiedItems.joined(separator: ", "))
                }
            }
            .padding(10)
            .background(Color(nsColor: .controlBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 8))

            if !scopeItems.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Bitwarden Scope Item")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    Picker("Bitwarden Item", selection: $selectedCipherId) {
                        ForEach(scopeItems, id: \.itemId) { item in
                            Text("\(item.name) [\(item.tier)]").tag(item.itemId)
                        }
                    }
                    .labelsHidden()
                }
            }

            if selectedItem?.changedSincePin == true {
                Toggle("Item changed since last pin — I have re-verified it in Bitwarden", isOn: $acknowledgeChanged)
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            if let note = verified.unverifiedAgentNote, !note.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Unverified Agent Note (not signed by broker)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .textBackgroundColor).opacity(0.6))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            HStack {
                Button("Decline", role: .cancel) {
                    busy = true
                    onCancel()
                }
                .disabled(busy)
                Spacer()
                Button("Approve with Touch ID") {
                    busy = true
                    onDecision(1, selectedCipherId.isEmpty ? nil : selectedCipherId, acknowledgeChanged)
                }
                .keyboardShortcut(.defaultAction)
                .disabled(busy || (selectedItem?.changedSincePin == true && !acknowledgeChanged))
            }
        }
        .padding(18)
        .frame(width: 440)
    }
}

struct ProtectionBadge: View {
    let level: KeyProtectionLevel

    var body: some View {
        let (title, color): (String, Color) = switch level {
        case .secureEnclave: ("Secure Enclave", .green)
        case .secureEnclaveLoginKeychain: ("Secure Enclave (Login KC)", .green)
        case .dataProtectionSoftware: ("Software Keychain", .orange)
        case .legacyKeychainDev: ("Dev Keychain", .red)
        }
        Text(title)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.15))
            .foregroundStyle(color)
            .clipShape(Capsule())
    }
}

struct LabeledRow: View {
    let label: String
    let value: String

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .frame(width: 92, alignment: .leading)
            Text(value)
                .font(.caption.monospaced())
                .textSelection(.enabled)
            Spacer(minLength: 0)
        }
    }
}

struct ApproverDashboardView: View {
    let engine: ApproverEngine
    @State private var probe: ApproverProbeResult?
    @State private var items: [CatalogItemSummary] = []
    @State private var serverUrl: String = "https://vault.bitwarden.com"
    @State private var email: String = ""
    @State private var masterPassword: String = ""
    @State private var twoFactorToken: String = ""
    @State private var pairUri: String = ""
    @State private var statusMessage: String = ""
    @State private var errorMessage: String = ""
    @State private var busy: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Image(systemName: "lock.shield")
                    .font(.title2)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Onicode Approver")
                        .font(.headline)
                    Text("Zero-Exposure Bitwarden Vault & Touch ID Signer")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if let probe {
                    ProtectionBadge(level: probe.keyProtection)
                }
            }

            TabView {
                vaultSyncTab
                    .tabItem { Label("Bitwarden Sync", systemImage: "arrow.triangle.2.circlepath") }
                scopeItemsTab
                    .tabItem { Label("Scoped Items (\(items.count))", systemImage: "key.fill") }
                brokersTab
                    .tabItem { Label("Paired Brokers (\(probe?.pinnedBrokers.count ?? 0))", systemImage: "link") }
            }

            if !statusMessage.isEmpty {
                Text(statusMessage)
                    .font(.caption)
                    .foregroundStyle(.green)
            }
            if !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .padding(16)
        .frame(width: 520, height: 420)
        .onAppear { reload() }
    }

    private var vaultSyncTab: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField("Bitwarden Server URL (Cloud or Self-Hosted)", text: $serverUrl)
            TextField("Email", text: $email)
            SecureField("Master Password (kept strictly inside Rust memory)", text: $masterPassword)
            TextField("2FA Code (optional)", text: $twoFactorToken)
            HStack {
                Button("Sync Read-Only Vault") {
                    syncNow()
                }
                .disabled(busy || serverUrl.isEmpty || email.isEmpty || masterPassword.isEmpty)
                Spacer()
                if let synced = probe?.lastSyncedAt {
                    Text("Last sync: \(Date(timeIntervalSince1970: TimeInterval(synced)).formatted())")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
        }
        .padding(12)
    }

    private var scopeItemsTab: some View {
        List(items, id: \.itemId) { item in
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(item.name).font(.body.weight(.medium))
                    Spacer()
                    Text(item.tier.uppercased())
                        .font(.caption2.monospaced())
                        .foregroundStyle(item.tier == "tier_b" ? .blue : .secondary)
                }
                if !item.hosts.isEmpty {
                    Text(item.hosts.joined(separator: ", "))
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var brokersTab: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                TextField("onicode://broker-pair?...", text: $pairUri)
                Button("Pair") {
                    pairNow()
                }
                .disabled(busy || pairUri.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            List(probe?.pinnedBrokers ?? [], id: \.brokerIdHex) { broker in
                VStack(alignment: .leading, spacing: 2) {
                    Text("Broker \(broker.brokerIdHex)")
                        .font(.caption.monospaced().weight(.medium))
                    Text("Mode: \(broker.mode) · Ed25519: \(broker.brokerEd25519PkB64.prefix(16))…")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(12)
    }

    private func reload() {
        do {
            let p = try engine.probe(includePublicKeys: true)
            probe = p
            if let savedUrl = p.serverUrl, !savedUrl.isEmpty {
                serverUrl = savedUrl
            }
            items = (try? engine.listScopeItems()) ?? []
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func syncNow() {
        busy = true
        statusMessage = ""
        errorMessage = ""
        let pw = masterPassword
        masterPassword = ""
        let token = twoFactorToken.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                let res = try await engine.syncVault(
                    SyncVaultInput(
                        serverUrl: serverUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                        auth: .password(
                            email: email.trimmingCharacters(in: .whitespacesAndNewlines),
                            masterPassword: pw,
                            twoFactorProvider: token.isEmpty ? nil : 0,
                            twoFactorToken: token.isEmpty ? nil : token
                        )
                    )
                )
                await MainActor.run {
                    busy = false
                    items = res.catalogItems
                    statusMessage = "Synced \(res.catalogItems.count) scoped item(s) across \(res.organizations.count) org(s)."
                    reload()
                }
            } catch {
                await MainActor.run {
                    busy = false
                    errorMessage = error.localizedDescription
                }
            }
        }
    }

    private func pairNow() {
        busy = true
        statusMessage = ""
        errorMessage = ""
        let uri = pairUri.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                let res = try await engine.pair(uri: uri)
                await MainActor.run {
                    busy = false
                    pairUri = ""
                    statusMessage = "Paired broker \(res.brokerIdHex.prefix(8)) · Verification SAS: \(res.pairingSas)"
                    reload()
                }
            } catch {
                await MainActor.run {
                    busy = false
                    errorMessage = error.localizedDescription
                }
            }
        }
    }
}

@MainActor
final class ApproverMenuBarDelegate: NSObject, NSApplicationDelegate {
    private let engine: ApproverEngine
    private var statusItem: NSStatusItem?
    private var dashboardWindow: NSWindow?

    init(engine: ApproverEngine) {
        self.engine = engine
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            button.image = NSImage(systemSymbolName: "lock.shield", accessibilityDescription: "Onicode Approver")
        }
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "Open Scope Manager…", action: #selector(openDashboard), keyEquivalent: "o"))
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Onicode Approver", action: #selector(quitApp), keyEquivalent: "q"))
        for menuItem in menu.items {
            menuItem.target = self
        }
        item.menu = menu
        statusItem = item
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        openDashboard()
    }

    @objc func openDashboard() {
        if dashboardWindow == nil {
            let hosting = NSHostingController(rootView: ApproverDashboardView(engine: engine))
            let win = NSWindow(contentViewController: hosting)
            win.title = "Onicode Approver"
            win.styleMask = [.titled, .closable, .miniaturizable]
            win.isReleasedWhenClosed = false
            win.center()
            dashboardWindow = win
        }
        dashboardWindow?.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    @objc func quitApp() {
        NSApplication.shared.terminate(nil)
    }
}

@MainActor
func runMenuBarApp(engine: ApproverEngine, openWindowImmediately: Bool) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = ApproverMenuBarDelegate(engine: engine)
    app.delegate = delegate
    if openWindowImmediately {
        DispatchQueue.main.async {
            delegate.openDashboard()
        }
    }
    withExtendedLifetime(delegate) {
        app.run()
    }
}
