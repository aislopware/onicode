package expo.modules.onibiometricvault

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.math.BigInteger
import java.security.GeneralSecurityException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.ProviderException
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

class OniBiometricVaultModule : Module() {
  companion object {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "dev.aislopware.onicode.approver.scope.p256"
    private const val B64URL_FLAGS = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
    private val P256_N =
      BigInteger(
        "FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551",
        16
      )
    private val P256_HALF_N = P256_N.shiftRight(1)

    private fun toFixed32(v: BigInteger): ByteArray {
      val raw = v.toByteArray()
      val out = ByteArray(32)
      return when {
        raw.size == 32 -> raw
        raw.size > 32 -> {
          System.arraycopy(raw, raw.size - 32, out, 0, 32)
          out
        }
        else -> {
          System.arraycopy(raw, 0, out, 32 - raw.size, raw.size)
          out
        }
      }
    }

    /** Converts ASN.1 DER ECDSA signature into 64-byte raw low-S `r || s` matching `oni-proto`. */
    private fun derToRawLowS(der: ByteArray): ByteArray {
      require(der.size >= 8 && der[0] == 0x30.toByte()) { "Invalid DER ECDSA signature" }
      var idx = 2
      if ((der[1].toInt() and 0x80) != 0) {
        val lenBytes = der[1].toInt() and 0x7F
        idx = 2 + lenBytes
      }
      require(der[idx] == 0x02.toByte()) { "Missing DER integer r" }
      val rLen = der[idx + 1].toInt() and 0xFF
      val rBytes = der.copyOfRange(idx + 2, idx + 2 + rLen)
      idx += 2 + rLen
      require(der[idx] == 0x02.toByte()) { "Missing DER integer s" }
      val sLen = der[idx + 1].toInt() and 0xFF
      val sBytes = der.copyOfRange(idx + 2, idx + 2 + sLen)

      val r = BigInteger(1, rBytes)
      var s = BigInteger(1, sBytes)
      if (s > P256_HALF_N) {
        s = P256_N.subtract(s)
      }
      val out = ByteArray(64)
      System.arraycopy(toFixed32(r), 0, out, 0, 32)
      System.arraycopy(toFixed32(s), 0, out, 32, 32)
      return out
    }

    /** Encodes ECPublicKey as 65-byte uncompressed SEC1 (`0x04 || X(32) || Y(32)`). */
    private fun ecPublicKeyToSec1(pub: ECPublicKey): ByteArray {
      val out = ByteArray(65)
      out[0] = 0x04
      System.arraycopy(toFixed32(pub.w.affineX), 0, out, 1, 32)
      System.arraycopy(toFixed32(pub.w.affineY), 0, out, 33, 32)
      return out
    }
  }

  private fun ensureHardwareKey(ks: KeyStore) {
    if (ks.containsAlias(KEY_ALIAS)) return
    val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
    val builder =
      KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .setUserAuthenticationRequired(true)
        .setInvalidatedByBiometricEnrollment(true)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      // timeoutSeconds = 0 forces fresh biometric presence on every single approval signature.
      builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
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

  private class PendingSignContext(
    val requestId: String,
    val verifiedSummary: String,
    val messageBytes: ByteArray,
    val signature: Signature,
    val publicKeySec1: ByteArray,
    val keyId: ByteArray
  )

  private fun handleSignApproval(
    requestId: String,
    verifiedSummary: String,
    messageB64Url: String,
    promise: Promise
  ) {
    val activity = appContext.currentActivity as? FragmentActivity
    val messageBytes =
      try {
        Base64.decode(messageB64Url, Base64.URL_SAFE or Base64.NO_WRAP)
      } catch (_: IllegalArgumentException) {
        null
      }

    if (activity == null) {
      promise.reject("NO_ACTIVITY", "FragmentActivity unavailable for biometric prompt.", null)
    } else if (messageBytes == null) {
      promise.reject("INVALID_PAYLOAD", "Invalid base64url payload.", null)
    } else {
      val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
      ensureHardwareKey(ks)

      val privateKey = ks.getKey(KEY_ALIAS, null) as PrivateKey
      val ecPub = ks.getCertificate(KEY_ALIAS).publicKey as ECPublicKey
      val publicKeySec1 = ecPublicKeyToSec1(ecPub)
      val keyId = MessageDigest.getInstance("SHA-256").digest(publicKeySec1).copyOfRange(0, 16)

      val signature =
        try {
          Signature.getInstance("SHA256withECDSA").apply { initSign(privateKey) }
        } catch (_: KeyPermanentlyInvalidatedException) {
          ks.deleteEntry(KEY_ALIAS)
          promise.reject(
            "KEY_INVALIDATED",
            "Biometric key was invalidated after enrollment change. Re-pair this device.",
            null
          )
          null
        }

      if (signature != null) {
        launchBiometricPrompt(
          activity = activity,
          ctx =
            PendingSignContext(
              requestId = requestId,
              verifiedSummary = verifiedSummary,
              messageBytes = messageBytes,
              signature = signature,
              publicKeySec1 = publicKeySec1,
              keyId = keyId
            ),
          promise = promise
        )
      }
    }
  }

  private fun launchBiometricPrompt(
    activity: FragmentActivity,
    ctx: PendingSignContext,
    promise: Promise
  ) {
    val executor = ContextCompat.getMainExecutor(activity)
    activity.runOnUiThread {
      val callback =
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            try {
              val unlockedSig = result.cryptoObject?.signature ?: ctx.signature
              unlockedSig.update(ctx.messageBytes)
              val rawLowS = derToRawLowS(unlockedSig.sign())
              promise.resolve(
                mapOf(
                  "requestId" to ctx.requestId,
                  "signatureRawLowSB64Url" to Base64.encodeToString(rawLowS, B64URL_FLAGS),
                  "publicKeySec1B64Url" to Base64.encodeToString(ctx.publicKeySec1, B64URL_FLAGS),
                  "approverKeyIdB64Url" to Base64.encodeToString(ctx.keyId, B64URL_FLAGS),
                  "biometryType" to "biometric_strong"
                )
              )
            } catch (e: GeneralSecurityException) {
              promise.reject("SIGN_FAILED", e.message ?: "Biometric signing failed", e)
            } catch (e: IllegalArgumentException) {
              promise.reject("SIGN_FAILED", e.message ?: "Invalid ECDSA signature", e)
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            promise.reject("AUTH_CANCELLED", errString.toString(), null)
          }
        }
      val promptInfo =
        BiometricPrompt.PromptInfo.Builder()
          .setTitle("Approve Secret Access")
          .setSubtitle(ctx.verifiedSummary.take(150))
          .setNegativeButtonText("Decline")
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .build()

      BiometricPrompt(activity, executor, callback)
        .authenticate(promptInfo, BiometricPrompt.CryptoObject(ctx.signature))
    }
  }

  override fun definition() =
    ModuleDefinition {
      Name("OniBiometricVault")

      AsyncFunction("probeBiometry") {
        val ctx = appContext.reactContext
        if (ctx == null) {
          return@AsyncFunction mapOf(
            "available" to false,
            "biometryType" to "unavailable",
            "secureEnclave" to false
          )
        }
        val bm = BiometricManager.from(ctx)
        val status = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        val biometryType =
          if (status == BiometricManager.BIOMETRIC_SUCCESS) "biometric_strong" else "unavailable"
        mapOf(
          "available" to (status == BiometricManager.BIOMETRIC_SUCCESS),
          "biometryType" to biometryType,
          "secureEnclave" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
        )
      }

      AsyncFunction("signApprovalDecision") {
          requestId: String,
          verifiedSummary: String,
          messageB64Url: String,
          promise: Promise
        ->
        handleSignApproval(requestId, verifiedSummary, messageB64Url, promise)
      }
    }
}
