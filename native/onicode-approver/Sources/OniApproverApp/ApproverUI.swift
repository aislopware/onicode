import AppKit
import Foundation
import OniApproverCore
import SwiftUI

@MainActor
final class ApprovalSheetController: NSObject, NSWindowDelegate {
    private var continuation: CheckedContinuation<ApproveDescriptorResult, Error>?
    private var window: NSWindow?

    func runModalApproval(
        engine: ApproverEngine,
        input: ApproveDescriptorInput,
        preview: ResolvedApprovalPreview,
        scopeItems: [CatalogItemSummary]
    ) async throws -> ApproveDescriptorResult {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)

        return try await withCheckedThrowingContinuation { cont in
            self.continuation = cont
            let view = WysiwysApprovalView(
                preview: preview,
                scopeItems: scopeItems,
                initialCipherId: preview.hasBoundItems
                    ? preview.boundItems.first?.itemId
                    : (input.selectedCipherId ?? scopeItems.first?.itemId),
                requestedFieldNames: input.selectedFieldNames,
                keyProtection: engine.signer.probeKeyProtection(),
                onDecision: { [weak self] verdict, selectedCipherId, acknowledgeChanged in
                    guard let self else { return }
                    Task { @MainActor in
                        do {
                            let resolvedInput = ApproveDescriptorInput(
                                brokerIdHex: preview.broker.brokerIdHex,
                                signedDescriptorB64: input.signedDescriptorB64,
                                verdict: verdict,
                                selectedCipherId: preview.hasBoundItems ? nil : selectedCipherId,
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
            win.delegate = self
            win.level = .floating
            win.center()
            self.window = win
            win.makeKeyAndOrderFront(nil)
            app.activate(ignoringOtherApps: true)
            app.run()
        }
    }

    func windowWillClose(_ notification: Notification) {
        finish(with: .failure(ApproverKeychainError.userCancelled))
    }

    private func finish(with result: Result<ApproveDescriptorResult, Error>) {
        guard let cont = continuation else { return }
        continuation = nil
        if let win = window {
            win.delegate = nil
            window = nil
            win.close()
        }
        NSApplication.shared.stop(nil)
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
    let preview: ResolvedApprovalPreview
    let scopeItems: [CatalogItemSummary]
    let requestedFieldNames: [String]?
    let keyProtection: KeyProtectionLevel
    let onDecision: (UInt8, String?, Bool) -> Void
    let onCancel: () -> Void

    @State private var selectedCipherId: String
    /// Item-scoped acknowledgment: bound strictly to the active cipher ID (or `"__bound__"` for descriptor-bound requests)
    /// so acknowledging changed item A can never carry over after switching to changed item B.
    @State private var acknowledgedTargetKey: String? = nil
    @State private var busy: Bool = false

    init(
        preview: ResolvedApprovalPreview,
        scopeItems: [CatalogItemSummary],
        initialCipherId: String?,
        requestedFieldNames: [String]? = nil,
        keyProtection: KeyProtectionLevel,
        onDecision: @escaping (UInt8, String?, Bool) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.preview = preview
        self.scopeItems = scopeItems
        self.requestedFieldNames = requestedFieldNames
        self.keyProtection = keyProtection
        self.onDecision = onDecision
        self.onCancel = onCancel
        _selectedCipherId = State(initialValue: initialCipherId ?? "")
    }

    private var verified: VerifyDescriptorResponse { preview.verified }

    private var selectedUnboundItem: CatalogItemSummary? {
        scopeItems.first(where: { $0.itemId == selectedCipherId })
    }

    private var currentAckTargetKey: String {
        preview.hasBoundItems ? "__bound__" : selectedCipherId
    }

    private var isCurrentTargetAcknowledged: Bool {
        acknowledgedTargetKey == currentAckTargetKey && !currentAckTargetKey.isEmpty
    }

    private var requiresChangeAck: Bool {
        preview.hasBoundItems ? preview.anyBoundItemChanged : (selectedUnboundItem?.changedSincePin == true)
    }

    private var effectiveDisplayedFields: [String] {
        if let explicit = requestedFieldNames, !explicit.isEmpty {
            return explicit
        }
        let fromDescriptor = verified.descriptor.items.flatMap { $0.fields.map(\.name) }.filter { !$0.isEmpty }
        if !fromDescriptor.isEmpty {
            return fromDescriptor
        }
        return selectedUnboundItem?.fields.map(\.name) ?? []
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
                let displayedItems = preview.hasBoundItems
                    ? verified.verifiedItems
                    : (selectedUnboundItem.map { [$0.name] } ?? verified.verifiedItems)
                if !displayedItems.isEmpty {
                    LabeledRow(label: "Verified Item", value: displayedItems.joined(separator: ", "))
                }
                if !effectiveDisplayedFields.isEmpty {
                    LabeledRow(label: "Fields", value: effectiveDisplayedFields.joined(separator: ", "))
                }
            }
            .padding(10)
            .background(Color(nsColor: .controlBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 8))

            if !preview.hasBoundItems && !scopeItems.isEmpty {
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
                    .onChange(of: selectedCipherId) { _, _ in
                        acknowledgedTargetKey = nil
                    }
                }
            }

            if requiresChangeAck {
                Toggle(
                    "Item changed since last pin — I have re-verified it in Bitwarden",
                    isOn: Binding(
                        get: { isCurrentTargetAcknowledged },
                        set: { acknowledgedTargetKey = $0 ? currentAckTargetKey : nil }
                    )
                )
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
                    onDecision(
                        1,
                        preview.hasBoundItems ? nil : (selectedCipherId.isEmpty ? nil : selectedCipherId),
                        isCurrentTargetAcknowledged
                    )
                }
                .keyboardShortcut(.defaultAction)
                .disabled(busy || (requiresChangeAck && !isCurrentTargetAcknowledged))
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

@MainActor
final class ApproverDashboardModel: ObservableObject {
    @Published var selectedTab: Int = 0
    @Published var pairUri: String = ""
    @Published var pendingPairPreview: ParsedPairUri?
}

struct ApproverDashboardView: View {
    let engine: ApproverEngine
    @ObservedObject var model: ApproverDashboardModel
    @State private var probe: ApproverProbeResult?
    @State private var items: [CatalogItemSummary] = []
    @State private var serverUrl: String = "https://vault.bitwarden.com"
    @State private var email: String = ""
    @State private var masterPassword: String = ""
    @State private var twoFactorProvider: UInt8 = 0
    @State private var availableTwoFactorProviders: [UInt8] = [0, 1, 2, 3, 6]
    @State private var twoFactorToken: String = ""
    @State private var statusMessage: String = ""
    @State private var errorMessage: String = ""
    @State private var busy: Bool = false
    @State private var pendingPairingHandoff: PairBrokerResult? = nil

    private func twoFactorProviderLabel(_ provider: UInt8) -> String {
        switch provider {
        case 0: return "Authenticator App (0)"
        case 1: return "Email (1)"
        case 2: return "Duo (2)"
        case 3: return "YubiKey OTP (3)"
        case 6: return "Duo Organization (6)"
        default: return "Provider \(provider)"
        }
    }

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

            TabView(selection: $model.selectedTab) {
                vaultSyncTab
                    .tabItem { Label("Bitwarden Sync", systemImage: "arrow.triangle.2.circlepath") }
                    .tag(0)
                scopeItemsTab
                    .tabItem { Label("Scoped Items (\(items.count))", systemImage: "key.fill") }
                    .tag(1)
                brokersTab
                    .tabItem { Label("Paired Brokers (\(probe?.pinnedBrokers.count ?? 0))", systemImage: "link") }
                    .tag(2)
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
        .frame(width: 540, height: 440)
        .onAppear { reload() }
    }

    private var vaultSyncTab: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField("Bitwarden Server URL (Cloud or Self-Hosted)", text: $serverUrl)
            TextField("Email", text: $email)
            SecureField("Master Password (kept strictly inside Rust memory)", text: $masterPassword)
            HStack(spacing: 8) {
                Picker("2FA Method", selection: $twoFactorProvider) {
                    ForEach(availableTwoFactorProviders, id: \.self) { provider in
                        Text(twoFactorProviderLabel(provider)).tag(provider)
                    }
                }
                .frame(width: 210)
                TextField("2FA Code (optional)", text: $twoFactorToken)
            }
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
                TextField("onicode://broker-pair?...", text: $model.pairUri)
                Button("Pair") {
                    pairNow()
                }
                .disabled(busy || model.pairUri.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let handoff = pendingPairingHandoff {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Pending Broker Confirmation · SAS: \(handoff.pairingSas)")
                        .font(.caption.monospaced().weight(.semibold))
                    Text("Broker \(handoff.brokerIdHex.prefix(8)) is pinned locally. Copy the signed registration and submit it to Onicode Server, then confirm SAS \(handoff.pairingSas).")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    HStack {
                        Button("Copy Signed Registration") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(handoff.signedRegistrationB64, forType: .string)
                            statusMessage = "Copied signed registration for broker \(handoff.brokerIdHex.prefix(8)) (SAS: \(handoff.pairingSas))."
                        }
                        Button("Dismiss") {
                            pendingPairingHandoff = nil
                        }
                    }
                }
                .padding(8)
                .background(Color(nsColor: .controlBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 6))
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
        let twoFactor = token.isEmpty ? nil : TwoFactorAuthPayload(provider: twoFactorProvider, token: token)
        Task {
            do {
                let res = try await engine.syncVault(
                    SyncVaultInput(
                        serverUrl: serverUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                        auth: .password(
                            email: email.trimmingCharacters(in: .whitespacesAndNewlines),
                            masterPassword: pw,
                            twoFactor: twoFactor
                        )
                    )
                )
                await MainActor.run {
                    busy = false
                    items = res.catalogItems
                    statusMessage = "Synced \(res.catalogItems.count) scoped item(s) across \(res.organizations.count) org(s)."
                    reload()
                }
            } catch let vaultErr as VaultCoreError {
                await MainActor.run {
                    busy = false
                    if let providers = vaultErr.twoFactorProviders, !providers.isEmpty {
                        availableTwoFactorProviders = providers
                        if !providers.contains(twoFactorProvider), let first = providers.first {
                            twoFactorProvider = first
                        }
                    }
                    errorMessage = vaultErr.localizedDescription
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
        let uri = model.pairUri.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                let res = try await engine.pair(uri: uri)
                await MainActor.run {
                    busy = false
                    model.pairUri = ""
                    pendingPairingHandoff = res
                    statusMessage = "Broker \(res.brokerIdHex.prefix(8)) pinned locally — copy signed registration & confirm SAS \(res.pairingSas) in Onicode to finish enrollment."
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
    private let model = ApproverDashboardModel()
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
        for url in urls {
            guard url.scheme == "onicode-approver" else { continue }
            if url.host == "pair",
               let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let uriParam = components.queryItems?.first(where: { $0.name == "uri" })?.value,
               !uriParam.isEmpty
            {
                model.pairUri = uriParam
                model.selectedTab = 2
            }
        }
        openDashboard()
    }

    @objc func openDashboard() {
        if dashboardWindow == nil {
            let hosting = NSHostingController(rootView: ApproverDashboardView(engine: engine, model: model))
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
