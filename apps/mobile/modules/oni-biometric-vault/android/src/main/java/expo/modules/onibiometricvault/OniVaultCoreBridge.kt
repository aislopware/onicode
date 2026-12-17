package expo.modules.onibiometricvault

import org.json.JSONArray
import org.json.JSONObject

/**
 * JNI entry point bound directly to `Java_expo_modules_onibiometricvault_OniVaultCoreBridge_nativeCall`
 * inside `liboni_vault_core.so`. Kept intact under R8 via `consumer-rules.pro`.
 */
object OniVaultCoreBridge {
  init {
    System.loadLibrary("oni_vault_core")
  }

  @JvmStatic
  external fun nativeCall(op: String, reqJson: String): String
}

internal interface VaultCoreTransport {
  fun callRaw(op: String, reqJson: String): String
}

internal class JniVaultCoreTransport : VaultCoreTransport {
  override fun callRaw(op: String, reqJson: String): String =
    OniVaultCoreBridge.nativeCall(op, reqJson)
}

internal data class PreparePairingParams(
  val brokerIdHex: String,
  val brokerEd25519PkB64: String,
  val brokerKemPkB64: String,
  val challengeB64: String,
  val apprKeyIdB64: String,
  val sigPkSec1B64: String,
  val revokePkSec1B64: String,
  val deviceLabel: String,
  val signedAt: Long
)

internal data class BitwardenSyncParams(
  val serverUrl: String,
  val deviceIdentifier: String,
  val deviceName: String,
  val authJson: JSONObject,
  val kMaintB64: String,
  val kScopeB64: String,
  val existingSealedMaintB64: String?,
  val existingSealedScopeB64: String?,
  val collectionPins: Map<String, String>,
  val itemPins: Map<String, JSONObject>,
  val extraCaPem: String?,
  val allowLoopbackHttp: Boolean
)

internal data class ApproveFromScopeParams(
  val brokerEd25519PkB64: String,
  val signedDescriptorB64: String,
  val allowDevTag: Boolean,
  val kScopeB64: String,
  val sealedScopeB64: String,
  val apprKeyIdB64: String,
  val counter: Long,
  val signedAt: Long,
  val verdict: Int,
  val selectedCipherId: String?,
  val selectedFieldNames: List<String>?,
  val acknowledgeChanged: Boolean
)

internal data class PrepareAdminActionParams(
  val brokerIdHex: String,
  val apprKeyIdB64: String,
  val counter: Long,
  val signedAt: Long,
  val action: String,
  val targetId: String?
)

internal class OniVaultCoreClient(
  private val transport: VaultCoreTransport = JniVaultCoreTransport()
) {
  companion object {
    const val ABI_VERSION: Int = 1
  }

  private fun invoke(op: String, payload: JSONObject): JSONObject {
    val raw = transport.callRaw(op, payload.toString())
    val envelope = JSONObject(raw)
    if (!envelope.optBoolean("ok", false)) {
      val code = envelope.optNullableString("code")
      val msg = envelope.optString("error", "Unknown oni_vault_core error")
      val providers = if (envelope.has("two_factor_providers") &&
        !envelope.isNull("two_factor_providers")
      ) {
        envelope.getJSONArray("two_factor_providers").toIntList()
      } else {
        null
      }
      throw VaultCoreException(op = op, code = code, message = msg, twoFactorProviders = providers)
    }
    return envelope.getJSONObject("data")
  }

  fun parsePairUri(uri: String): ParsedPairUri {
    val data = invoke("parse_pair_uri", JSONObject().put("uri", uri))
    return ParsedPairUri(
      brokerIdHex = data.getString("broker_id_hex").lowercase(),
      brokerEd25519PkB64 = data.getString("broker_ed25519_pk_b64"),
      brokerKemPkB64 = data.getString("broker_kem_pk_b64"),
      challengeB64 = data.optNullableString("challenge_b64"),
      mode = data.optNullableString("mode")
    )
  }

  fun verifyEd25519(
    brokerEd25519PkB64: String,
    domainTag: String,
    payloadB64: String,
    sigB64: String
  ): Boolean {
    val req =
      JSONObject()
        .put("broker_ed25519_pk_b64", brokerEd25519PkB64)
        .put("domain_tag", domainTag)
        .put("payload_b64", payloadB64)
        .put("sig_b64", sigB64)
    return invoke("verify_ed25519", req).optBoolean("valid", false)
  }

  fun preparePairing(params: PreparePairingParams): PreparePairingResponse {
    val req =
      JSONObject()
        .put("broker_id_hex", params.brokerIdHex)
        .put("broker_ed25519_pk_b64", params.brokerEd25519PkB64)
        .put("broker_kem_pk_b64", params.brokerKemPkB64)
        .put("challenge_b64", params.challengeB64)
        .put("appr_key_id_b64", params.apprKeyIdB64)
        .put("sig_pk_sec1_b64", params.sigPkSec1B64)
        .put("revoke_pk_sec1_b64", params.revokePkSec1B64)
        .put("device_label", params.deviceLabel)
        .put("signed_at", params.signedAt)
    val data = invoke("prepare_pairing", req)
    return PreparePairingResponse(
      payloadCborB64 = data.getString("payload_cbor_b64"),
      signingMessageB64 = data.getString("signing_message_b64"),
      pairingSas = data.getString("pairing_sas")
    )
  }

  fun assemblePairing(payloadCborB64: String, ecdsaSigRawLowSB64: String): String {
    val req =
      JSONObject()
        .put("payload_cbor_b64", payloadCborB64)
        .put("ecdsa_sig_raw_low_s_b64", ecdsaSigRawLowSB64)
    return invoke("assemble_pairing", req).getString("signed_cbor_b64")
  }

  fun verifyAndSummarize(
    brokerEd25519PkB64: String,
    signedDescriptorB64: String,
    decryptedItemNames: List<String> = emptyList(),
    allowDevTag: Boolean = false
  ): VerifyDescriptorResponse {
    val req =
      JSONObject()
        .put("broker_ed25519_pk_b64", brokerEd25519PkB64)
        .put("signed_descriptor_b64", signedDescriptorB64)
        .put("decrypted_item_names", JSONArray(decryptedItemNames))
        .put("allow_dev_tag", allowDevTag)
    val data = invoke("verify_and_summarize", req)
    val descObj = data.getJSONObject("descriptor")
    val items = descObj.optJSONArray("items").mapObjects { itemObj ->
      DescriptorItemReq(
        vault = itemObj.optInt("vault", 0),
        cipherIdBytes = itemObj.optJSONArray("cipher_id").toByteArray(),
        fields = itemObj.optJSONArray("fields").mapObjects { f ->
          DescriptorFieldRef(kind = f.optInt("kind", 0), name = f.getString("name"))
        }
      )
    }
    return VerifyDescriptorResponse(
      descHashHex = data.getString("desc_hash_hex"),
      brokerMode = data.getString("broker_mode"),
      compactReason = data.getString("compact_reason"),
      verifiedItems = data.optJSONArray("verified_items").toStringList(),
      verifiedHosts = data.optJSONArray("verified_hosts").toStringList(),
      exposureLabel = data.getString("exposure_label"),
      lifetimeLabel = data.getString("lifetime_label"),
      unverifiedAgentNote = data.optNullableString("unverified_agent_note"),
      sealToB64 = data.getString("seal_to_b64"),
      createdAt = data.getLong("created_at"),
      expiresAt = data.getLong("expires_at"),
      descriptor = VerifiedDescriptorPayload(
        brokerIdBytes = descObj.optJSONArray("broker_id").toByteArray(),
        items = items
      )
    )
  }

  fun bitwardenSync(params: BitwardenSyncParams): BitwardenSyncFfiResponse {
    val colObj = JSONObject()
    for ((k, v) in params.collectionPins) colObj.put(k, v)
    val itemObj = JSONObject()
    for ((k, v) in params.itemPins) itemObj.put(k, v)

    val req =
      JSONObject()
        .put("server_url", params.serverUrl)
        .put("device_identifier", params.deviceIdentifier)
        .put("device_name", params.deviceName)
        .put("auth", params.authJson)
        .put("k_maint_b64", params.kMaintB64)
        .put("k_scope_b64", params.kScopeB64)
        .put("existing_sealed_maint_b64", params.existingSealedMaintB64 ?: JSONObject.NULL)
        .put("existing_sealed_scope_b64", params.existingSealedScopeB64 ?: JSONObject.NULL)
        .put("collection_pins", colObj)
        .put("item_pins", itemObj)
        .put("extra_ca_pem", params.extraCaPem ?: JSONObject.NULL)
        .put("allow_loopback_http", params.allowLoopbackHttp)
    val data = invoke("bitwarden_sync", req)
    return BitwardenSyncFfiResponse(
      accountEmail = data.optNullableString("account_email"),
      sealedMaintB64 = data.getString("sealed_maint_b64"),
      sealedScopeB64 = data.getString("sealed_scope_b64"),
      catalogItems = data.optJSONArray("catalog_items").mapObjects {
        CatalogItemSummary.fromJson(it)
      },
      organizations = data.optJSONArray("organizations").mapObjects {
        VaultOrgSummary.fromJson(it)
      },
      warnings = data.optJSONArray("warnings").toStringList()
    )
  }

  fun listScopeItems(kScopeB64: String, sealedScopeB64: String): List<CatalogItemSummary> {
    val req =
      JSONObject()
        .put("k_scope_b64", kScopeB64)
        .put("sealed_scope_b64", sealedScopeB64)
    val data = invoke("list_scope_items", req)
    return data.optJSONArray("items").mapObjects { CatalogItemSummary.fromJson(it) }
  }

  fun approveFromScope(params: ApproveFromScopeParams): ApproveFromScopeFfiResponse {
    val req =
      JSONObject()
        .put("broker_ed25519_pk_b64", params.brokerEd25519PkB64)
        .put("signed_descriptor_b64", params.signedDescriptorB64)
        .put("allow_dev_tag", params.allowDevTag)
        .put("k_scope_b64", params.kScopeB64)
        .put("sealed_scope_b64", params.sealedScopeB64)
        .put("appr_key_id_b64", params.apprKeyIdB64)
        .put("counter", params.counter)
        .put("signed_at", params.signedAt)
        .put("verdict", params.verdict)
        .put("selected_cipher_id", params.selectedCipherId ?: JSONObject.NULL)
        .put(
          "selected_field_names",
          if (params.selectedFieldNames !=
            null
          ) {
            JSONArray(params.selectedFieldNames)
          } else {
            JSONObject.NULL
          }
        )
        .put("unix_time_secs", params.signedAt)
        .put("acknowledge_changed", params.acknowledgeChanged)
    val data = invoke("approve_from_scope", req)
    return ApproveFromScopeFfiResponse(
      descHashHex = data.getString("desc_hash_hex"),
      decisionCborB64 = data.getString("decision_cbor_b64"),
      signingMessageB64 = data.getString("signing_message_b64"),
      sealedValuesCborB64 = data.optJSONArray("sealed_values_cbor_b64").toStringList(),
      resolvedItemName = data.getString("resolved_item_name"),
      resolvedFieldNames = data.optJSONArray("resolved_field_names").toStringList(),
      compactReason = data.getString("compact_reason"),
      brokerMode = data.getString("broker_mode")
    )
  }

  fun assembleSignedDecision(
    decisionCborB64: String,
    ecdsaSigRawLowSB64: String,
    sealedValuesCborB64: List<String>
  ): String {
    val req =
      JSONObject()
        .put("decision_cbor_b64", decisionCborB64)
        .put("ecdsa_sig_raw_low_s_b64", ecdsaSigRawLowSB64)
        .put("sealed_values_cbor_b64", JSONArray(sealedValuesCborB64))
    return invoke("assemble_signed_decision", req).getString("signed_decision_b64")
  }

  fun prepareCatalogPublish(
    brokerIdHex: String,
    apprKeyIdB64: String,
    counter: Long,
    signedAt: Long,
    catalogJson: String
  ): PreparePayloadResponse {
    val req =
      JSONObject()
        .put("broker_id_hex", brokerIdHex)
        .put("appr_key_id_b64", apprKeyIdB64)
        .put("counter", counter)
        .put("signed_at", signedAt)
        .put("catalog_json", catalogJson)
    val data = invoke("prepare_catalog_publish", req)
    return PreparePayloadResponse(
      payloadCborB64 = data.getString("payload_cbor_b64"),
      signingMessageB64 = data.getString("signing_message_b64")
    )
  }

  fun assembleCatalogPublish(payloadCborB64: String, ecdsaSigRawLowSB64: String): String {
    val req =
      JSONObject()
        .put("payload_cbor_b64", payloadCborB64)
        .put("ecdsa_sig_raw_low_s_b64", ecdsaSigRawLowSB64)
    return invoke("assemble_catalog_publish", req).getString("signed_cbor_b64")
  }

  fun prepareOvernightPass(
    brokerIdHex: String,
    apprKeyIdB64: String,
    counter: Long,
    signedAt: Long,
    maxSecs: Long
  ): PreparePayloadResponse {
    val req =
      JSONObject()
        .put("broker_id_hex", brokerIdHex)
        .put("appr_key_id_b64", apprKeyIdB64)
        .put("counter", counter)
        .put("signed_at", signedAt)
        .put("max_secs", maxSecs)
    val data = invoke("prepare_overnight_pass", req)
    return PreparePayloadResponse(
      payloadCborB64 = data.getString("payload_cbor_b64"),
      signingMessageB64 = data.getString("signing_message_b64")
    )
  }

  fun assembleOvernightPass(payloadCborB64: String, ecdsaSigRawLowSB64: String): String {
    val req =
      JSONObject()
        .put("payload_cbor_b64", payloadCborB64)
        .put("ecdsa_sig_raw_low_s_b64", ecdsaSigRawLowSB64)
    return invoke("assemble_overnight_pass", req).getString("signed_cbor_b64")
  }

  fun prepareAdminAction(params: PrepareAdminActionParams): PreparePayloadResponse {
    val req =
      JSONObject()
        .put("broker_id_hex", params.brokerIdHex)
        .put("appr_key_id_b64", params.apprKeyIdB64)
        .put("counter", params.counter)
        .put("signed_at", params.signedAt)
        .put("action", params.action)
        .put("target_id", params.targetId ?: JSONObject.NULL)
    val data = invoke("prepare_admin_action", req)
    return PreparePayloadResponse(
      payloadCborB64 = data.getString("payload_cbor_b64"),
      signingMessageB64 = data.getString("signing_message_b64")
    )
  }

  fun assembleAdminAction(
    payloadCborB64: String,
    ecdsaSigRawLowSB64: String,
    keyRole: Int
  ): String {
    val req =
      JSONObject()
        .put("payload_cbor_b64", payloadCborB64)
        .put("ecdsa_sig_raw_low_s_b64", ecdsaSigRawLowSB64)
        .put("key_role", keyRole)
    return invoke("assemble_admin_action", req).getString("signed_cbor_b64")
  }
}
