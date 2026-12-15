package expo.modules.onibiometricvault

import java.math.BigInteger
import java.security.MessageDigest
import java.security.interfaces.ECPublicKey
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal object OniVaultCrypto {
  private val P256_N =
    BigInteger(
      "FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551",
      16
    )
  private val P256_HALF_N = P256_N.shiftRight(1)
  private const val B64URL_ALPHABET =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

  private val B64_DECODE_TABLE: IntArray =
    IntArray(128) { -1 }.apply {
      for (i in B64URL_ALPHABET.indices) {
        this[B64URL_ALPHABET[i].code] = i
      }
      this['+'.code] = 62
      this['/'.code] = 63
    }

  fun base64UrlEncode(input: ByteArray): String {
    if (input.isEmpty()) return ""
    val out = StringBuilder(((input.size + 2) / 3) * 4)
    var i = 0
    while (i < input.size) {
      val b0 = input[i].toInt() and 0xFF
      val has1 = i + 1 < input.size
      val has2 = i + 2 < input.size
      val b1 = if (has1) input[i + 1].toInt() and 0xFF else 0
      val b2 = if (has2) input[i + 2].toInt() and 0xFF else 0
      out.append(B64URL_ALPHABET[b0 ushr 2])
      out.append(B64URL_ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
      if (has1) out.append(B64URL_ALPHABET[((b1 and 0x0F) shl 2) or (b2 ushr 6)])
      if (has2) out.append(B64URL_ALPHABET[b2 and 0x3F])
      i += 3
    }
    return out.toString()
  }

  fun base64UrlDecode(input: String): ByteArray {
    val trimmed = input.trim().trimEnd('=')
    if (trimmed.isEmpty()) return ByteArray(0)
    require(trimmed.length % 4 != 1) { "Invalid base64url length" }
    val outLen = (trimmed.length * 3) / 4
    val out = ByteArray(outLen)
    var outIdx = 0
    var i = 0
    while (i < trimmed.length) {
      val v0 = decodeB64Char(trimmed[i])
      val v1 = decodeB64Char(trimmed[i + 1])
      val v2 = if (i + 2 < trimmed.length) decodeB64Char(trimmed[i + 2]) else 0
      val v3 = if (i + 3 < trimmed.length) decodeB64Char(trimmed[i + 3]) else 0
      out[outIdx++] = ((v0 shl 2) or (v1 ushr 4)).toByte()
      if (outIdx < outLen) out[outIdx++] = (((v1 and 0x0F) shl 4) or (v2 ushr 2)).toByte()
      if (outIdx < outLen) out[outIdx++] = (((v2 and 0x03) shl 6) or v3).toByte()
      i += 4
    }
    return out
  }

  private fun decodeB64Char(ch: Char): Int {
    val code = ch.code
    val decoded = if (code in 0..127) B64_DECODE_TABLE[code] else -1
    require(decoded >= 0) { "Invalid base64url character '$ch'" }
    return decoded
  }

  fun hexEncode(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      sb.append(String.format(Locale.US, "%02x", b.toInt() and 0xFF))
    }
    return sb.toString()
  }

  fun bytesToUuid(bytes: ByteArray): String? {
    if (bytes.size != 16 || bytes.all { it == 0.toByte() }) return null
    val hex = hexEncode(bytes)
    return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-" +
      "${hex.substring(16, 20)}-${hex.substring(20, 32)}"
  }

  fun toFixed32(value: BigInteger): ByteArray {
    val raw = value.toByteArray()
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
  fun derToRawLowS(der: ByteArray): ByteArray {
    require(der.size >= 8 && der[0] == 0x30.toByte()) { "Invalid DER ECDSA signature" }
    var idx = 2
    if ((der[1].toInt() and 0x80) != 0) {
      val lenBytes = der[1].toInt() and 0x7F
      require(lenBytes in 1..2 && idx + lenBytes < der.size) { "Invalid DER sequence length" }
      idx += lenBytes
    }
    require(idx + 2 < der.size && der[idx] == 0x02.toByte()) { "Missing DER integer r" }
    val rLen = der[idx + 1].toInt() and 0xFF
    require(rLen > 0 && idx + 2 + rLen <= der.size) { "Truncated DER integer r" }
    val rBytes = der.copyOfRange(idx + 2, idx + 2 + rLen)
    idx += 2 + rLen
    require(idx + 2 < der.size && der[idx] == 0x02.toByte()) { "Missing DER integer s" }
    val sLen = der[idx + 1].toInt() and 0xFF
    require(sLen > 0 && idx + 2 + sLen <= der.size) { "Truncated DER integer s" }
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

  fun isLowS(raw64: ByteArray): Boolean {
    if (raw64.size != 64) return false
    val s = BigInteger(1, raw64.copyOfRange(32, 64))
    return s > BigInteger.ZERO && s <= P256_HALF_N
  }

  /** Encodes ECPublicKey as 65-byte uncompressed SEC1 (`0x04 || X(32) || Y(32)`). */
  fun ecPublicKeyToSec1(pub: ECPublicKey): ByteArray {
    val out = ByteArray(65)
    out[0] = 0x04
    System.arraycopy(toFixed32(pub.w.affineX), 0, out, 1, 32)
    System.arraycopy(toFixed32(pub.w.affineY), 0, out, 33, 32)
    return out
  }

  fun approverKeyId(publicKeySec1: ByteArray): ByteArray =
    MessageDigest.getInstance("SHA-256").digest(publicKeySec1).copyOfRange(0, 16)

  fun hmacSha256(key: ByteArray, domainTag: ByteArray, payload: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    mac.update(domainTag)
    mac.update(payload)
    return mac.doFinal()
  }

  fun constantTimeEquals(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

  fun sanitizePromptFragment(input: String, maxChars: Int = 48): String {
    val sb = StringBuilder(input.length)
    for (ch in input) {
      val code = ch.code
      if (code >= 0x20 && code != 0x7F) {
        sb.append(ch)
      }
    }
    val clean = sb.toString().trim()
    return if (clean.length <= maxChars) clean else clean.take(maxChars - 1) + "…"
  }

  fun formatPassDuration(secs: Long): String {
    val hours = secs / 3600L
    val mins = (secs % 3600L) / 60L
    val remSecs = secs % 60L
    val parts = mutableListOf<String>()
    if (hours > 0) parts.add("${hours}h")
    if (mins > 0) parts.add("${mins}m")
    if (remSecs > 0 || parts.isEmpty()) parts.add("${remSecs}s")
    return parts.joinToString(" ")
  }
}
