package expo.modules.onibiometricvault

import org.json.JSONException
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.InvalidAlgorithmParameterException
import java.security.ProviderException

/**
 * Coordinates signed Broker admin actions (`K_sig` vs presence-free `K_revoke`) and signed
 * Overnight Pass creation, plus shared Android error-code classification at executor boundaries.
 */
internal class OniVaultAdminCoordinator(
  private val signer: AndroidVaultSigner,
  private val client: OniVaultCoreClient,
  private val store: OniVaultStateStore
) {
  companion object {
    private val REVOKE_KEY_ALLOWED_ACTIONS = setOf(
      "revoke_all",
      "revoke_grant",
      "freeze_item"
    )
    private val ALL_ALLOWED_ADMIN_ACTIONS = setOf(
      "revoke_all",
      "revoke_grant",
      "freeze_item",
      "clear_unattended_suspension",
      "authorize_pairing",
      "revoke_approver",
      "add_honey_item",
      "remove_honey_item"
    )
  }

  private fun nowUnixSecs(): Long = (System.currentTimeMillis() / 1000L).coerceAtLeast(0L)

  fun signAdminAction(
    req: AndroidAdminActionRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    if (!ALL_ALLOWED_ADMIN_ACTIONS.contains(req.action)) {
      throw MobileVaultEngineException(
        "INVALID_ADMIN_ACTION",
        "Unsupported action '${req.action}'."
      )
    }
    val keys = signer.publicKeys()
    store.verifyOrRecordKeyProtection(keys.keyProtection)
    val broker =
      store.resolvePinnedBroker(req.brokerIdHex, requireExplicitWhenMultiple = true)
        ?: throw MobileVaultEngineException(
          "BROKER_NOT_PINNED",
          "Broker '${req.brokerIdHex ?: ""}' is not pinned on this device."
        )
    val useRevokeKey = req.useRevokeKey && REVOKE_KEY_ALLOWED_ACTIONS.contains(req.action)
    if (useRevokeKey) {
      signRevokeAdminAction(broker, keys, req, onSuccess)
      return
    }
    signBiometricAdminAction(broker, keys, req, onSuccess, onError)
  }

  private fun signBiometricAdminAction(
    broker: PinnedBroker,
    keys: ApproverPublicKeys,
    req: AndroidAdminActionRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val safeTarget =
      req.targetId
        ?.let { OniVaultCrypto.sanitizePromptFragment(it) }
        ?.takeIf { it.isNotEmpty() }
        ?.let { " ($it)" }
        ?: ""
    val description = "Authorize Onicode Broker action: ${req.action}$safeTarget"
    var preparedPayload: PreparePayloadResponse? = null
    var allocatedCounter = 0L
    signer.signWithBiometricSigKey(
      prompt =
        BiometricPromptCopy(
          title = "Authorize Broker Action",
          subtitle = "Confirm signed broker action",
          description = description.take(OniBiometricVaultEngine.MAX_SUBTITLE_CHARS)
        ),
      prepareMessage = {
        allocatedCounter = store.nextCounter()
        val prepared =
          client.prepareAdminAction(
            PrepareAdminActionParams(
              brokerIdHex = broker.brokerIdHex,
              apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
              counter = allocatedCounter,
              signedAt = nowUnixSecs(),
              action = req.action,
              targetId = req.targetId
            )
          )
        preparedPayload = prepared
        OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
      },
      onSigned = { signed ->
        val payloadCbor = preparedPayload?.payloadCborB64 ?: ""
        val envelope =
          client.assembleAdminAction(
            payloadCborB64 = payloadCbor,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS),
            keyRole = 0
          )
        onSuccess(buildEnvelopeMap(broker.brokerIdHex, envelope, allocatedCounter, 0))
      },
      onError = onError
    )
  }

  fun createOvernightPass(
    brokerIdHex: String?,
    maxSecs: Long,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    if (maxSecs < 60L || maxSecs > 24L * 3600L) {
      throw MobileVaultEngineException(
        "INVALID_DURATION",
        "Overnight pass duration must be between 60 and 86400 seconds (got $maxSecs)."
      )
    }
    val keys = signer.publicKeys()
    store.verifyOrRecordKeyProtection(keys.keyProtection)
    val broker =
      store.resolvePinnedBroker(brokerIdHex, requireExplicitWhenMultiple = true)
        ?: throw MobileVaultEngineException(
          "BROKER_NOT_PINNED",
          "Broker '${brokerIdHex ?: ""}' is not pinned on this device."
        )
    val label = OniVaultCrypto.formatPassDuration(maxSecs)
    var preparedPayload: PreparePayloadResponse? = null
    var allocatedCounter = 0L
    signer.signWithBiometricSigKey(
      prompt =
        BiometricPromptCopy(
          title = "Create Overnight Pass",
          subtitle = "Confirm unattended pass duration",
          description =
            "Create $label Onicode Broker Overnight Pass"
              .take(OniBiometricVaultEngine.MAX_SUBTITLE_CHARS)
        ),
      prepareMessage = {
        allocatedCounter = store.nextCounter()
        val prepared =
          client.prepareOvernightPass(
            brokerIdHex = broker.brokerIdHex,
            apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
            counter = allocatedCounter,
            signedAt = nowUnixSecs(),
            maxSecs = maxSecs
          )
        preparedPayload = prepared
        OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
      },
      onSigned = { signed ->
        val payloadCbor = preparedPayload?.payloadCborB64 ?: ""
        val envelope =
          client.assembleOvernightPass(
            payloadCborB64 = payloadCbor,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS)
          )
        onSuccess(buildEnvelopeMap(broker.brokerIdHex, envelope, allocatedCounter, 0))
      },
      onError = onError
    )
  }

  private fun signRevokeAdminAction(
    broker: PinnedBroker,
    keys: ApproverPublicKeys,
    req: AndroidAdminActionRequest,
    onSuccess: (Map<String, Any?>) -> Unit
  ) {
    val counter = store.nextCounter()
    val prepared =
      client.prepareAdminAction(
        PrepareAdminActionParams(
          brokerIdHex = broker.brokerIdHex,
          apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
          counter = counter,
          signedAt = nowUnixSecs(),
          action = req.action,
          targetId = req.targetId
        )
      )
    val msg = OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
    val signed = signer.signPresenceFreeRevocation(msg)
    val envelope =
      client.assembleAdminAction(
        payloadCborB64 = prepared.payloadCborB64,
        ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS),
        keyRole = 1
      )
    onSuccess(buildEnvelopeMap(broker.brokerIdHex, envelope, counter, 1))
  }

  private fun buildEnvelopeMap(
    brokerIdHex: String,
    signedCborB64: String,
    counter: Long,
    keyRole: Int
  ): Map<String, Any> =
    mapOf(
      "brokerIdHex" to brokerIdHex,
      "signedCborB64" to signedCborB64,
      "counter" to counter,
      "keyRole" to keyRole
    )
}

internal fun formatVaultCoreMessage(err: VaultCoreException): String {
  val providers = err.twoFactorProviders
  return if (!providers.isNullOrEmpty()) {
    "${err.message} [two_factor_providers=[${providers.joinToString(",")}]]"
  } else {
    err.message
  }
}

private fun classifyDomainThrowable(err: Throwable): Pair<String, String>? =
  when (err) {
    is MobileVaultEngineException -> err.code to err.message
    is VaultCoreException ->
      (err.code?.uppercase() ?: "VAULT_CORE_ERROR") to formatVaultCoreMessage(err)
    is JSONException -> "INVALID_JSON" to (err.message ?: "Invalid request JSON")
    is IllegalArgumentException -> "INVALID_ARGUMENT" to (err.message ?: "Invalid argument")
    else -> null
  }

internal fun classifyVaultThrowable(err: Throwable): Pair<String, String> =
  classifyDomainThrowable(err)
    ?: when (err) {
      is InvalidAlgorithmParameterException ->
        "BIOMETRY_UNAVAILABLE" to (err.message ?: "Biometric hardware or enrollment unavailable")
      is GeneralSecurityException -> "SECURITY_ERROR" to (err.message ?: "Hardware security error")
      is ProviderException -> "KEYSTORE_ERROR" to (err.message ?: "Android Keystore error")
      is IOException -> "IO_ERROR" to (err.message ?: "Vault storage I/O error")
      is LinkageError ->
        "NATIVE_LIBRARY_ERROR" to (err.message ?: "Native vault library unavailable")
      else -> "VAULT_ERROR" to (err.message ?: "Unexpected vault error")
    }
