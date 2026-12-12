package expo.modules.onibiometricvault

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec

class OniBiometricVaultModule : Module() {
  companion object {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "dev.aislopware.onicode.approver.scope.p256"
  }

  override fun definition() = ModuleDefinition {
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
      mapOf(
        "available" to (status == BiometricManager.BIOMETRIC_SUCCESS),
        "biometryType" to if (status == BiometricManager.BIOMETRIC_SUCCESS) "biometric_strong" else "unavailable",
        "secureEnclave" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
      )
    }

    AsyncFunction("signApprovalDecision") { requestId: String, verifiedSummary: String, digestB64: String, promise: Promise ->
      val activity = appContext.currentActivity as? FragmentActivity
      if (activity == null) {
        promise.reject("NO_ACTIVITY", "FragmentActivity unavailable for biometric prompt.", null)
        return@AsyncFunction
      }
      val digestBytes = try {
        Base64.decode(digestB64, Base64.DEFAULT)
      } catch (_: IllegalArgumentException) {
        promise.reject("INVALID_PAYLOAD", "Invalid base64 digest.", null)
        return@AsyncFunction
      }

      val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
      if (!ks.containsAlias(KEY_ALIAS)) {
        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
        val builder = KeyGenParameterSpec.Builder(
          KEY_ALIAS,
          KeyProperties.PURPOSE_SIGN
        )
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
          } catch (_: Exception) {
            builder.setIsStrongBoxBacked(false)
            kpg.initialize(builder.build())
            kpg.generateKeyPair()
          }
        } else {
          kpg.initialize(builder.build())
          kpg.generateKeyPair()
        }
      }

      val privateKey = ks.getKey(KEY_ALIAS, null) as java.security.PrivateKey
      val publicKey = ks.getCertificate(KEY_ALIAS).publicKey.encoded
      val signature = Signature.getInstance("SHA256withECDSA").apply {
        initSign(privateKey)
      }

      val executor = ContextCompat.getMainExecutor(activity)
      activity.runOnUiThread {
        val prompt = BiometricPrompt(
          activity,
          executor,
          object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
              try {
                val unlockedSig = result.cryptoObject?.signature ?: signature
                unlockedSig.update(digestBytes)
                val derSig = unlockedSig.sign()
                promise.resolve(
                  mapOf(
                    "requestId" to requestId,
                    "signatureDerB64" to Base64.encodeToString(derSig, Base64.NO_WRAP),
                    "publicKeyX963B64" to Base64.encodeToString(publicKey, Base64.NO_WRAP),
                    "biometryType" to "biometric_strong"
                  )
                )
              } catch (e: Exception) {
                promise.reject("SIGN_FAILED", e.message ?: "Biometric signing failed", e)
              }
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
              promise.reject("AUTH_CANCELLED", errString.toString(), null)
            }
          }
        )

        val promptInfo = BiometricPrompt.PromptInfo.Builder()
          .setTitle("Approve Secret Access")
          .setSubtitle(verifiedSummary.take(150))
          .setNegativeButtonText("Decline")
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .build()

        prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(signature))
      }
    }
  }
}
