package expo.modules.onibiometricvault

import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Expo native module exposing hardware-backed zero-exposure Bitwarden vault approval on Android.
 * - Never signs arbitrary JS-supplied bytes and never displays unverified JS prompt strings.
 * - All Bitwarden crypto, UserKey/OrgKey unwrapping, and HPKE sealing run inside `liboni_vault_core.so`.
 */
class OniBiometricVaultModule : Module() {
  companion object {
    private val VALID_COLLECTION_SCOPES = setOf("Excluded", "TierA", "TierB")
    private val VALID_ITEM_TIERS = setOf("TierA", "TierB")
  }

  private val workerExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val syncExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private var cachedEngine: OniBiometricVaultEngine? = null
  private val engineLock = Any()

  private fun requireEngine(): OniBiometricVaultEngine =
    synchronized(engineLock) {
      cachedEngine ?: run {
        val ctx =
          appContext.reactContext
            ?: throw MobileVaultEngineException("NO_CONTEXT", "React context unavailable.")
        val keystore =
          OniVaultKeystore(
            context = ctx.applicationContext,
            activityProvider = { appContext.currentActivity as? FragmentActivity },
            workerExecutor = workerExecutor
          )
        val stateDir = File(ctx.applicationContext.noBackupFilesDir, "oni-approver")
        OniBiometricVaultEngine.create(
          stateDir = stateDir,
          signer = keystore,
          syncExecutor = syncExecutor
        ).also {
          cachedEngine = it
        }
      }
    }

  @Suppress("TooGenericExceptionCaught")
  private fun runOnExecutor(
    executor: ExecutorService,
    promise: Promise,
    block: (OniBiometricVaultEngine) -> Unit
  ) {
    executor.execute {
      try {
        block(requireEngine())
      } catch (e: LinkageError) {
        val (code, msg) = classifyVaultThrowable(e)
        promise.reject(code, msg, e)
      } catch (e: Exception) {
        val (code, msg) = classifyVaultThrowable(e)
        promise.reject(code, msg, e)
      }
    }
  }

  private fun runAsync(promise: Promise, block: (OniBiometricVaultEngine) -> Unit) =
    runOnExecutor(workerExecutor, promise, block)

  private fun validateCollectionPins(pins: Map<String, String>?): Map<String, String>? {
    if (pins == null) return null
    for ((id, scope) in pins) {
      require(id.isNotBlank()) { "collectionPins key must not be empty" }
      require(VALID_COLLECTION_SCOPES.contains(scope)) {
        "Invalid collection scope '$scope' for '$id' (expected Excluded, TierA, or TierB)"
      }
    }
    return pins
  }

  private fun validateItemPins(pins: Map<String, JSONObject>?): Map<String, JSONObject>? {
    if (pins == null) return null
    for ((id, item) in pins) {
      require(id.isNotBlank()) { "itemPins key must not be empty" }
      val tier = item.optString("pinned_tier", "")
      require(VALID_ITEM_TIERS.contains(tier)) {
        "Invalid item pinned_tier '$tier' for '$id' (expected TierA or TierB)"
      }
      require(item.optString("cipher_id", "").isNotBlank()) {
        "itemPins['$id'] is missing required cipher_id"
      }
    }
    return pins
  }

  private fun parseSyncRequest(requestJson: String): AndroidSyncVaultRequest {
    val obj = JSONObject(requestJson)
    val colPins =
      if (obj.has("collectionPins") && !obj.isNull("collectionPins")) {
        validateCollectionPins(obj.getJSONObject("collectionPins").toStringMap())
      } else {
        null
      }
    val itemPins =
      if (obj.has("itemPins") && !obj.isNull("itemPins")) {
        validateItemPins(obj.getJSONObject("itemPins").toJsonObjectMap())
      } else {
        null
      }
    return AndroidSyncVaultRequest(
      serverUrl = obj.getString("serverUrl"),
      authJson = obj.getJSONObject("auth"),
      deviceName = obj.optNullableString("deviceName"),
      collectionPins = colPins,
      itemPins = itemPins,
      extraCaPem = obj.optNullableString("extraCaPem"),
      publishToBrokerIdHex = obj.optNullableString("publishToBrokerIdHex"),
      allowLoopbackHttp = false
    )
  }

  private fun parseApproveRequest(requestJson: String): AndroidApproveDescriptorRequest {
    val obj = JSONObject(requestJson)
    val selectedFields =
      if (obj.has("selectedFieldNames") && !obj.isNull("selectedFieldNames")) {
        obj.getJSONArray("selectedFieldNames").toStringList()
      } else {
        null
      }
    return AndroidApproveDescriptorRequest(
      brokerIdHex = obj.optNullableString("brokerIdHex"),
      signedDescriptorB64 = obj.getString("signedDescriptorB64"),
      verdict = obj.optInt("verdict", 1),
      selectedCipherId = obj.optNullableString("selectedCipherId"),
      selectedFieldNames = selectedFields,
      acknowledgeChanged = obj.optBoolean("acknowledgeChanged", false),
      allowDevTag = false
    )
  }

  private fun parseAdminActionRequest(requestJson: String): AndroidAdminActionRequest {
    val obj = JSONObject(requestJson)
    return AndroidAdminActionRequest(
      brokerIdHex = obj.optNullableString("brokerIdHex"),
      action = obj.getString("action"),
      targetId = obj.optNullableString("targetId"),
      useRevokeKey = obj.optBoolean("useRevokeKey", false)
    )
  }

  private fun handleSetScopePins(requestJson: String, promise: Promise) {
    runAsync(promise) { engine ->
      val obj = JSONObject(requestJson)
      val colPins =
        if (obj.has("collectionPins") && !obj.isNull("collectionPins")) {
          validateCollectionPins(obj.getJSONObject("collectionPins").toStringMap())
        } else {
          null
        }
      val itemPins =
        if (obj.has("itemPins") && !obj.isNull("itemPins")) {
          validateItemPins(obj.getJSONObject("itemPins").toJsonObjectMap())
        } else {
          null
        }
      engine.setScopePins(
        collectionPins = colPins,
        itemPins = itemPins,
        onSuccess = { promise.resolve(it) },
        onError = rejectOnError(promise)
      )
    }
  }

  private fun handleProbeBiometry(promise: Promise) {
    runAsync(promise) { engine ->
      val bio = engine.signer.probeBiometry()
      promise.resolve(
        mapOf(
          "available" to bio.available,
          "biometryType" to bio.biometryType,
          "secureEnclave" to bio.secureEnclave,
          "vaultCoreLinked" to true
        )
      )
    }
  }

  private fun rejectOnError(promise: Promise): (String, String) -> Unit =
    { code, msg -> promise.reject(code, msg, null) }

  private fun handlePairBroker(uri: String, label: String?, promise: Promise) {
    runAsync(promise) { it.pairBroker(uri, label, promise::resolve, rejectOnError(promise)) }
  }

  private fun handleUnpinBroker(brokerIdHex: String, promise: Promise) {
    runAsync(promise) { it.unpinBroker(brokerIdHex, promise::resolve, rejectOnError(promise)) }
  }

  private fun handleResetIdentity(promise: Promise) {
    runAsync(promise) { it.resetApproverIdentity(promise::resolve, rejectOnError(promise)) }
  }

  private fun handleSyncVault(reqJson: String, promise: Promise) {
    runOnExecutor(syncExecutor, promise) {
      it.syncVault(parseSyncRequest(reqJson), promise::resolve, rejectOnError(promise))
    }
  }

  private fun handleApproveDescriptor(reqJson: String, promise: Promise) {
    runAsync(promise) {
      it.approveDescriptor(parseApproveRequest(reqJson), promise::resolve, rejectOnError(promise))
    }
  }

  private fun handleSignAdminAction(reqJson: String, promise: Promise) {
    runAsync(promise) {
      it.signAdminAction(parseAdminActionRequest(reqJson), promise::resolve, rejectOnError(promise))
    }
  }

  private fun handleCreateOvernightPass(brokerId: String?, maxSecs: Int, promise: Promise) {
    runAsync(promise) {
      it.createOvernightPass(brokerId, maxSecs.toLong(), promise::resolve, rejectOnError(promise))
    }
  }

  override fun definition() =
    ModuleDefinition {
      Name("OniBiometricVault")
      OnDestroy {
        workerExecutor.shutdownNow()
        syncExecutor.shutdownNow()
      }
      AsyncFunction("probeBiometry") { promise: Promise -> handleProbeBiometry(promise) }
      AsyncFunction("probeVault") { promise: Promise ->
        runAsync(promise) { promise.resolve(it.probe(includePublicKeys = true)) }
      }
      AsyncFunction("verifyBrokerEd25519") {
          pk: String,
          tag: String,
          payload: String,
          sig: String,
          promise: Promise
        ->
        runAsync(promise) { promise.resolve(it.verifyBrokerEd25519(pk, tag, payload, sig)) }
      }
      AsyncFunction("pairBroker") { uri: String, label: String?, promise: Promise ->
        handlePairBroker(uri, label, promise)
      }
      AsyncFunction("unpinBroker") { brokerIdHex: String, promise: Promise ->
        handleUnpinBroker(brokerIdHex, promise)
      }
      AsyncFunction("resetApproverIdentity") { promise: Promise ->
        handleResetIdentity(promise)
      }
      AsyncFunction("syncVault") { reqJson: String, promise: Promise ->
        handleSyncVault(reqJson, promise)
      }
      AsyncFunction("listScopeItems") { promise: Promise ->
        runAsync(promise) { promise.resolve(it.listScopeItems().map { item -> item.toJsMap() }) }
      }
      AsyncFunction("setScopePins") { reqJson: String, promise: Promise ->
        handleSetScopePins(reqJson, promise)
      }
      AsyncFunction("previewDescriptor") {
          brokerId: String?,
          signedDesc: String,
          cipherId: String?,
          promise: Promise
        ->
        runAsync(promise) {
          promise.resolve(it.previewDescriptor(brokerId, signedDesc, cipherId, false).toJsMap())
        }
      }
      AsyncFunction("approveDescriptor") { reqJson: String, promise: Promise ->
        handleApproveDescriptor(reqJson, promise)
      }
      AsyncFunction("signAdminAction") { reqJson: String, promise: Promise ->
        handleSignAdminAction(reqJson, promise)
      }
      AsyncFunction("createOvernightPass") { brokerId: String?, maxSecs: Int, promise: Promise ->
        handleCreateOvernightPass(brokerId, maxSecs, promise)
      }
    }
}
