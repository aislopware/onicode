package expo.modules.onivoicetranscription

import android.media.MediaFormat
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [31])
class RecordedPcmTest {
  @Test fun decodeTimeoutUsesBaselineWhenDurationIsMissingOrZero() {
    val missing = MediaFormat()
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS, decodeTimeoutMillis(missing))

    val zero = MediaFormat().apply { setLong(MediaFormat.KEY_DURATION, 0L) }
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS, decodeTimeoutMillis(zero))
  }

  @Test fun decodeTimeoutAddsPositiveDurationInMillis() {
    val twoMinutes = MediaFormat().apply { setLong(MediaFormat.KEY_DURATION, 120_000_000L) }
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS + 120_000L, decodeTimeoutMillis(twoMinutes))
  }

  @Test fun decodeTimeoutNeverShrinksOnNegativeOrMalformedDuration() = runTest {
    val malformedDurations = listOf(
      -1L,
      -15_000_000L,
      -30_000_000L,
      -60_000_000L,
      Long.MIN_VALUE + 1L,
      Long.MIN_VALUE
    )
    for (durationMicros in malformedDurations) {
      val format = MediaFormat().apply { setLong(MediaFormat.KEY_DURATION, durationMicros) }
      val timeoutMillis = decodeTimeoutMillis(format)
      assertEquals(MIN_DECODE_TIMEOUT_MILLIS, timeoutMillis)
      // Must not immediately throw TimeoutCancellationException when passed to withTimeout.
      val completed = withTimeout(timeoutMillis) {
        delay(100L)
        true
      }
      assertTrue(completed)
    }
  }

  @Test fun decodeTimeoutGuardsAgainstOverflowAndMalformedTypes() {
    val huge = MediaFormat().apply { setLong(MediaFormat.KEY_DURATION, Long.MAX_VALUE) }
    val timeoutMillis = decodeTimeoutMillis(huge)
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS + MAX_DECODE_DURATION_MILLIS, timeoutMillis)

    val intTyped = MediaFormat().apply { setInteger(MediaFormat.KEY_DURATION, 123) }
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS, decodeTimeoutMillis(intTyped))

    val stringTyped = MediaFormat().apply { setString(MediaFormat.KEY_DURATION, "bad") }
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS, decodeTimeoutMillis(stringTyped))

    val nullTyped = MediaFormat().apply { setString(MediaFormat.KEY_DURATION, null) }
    assertEquals(MIN_DECODE_TIMEOUT_MILLIS, decodeTimeoutMillis(nullTyped))
  }
}
