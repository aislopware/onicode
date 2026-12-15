package expo.modules.onibiometricvault

import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executor

internal data class BiometricPromptCopy(
  val title: String,
  val subtitle: String,
  val description: String
)

internal interface AndroidVaultSigner {
  fun probeBiometry(): BiometryCapability

  fun probeKeyProtection(): AndroidKeyProtectionLevel?

  fun publicKeys(): ApproverPublicKeys

  fun resetSigningIdentity()

  fun runWithBiometricPresence(
    prompt: BiometricPromptCopy,
    onApproved: () -> Unit,
    onError: (String, String) -> Unit
  )

  fun signWithBiometricSigKey(
    prompt: BiometricPromptCopy,
    prepareMessage: () -> ByteArray,
    onSigned: (SignedHardwareResult) -> Unit,
    onError: (String, String) -> Unit
  )

  fun signPresenceFreeRevocation(message: ByteArray): SignedHardwareResult

  fun loadOrCreateMaintKey(): ByteArray

  fun loadOrCreateScopeKey(): ByteArray

  fun loadOrCreateStateMacKey(): ByteArray

  fun loadCounterFloor(): Long

  fun advanceCounterFloor(counter: Long)

  fun loadStateRevisionFloor(): Long

  fun advanceStateRevisionFloor(revision: Long)
}

internal data class AndroidResolvedApprovalPreview(
  val broker: PinnedBroker,
  val verified: VerifyDescriptorResponse,
  val hasBoundItems: Boolean,
  val boundItems: List<CatalogItemSummary>,
  val anyBoundItemChanged: Boolean
) {
  fun toJsMap(): Map<String, Any?> =
    mapOf(
      "broker" to broker.toJsMap(),
      "verified" to verified.toJsMap(),
      "hasBoundItems" to hasBoundItems,
      "boundItems" to boundItems.map { it.toJsMap() },
      "anyBoundItemChanged" to anyBoundItemChanged
    )
}

internal data class AndroidSyncVaultRequest(
  val serverUrl: String,
  val authJson: JSONObject,
  val deviceName: String?,
  val collectionPins: Map<String, String>?,
  val itemPins: Map<String, JSONObject>?,
  val extraCaPem: String?,
  val publishToBrokerIdHex: String?,
  val allowLoopbackHttp: Boolean = false
)

internal data class AndroidApproveDescriptorRequest(
  val brokerIdHex: String?,
  val signedDescriptorB64: String,
  val verdict: Int,
  val selectedCipherId: String?,
  val selectedFieldNames: List<String>?,
  val acknowledgeChanged: Boolean,
  val allowDevTag: Boolean = false
)

internal data class AndroidAdminActionRequest(
  val brokerIdHex: String?,
  val action: String,
  val targetId: String?,
  val useRevokeKey: Boolean
)

/**
 * Coordinates Keystore-HMAC-authenticated broker pinning, JNI `liboni_vault_core.so` Bitwarden
 * decryption + HPKE sealing, persistent monotonic counters, and StrongBox/TEE BiometricPrompt
 * WYSIWYS signing. Plaintext Bitwarden keys and secret values never cross into JS.
 */
internal class OniBiometricVaultEngine(
  val signer: AndroidVaultSigner,
  val client: OniVaultCoreClient = OniVaultCoreClient(),
  val store: OniVaultStateStore,
  syncExecutor: Executor = Executor { it.run() }
) {
  companion object {
    const val APPROVER_VERSION = "0.2.0"
    const val MAX_SUBTITLE_CHARS = 150

    fun create(
      stateDir: File,
      signer: AndroidVaultSigner,
      syncExecutor: Executor = Executor { it.run() }
    ): OniBiometricVaultEngine {
      val store =
        OniVaultStateStore(
          stateDir = stateDir,
          hooks =
            AndroidVaultIntegrityHooks(
              stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
              counterFloorProvider = { signer.loadCounterFloor() },
              counterFloorUpdater = { signer.advanceCounterFloor(it) },
              stateRevFloorProvider = { signer.loadStateRevisionFloor() },
              stateRevFloorUpdater = { signer.advanceStateRevisionFloor(it) }
            )
        )
      return OniBiometricVaultEngine(
        signer = signer,
        client = OniVaultCoreClient(),
        store = store,
        syncExecutor = syncExecutor
      )
    }
  }

  private val syncCoordinator = OniVaultSyncCoordinator(signer, client, store, syncExecutor)
  private val adminCoordinator = OniVaultAdminCoordinator(signer, client, store)
  private val pairingCoordinator = OniVaultPairingCoordinator(signer, client, store)

  private fun nowUnixSecs(): Long = (System.currentTimeMillis() / 1000L).coerceAtLeast(0L)

  fun verifyBrokerEd25519(
    brokerPkB64Url: String,
    domainTag: String,
    payloadB64Url: String,
    sigB64Url: String
  ): Boolean =
    runCatching {
      client.verifyEd25519(
        brokerEd25519PkB64 = brokerPkB64Url,
        domainTag = domainTag,
        payloadB64 = payloadB64Url,
        sigB64 = sigB64Url
      )
    }.getOrDefault(false)

  fun probe(includePublicKeys: Boolean = true): Map<String, Any?> {
    val bio = signer.probeBiometry()
    val protection = runCatching { signer.probeKeyProtection() }.getOrNull()
    val state = store.loadState()
    val sealedScope = store.loadSealedScopeB64()
    val scopeCount = countScopeItemsSafe(sealedScope)
    val pub = if (includePublicKeys) runCatching { signer.publicKeys() }.getOrNull() else null
    val resolvedProtection = pub?.keyProtection ?: protection
    val sortedBrokers = state.pinnedBrokers.values.sortedByDescending { it.pairedAt }
    return mapOf(
      "version" to APPROVER_VERSION,
      "abiVersion" to OniVaultCoreClient.ABI_VERSION,
      "vaultCoreLinked" to true,
      "available" to bio.available,
      "biometryType" to bio.biometryType,
      "secureEnclave" to bio.secureEnclave,
      "keyProtection" to resolvedProtection?.wireValue,
      "approverKeyIdB64" to pub?.let { OniVaultCrypto.base64UrlEncode(it.approverKeyId) },
      "sigPkSec1B64" to pub?.let { OniVaultCrypto.base64UrlEncode(it.sigPublicKeySec1) },
      "revokePkSec1B64" to pub?.let { OniVaultCrypto.base64UrlEncode(it.revokePublicKeySec1) },
      "pinnedBrokers" to sortedBrokers.map { it.toJsMap() },
      "hasSyncedScope" to !sealedScope.isNullOrEmpty(),
      "scopeItemCount" to scopeCount,
      "serverUrl" to state.serverUrl,
      "lastSyncedAt" to state.lastSyncedAt
    )
  }

  private fun countScopeItemsSafe(sealedScope: String?): Int {
    if (sealedScope.isNullOrEmpty()) return 0
    return runCatching {
      val kScope = signer.loadOrCreateScopeKey()
      client.listScopeItems(OniVaultCrypto.base64UrlEncode(kScope), sealedScope).size
    }.getOrDefault(0)
  }

  fun listScopeItems(): List<CatalogItemSummary> {
    val sealedScope = store.loadSealedScopeB64()
    if (sealedScope.isNullOrEmpty()) return emptyList()
    val kScope = signer.loadOrCreateScopeKey()
    return client.listScopeItems(OniVaultCrypto.base64UrlEncode(kScope), sealedScope)
  }

  fun pairBroker(
    uri: String,
    deviceLabel: String?,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) = pairingCoordinator.pairBroker(uri, deviceLabel, onSuccess, onError)

  fun unpinBroker(
    brokerIdHex: String,
    onSuccess: (Boolean) -> Unit,
    onError: (String, String) -> Unit
  ) = pairingCoordinator.unpinBroker(brokerIdHex, onSuccess, onError)

  fun resetApproverIdentity(
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) = pairingCoordinator.resetApproverIdentity(
    { includeKeys -> probe(includePublicKeys = includeKeys) },
    onSuccess,
    onError
  )

  fun setScopePins(
    collectionPins: Map<String, String>?,
    itemPins: Map<String, JSONObject>?,
    onSuccess: (Map<String, Any>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val colCount = collectionPins?.size ?: 0
    val itemCount = itemPins?.size ?: 0
    signer.runWithBiometricPresence(
      prompt =
        BiometricPromptCopy(
          title = "Update Bitwarden Scope",
          subtitle = "Confirm scope pin changes",
          description = "Update Bitwarden scope pins ($colCount collections, $itemCount items)"
        ),
      onApproved = {
        val updated =
          store.mutateState { state ->
            val next =
              state.copy(
                collectionPins = collectionPins ?: state.collectionPins,
                itemPins = itemPins ?: state.itemPins,
                pinsRevision = state.pinsRevision + 1L
              )
            next to next
          }
        onSuccess(
          mapOf(
            "pinsRevision" to updated.pinsRevision,
            "collectionCount" to updated.collectionPins.size,
            "itemCount" to updated.itemPins.size
          )
        )
      },
      onError = onError
    )
  }

  fun syncVault(
    req: AndroidSyncVaultRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    syncCoordinator.syncVault(req, onSuccess, onError)
  }

  fun previewDescriptor(
    brokerIdHex: String?,
    signedDescriptorB64: String,
    selectedCipherId: String?,
    allowDevTag: Boolean = false
  ): AndroidResolvedApprovalPreview {
    val (broker, initial) =
      pairingCoordinator.resolveBrokerForDescriptor(brokerIdHex, signedDescriptorB64, allowDevTag)

    val scopeItems = runCatching { listScopeItems() }.getOrDefault(emptyList())
    val resolvedItems = resolveBoundItems(initial.descriptor.items, scopeItems, selectedCipherId)

    val resolved =
      client.verifyAndSummarize(
        brokerEd25519PkB64 = broker.brokerEd25519PkB64,
        signedDescriptorB64 = signedDescriptorB64,
        decryptedItemNames = resolvedItems.decryptedNames,
        allowDevTag = allowDevTag
      )
    return AndroidResolvedApprovalPreview(
      broker = broker,
      verified = resolved,
      hasBoundItems = resolvedItems.hasBoundItems,
      boundItems = resolvedItems.boundItems,
      anyBoundItemChanged =
        resolvedItems.boundItems.any { it.changedSincePin } || resolvedItems.selectedUnboundChanged
    )
  }

  private data class ResolvedItems(
    val decryptedNames: List<String>,
    val boundItems: List<CatalogItemSummary>,
    val hasBoundItems: Boolean,
    val selectedUnboundChanged: Boolean
  )

  private fun resolveBoundItems(
    descriptorItems: List<DescriptorItemReq>,
    scopeItems: List<CatalogItemSummary>,
    selectedCipherId: String?
  ): ResolvedItems {
    val decryptedNames = mutableListOf<String>()
    val boundItems = mutableListOf<CatalogItemSummary>()
    var hasBoundItems = false
    var selectedUnboundChanged = false
    val trimmedSel = selectedCipherId?.trim()

    val hasAnyUnboundItem = descriptorItems.any { it.boundCipherUuid == null }
    for (itemReq in descriptorItems) {
      val boundUuid = itemReq.boundCipherUuid
      if (boundUuid != null) {
        hasBoundItems = true
        if (!hasAnyUnboundItem &&
          !trimmedSel.isNullOrEmpty() &&
          !trimmedSel.equals(boundUuid, ignoreCase = true)
        ) {
          throw MobileVaultEngineException(
            "BOUND_CIPHER_MISMATCH",
            "Selected cipher '$trimmedSel' conflicts with descriptor-bound cipher '$boundUuid'."
          )
        }
        val matched = scopeItems.firstOrNull { it.itemId.equals(boundUuid, ignoreCase = true) }
        if (matched != null) {
          decryptedNames.add(matched.name)
          boundItems.add(matched)
        } else {
          decryptedNames.add("")
        }
      } else if (!trimmedSel.isNullOrEmpty()) {
        val matched = scopeItems.firstOrNull { it.itemId.equals(trimmedSel, ignoreCase = true) }
        decryptedNames.add(matched?.name ?: "")
        if (matched?.changedSincePin == true) {
          selectedUnboundChanged = true
        }
      } else {
        decryptedNames.add("")
      }
    }
    return ResolvedItems(decryptedNames, boundItems, hasBoundItems, selectedUnboundChanged)
  }

  private data class ApprovalContext(
    val req: AndroidApproveDescriptorRequest,
    val preview: AndroidResolvedApprovalPreview,
    val keys: ApproverPublicKeys,
    val sealedScope: String,
    val kScope: ByteArray,
    val hasUnboundItems: Boolean,
    val trimmedCipherId: String?,
    val normalizedFields: List<String>?
  )

  fun approveDescriptor(
    req: AndroidApproveDescriptorRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val ctx = prepareApprovalContext(req)
    val prompt = buildApprovalPrompt(ctx)
    var preparedApproval: ApproveFromScopeFfiResponse? = null
    signer.signWithBiometricSigKey(
      prompt = prompt,
      prepareMessage = {
        val prepared = invokeApproveFromScope(ctx)
        preparedApproval = prepared
        OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
      },
      onSigned = { signed ->
        val prepared =
          preparedApproval
            ?: throw MobileVaultEngineException("INTERNAL", "Missing prepared decision")
        onSuccess(assembleApprovalResult(ctx.req.verdict, prepared, signed))
      },
      onError = onError
    )
  }

  private fun prepareApprovalContext(req: AndroidApproveDescriptorRequest): ApprovalContext {
    validateApproveRequest(req)
    val keys = signer.publicKeys()
    store.verifyOrRecordKeyProtection(keys.keyProtection)
    val normalizedFields =
      req.selectedFieldNames?.map { it.trim() }?.filter { it.isNotEmpty() }?.ifEmpty { null }
    val trimmedCipherId = req.selectedCipherId?.trim()?.ifEmpty { null }
    val preview =
      previewDescriptor(
        brokerIdHex = req.brokerIdHex,
        signedDescriptorB64 = req.signedDescriptorB64,
        selectedCipherId = trimmedCipherId,
        allowDevTag = req.allowDevTag
      )
    if (req.verdict == 1 &&
      preview.verified.expiresAt > 0L &&
      nowUnixSecs() > preview.verified.expiresAt
    ) {
      throw MobileVaultEngineException(
        "DESCRIPTOR_EXPIRED",
        "This secret approval request has expired. Ask the agent to request a fresh lease."
      )
    }
    validateBoundFields(req.verdict, preview, normalizedFields)
    val hasUnboundItems = preview.verified.descriptor.items.any { it.boundCipherUuid == null }
    val (sealedScope, kScope) = loadScopeMaterialForVerdict(req, preview, trimmedCipherId)
    return ApprovalContext(
      req = req,
      preview = preview,
      keys = keys,
      sealedScope = sealedScope,
      kScope = kScope,
      hasUnboundItems = hasUnboundItems,
      trimmedCipherId = trimmedCipherId,
      normalizedFields = normalizedFields
    )
  }

  private fun invokeApproveFromScope(ctx: ApprovalContext): ApproveFromScopeFfiResponse {
    val counter = store.nextCounter()
    val signedAt = nowUnixSecs()
    return client.approveFromScope(
      ApproveFromScopeParams(
        brokerEd25519PkB64 = ctx.preview.broker.brokerEd25519PkB64,
        signedDescriptorB64 = ctx.req.signedDescriptorB64,
        allowDevTag = ctx.req.allowDevTag,
        kScopeB64 = OniVaultCrypto.base64UrlEncode(ctx.kScope),
        sealedScopeB64 = ctx.sealedScope,
        apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(ctx.keys.approverKeyId),
        counter = counter,
        signedAt = signedAt,
        verdict = ctx.req.verdict,
        selectedCipherId = if (ctx.hasUnboundItems) ctx.trimmedCipherId else null,
        selectedFieldNames = ctx.normalizedFields,
        acknowledgeChanged = ctx.req.acknowledgeChanged
      )
    )
  }

  private fun assembleApprovalResult(
    verdict: Int,
    prepared: ApproveFromScopeFfiResponse,
    signed: SignedHardwareResult
  ): Map<String, Any?> {
    val signedDecisionB64 =
      client.assembleSignedDecision(
        decisionCborB64 = prepared.decisionCborB64,
        ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS),
        sealedValuesCborB64 = prepared.sealedValuesCborB64
      )
    return mapOf(
      "verdict" to verdict,
      "descHashHex" to prepared.descHashHex,
      "signedDecisionB64" to signedDecisionB64,
      "resolvedItemName" to prepared.resolvedItemName,
      "resolvedFieldNames" to prepared.resolvedFieldNames,
      "compactReason" to prepared.compactReason,
      "brokerMode" to prepared.brokerMode,
      "keyProtection" to signed.keyProtection.wireValue
    )
  }

  private fun buildApprovalPrompt(ctx: ApprovalContext): BiometricPromptCopy {
    val descriptorFields =
      ctx.preview.verified.descriptor.items
        .flatMap { it.fields.map { f -> f.name } }
        .filter { it.isNotEmpty() }
    val description =
      buildApprovalDescription(
        ctx.req.verdict,
        ctx.preview,
        descriptorFields,
        ctx.normalizedFields
      )
    val subtitle =
      when {
        ctx.req.verdict == 0 -> "Confirm signed decline"
        ctx.preview.anyBoundItemChanged -> "Changed item — verify carefully"
        else -> "Verify zero-exposure grant"
      }
    return BiometricPromptCopy(
      title = if (ctx.req.verdict == 0) "Decline Secret Access" else "Approve Secret Access",
      subtitle = subtitle,
      description = description
    )
  }

  private fun validateApproveRequest(req: AndroidApproveDescriptorRequest) {
    if (req.verdict != 0 && req.verdict != 1) {
      throw MobileVaultEngineException(
        "INVALID_VERDICT",
        "Invalid verdict ${req.verdict} (expected 0=Decline or 1=Approve)."
      )
    }
  }

  private fun validateBoundFields(
    verdict: Int,
    preview: AndroidResolvedApprovalPreview,
    selectedFieldNames: List<String>?
  ): List<String> {
    val descriptorFields =
      preview.verified.descriptor.items
        .flatMap { it.fields.map { f -> f.name } }
        .filter { it.isNotEmpty() }
    if (verdict != 1 || selectedFieldNames.isNullOrEmpty()) {
      return descriptorFields
    }
    val selectedLower = selectedFieldNames.map { it.lowercase() }.toSet()
    val hasOpenFieldItem =
      preview.verified.descriptor.items.any { item ->
        item.fields.none { it.name.isNotEmpty() }
      }
    if (!hasOpenFieldItem) {
      val unionBoundLower = descriptorFields.map { it.lowercase() }.toSet()
      val disallowed = selectedFieldNames.filter { !unionBoundLower.contains(it.lowercase()) }
      if (disallowed.isNotEmpty()) {
        throw MobileVaultEngineException(
          "BOUND_FIELD_MISMATCH",
          "Selected fields $selectedFieldNames conflict with bound fields $descriptorFields."
        )
      }
    }
    for (itemReq in preview.verified.descriptor.items) {
      val itemFields = itemReq.fields.map { it.name }.filter { it.isNotEmpty() }
      if (itemFields.isEmpty()) continue
      val itemLower = itemFields.map { it.lowercase() }.toSet()
      if (selectedLower.none { itemLower.contains(it) }) {
        throw MobileVaultEngineException(
          "BOUND_FIELD_MISMATCH",
          "Selected fields $selectedFieldNames conflict with bound fields $itemFields."
        )
      }
    }
    return descriptorFields
  }

  private fun loadScopeMaterialForVerdict(
    req: AndroidApproveDescriptorRequest,
    preview: AndroidResolvedApprovalPreview,
    trimmedCipherId: String?
  ): Pair<String, ByteArray> {
    if (req.verdict == 0) return "" to ByteArray(32)
    val scope = store.loadSealedScopeB64()
    if (scope.isNullOrEmpty()) {
      throw MobileVaultEngineException(
        "MISSING_VAULT_SCOPE",
        "No synced Bitwarden vault scope found on this device. Sync Bitwarden first."
      )
    }
    verifyScopeItemsPresent(preview, trimmedCipherId)
    if (preview.anyBoundItemChanged && !req.acknowledgeChanged) {
      throw MobileVaultEngineException(
        "CHANGED_ITEM_ACK_REQUIRED",
        "Selected Bitwarden item changed since pinning; confirm the change before approving."
      )
    }
    return scope to signer.loadOrCreateScopeKey()
  }

  private fun verifyScopeItemsPresent(
    preview: AndroidResolvedApprovalPreview,
    trimmedCipherId: String?
  ) {
    val scopeItems = runCatching { listScopeItems() }.getOrDefault(emptyList())
    for (itemReq in preview.verified.descriptor.items) {
      val boundUuid = itemReq.boundCipherUuid
      if (boundUuid != null) {
        verifyBoundItemPresent(preview, boundUuid)
      } else {
        verifyUnboundItemPresent(scopeItems, trimmedCipherId)
      }
    }
  }

  private fun verifyBoundItemPresent(
    preview: AndroidResolvedApprovalPreview,
    boundUuid: String
  ) {
    val present = preview.boundItems.any { it.itemId.equals(boundUuid, ignoreCase = true) }
    if (!present) {
      throw MobileVaultEngineException(
        "BOUND_ITEM_NOT_IN_SCOPE",
        "Descriptor-bound Bitwarden item '$boundUuid' is not present in the local scope."
      )
    }
  }

  private fun verifyUnboundItemPresent(
    scopeItems: List<CatalogItemSummary>,
    trimmedCipherId: String?
  ) {
    if (trimmedCipherId.isNullOrEmpty()) {
      throw MobileVaultEngineException(
        "UNBOUND_SELECTION_REQUIRED",
        "Descriptor has an unbound item; select a scoped Bitwarden item before approving."
      )
    }
    val present = scopeItems.any { it.itemId.equals(trimmedCipherId, ignoreCase = true) }
    if (!present) {
      throw MobileVaultEngineException(
        "BOUND_ITEM_NOT_IN_SCOPE",
        "Selected Bitwarden item '$trimmedCipherId' is not present in the local scope."
      )
    }
  }

  private fun buildApprovalDescription(
    verdict: Int,
    preview: AndroidResolvedApprovalPreview,
    descriptorFields: List<String>,
    selectedFieldNames: List<String>?
  ): String {
    val verified = preview.verified
    if (verdict == 0) {
      val hosts =
        if (verified.verifiedHosts.isEmpty()) {
          "broker request"
        } else {
          verified.verifiedHosts.joinToString(", ")
        }
      return "Decline secret request for $hosts".take(MAX_SUBTITLE_CHARS)
    }
    val changedPrefix = if (preview.anyBoundItemChanged) "[CHANGED] " else ""
    val base =
      if (verified.compactReason.isNotEmpty()) {
        verified.compactReason
      } else {
        "Approve secret lease for ${verified.verifiedHosts.joinToString(", ")}"
      }
    return if (!selectedFieldNames.isNullOrEmpty() && descriptorFields.isEmpty()) {
      val fieldList =
        selectedFieldNames.joinToString(",") { OniVaultCrypto.sanitizePromptFragment(it, 24) }
      "$changedPrefix$base [$fieldList]".take(MAX_SUBTITLE_CHARS)
    } else {
      "$changedPrefix$base".take(MAX_SUBTITLE_CHARS)
    }
  }

  fun signAdminAction(
    req: AndroidAdminActionRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    adminCoordinator.signAdminAction(req, onSuccess, onError)
  }

  fun createOvernightPass(
    brokerIdHex: String?,
    maxSecs: Long,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    adminCoordinator.createOvernightPass(brokerIdHex, maxSecs, onSuccess, onError)
  }
}
