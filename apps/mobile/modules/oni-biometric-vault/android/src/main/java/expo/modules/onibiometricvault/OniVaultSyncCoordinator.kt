package expo.modules.onibiometricvault

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.Executor

/**
 * Coordinates Bitwarden read-only vault sync, atomic generation commit, and optional signed
 * catalog publication to a pinned broker.
 */
internal class OniVaultSyncCoordinator(
  private val signer: AndroidVaultSigner,
  private val client: OniVaultCoreClient,
  private val store: OniVaultStateStore,
  private val syncExecutor: Executor = Executor { it.run() }
) {
  private data class SyncExecutionContext(
    val req: AndroidSyncVaultRequest,
    val initialState: PersistedMobileVaultState,
    val publishBroker: PinnedBroker?,
    val mergedCollections: Map<String, String>,
    val mergedItems: Map<String, JSONObject>,
    val vaultSwitched: Boolean
  )

  private data class SyncSummaryContext(
    val serverUrl: String,
    val syncedAt: Long,
    val syncRes: BitwardenSyncFfiResponse,
    val warnings: List<String>
  )

  private fun nowUnixSecs(): Long = (System.currentTimeMillis() / 1000L).coerceAtLeast(0L)

  companion object {
    private const val HTTPS_DEFAULT_PORT = 443
    private const val HTTP_DEFAULT_PORT = 80
    private val CLOUD_ORIGIN_ALIASES =
      mapOf(
        "vault.bitwarden.com" to "https://vault.bitwarden.com",
        "bitwarden.com" to "https://vault.bitwarden.com",
        "vault.bitwarden.eu" to "https://vault.bitwarden.eu",
        "bitwarden.eu" to "https://vault.bitwarden.eu"
      )
  }

  private fun isDefaultPort(scheme: String, port: Int): Boolean =
    port == -1 ||
      (scheme == "https" && port == HTTPS_DEFAULT_PORT) ||
      (scheme == "http" && port == HTTP_DEFAULT_PORT)

  private fun canonicalBitwardenOrigin(raw: String): String {
    val trimmed = raw.trim().trimEnd('/')
    val withScheme = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    val parsed = if (trimmed.isEmpty()) null else runCatching { URI(withScheme) }.getOrNull()
    val host = parsed?.host?.lowercase()
    return when {
      trimmed.isEmpty() -> ""
      parsed == null || host == null -> trimmed.lowercase()
      else -> {
        val scheme = (parsed.scheme ?: "https").lowercase()
        val defaultPort = isDefaultPort(scheme, parsed.port)
        val cloudAlias = if (scheme == "https" && defaultPort) CLOUD_ORIGIN_ALIASES[host] else null
        cloudAlias ?: if (defaultPort) "$scheme://$host" else "$scheme://$host:${parsed.port}"
      }
    }
  }

  private data class SyncSwitchDecision(
    val vaultSwitched: Boolean,
    val promptDescription: String?
  )

  private fun detectSyncSwitch(
    state: PersistedMobileVaultState,
    req: AndroidSyncVaultRequest
  ): SyncSwitchDecision {
    val serverChanged =
      !state.serverUrl.isNullOrEmpty() &&
        canonicalBitwardenOrigin(state.serverUrl) != canonicalBitwardenOrigin(req.serverUrl)
    val incomingEmail = if (isApiKeyAuth(req.authJson)) null else extractAuthEmail(req.authJson)
    val accountChanged =
      !state.vaultEmail.isNullOrEmpty() &&
        !incomingEmail.isNullOrEmpty() &&
        !state.vaultEmail.equals(incomingEmail, ignoreCase = true)
    val mutatesPins = req.collectionPins != null || req.itemPins != null
    val description =
      when {
        serverChanged -> {
          val host = OniVaultCrypto.sanitizePromptFragment(req.serverUrl, 64)
          "Switch Bitwarden server to $host"
        }
        accountChanged -> "Switch Bitwarden vault account"
        mutatesPins -> "Update Bitwarden scope pins during vault sync"
        else -> null
      }
    return SyncSwitchDecision(
      vaultSwitched = serverChanged || accountChanged,
      promptDescription = description
    )
  }

  fun syncVault(
    req: AndroidSyncVaultRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    signer.probeKeyProtection()?.let { store.verifyOrRecordKeyProtection(it) }
    val state = store.loadState()
    val decision = detectSyncSwitch(state, req)
    val publishBroker = resolveOptionalPublishBroker(req.publishToBrokerIdHex)
    val baseCollections = if (decision.vaultSwitched) emptyMap() else state.collectionPins
    val baseItems = if (decision.vaultSwitched) emptyMap() else state.itemPins
    val ctx =
      SyncExecutionContext(
        req = req,
        initialState = state,
        publishBroker = publishBroker,
        mergedCollections = req.collectionPins ?: baseCollections,
        mergedItems = req.itemPins ?: baseItems,
        vaultSwitched = decision.vaultSwitched
      )

    val description = decision.promptDescription
    if (description != null) {
      signer.runWithBiometricPresence(
        prompt =
          BiometricPromptCopy(
            title = "Authorize Bitwarden Sync",
            subtitle = "Confirm Bitwarden vault change",
            description = description.take(OniBiometricVaultEngine.MAX_SUBTITLE_CHARS)
          ),
        onApproved = { dispatchSyncAfterGate(ctx, onSuccess, onError) },
        onError = onError
      )
    } else {
      executeSyncAfterGate(ctx, onSuccess, onError)
    }
  }

  @Suppress("TooGenericExceptionCaught")
  private fun dispatchSyncAfterGate(
    ctx: SyncExecutionContext,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    syncExecutor.execute {
      try {
        executeSyncAfterGate(ctx, onSuccess, onError)
      } catch (e: LinkageError) {
        val (code, msg) = classifyVaultThrowable(e)
        onError(code, msg)
      } catch (e: Exception) {
        val (code, msg) = classifyVaultThrowable(e)
        onError(code, msg)
      }
    }
  }

  private fun resolveOptionalPublishBroker(brokerIdHex: String?): PinnedBroker? {
    val trimmed = brokerIdHex?.trim()
    if (trimmed.isNullOrEmpty()) return null
    return store.resolvePinnedBroker(trimmed, requireExplicitWhenMultiple = true)
      ?: throw MobileVaultEngineException(
        "BROKER_NOT_PINNED",
        "Broker '$trimmed' is not pinned on this device."
      )
  }

  private fun requestAccountSwitchAndRetry(
    ctx: SyncExecutionContext,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val switchedCtx =
      ctx.copy(
        vaultSwitched = true,
        mergedCollections = ctx.req.collectionPins ?: emptyMap(),
        mergedItems = ctx.req.itemPins ?: emptyMap()
      )
    signer.runWithBiometricPresence(
      prompt =
        BiometricPromptCopy(
          title = "Authorize Bitwarden Sync",
          subtitle = "Confirm Bitwarden vault change",
          description = "Switch Bitwarden vault account"
        ),
      onApproved = { dispatchSyncAfterGate(switchedCtx, onSuccess, onError) },
      onError = onError
    )
  }

  private fun hasResolvedAccountMismatch(existingEmail: String?, serverEmail: String?): Boolean {
    val existing = existingEmail?.trim()
    val resolved = serverEmail?.trim()
    return !existing.isNullOrEmpty() &&
      !resolved.isNullOrEmpty() &&
      !existing.equals(resolved, ignoreCase = true)
  }

  private fun executeSyncAfterGate(
    ctx: SyncExecutionContext,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val kMaint = signer.loadOrCreateMaintKey()
    val kScope = signer.loadOrCreateScopeKey()
    val resolvedName =
      ctx.req.deviceName?.trim().takeUnless { it.isNullOrEmpty() } ?: "Onicode Mobile (Android)"

    val syncRes =
      try {
        client.bitwardenSync(
          BitwardenSyncParams(
            serverUrl = ctx.req.serverUrl,
            deviceIdentifier = ctx.initialState.deviceIdentifier,
            deviceName = resolvedName,
            authJson = ctx.req.authJson,
            kMaintB64 = OniVaultCrypto.base64UrlEncode(kMaint),
            kScopeB64 = OniVaultCrypto.base64UrlEncode(kScope),
            existingSealedMaintB64 = if (ctx.vaultSwitched) null else store.loadSealedMaintB64(),
            existingSealedScopeB64 = if (ctx.vaultSwitched) null else store.loadSealedScopeB64(),
            collectionPins = ctx.mergedCollections,
            itemPins = ctx.mergedItems,
            extraCaPem = ctx.req.extraCaPem,
            allowLoopbackHttp = ctx.req.allowLoopbackHttp
          )
        )
      } catch (e: VaultCoreException) {
        if (!ctx.vaultSwitched && e.code == "account_mismatch") {
          requestAccountSwitchAndRetry(ctx, onSuccess, onError)
          return
        }
        throw e
      }

    if (!ctx.vaultSwitched &&
      hasResolvedAccountMismatch(ctx.initialState.vaultEmail, syncRes.accountEmail)
    ) {
      requestAccountSwitchAndRetry(ctx, onSuccess, onError)
      return
    }

    val syncedAt = nowUnixSecs()
    val warnings = syncRes.warnings.toMutableList()
    commitSyncResult(ctx, syncRes, syncedAt)

    val summaryCtx = SyncSummaryContext(ctx.req.serverUrl, syncedAt, syncRes, warnings)
    val broker = ctx.publishBroker
    if (broker == null) {
      onSuccess(buildSyncResultMap(summaryCtx, signedCatalogPublishB64 = null, "skipped"))
    } else {
      publishSyncedCatalog(summaryCtx, broker, warnings, onSuccess)
    }
  }

  private fun detectSyncConflict(
    current: PersistedMobileVaultState,
    initial: PersistedMobileVaultState
  ): MobileVaultEngineException? =
    when {
      current.deviceIdentifier != initial.deviceIdentifier ->
        MobileVaultEngineException(
          "SYNC_CONFLICT",
          "Approver identity changed while vault sync was in progress; retry sync."
        )
      current.pinsRevision != initial.pinsRevision ->
        MobileVaultEngineException(
          "PINS_CONFLICT",
          "Scope pins changed while vault sync was in progress; retry sync to apply updated pins."
        )
      current.activeSyncGeneration != initial.activeSyncGeneration ||
        canonicalBitwardenOrigin(current.serverUrl ?: "") !=
        canonicalBitwardenOrigin(initial.serverUrl ?: "") ->
        MobileVaultEngineException(
          "SYNC_CONFLICT",
          "Vault state changed while sync was in progress; retry sync."
        )
      else -> null
    }

  private fun commitSyncResult(
    ctx: SyncExecutionContext,
    syncRes: BitwardenSyncFfiResponse,
    syncedAt: Long
  ) {
    val vaultEmail =
      syncRes.accountEmail?.trim()?.takeIf { it.isNotEmpty() } ?: extractAuthEmail(ctx.req.authJson)
    val mutatesPins =
      ctx.vaultSwitched || ctx.req.collectionPins != null || ctx.req.itemPins != null
    store.commitSyncGeneration(syncRes.sealedMaintB64, syncRes.sealedScopeB64) { current ->
      detectSyncConflict(current, ctx.initialState)?.let { throw it }
      current.copy(
        serverUrl = ctx.req.serverUrl,
        vaultEmail = vaultEmail ?: if (ctx.vaultSwitched) null else current.vaultEmail,
        lastSyncedAt = syncedAt,
        organizations = syncRes.organizations,
        collectionPins = ctx.mergedCollections,
        itemPins = ctx.mergedItems,
        pinsRevision = if (mutatesPins) current.pinsRevision + 1L else current.pinsRevision
      )
    }
  }

  @Suppress("TooGenericExceptionCaught")
  private fun publishSyncedCatalog(
    summaryCtx: SyncSummaryContext,
    broker: PinnedBroker,
    warnings: MutableList<String>,
    onSuccess: (Map<String, Any?>) -> Unit
  ) {
    val shortId = broker.brokerIdHex.take(8)
    val finishWithFailure: (String, String) -> Unit = { code, msg ->
      val status = if (code == "AUTH_CANCELLED") "cancelled" else "failed"
      val detail =
        if (code == "AUTH_CANCELLED") {
          "Vault sync succeeded locally, but catalog publication to broker $shortId was cancelled."
        } else {
          "Vault sync succeeded locally, but catalog publication to broker $shortId failed ($code): $msg"
        }
      warnings.add(detail)
      onSuccess(
        buildSyncResultMap(
          summaryCtx.copy(warnings = warnings),
          signedCatalogPublishB64 = null,
          publishStatus = status
        )
      )
    }
    try {
      val keys = signer.publicKeys()
      store.verifyOrRecordKeyProtection(keys.keyProtection)
      val catalogJson = JSONArray(summaryCtx.syncRes.catalogItems.map { it.toJson() }).toString()
      var preparedPayload: PreparePayloadResponse? = null
      val itemCount = summaryCtx.syncRes.catalogItems.size
      signer.signWithBiometricSigKey(
        prompt =
          BiometricPromptCopy(
            title = "Publish Bitwarden Catalog",
            subtitle = "Confirm catalog publication",
            description = "Publish $itemCount Bitwarden item names to Broker"
          ),
        prepareMessage = {
          val counter = store.nextCounter()
          val prepared =
            client.prepareCatalogPublish(
              brokerIdHex = broker.brokerIdHex,
              apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
              counter = counter,
              signedAt = summaryCtx.syncedAt,
              catalogJson = catalogJson
            )
          preparedPayload = prepared
          OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
        },
        onSigned = { signed ->
          try {
            val payloadCbor = preparedPayload?.payloadCborB64 ?: ""
            val signedCatalogB64 =
              client.assembleCatalogPublish(
                payloadCborB64 = payloadCbor,
                ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS)
              )
            onSuccess(buildSyncResultMap(summaryCtx, signedCatalogB64, "published"))
          } catch (e: LinkageError) {
            val (code, msg) = classifyVaultThrowable(e)
            finishWithFailure(code, msg)
          } catch (e: Exception) {
            val (code, msg) = classifyVaultThrowable(e)
            finishWithFailure(code, msg)
          }
        },
        onError = finishWithFailure
      )
    } catch (e: LinkageError) {
      val (code, msg) = classifyVaultThrowable(e)
      finishWithFailure(code, msg)
    } catch (e: Exception) {
      val (code, msg) = classifyVaultThrowable(e)
      finishWithFailure(code, msg)
    }
  }

  private fun buildSyncResultMap(
    ctx: SyncSummaryContext,
    signedCatalogPublishB64: String?,
    publishStatus: String
  ): Map<String, Any?> =
    mapOf(
      "serverUrl" to ctx.serverUrl,
      "syncedAt" to ctx.syncedAt,
      "catalogItems" to ctx.syncRes.catalogItems.map { it.toJsMap() },
      "organizations" to ctx.syncRes.organizations.map { it.toJsMap() },
      "warnings" to ctx.warnings,
      "signedCatalogPublishB64" to signedCatalogPublishB64,
      "publishStatus" to publishStatus
    )

  private fun isApiKeyAuth(authJson: JSONObject): Boolean =
    authJson.has("ApiKey") && !authJson.isNull("ApiKey")

  private fun extractAuthEmail(authJson: JSONObject): String? {
    val keys = authJson.keys()
    while (keys.hasNext()) {
      val variant = authJson.optJSONObject(keys.next())
      val email = variant?.optNullableString("email")?.trim()
      if (!email.isNullOrEmpty()) return email
    }
    return null
  }
}
