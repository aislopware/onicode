package expo.modules.onibiometricvault

/**
 * Coordinates broker pairing, broker removal, device approver identity reset, and multi-broker
 * cryptographic descriptor resolution.
 */
internal class OniVaultPairingCoordinator(
  private val signer: AndroidVaultSigner,
  private val client: OniVaultCoreClient,
  private val store: OniVaultStateStore
) {
  private fun nowUnixSecs(): Long = (System.currentTimeMillis() / 1000L).coerceAtLeast(0L)

  fun pairBroker(
    uri: String,
    deviceLabel: String?,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val parsed = client.parsePairUri(uri)
    val challengeB64 = parsed.challengeB64
    if (challengeB64.isNullOrEmpty()) {
      onError("MISSING_CHALLENGE", "Pairing URI is missing required 'challenge' nonce.")
      return
    }
    val keys = signer.publicKeys()
    store.verifyOrRecordKeyProtection(keys.keyProtection)
    val resolvedLabel = deviceLabel?.trim().takeUnless { it.isNullOrEmpty() } ?: "Android Approver"
    val signedAt = nowUnixSecs()
    val prepared =
      client.preparePairing(
        PreparePairingParams(
          brokerIdHex = parsed.brokerIdHex,
          brokerEd25519PkB64 = parsed.brokerEd25519PkB64,
          brokerKemPkB64 = parsed.brokerKemPkB64,
          challengeB64 = challengeB64,
          apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
          sigPkSec1B64 = OniVaultCrypto.base64UrlEncode(keys.sigPublicKeySec1),
          revokePkSec1B64 = OniVaultCrypto.base64UrlEncode(keys.revokePublicKeySec1),
          deviceLabel = resolvedLabel,
          signedAt = signedAt
        )
      )
    val signingMessage = OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
    val description =
      "Pair Onicode Broker ${parsed.brokerIdHex.take(8)} (SAS ${prepared.pairingSas})"
    signer.signWithBiometricSigKey(
      prompt =
        BiometricPromptCopy(
          title = "Pair Onicode Broker",
          subtitle = "Confirm 6-digit pairing code",
          description = description.take(OniBiometricVaultEngine.MAX_SUBTITLE_CHARS)
        ),
      prepareMessage = { signingMessage },
      onSigned = { signed ->
        val registrationB64 =
          client.assemblePairing(
            payloadCborB64 = prepared.payloadCborB64,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS)
          )
        val pinned =
          PinnedBroker(
            brokerIdHex = parsed.brokerIdHex,
            brokerEd25519PkB64 = parsed.brokerEd25519PkB64,
            brokerKemPkB64 = parsed.brokerKemPkB64,
            mode = parsed.mode ?: "managed",
            pairedAt = signedAt
          )
        store.pinBroker(pinned, makeActive = false)
        onSuccess(
          mapOf(
            "brokerIdHex" to pinned.brokerIdHex,
            "brokerEd25519PkB64" to pinned.brokerEd25519PkB64,
            "brokerKemPkB64" to pinned.brokerKemPkB64,
            "mode" to pinned.mode,
            "pairingSas" to prepared.pairingSas,
            "signedRegistrationB64" to registrationB64,
            "approverKeyIdB64" to OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
            "sigPkSec1B64" to OniVaultCrypto.base64UrlEncode(keys.sigPublicKeySec1),
            "revokePkSec1B64" to OniVaultCrypto.base64UrlEncode(keys.revokePublicKeySec1)
          )
        )
      },
      onError = onError
    )
  }

  fun unpinBroker(
    brokerIdHex: String,
    onSuccess: (Boolean) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val normalized = brokerIdHex.trim().lowercase()
    if (normalized.isEmpty()) {
      onError("INVALID_ARGUMENT", "brokerIdHex must not be empty.")
      return
    }
    val broker = store.resolvePinnedBroker(normalized, requireExplicitWhenMultiple = true)
    if (broker == null) {
      onError("BROKER_NOT_PINNED", "Broker '$normalized' is not pinned on this device.")
      return
    }
    signer.runWithBiometricPresence(
      prompt =
        BiometricPromptCopy(
          title = "Remove Pinned Broker",
          subtitle = "Confirm broker removal",
          description = "Remove pinned Onicode Broker ${broker.brokerIdHex.take(8)}"
        ),
      onApproved = {
        store.unpinBroker(broker.brokerIdHex)
        onSuccess(true)
      },
      onError = onError
    )
  }

  fun resetApproverIdentity(
    probeAfterReset: (Boolean) -> Map<String, Any?>,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val cap = signer.probeBiometry()
    val performReset = {
      signer.resetSigningIdentity()
      store.resetStatePreservingCounterFloor()
      if (cap.available) {
        val keys = signer.publicKeys()
        store.verifyOrRecordKeyProtection(keys.keyProtection)
      }
      onSuccess(probeAfterReset(cap.available))
    }
    when {
      cap.available ->
        signer.runWithBiometricPresence(
          prompt =
            BiometricPromptCopy(
              title = "Reset Approver Identity",
              subtitle = "Confirm identity reset",
              description = "Rotate signing keys and clear all pinned Onicode Brokers"
            ),
          onApproved = performReset,
          onError = onError
        )
      cap.permanentlyUnavailable -> performReset()
      else ->
        onError(
          "BIOMETRY_UNAVAILABLE",
          "Biometric hardware is temporarily unavailable; cannot reset identity without user presence."
        )
    }
  }

  private fun verifyWithSingleBroker(
    broker: PinnedBroker,
    signedDescriptorB64: String,
    allowDevTag: Boolean
  ): VerifyDescriptorResponse {
    val initial =
      client.verifyAndSummarize(
        brokerEd25519PkB64 = broker.brokerEd25519PkB64,
        signedDescriptorB64 = signedDescriptorB64,
        decryptedItemNames = emptyList(),
        allowDevTag = allowDevTag
      )
    if (initial.descriptor.brokerIdHex != broker.brokerIdHex) {
      val actual = initial.descriptor.brokerIdHex
      throw MobileVaultEngineException(
        "BROKER_ID_MISMATCH",
        "Descriptor broker_id '$actual' does not match pinned broker '${broker.brokerIdHex}'."
      )
    }
    return initial
  }

  fun resolveBrokerForDescriptor(
    brokerIdHex: String?,
    signedDescriptorB64: String,
    allowDevTag: Boolean
  ): Pair<PinnedBroker, VerifyDescriptorResponse> {
    val trimmed = brokerIdHex?.trim()?.lowercase()
    return if (!trimmed.isNullOrEmpty()) {
      val broker =
        store.resolvePinnedBroker(trimmed, requireExplicitWhenMultiple = true)
          ?: throw MobileVaultEngineException(
            "BROKER_NOT_PINNED",
            "Broker '$trimmed' is not pinned on this device."
          )
      broker to verifyWithSingleBroker(broker, signedDescriptorB64, allowDevTag)
    } else {
      matchAnyPinnedBroker(signedDescriptorB64, allowDevTag)
    }
  }

  private fun matchAnyPinnedBroker(
    signedDescriptorB64: String,
    allowDevTag: Boolean
  ): Pair<PinnedBroker, VerifyDescriptorResponse> {
    val pinned = store.loadState().pinnedBrokers.values.toList()
    if (pinned.size == 1) {
      val sole = pinned.first()
      return sole to verifyWithSingleBroker(sole, signedDescriptorB64, allowDevTag)
    }
    val matched =
      pinned.firstNotNullOfOrNull { candidate ->
        runCatching {
          candidate to verifyWithSingleBroker(candidate, signedDescriptorB64, allowDevTag)
        }.getOrNull()
      }
    return matched
      ?: throw MobileVaultEngineException(
        "BROKER_NOT_PINNED",
        if (pinned.isEmpty()) {
          "No pinned broker found on this device."
        } else {
          "Descriptor does not match any pinned broker on this device."
        }
      )
  }
}
