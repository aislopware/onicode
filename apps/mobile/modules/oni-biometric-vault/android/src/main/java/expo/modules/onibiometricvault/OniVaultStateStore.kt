package expo.modules.onibiometricvault

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.charset.StandardCharsets
import java.util.UUID

internal data class AndroidVaultIntegrityHooks(
  val stateMacKeyProvider: () -> ByteArray,
  val counterFloorProvider: () -> Long = { 0L },
  val counterFloorUpdater: (Long) -> Unit = {},
  val stateRevFloorProvider: () -> Long = { 0L },
  val stateRevFloorUpdater: (Long) -> Unit = {}
)

/**
 * Persists Keystore-HMAC-authenticated mobile approver state alongside AEAD-sealed Bitwarden
 * keyrings (`sealed_maint.<gen>.b64`, `sealed_scope.<gen>.b64`) under an app-private directory
 * with cross-process `FileChannel.lock()`, atomic temp+fsync+rename, and numbered sync generations.
 */
internal class OniVaultStateStore(
  private val stateDir: File,
  private val hooks: AndroidVaultIntegrityHooks
) {
  companion object {
    private val HMAC_DOMAIN_TAG =
      "onicode/mobile-approver-state/v1\u0000".toByteArray(StandardCharsets.UTF_8)
  }

  private val processLock = Any()
  private val stateFile: File get() = File(stateDir, "state.json")
  private val lockFile: File get() = File(stateDir, "state.lock")

  private fun sealedMaintFile(generation: Long): File =
    if (generation == 0L) {
      File(stateDir, "sealed_maint.b64")
    } else {
      File(stateDir, "sealed_maint.$generation.b64")
    }

  private fun sealedScopeFile(generation: Long): File =
    if (generation == 0L) {
      File(stateDir, "sealed_scope.b64")
    } else {
      File(stateDir, "sealed_scope.$generation.b64")
    }

  private fun ensureStateDirLocked() {
    if (!stateDir.exists() && !stateDir.mkdirs() && !stateDir.isDirectory) {
      throw MobileVaultEngineException(
        "IO_ERROR",
        "Unable to create state directory ${stateDir.path}"
      )
    }
    if (!stateDir.isDirectory) {
      throw MobileVaultEngineException(
        "INSECURE_STATE_DIR",
        "State path ${stateDir.path} is not a directory"
      )
    }
    stateDir.setReadable(true, true)
    stateDir.setWritable(true, true)
    stateDir.setExecutable(true, true)
  }

  private fun <T> withFileLock(body: () -> T): T =
    synchronized(processLock) {
      ensureStateDirLocked()
      RandomAccessFile(lockFile, "rw").use { raf ->
        raf.channel.lock().use {
          body()
        }
      }
    }

  private fun atomicWriteLocked(data: ByteArray, target: File) {
    ensureStateDirLocked()
    val tmp = File(stateDir, ".${target.name}.${UUID.randomUUID()}.tmp")
    try {
      FileOutputStream(tmp).use { fos ->
        fos.write(data)
        fos.fd.sync()
      }
      tmp.setReadable(true, true)
      tmp.setWritable(true, true)
      // Same-directory POSIX rename(2) atomically replaces target without unlinking it first.
      if (!tmp.renameTo(target)) {
        throw IOException("Atomic rename failed for ${target.name}")
      }
    } catch (e: IOException) {
      tmp.delete()
      throw MobileVaultEngineException("IO_ERROR", e.message ?: "State write failed", e)
    }
  }

  private fun encodeStateFile(state: PersistedMobileVaultState): ByteArray {
    val payload = state.toJson().toString().toByteArray(StandardCharsets.UTF_8)
    val macKey = hooks.stateMacKeyProvider()
    val mac = OniVaultCrypto.hmacSha256(macKey, HMAC_DOMAIN_TAG, payload)
    val envelope =
      JSONObject()
        .put("payload_b64", OniVaultCrypto.base64UrlEncode(payload))
        .put("hmac_sha256_b64", OniVaultCrypto.base64UrlEncode(mac))
    return envelope.toString(2).toByteArray(StandardCharsets.UTF_8)
  }

  private fun parseEnvelopeB64Field(envelope: JSONObject, key: String): ByteArray =
    try {
      OniVaultCrypto.base64UrlDecode(envelope.getString(key))
    } catch (e: JSONException) {
      throw MobileVaultEngineException("TAMPERED_STATE", "Malformed $key in state envelope", e)
    } catch (e: IllegalArgumentException) {
      throw MobileVaultEngineException("TAMPERED_STATE", "Malformed $key in state envelope", e)
    }

  private fun parseEnvelopeJson(raw: ByteArray): JSONObject =
    try {
      JSONObject(String(raw, StandardCharsets.UTF_8))
    } catch (e: JSONException) {
      throw MobileVaultEngineException(
        "TAMPERED_STATE",
        "state.json is not a valid HMAC-authenticated envelope",
        e
      )
    }

  private fun decodeStateFile(raw: ByteArray): PersistedMobileVaultState {
    val envelope = parseEnvelopeJson(raw)
    val payload = parseEnvelopeB64Field(envelope, "payload_b64")
    val mac = parseEnvelopeB64Field(envelope, "hmac_sha256_b64")
    val expected = OniVaultCrypto.hmacSha256(hooks.stateMacKeyProvider(), HMAC_DOMAIN_TAG, payload)
    if (!OniVaultCrypto.constantTimeEquals(mac, expected)) {
      throw MobileVaultEngineException(
        "TAMPERED_STATE",
        "HMAC mismatch — state.json was modified outside Onicode"
      )
    }
    return try {
      PersistedMobileVaultState.fromJson(JSONObject(String(payload, StandardCharsets.UTF_8)))
    } catch (e: JSONException) {
      throw MobileVaultEngineException("CORRUPTED_STATE", e.message ?: "Corrupted state JSON", e)
    }
  }

  private fun loadStateLocked(): PersistedMobileVaultState {
    if (!stateFile.exists()) {
      val floor = hooks.counterFloorProvider()
      val revFloor = hooks.stateRevFloorProvider()
      val fresh = PersistedMobileVaultState(counter = floor, stateRevision = revFloor)
      atomicWriteLocked(encodeStateFile(fresh), stateFile)
      return fresh
    }
    val state = decodeStateFile(stateFile.readBytes())
    val floor = hooks.counterFloorProvider()
    if (state.counter < floor) {
      throw MobileVaultEngineException(
        "TAMPERED_STATE",
        "state.json counter ${state.counter} rolled back behind Keystore floor $floor"
      )
    }
    val revFloor = hooks.stateRevFloorProvider()
    if (state.stateRevision < revFloor) {
      throw MobileVaultEngineException(
        "TAMPERED_STATE",
        "state.json revision ${state.stateRevision} rolled back behind Keystore floor $revFloor"
      )
    }
    return state
  }

  private fun persistMutatedStateLocked(
    state: PersistedMobileVaultState,
    onStatePointerCommitted: () -> Unit = {}
  ): PersistedMobileVaultState {
    val revFloor = hooks.stateRevFloorProvider()
    val nextRev = maxOf(state.stateRevision, revFloor) + 1L
    val updated = state.copy(stateRevision = nextRev)
    atomicWriteLocked(encodeStateFile(updated), stateFile)
    onStatePointerCommitted()
    hooks.stateRevFloorUpdater(nextRev)
    return updated
  }

  fun loadState(): PersistedMobileVaultState = withFileLock { loadStateLocked() }

  fun <T> mutateState(body: (PersistedMobileVaultState) -> Pair<PersistedMobileVaultState, T>): T =
    withFileLock {
      val current = loadStateLocked()
      val (updated, result) = body(current)
      persistMutatedStateLocked(updated)
      result
    }

  fun verifyOrRecordKeyProtection(actual: AndroidKeyProtectionLevel) {
    mutateState { state ->
      val existing = state.initializedKeyProtection
      if (existing != null && existing != actual) {
        throw MobileVaultEngineException(
          "KEY_PROTECTION_CHANGED",
          "Key protection tier changed from ${existing.wireValue} to ${actual.wireValue}"
        )
      }
      val next = if (existing == null) state.copy(initializedKeyProtection = actual) else state
      next to Unit
    }
  }

  fun nextCounter(): Long =
    withFileLock {
      val current = loadStateLocked()
      val floor = hooks.counterFloorProvider()
      val next = maxOf(current.counter, floor) + 1L
      persistMutatedStateLocked(current.copy(counter = next))
      hooks.counterFloorUpdater(next)
      next
    }

  fun pinBroker(broker: PinnedBroker, makeActive: Boolean = false) {
    mutateState { state ->
      val nextBrokers = state.pinnedBrokers.toMutableMap()
      val key = broker.brokerIdHex.lowercase()
      nextBrokers[key] = broker.copy(brokerIdHex = key)
      val nextActive =
        if (makeActive || state.activeBrokerIdHex == null) key else state.activeBrokerIdHex
      state.copy(pinnedBrokers = nextBrokers, activeBrokerIdHex = nextActive) to Unit
    }
  }

  fun unpinBroker(brokerIdHex: String) {
    val normalized = brokerIdHex.lowercase()
    mutateState { state ->
      val nextBrokers = state.pinnedBrokers.toMutableMap()
      nextBrokers.remove(normalized)
      val nextActive =
        if (state.activeBrokerIdHex == normalized) {
          nextBrokers.keys.minOrNull()
        } else {
          state.activeBrokerIdHex
        }
      state.copy(pinnedBrokers = nextBrokers, activeBrokerIdHex = nextActive) to Unit
    }
  }

  fun resolvePinnedBroker(
    brokerIdHex: String?,
    requireExplicitWhenMultiple: Boolean = true
  ): PinnedBroker? {
    val state = loadState()
    val trimmed = brokerIdHex?.trim()?.lowercase()
    return when {
      !trimmed.isNullOrEmpty() -> state.pinnedBrokers[trimmed]
      state.pinnedBrokers.size == 1 -> state.pinnedBrokers.values.first()
      !requireExplicitWhenMultiple && state.activeBrokerIdHex != null ->
        state.pinnedBrokers[state.activeBrokerIdHex]
      else -> null
    }
  }

  fun resetStatePreservingCounterFloor() {
    withFileLock {
      stateDir.listFiles()?.forEach { entry ->
        val name = entry.name
        if (name == "state.json" || name.startsWith("sealed_maint") ||
          name.startsWith("sealed_scope")
        ) {
          entry.delete()
        }
      }
      val floor = hooks.counterFloorProvider()
      val revFloor = hooks.stateRevFloorProvider()
      val fresh = PersistedMobileVaultState(counter = floor, stateRevision = revFloor)
      persistMutatedStateLocked(fresh)
    }
  }

  fun commitSyncGeneration(
    sealedMaintB64: String,
    sealedScopeB64: String,
    mutate: (PersistedMobileVaultState) -> PersistedMobileVaultState
  ) {
    withFileLock {
      val current = loadStateLocked()
      val prevGen = current.activeSyncGeneration
      val nextGen = prevGen + 1L
      val updated = mutate(current).copy(activeSyncGeneration = nextGen)
      val nextMaint = sealedMaintFile(nextGen)
      val nextScope = sealedScopeFile(nextGen)
      var statePointerInstalled = false
      try {
        atomicWriteLocked(sealedMaintB64.toByteArray(StandardCharsets.UTF_8), nextMaint)
        atomicWriteLocked(sealedScopeB64.toByteArray(StandardCharsets.UTF_8), nextScope)
        persistMutatedStateLocked(updated) { statePointerInstalled = true }
      } catch (e: MobileVaultEngineException) {
        if (!statePointerInstalled) {
          nextMaint.delete()
          nextScope.delete()
        }
        throw e
      } catch (e: IOException) {
        if (!statePointerInstalled) {
          nextMaint.delete()
          nextScope.delete()
        }
        throw e
      }
      if (prevGen > 0L && prevGen != nextGen) {
        sealedMaintFile(prevGen).delete()
        sealedScopeFile(prevGen).delete()
      }
    }
  }

  fun loadSealedMaintB64(): String? =
    withFileLock {
      val state = loadStateLocked()
      val file = sealedMaintFile(state.activeSyncGeneration)
      if (!file.exists()) null else file.readText(StandardCharsets.UTF_8).trim()
    }

  fun loadSealedScopeB64(): String? =
    withFileLock {
      val state = loadStateLocked()
      val file = sealedScopeFile(state.activeSyncGeneration)
      if (!file.exists()) null else file.readText(StandardCharsets.UTF_8).trim()
    }
}
