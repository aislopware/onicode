package expo.modules.onibiometricvault

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal class VaultCoreException(
  val op: String,
  val code: String?,
  override val message: String,
  val twoFactorProviders: List<Int>? = null
) : RuntimeException(
  if (!code.isNullOrEmpty()) {
    "oni_vault_core[$op] ($code): $message"
  } else {
    "oni_vault_core[$op]: $message"
  }
)

internal class MobileVaultEngineException(
  val code: String,
  override val message: String,
  cause: Throwable? = null
) : RuntimeException(message, cause)

internal enum class AndroidKeyProtectionLevel(val wireValue: String) {
  STRONGBOX("strongbox"),
  TEE("tee"),
  TEST_SOFTWARE("test_software");

  companion object {
    fun fromWire(value: String?): AndroidKeyProtectionLevel? =
      entries.firstOrNull { it.wireValue == value }
  }
}

internal data class BiometryCapability(
  val available: Boolean,
  val biometryType: String,
  val secureEnclave: Boolean,
  val permanentlyUnavailable: Boolean = false
)

internal object OniVaultPinValidator {
  private val VALID_COLLECTION_SCOPES = setOf("Excluded", "TierA", "TierB")
  private val VALID_ITEM_TIERS = setOf("TierA", "TierB")

  fun validateCollectionPins(pins: Map<String, String>?): Map<String, String>? {
    if (pins == null) return null
    for ((id, scope) in pins) {
      require(id.isNotBlank()) { "collectionPins key must not be empty" }
      require(VALID_COLLECTION_SCOPES.contains(scope)) {
        "Invalid collection scope '$scope' for '$id' (expected Excluded, TierA, or TierB)"
      }
    }
    return pins
  }

  fun validateItemPins(pins: Map<String, JSONObject>?): Map<String, JSONObject>? {
    if (pins == null) return null
    for ((id, item) in pins) {
      require(id.isNotBlank()) { "itemPins key must not be empty" }
      validateSingleItemPin(id, item)
    }
    return pins
  }

  private fun validateSingleItemPin(id: String, item: JSONObject) {
    val cipherId = item.opt("cipher_id") as? String
    require(!cipherId.isNullOrBlank()) { "itemPins['$id'] is missing required cipher_id" }
    val orgId = item.opt("org_id")
    require(orgId == null || orgId == JSONObject.NULL || (orgId is String && orgId.isNotBlank())) {
      "itemPins['$id'].org_id must be a non-empty string or null"
    }
    val tier = item.opt("pinned_tier") as? String ?: ""
    require(VALID_ITEM_TIERS.contains(tier)) {
      "Invalid item pinned_tier '$tier' for '$id' (expected TierA or TierB)"
    }
    val fieldPins = item.opt("field_pins") as? JSONArray
    require(fieldPins != null) { "itemPins['$id'] is missing required field_pins array" }
    validateFieldPins(id, fieldPins)
    val itemKeyCommit = item.opt("item_key_commit_hex")
    require(itemKeyCommit == null || itemKeyCommit == JSONObject.NULL || itemKeyCommit is String) {
      "itemPins['$id'].item_key_commit_hex must be a string or null"
    }
    val hostPins = item.opt("host_pins") as? JSONArray
    require(hostPins != null) { "itemPins['$id'] is missing required host_pins array" }
    for (i in 0 until hostPins.length()) {
      val host = hostPins.opt(i) as? String
      require(!host.isNullOrBlank()) { "itemPins['$id'].host_pins[$i] must be a non-empty string" }
    }
    val authTemplate = item.opt("auth_template")
    require(authTemplate == null || authTemplate == JSONObject.NULL || authTemplate is String) {
      "itemPins['$id'].auth_template must be a string or null"
    }
    val flags = item.opt("flags_seen") as? JSONObject
    require(flags != null) { "itemPins['$id'] is missing required flags_seen object" }
    for (flagKey in listOf("reprompt", "hide_passwords", "deleted", "frozen")) {
      require(flags.opt(flagKey) is Boolean) {
        "itemPins['$id'].flags_seen.$flagKey must be a boolean"
      }
    }
  }

  private fun validateFieldPins(id: String, fieldPins: JSONArray) {
    for (i in 0 until fieldPins.length()) {
      val fp = fieldPins.opt(i) as? JSONObject
      require(fp != null) { "itemPins['$id'].field_pins[$i] must be an object" }
      val fieldRef = fp.opt("field_ref") as? String
      require(!fieldRef.isNullOrBlank()) {
        "itemPins['$id'].field_pins[$i].field_ref must be a non-empty string"
      }
      val ctHash = fp.opt("ct_hash_hex") as? String
      require(!ctHash.isNullOrBlank()) {
        "itemPins['$id'].field_pins[$i].ct_hash_hex must be a non-empty string"
      }
      val envName = fp.opt("env_name")
      require(envName == null || envName == JSONObject.NULL || envName is String) {
        "itemPins['$id'].field_pins[$i].env_name must be a string or null"
      }
    }
  }
}

internal data class ApproverPublicKeys(
  val approverKeyId: ByteArray,
  val sigPublicKeySec1: ByteArray,
  val revokePublicKeySec1: ByteArray,
  val keyProtection: AndroidKeyProtectionLevel
)

internal data class SignedHardwareResult(
  val signatureRawLowS: ByteArray,
  val publicKeySec1: ByteArray,
  val approverKeyId: ByteArray,
  val keyProtection: AndroidKeyProtectionLevel
)

internal data class PinnedBroker(
  val brokerIdHex: String,
  val brokerEd25519PkB64: String,
  val brokerKemPkB64: String,
  val mode: String,
  val pairedAt: Long
) {
  fun toJson(): JSONObject =
    JSONObject()
      .put("brokerIdHex", brokerIdHex.lowercase())
      .put("brokerEd25519PkB64", brokerEd25519PkB64)
      .put("brokerKemPkB64", brokerKemPkB64)
      .put("mode", mode)
      .put("pairedAt", pairedAt)

  fun toJsMap(): Map<String, Any> =
    mapOf(
      "brokerIdHex" to brokerIdHex.lowercase(),
      "brokerEd25519PkB64" to brokerEd25519PkB64,
      "brokerKemPkB64" to brokerKemPkB64,
      "mode" to mode,
      "pairedAt" to pairedAt
    )

  companion object {
    fun fromJson(obj: JSONObject): PinnedBroker =
      PinnedBroker(
        brokerIdHex = obj.getString("brokerIdHex").lowercase(),
        brokerEd25519PkB64 = obj.getString("brokerEd25519PkB64"),
        brokerKemPkB64 = obj.getString("brokerKemPkB64"),
        mode = obj.optString("mode", "managed"),
        pairedAt = obj.optLong("pairedAt", 0L)
      )
  }
}

internal data class CatalogFieldSummary(
  val name: String,
  val secret: Boolean,
  val kind: Int
) {
  fun toJson(): JSONObject =
    JSONObject().put("name", name).put("secret", secret).put("kind", kind)

  fun toJsMap(): Map<String, Any> =
    mapOf("name" to name, "secret" to secret, "kind" to kind)

  companion object {
    fun fromJson(obj: JSONObject): CatalogFieldSummary =
      CatalogFieldSummary(
        name = obj.getString("name"),
        secret = obj.optBoolean("secret", true),
        kind = obj.optInt("kind", 0)
      )
  }
}

internal data class CatalogItemSummary(
  val itemId: String,
  val name: String,
  val folderName: String?,
  val orgId: String?,
  val orgName: String?,
  val tier: String,
  val hosts: List<String>,
  val fields: List<CatalogFieldSummary>,
  val pinned: Boolean,
  val changedSincePin: Boolean
) {
  fun toJson(): JSONObject =
    JSONObject()
      .put("itemId", itemId)
      .put("name", name)
      .put("folderName", folderName ?: JSONObject.NULL)
      .put("orgId", orgId ?: JSONObject.NULL)
      .put("orgName", orgName ?: JSONObject.NULL)
      .put("tier", tier)
      .put("hosts", JSONArray(hosts))
      .put("fields", JSONArray(fields.map { it.toJson() }))
      .put("pinned", pinned)
      .put("changedSincePin", changedSincePin)

  fun toJsMap(): Map<String, Any?> =
    mapOf(
      "itemId" to itemId,
      "name" to name,
      "folderName" to folderName,
      "orgId" to orgId,
      "orgName" to orgName,
      "tier" to tier,
      "hosts" to hosts,
      "fields" to fields.map { it.toJsMap() },
      "pinned" to pinned,
      "changedSincePin" to changedSincePin
    )

  companion object {
    fun fromJson(obj: JSONObject): CatalogItemSummary =
      CatalogItemSummary(
        itemId = obj.getString("itemId"),
        name = obj.getString("name"),
        folderName = obj.optNullableString("folderName"),
        orgId = obj.optNullableString("orgId"),
        orgName = obj.optNullableString("orgName"),
        tier = obj.optString("tier", "tier_a"),
        hosts = obj.optJSONArray("hosts").toStringList(),
        fields = obj.optJSONArray("fields").mapObjects { CatalogFieldSummary.fromJson(it) },
        pinned = obj.optBoolean("pinned", false),
        changedSincePin = obj.optBoolean("changedSincePin", false)
      )
  }
}

internal data class VaultCollectionSummary(
  val collectionId: String,
  val orgId: String,
  val name: String,
  val hidePasswords: Boolean
) {
  fun toJson(): JSONObject =
    JSONObject()
      .put("collectionId", collectionId)
      .put("orgId", orgId)
      .put("name", name)
      .put("hidePasswords", hidePasswords)

  fun toJsMap(): Map<String, Any> =
    mapOf(
      "collectionId" to collectionId,
      "orgId" to orgId,
      "name" to name,
      "hidePasswords" to hidePasswords
    )

  companion object {
    fun fromJson(obj: JSONObject): VaultCollectionSummary =
      VaultCollectionSummary(
        collectionId = obj.getString("collectionId"),
        orgId = obj.getString("orgId"),
        name = obj.getString("name"),
        hidePasswords = obj.optBoolean("hidePasswords", false)
      )
  }
}

internal data class VaultOrgSummary(
  val orgId: String,
  val name: String,
  val keyCommitHex: String,
  val collections: List<VaultCollectionSummary>
) {
  fun toJson(): JSONObject =
    JSONObject()
      .put("orgId", orgId)
      .put("name", name)
      .put("keyCommitHex", keyCommitHex)
      .put("collections", JSONArray(collections.map { it.toJson() }))

  fun toJsMap(): Map<String, Any> =
    mapOf(
      "orgId" to orgId,
      "name" to name,
      "keyCommitHex" to keyCommitHex,
      "collections" to collections.map { it.toJsMap() }
    )

  companion object {
    fun fromJson(obj: JSONObject): VaultOrgSummary =
      VaultOrgSummary(
        orgId = obj.getString("orgId"),
        name = obj.getString("name"),
        keyCommitHex = obj.getString("keyCommitHex"),
        collections = obj.optJSONArray("collections").mapObjects {
          VaultCollectionSummary.fromJson(it)
        }
      )
  }
}

internal data class DescriptorFieldRef(val kind: Int, val name: String)

internal data class DescriptorItemReq(
  val vault: Int,
  val cipherIdBytes: ByteArray,
  val fields: List<DescriptorFieldRef>
) {
  val boundCipherUuid: String?
    get() = OniVaultCrypto.bytesToUuid(cipherIdBytes)
}

internal data class VerifiedDescriptorPayload(
  val brokerIdBytes: ByteArray,
  val items: List<DescriptorItemReq>
) {
  val brokerIdHex: String
    get() = OniVaultCrypto.hexEncode(brokerIdBytes)
}

internal data class VerifyDescriptorResponse(
  val descHashHex: String,
  val brokerMode: String,
  val compactReason: String,
  val verifiedItems: List<String>,
  val verifiedHosts: List<String>,
  val exposureLabel: String,
  val lifetimeLabel: String,
  val unverifiedAgentNote: String?,
  val sealToB64: String,
  val createdAt: Long,
  val expiresAt: Long,
  val descriptor: VerifiedDescriptorPayload
) {
  fun toJsMap(): Map<String, Any?> =
    mapOf(
      "descHashHex" to descHashHex,
      "brokerMode" to brokerMode,
      "compactReason" to compactReason,
      "verifiedItems" to verifiedItems,
      "verifiedHosts" to verifiedHosts,
      "exposureLabel" to exposureLabel,
      "lifetimeLabel" to lifetimeLabel,
      "unverifiedAgentNote" to unverifiedAgentNote,
      "createdAt" to createdAt,
      "expiresAt" to expiresAt
    )
}

internal data class ParsedPairUri(
  val brokerIdHex: String,
  val brokerEd25519PkB64: String,
  val brokerKemPkB64: String,
  val challengeB64: String?,
  val mode: String?
)

internal data class PreparePairingResponse(
  val payloadCborB64: String,
  val signingMessageB64: String,
  val pairingSas: String
)

internal data class PreparePayloadResponse(
  val payloadCborB64: String,
  val signingMessageB64: String
)

internal data class BitwardenSyncFfiResponse(
  val accountEmail: String? = null,
  val sealedMaintB64: String,
  val sealedScopeB64: String,
  val catalogItems: List<CatalogItemSummary>,
  val organizations: List<VaultOrgSummary>,
  val warnings: List<String>
)

internal data class ApproveFromScopeFfiResponse(
  val descHashHex: String,
  val decisionCborB64: String,
  val signingMessageB64: String,
  val sealedValuesCborB64: List<String>,
  val resolvedItemName: String,
  val resolvedFieldNames: List<String>,
  val compactReason: String,
  val brokerMode: String
)

internal data class PersistedMobileVaultState(
  val version: Int = 2,
  val counter: Long = 0L,
  val deviceIdentifier: String = UUID.randomUUID().toString().lowercase(),
  val initializedKeyProtection: AndroidKeyProtectionLevel? = null,
  val activeBrokerIdHex: String? = null,
  val pinnedBrokers: Map<String, PinnedBroker> = emptyMap(),
  val serverUrl: String? = null,
  val vaultEmail: String? = null,
  val lastSyncedAt: Long? = null,
  val collectionPins: Map<String, String> = emptyMap(),
  val itemPins: Map<String, JSONObject> = emptyMap(),
  val organizations: List<VaultOrgSummary> = emptyList(),
  val pinsRevision: Long = 0L,
  val activeSyncGeneration: Long = 0L,
  val stateRevision: Long = 0L
) {
  fun toJson(): JSONObject {
    val brokersObj = JSONObject()
    for ((id, broker) in pinnedBrokers.toSortedMap()) {
      brokersObj.put(id, broker.toJson())
    }
    val colObj = JSONObject()
    for ((k, v) in collectionPins.toSortedMap()) {
      colObj.put(k, v)
    }
    val itemObj = JSONObject()
    for ((k, v) in itemPins.toSortedMap()) {
      itemObj.put(k, v)
    }
    return JSONObject()
      .put("version", version)
      .put("counter", counter)
      .put("deviceIdentifier", deviceIdentifier)
      .put("initializedKeyProtection", initializedKeyProtection?.wireValue ?: JSONObject.NULL)
      .put("activeBrokerIdHex", activeBrokerIdHex ?: JSONObject.NULL)
      .put("pinnedBrokers", brokersObj)
      .put("serverUrl", serverUrl ?: JSONObject.NULL)
      .put("vaultEmail", vaultEmail ?: JSONObject.NULL)
      .put("lastSyncedAt", lastSyncedAt ?: JSONObject.NULL)
      .put("collectionPins", colObj)
      .put("itemPins", itemObj)
      .put("organizations", JSONArray(organizations.map { it.toJson() }))
      .put("pinsRevision", pinsRevision)
      .put("activeSyncGeneration", activeSyncGeneration)
      .put("stateRevision", stateRevision)
  }

  companion object {
    fun fromJson(obj: JSONObject): PersistedMobileVaultState {
      val brokers = mutableMapOf<String, PinnedBroker>()
      obj.optJSONObject("pinnedBrokers")?.let { map ->
        val keys = map.keys()
        while (keys.hasNext()) {
          val k = keys.next()
          brokers[k.lowercase()] = PinnedBroker.fromJson(map.getJSONObject(k))
        }
      }
      val colPins = obj.optJSONObject("collectionPins").toStringMap()
      val itemPins = obj.optJSONObject("itemPins").toJsonObjectMap()
      val orgs = obj.optJSONArray("organizations").mapObjects { VaultOrgSummary.fromJson(it) }
      val lastSynced = if (obj.has("lastSyncedAt") && !obj.isNull("lastSyncedAt")) {
        obj.getLong("lastSyncedAt")
      } else {
        null
      }
      return PersistedMobileVaultState(
        version = obj.optInt("version", 2),
        counter = obj.optLong("counter", 0L),
        deviceIdentifier = obj.optString(
          "deviceIdentifier",
          UUID.randomUUID().toString().lowercase()
        ),
        initializedKeyProtection = AndroidKeyProtectionLevel.fromWire(
          obj.optNullableString("initializedKeyProtection")
        ),
        activeBrokerIdHex = obj.optNullableString("activeBrokerIdHex"),
        pinnedBrokers = brokers,
        serverUrl = obj.optNullableString("serverUrl"),
        vaultEmail = obj.optNullableString("vaultEmail"),
        lastSyncedAt = lastSynced,
        collectionPins = colPins,
        itemPins = itemPins,
        organizations = orgs,
        pinsRevision = obj.optLong("pinsRevision", 0L),
        activeSyncGeneration = obj.optLong("activeSyncGeneration", 0L),
        stateRevision = obj.optLong("stateRevision", 0L)
      )
    }
  }
}

internal fun JSONObject.optNullableString(key: String): String? =
  if (!has(key) || isNull(key)) null else optString(key)

internal fun JSONArray?.toStringList(): List<String> {
  if (this == null) return emptyList()
  val out = ArrayList<String>(length())
  for (i in 0 until length()) {
    out.add(getString(i))
  }
  return out
}

internal fun JSONArray?.toIntList(): List<Int> {
  if (this == null) return emptyList()
  val out = ArrayList<Int>(length())
  for (i in 0 until length()) {
    out.add(getInt(i))
  }
  return out
}

internal fun JSONArray?.toByteArray(): ByteArray {
  if (this == null) return ByteArray(0)
  val out = ByteArray(length())
  for (i in 0 until length()) {
    out[i] = (getInt(i) and 0xFF).toByte()
  }
  return out
}

internal fun <T> JSONArray?.mapObjects(transform: (JSONObject) -> T): List<T> {
  if (this == null) return emptyList()
  val out = ArrayList<T>(length())
  for (i in 0 until length()) {
    out.add(transform(getJSONObject(i)))
  }
  return out
}

internal fun JSONObject?.toStringMap(): Map<String, String> {
  if (this == null) return emptyMap()
  val out = mutableMapOf<String, String>()
  val iter = keys()
  while (iter.hasNext()) {
    val k = iter.next()
    out[k] = getString(k)
  }
  return out
}

internal fun JSONObject?.toJsonObjectMap(): Map<String, JSONObject> {
  if (this == null) return emptyMap()
  val out = mutableMapOf<String, JSONObject>()
  val iter = keys()
  while (iter.hasNext()) {
    val k = iter.next()
    out[k] = getJSONObject(k)
  }
  return out
}
