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
import java.nio.ByteBuffer
import java.security.GeneralSecurityException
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
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * AndroidKeyStore (StrongBox with TEE fallback) signer and AES-256-GCM wrapped symmetric key
 * store for `K_sig`, `K_revoke`, `K_maint`, `K_scope`, `K_state`, and the rollback-resistant
 * monotonic counter floor.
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
    private const val GCM_IV_LEN = 12
    private const val GCM_TAG_BITS = 128
  }

  private data class HardwareSignContext(
    val unlockedSig: Signature,
    val publicKeySec1: ByteArray,
    val keyId: ByteArray,
    val protection: AndroidKeyProtectionLevel,
    val prepareMessage: () -> ByteArray
  )

  private val keyLock = Any()
  private val keysDir: File
    get() = File(File(context.filesDir, "oni-approver"), "keys")

  private fun openKeyStore(): KeyStore =
    KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }

  private fun hasStrongBoxFeature(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

  private fun inspectKeyProtection(privateKey: PrivateKey): AndroidKeyProtectionLevel {
    val isStrongBox =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val factory = KeyFactory.getInstance(privateKey.algorithm, KEYSTORE_PROVIDER)
        val info = factory.getKeySpec(privateKey, KeyInfo::class.java)
        info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
      } else {
        hasStrongBoxFeature()
      }
    return if (isStrongBox) {
      AndroidKeyProtectionLevel.STRONGBOX
    } else {
      AndroidKeyProtectionLevel.TEE
    }
  }

  override fun probeBiometry(): BiometryCapability {
    val bm = BiometricManager.from(context)
    val status = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
    val available = status == BiometricManager.BIOMETRIC_SUCCESS
    return BiometryCapability(
      available = available,
      biometryType = if (available) "biometric_strong" else "unavailable",
      secureEnclave = hasStrongBoxFeature()
    )
  }

  override fun probeKeyProtection(): AndroidKeyProtectionLevel =
    synchronized(keyLock) {
      val ks = openKeyStore()
      val existingKey =
        if (ks.containsAlias(SIG_KEY_ALIAS)) {
          ks.getKey(SIG_KEY_ALIAS, null) as? PrivateKey
        } else {
          null
        }
      when {
        existingKey != null -> inspectKeyProtection(existingKey)
        hasStrongBoxFeature() -> AndroidKeyProtectionLevel.STRONGBOX
        else -> AndroidKeyProtectionLevel.TEE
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

  override fun runWithBiometricPresence(
    title: String,
    subtitle: String,
    onApproved: () -> Unit,
    onError: (String, String) -> Unit
  ) {
    val activity = activityProvider()
    if (activity == null) {
      onError("NO_ACTIVITY", "FragmentActivity unavailable for biometric prompt.")
      return
    }
    val mainExecutor = ContextCompat.getMainExecutor(activity)
    activity.runOnUiThread {
      val callback =
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            workerExecutor.execute {
              try {
                onApproved()
              } catch (e: MobileVaultEngineException) {
                onError(e.code, e.message)
              } catch (e: VaultCoreException) {
                onError(e.code ?: "VAULT_CORE_ERROR", e.message)
              } catch (e: GeneralSecurityException) {
                onError("SECURITY_ERROR", e.message ?: "Operation failed")
              }
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            onError("AUTH_CANCELLED", errString.toString())
          }
        }
      val promptInfo =
        BiometricPrompt.PromptInfo.Builder()
          .setTitle(title)
          .setSubtitle(subtitle)
          .setNegativeButtonText("Decline")
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .build()
      BiometricPrompt(activity, mainExecutor, callback).authenticate(promptInfo)
    }
  }

  override fun signWithBiometricSigKey(
    title: String,
    subtitle: String,
    prepareMessage: () -> ByteArray,
    onSigned: (SignedHardwareResult) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val activity = activityProvider()
    if (activity == null) {
      onError("NO_ACTIVITY", "FragmentActivity unavailable for biometric prompt.")
      return
    }
    val initialized = initSigKeySignature(onError) ?: return
    val (signature, publicKeySec1, protection) = initialized
    val keyId = OniVaultCrypto.approverKeyId(publicKeySec1)
    val mainExecutor = ContextCompat.getMainExecutor(activity)

    activity.runOnUiThread {
      val callback =
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            val unlockedSig = result.cryptoObject?.signature ?: signature
            val signCtx =
              HardwareSignContext(
                unlockedSig = unlockedSig,
                publicKeySec1 = publicKeySec1,
                keyId = keyId,
                protection = protection,
                prepareMessage = prepareMessage
              )
            workerExecutor.execute {
              finishHardwareSign(signCtx, onSigned, onError)
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            onError("AUTH_CANCELLED", errString.toString())
          }
        }
      val promptInfo =
        BiometricPrompt.PromptInfo.Builder()
          .setTitle(title)
          .setSubtitle(subtitle)
          .setNegativeButtonText("Decline")
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .build()
      BiometricPrompt(activity, mainExecutor, callback)
        .authenticate(promptInfo, BiometricPrompt.CryptoObject(signature))
    }
  }

  private fun initSigKeySignature(
    onError: (String, String) -> Unit
  ): Triple<Signature, ByteArray, AndroidKeyProtectionLevel>? =
    synchronized(keyLock) {
      val ks = openKeyStore()
      ensureEcKey(ks, SIG_KEY_ALIAS, requireBiometric = true)
      val privateKey = ks.getKey(SIG_KEY_ALIAS, null) as PrivateKey
      val ecPub = ks.getCertificate(SIG_KEY_ALIAS).publicKey as ECPublicKey
      val sec1 = OniVaultCrypto.ecPublicKeyToSec1(ecPub)
      val protection = inspectKeyProtection(privateKey)
      try {
        val sig = Signature.getInstance("SHA256withECDSA").apply { initSign(privateKey) }
        Triple(sig, sec1, protection)
      } catch (_: KeyPermanentlyInvalidatedException) {
        onError(
          "KEY_INVALIDATED",
          "Biometric key was invalidated after enrollment change. Re-pair this device."
        )
        null
      } catch (e: GeneralSecurityException) {
        onError("SIGN_INIT_FAILED", e.message ?: "Unable to initialize hardware signing key")
        null
      }
    }

  private fun finishHardwareSign(
    ctx: HardwareSignContext,
    onSigned: (SignedHardwareResult) -> Unit,
    onError: (String, String) -> Unit
  ) {
    try {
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
    } catch (e: MobileVaultEngineException) {
      onError(e.code, e.message)
    } catch (e: VaultCoreException) {
      onError(e.code ?: "VAULT_CORE_ERROR", e.message)
    } catch (e: GeneralSecurityException) {
      onError("SIGN_FAILED", e.message ?: "Biometric hardware signing failed")
    } catch (e: IllegalArgumentException) {
      onError("SIGN_FAILED", e.message ?: "Invalid ECDSA signature")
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

  override fun loadCounterFloor(): Long =
    synchronized(keyLock) {
      val file = File(keysDir, "counter.floor.gcm")
      if (!file.exists()) {
        0L
      } else {
        val raw = unwrapBlob(file.readBytes())
        if (raw.size == 8) ByteBuffer.wrap(raw).long else 0L
      }
    }

  override fun advanceCounterFloor(counter: Long) {
    synchronized(keyLock) {
      val current = loadCounterFloor()
      if (counter <= current) return
      val raw = ByteBuffer.allocate(8).putLong(counter).array()
      writeWrappedBlob(File(keysDir, "counter.floor.gcm"), raw)
    }
  }

  private fun loadOrCreateWrappedKey(name: String): ByteArray =
    synchronized(keyLock) {
      val file = File(keysDir, "$name.gcm")
      if (file.exists()) {
        val unwrapped = unwrapBlob(file.readBytes())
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
        writeWrappedBlob(file, fresh)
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

  private fun writeWrappedBlob(target: File, plaintext: ByteArray) {
    keysDir.mkdirs()
    keysDir.setReadable(true, true)
    keysDir.setWritable(true, true)
    keysDir.setExecutable(true, true)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, ensureWrappingKey())
    val iv = cipher.iv
    val ct = cipher.doFinal(plaintext)
    val blob = ByteArray(iv.size + ct.size)
    System.arraycopy(iv, 0, blob, 0, iv.size)
    System.arraycopy(ct, 0, blob, iv.size, ct.size)
    val tmp = File(keysDir, ".${target.name}.${UUID.randomUUID()}.tmp")
    FileOutputStream(tmp).use { fos ->
      fos.write(blob)
      fos.fd.sync()
    }
    tmp.setReadable(true, true)
    tmp.setWritable(true, true)
    if (!tmp.renameTo(target)) {
      if (target.exists()) target.delete()
      tmp.renameTo(target)
    }
  }

  private fun unwrapBlob(blob: ByteArray): ByteArray {
    require(blob.size > GCM_IV_LEN + 16) { "Truncated AES-GCM key blob" }
    val iv = blob.copyOfRange(0, GCM_IV_LEN)
    val ct = blob.copyOfRange(GCM_IV_LEN, blob.size)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, ensureWrappingKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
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
        return
      } catch (_: ProviderException) {
        builder.setIsStrongBoxBacked(false)
      }
    }
    kpg.initialize(builder.build())
    kpg.generateKeyPair()
  }
}
