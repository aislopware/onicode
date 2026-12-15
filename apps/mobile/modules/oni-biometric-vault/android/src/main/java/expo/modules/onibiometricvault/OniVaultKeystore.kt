package expo.modules.onibiometricvault

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.security.GeneralSecurityException
import java.security.InvalidAlgorithmParameterException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * AndroidKeyStore (StrongBox with TEE fallback) signer and AES-256-GCM AAD-bound wrapped
 * symmetric key store under `noBackupFilesDir` for `K_sig`, `K_revoke`, `K_maint`, `K_scope`,
 * `K_state`, and the rollback-resistant monotonic counter floor.
 */
internal class OniVaultKeystore(
  private val context: Context,
  private val activityProvider: () -> FragmentActivity?,
  private val workerExecutor: ExecutorService
) : AndroidVaultSigner {
  companion object {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val SIG_KEY_ALIAS = "dev.aislopware.onicode.approver.sig.p256"
    private const val REVOKE_KEY_ALIAS = "dev.aislopware.onicode.approver.revoke.p256"
    private const val WRAP_KEY_ALIAS = "dev.aislopware.onicode.approver.wrap.aes256"
    private const val SIG_PROTECTION_BLOB = "sig.protection"
    private const val COUNTER_FLOOR_BLOB = "counter.floor"
    private const val STATE_REV_FLOOR_BLOB = "state.rev.floor"
    private const val BLOB_AAD_PREFIX = "oni-approver-blob/v1:"
    private const val GCM_IV_LEN = 12
    private const val GCM_TAG_BITS = 128
    private const val ANDROID_15_API_LEVEL = 35
  }

  private data class HardwareSignContext(
    val unlockedSig: Signature,
    val publicKeySec1: ByteArray,
    val keyId: ByteArray,
    val protection: AndroidKeyProtectionLevel,
    val prepareMessage: () -> ByteArray
  )

  private val keyLock = Any()
  private val promptActive = AtomicBoolean(false)
  private val keysDir: File
    get() = File(File(context.noBackupFilesDir, "oni-approver"), "keys")

  private fun openKeyStore(): KeyStore =
    KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }

  private fun hasStrongBoxFeature(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

  @Suppress("DEPRECATION")
  private fun inspectKeyProtection(privateKey: PrivateKey): AndroidKeyProtectionLevel {
    val factory = KeyFactory.getInstance(privateKey.algorithm, KEYSTORE_PROVIDER)
    val info = factory.getKeySpec(privateKey, KeyInfo::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      return when (info.securityLevel) {
        KeyProperties.SECURITY_LEVEL_STRONGBOX -> AndroidKeyProtectionLevel.STRONGBOX
        KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT,
        KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> AndroidKeyProtectionLevel.TEE
        else ->
          throw MobileVaultEngineException(
            "HARDWARE_KEYSTORE_REQUIRED",
            "Software-backed Android Keystore keys are not permitted."
          )
      }
    }
    if (!info.isInsideSecureHardware) {
      throw MobileVaultEngineException(
        "HARDWARE_KEYSTORE_REQUIRED",
        "Hardware-backed Android Keystore (TEE or StrongBox) is required."
      )
    }
    // Below API 31, never overstate STRONGBOX when the persisted provisioning blob is absent.
    return readPersistedSigProtection() ?: AndroidKeyProtectionLevel.TEE
  }

  private fun readPersistedSigProtection(): AndroidKeyProtectionLevel? {
    val file = File(keysDir, "$SIG_PROTECTION_BLOB.gcm")
    if (!file.exists()) return null
    val raw = unwrapBlob(SIG_PROTECTION_BLOB, file.readBytes())
    val value = String(raw, StandardCharsets.UTF_8)
    return AndroidKeyProtectionLevel.fromWire(value)
  }

  private fun writePersistedSigProtection(level: AndroidKeyProtectionLevel) {
    val file = File(keysDir, "$SIG_PROTECTION_BLOB.gcm")
    writeWrappedBlob(file, SIG_PROTECTION_BLOB, level.wireValue.toByteArray(StandardCharsets.UTF_8))
  }

  override fun probeBiometry(): BiometryCapability {
    val bm = BiometricManager.from(context)
    val status = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
    val available = status == BiometricManager.BIOMETRIC_SUCCESS
    val permanentlyUnavailable =
      status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED ||
        status == BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE
    return BiometryCapability(
      available = available,
      biometryType = if (available) "biometric_strong" else "unavailable",
      secureEnclave = hasStrongBoxFeature(),
      permanentlyUnavailable = permanentlyUnavailable
    )
  }

  override fun probeKeyProtection(): AndroidKeyProtectionLevel? =
    synchronized(keyLock) {
      val ks = openKeyStore()
      if (!ks.containsAlias(SIG_KEY_ALIAS)) {
        null
      } else {
        val existingKey = ks.getKey(SIG_KEY_ALIAS, null) as? PrivateKey
        existingKey?.let { inspectKeyProtection(it) }
      }
    }

  override fun publicKeys(): ApproverPublicKeys =
    synchronized(keyLock) {
      val ks = openKeyStore()
      ensureEcKey(ks, SIG_KEY_ALIAS, requireBiometric = true)
      ensureEcKey(ks, REVOKE_KEY_ALIAS, requireBiometric = false)
      val sigPriv = ks.getKey(SIG_KEY_ALIAS, null) as PrivateKey
      val sigPub = ks.getCertificate(SIG_KEY_ALIAS).publicKey as ECPublicKey
      val revokePub = ks.getCertificate(REVOKE_KEY_ALIAS).publicKey as ECPublicKey
      val sigSec1 = OniVaultCrypto.ecPublicKeyToSec1(sigPub)
      val revokeSec1 = OniVaultCrypto.ecPublicKeyToSec1(revokePub)
      ApproverPublicKeys(
        approverKeyId = OniVaultCrypto.approverKeyId(sigSec1),
        sigPublicKeySec1 = sigSec1,
        revokePublicKeySec1 = revokeSec1,
        keyProtection = inspectKeyProtection(sigPriv)
      )
    }

  override fun resetSigningIdentity() {
    synchronized(keyLock) {
      val ks = openKeyStore()
      if (ks.containsAlias(SIG_KEY_ALIAS)) ks.deleteEntry(SIG_KEY_ALIAS)
      if (ks.containsAlias(REVOKE_KEY_ALIAS)) ks.deleteEntry(REVOKE_KEY_ALIAS)
      val protFile = File(keysDir, "$SIG_PROTECTION_BLOB.gcm")
      if (protFile.exists()) protFile.delete()
    }
  }

  private fun mapBiometricAuthError(errorCode: Int): String =
    when (errorCode) {
      BiometricPrompt.ERROR_USER_CANCELED,
      BiometricPrompt.ERROR_NEGATIVE_BUTTON,
      BiometricPrompt.ERROR_CANCELED -> "AUTH_CANCELLED"
      BiometricPrompt.ERROR_LOCKOUT,
      BiometricPrompt.ERROR_LOCKOUT_PERMANENT -> "BIOMETRY_LOCKOUT"
      BiometricPrompt.ERROR_NO_BIOMETRICS,
      BiometricPrompt.ERROR_HW_NOT_PRESENT,
      BiometricPrompt.ERROR_HW_UNAVAILABLE -> "BIOMETRY_UNAVAILABLE"
      else -> "BIOMETRY_ERROR"
    }

  private fun buildPromptInfo(prompt: BiometricPromptCopy): BiometricPrompt.PromptInfo =
    BiometricPrompt.PromptInfo.Builder()
      .setTitle(prompt.title)
      .setSubtitle(prompt.subtitle)
      .setDescription(prompt.description)
      .setNegativeButtonText("Decline")
      .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
      .build()

  private fun acquirePromptActivity(onError: (String, String) -> Unit): FragmentActivity? {
    val activity = activityProvider()
    return when {
      activity == null || activity.isFinishing || activity.isDestroyed -> {
        onError("NO_ACTIVITY", "FragmentActivity unavailable for biometric prompt.")
        null
      }
      !promptActive.compareAndSet(false, true) -> {
        onError("BIOMETRY_BUSY", "Another biometric prompt is already active.")
        null
      }
      else -> activity
    }
  }

  override fun runWithBiometricPresence(
    prompt: BiometricPromptCopy,
    onApproved: () -> Unit,
    onError: (String, String) -> Unit
  ) {
    val activity = acquirePromptActivity(onError) ?: return
    val settled = AtomicBoolean(false)
    val failOnce: (String, String) -> Unit = { code, msg ->
      if (settled.compareAndSet(false, true)) {
        promptActive.set(false)
        onError(code, msg)
      }
    }
    val mainExecutor = ContextCompat.getMainExecutor(activity)
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) {
        failOnce("NO_ACTIVITY", "FragmentActivity finished before biometric prompt could open.")
        return@runOnUiThread
      }
      val callback =
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            if (!settled.compareAndSet(false, true)) return
            promptActive.set(false)
            workerExecutor.execute {
              runSafely(onError) { onApproved() }
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            failOnce(mapBiometricAuthError(errorCode), errString.toString())
          }
        }
      try {
        BiometricPrompt(activity, mainExecutor, callback).authenticate(buildPromptInfo(prompt))
      } catch (e: IllegalStateException) {
        failOnce("BIOMETRY_ERROR", e.message ?: "Failed to show biometric prompt")
      } catch (e: IllegalArgumentException) {
        failOnce("BIOMETRY_ERROR", e.message ?: "Invalid biometric prompt configuration")
      }
    }
  }

  override fun signWithBiometricSigKey(
    prompt: BiometricPromptCopy,
    prepareMessage: () -> ByteArray,
    onSigned: (SignedHardwareResult) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val activity = acquirePromptActivity(onError) ?: return
    val initialized =
      initSigKeySignature { code, msg ->
        promptActive.set(false)
        onError(code, msg)
      }
        ?: return
    val (signature, publicKeySec1, protection) = initialized
    val keyId = OniVaultCrypto.approverKeyId(publicKeySec1)
    val settled = AtomicBoolean(false)
    val failOnce: (String, String) -> Unit = { code, msg ->
      if (settled.compareAndSet(false, true)) {
        promptActive.set(false)
        onError(code, msg)
      }
    }
    val mainExecutor = ContextCompat.getMainExecutor(activity)

    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) {
        failOnce("NO_ACTIVITY", "FragmentActivity finished before biometric prompt could open.")
        return@runOnUiThread
      }
      val callback =
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            if (!settled.compareAndSet(false, true)) return
            promptActive.set(false)
            val unlockedSig = result.cryptoObject?.signature
            if (unlockedSig == null) {
              onError("SIGN_FAILED", "BiometricPrompt returned without hardware CryptoObject.")
              return
            }
            val signCtx =
              HardwareSignContext(
                unlockedSig = unlockedSig,
                publicKeySec1 = publicKeySec1,
                keyId = keyId,
                protection = protection,
                prepareMessage = prepareMessage
              )
            workerExecutor.execute { finishHardwareSign(signCtx, onSigned, onError) }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            failOnce(mapBiometricAuthError(errorCode), errString.toString())
          }
        }
      try {
        BiometricPrompt(activity, mainExecutor, callback)
          .authenticate(buildPromptInfo(prompt), BiometricPrompt.CryptoObject(signature))
      } catch (e: IllegalStateException) {
        failOnce("BIOMETRY_ERROR", e.message ?: "Failed to show hardware biometric prompt")
      } catch (e: IllegalArgumentException) {
        failOnce("BIOMETRY_ERROR", e.message ?: "Invalid hardware biometric prompt configuration")
      }
    }
  }

  @Suppress("TooGenericExceptionCaught")
  private fun initSigKeySignature(
    onError: (String, String) -> Unit
  ): Triple<Signature, ByteArray, AndroidKeyProtectionLevel>? =
    synchronized(keyLock) {
      try {
        val ks = openKeyStore()
        ensureEcKey(ks, SIG_KEY_ALIAS, requireBiometric = true)
        val privateKey = ks.getKey(SIG_KEY_ALIAS, null) as PrivateKey
        val ecPub = ks.getCertificate(SIG_KEY_ALIAS).publicKey as ECPublicKey
        val sec1 = OniVaultCrypto.ecPublicKeyToSec1(ecPub)
        val protection = inspectKeyProtection(privateKey)
        val sig = Signature.getInstance("SHA256withECDSA").apply { initSign(privateKey) }
        Triple(sig, sec1, protection)
      } catch (_: KeyPermanentlyInvalidatedException) {
        onError(
          "KEY_INVALIDATED",
          "Biometric key was invalidated after enrollment change. Reset identity and re-pair."
        )
        null
      } catch (e: LinkageError) {
        val (code, msg) = classifyVaultThrowable(e)
        onError(code, msg)
        null
      } catch (e: Exception) {
        val (code, msg) = classifyVaultThrowable(e)
        onError(if (code == "SECURITY_ERROR") "SIGN_INIT_FAILED" else code, msg)
        null
      }
    }

  private fun finishHardwareSign(
    ctx: HardwareSignContext,
    onSigned: (SignedHardwareResult) -> Unit,
    onError: (String, String) -> Unit
  ) {
    runSafely(onError) {
      val message = ctx.prepareMessage()
      ctx.unlockedSig.update(message)
      val rawLowS = OniVaultCrypto.derToRawLowS(ctx.unlockedSig.sign())
      onSigned(
        SignedHardwareResult(
          signatureRawLowS = rawLowS,
          publicKeySec1 = ctx.publicKeySec1,
          approverKeyId = ctx.keyId,
          keyProtection = ctx.protection
        )
      )
    }
  }

  @Suppress("TooGenericExceptionCaught")
  private fun runSafely(onError: (String, String) -> Unit, block: () -> Unit) {
    try {
      block()
    } catch (e: LinkageError) {
      val (code, msg) = classifyVaultThrowable(e)
      onError(code, msg)
    } catch (e: Exception) {
      val (code, msg) = classifyVaultThrowable(e)
      onError(if (code == "SECURITY_ERROR") "SIGN_FAILED" else code, msg)
    }
  }

  override fun signPresenceFreeRevocation(message: ByteArray): SignedHardwareResult =
    synchronized(keyLock) {
      val ks = openKeyStore()
      ensureEcKey(ks, REVOKE_KEY_ALIAS, requireBiometric = false)
      val privateKey = ks.getKey(REVOKE_KEY_ALIAS, null) as PrivateKey
      val revokePub = ks.getCertificate(REVOKE_KEY_ALIAS).publicKey as ECPublicKey
      val sec1 = OniVaultCrypto.ecPublicKeyToSec1(revokePub)
      val sig =
        Signature.getInstance("SHA256withECDSA").apply {
          initSign(privateKey)
          update(message)
        }
      val rawLowS = OniVaultCrypto.derToRawLowS(sig.sign())
      SignedHardwareResult(
        signatureRawLowS = rawLowS,
        publicKeySec1 = sec1,
        approverKeyId = OniVaultCrypto.approverKeyId(sec1),
        keyProtection = inspectKeyProtection(privateKey)
      )
    }

  override fun loadOrCreateMaintKey(): ByteArray = loadOrCreateWrappedKey("maint.aes256")

  override fun loadOrCreateScopeKey(): ByteArray = loadOrCreateWrappedKey("scope.aes256")

  override fun loadOrCreateStateMacKey(): ByteArray = loadOrCreateWrappedKey("state.hmac256")

  override fun loadCounterFloor(): Long = loadLongFloor(COUNTER_FLOOR_BLOB)

  override fun advanceCounterFloor(counter: Long) = advanceLongFloor(COUNTER_FLOOR_BLOB, counter)

  override fun loadStateRevisionFloor(): Long = loadLongFloor(STATE_REV_FLOOR_BLOB)

  override fun advanceStateRevisionFloor(revision: Long) =
    advanceLongFloor(STATE_REV_FLOOR_BLOB, revision)

  private fun loadLongFloor(blobName: String): Long =
    synchronized(keyLock) {
      val file = File(keysDir, "$blobName.gcm")
      if (!file.exists()) {
        0L
      } else {
        val raw = unwrapBlob(blobName, file.readBytes())
        if (raw.size != 8) {
          throw MobileVaultEngineException(
            "TAMPERED_STATE",
            "Floor blob '$blobName' has invalid length (${raw.size} bytes)."
          )
        }
        ByteBuffer.wrap(raw).long
      }
    }

  private fun advanceLongFloor(blobName: String, value: Long) {
    synchronized(keyLock) {
      val current = loadLongFloor(blobName)
      if (value <= current) return
      val raw = ByteBuffer.allocate(8).putLong(value).array()
      writeWrappedBlob(File(keysDir, "$blobName.gcm"), blobName, raw)
    }
  }

  private fun loadOrCreateWrappedKey(name: String): ByteArray =
    synchronized(keyLock) {
      val file = File(keysDir, "$name.gcm")
      if (file.exists()) {
        val unwrapped = unwrapBlob(name, file.readBytes())
        if (unwrapped.size != 32) {
          throw MobileVaultEngineException(
            "CORRUPTED_KEY",
            "Wrapped key '$name' has invalid length"
          )
        }
        unwrapped
      } else {
        val fresh = ByteArray(32)
        SecureRandom().nextBytes(fresh)
        writeWrappedBlob(file, name, fresh)
        fresh
      }
    }

  private fun ensureWrappingKey(): SecretKey {
    val ks = openKeyStore()
    if (ks.containsAlias(WRAP_KEY_ALIAS)) {
      return ks.getKey(WRAP_KEY_ALIAS, null) as SecretKey
    }
    val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
    val builder =
      KeyGenParameterSpec.Builder(
        WRAP_KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
    // Android 12–14 have an AOSP bug where removing the lock screen deletes
    // `setUnlockedDeviceRequired(true)` keys, breaking floor recovery after re-enrollment.
    if (Build.VERSION.SDK_INT >= ANDROID_15_API_LEVEL) {
      builder.setUnlockedDeviceRequired(true)
    }
    val strongBoxKey =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && hasStrongBoxFeature()) {
        try {
          builder.setIsStrongBoxBacked(true)
          kg.init(builder.build())
          kg.generateKey()
        } catch (_: ProviderException) {
          builder.setIsStrongBoxBacked(false)
          null
        }
      } else {
        null
      }
    return strongBoxKey ?: run {
      kg.init(builder.build())
      kg.generateKey()
    }
  }

  private fun blobAad(blobName: String): ByteArray =
    "$BLOB_AAD_PREFIX$blobName".toByteArray(StandardCharsets.UTF_8)

  private fun writeWrappedBlob(target: File, blobName: String, plaintext: ByteArray) {
    keysDir.mkdirs()
    keysDir.setReadable(true, true)
    keysDir.setWritable(true, true)
    keysDir.setExecutable(true, true)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, ensureWrappingKey())
    cipher.updateAAD(blobAad(blobName))
    val iv = cipher.iv
    val ct = cipher.doFinal(plaintext)
    val blob = ByteArray(iv.size + ct.size)
    System.arraycopy(iv, 0, blob, 0, iv.size)
    System.arraycopy(ct, 0, blob, iv.size, ct.size)
    val tmp = File(keysDir, ".${target.name}.${UUID.randomUUID()}.tmp")
    try {
      FileOutputStream(tmp).use { fos ->
        fos.write(blob)
        fos.fd.sync()
      }
      tmp.setReadable(true, true)
      tmp.setWritable(true, true)
      // Same-directory POSIX rename(2) atomically replaces target without deleting it first.
      if (!tmp.renameTo(target)) {
        throw IOException("Failed to atomically replace wrapped key blob '${target.name}'")
      }
    } catch (e: IOException) {
      tmp.delete()
      throw e
    }
  }

  private fun unwrapBlob(blobName: String, blob: ByteArray): ByteArray {
    require(blob.size > GCM_IV_LEN + 16) { "Truncated AES-GCM key blob" }
    val iv = blob.copyOfRange(0, GCM_IV_LEN)
    val ct = blob.copyOfRange(GCM_IV_LEN, blob.size)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, ensureWrappingKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
    cipher.updateAAD(blobAad(blobName))
    return cipher.doFinal(ct)
  }

  @Suppress("DEPRECATION")
  private fun ensureEcKey(ks: KeyStore, alias: String, requireBiometric: Boolean) {
    if (ks.containsAlias(alias)) return
    val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
    val builder =
      KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
    if (requireBiometric) {
      builder.setUserAuthenticationRequired(true)
      builder.setInvalidatedByBiometricEnrollment(true)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
      } else {
        builder.setUserAuthenticationValidityDurationSeconds(-1)
      }
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && hasStrongBoxFeature()) {
      try {
        builder.setIsStrongBoxBacked(true)
        kpg.initialize(builder.build())
        kpg.generateKeyPair()
        if (alias == SIG_KEY_ALIAS) {
          writePersistedSigProtection(AndroidKeyProtectionLevel.STRONGBOX)
        }
        return
      } catch (_: ProviderException) {
        builder.setIsStrongBoxBacked(false)
      }
    }
    kpg.initialize(builder.build())
    kpg.generateKeyPair()
    if (alias == SIG_KEY_ALIAS) {
      writePersistedSigProtection(AndroidKeyProtectionLevel.TEE)
    }
  }
}
