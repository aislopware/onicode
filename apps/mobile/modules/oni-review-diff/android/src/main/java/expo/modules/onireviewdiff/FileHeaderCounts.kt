package expo.modules.onireviewdiff

import android.graphics.Paint
import java.text.NumberFormat
import java.util.Locale

internal class FileHeaderCounts(
  val additions: String?,
  val additionsWidth: Float,
  val deletions: String?,
  val deletionsWidth: Float,
  val width: Float
)

/** Header counts depend only on the row and header style, and draw every frame, so each row is measured once. */
internal class FileHeaderCountCache(private val gapPx: Float) {
  private val countsByRowId = HashMap<String, FileHeaderCounts>()

  // Matches the JS `formatDiffCount`; the device locale until JS sends the app's formatting locale.
  private var countFormat: NumberFormat = NumberFormat.getIntegerInstance()

  fun clear() = countsByRowId.clear()

  private var localeTag = ""

  /** Returns whether the counts changed, so their header layout must be rebuilt. */
  fun setLocaleTag(tag: String): Boolean {
    if (tag == localeTag) return false
    localeTag = tag
    countFormat = NumberFormat.getIntegerInstance(Locale.forLanguageTag(tag))
    clear()
    return true
  }

  private fun formatDiffCount(count: Int): String = countFormat.format(count.toLong())

  /** [paint] must already be configured for the header counts. */
  fun get(row: DiffRow, paint: Paint): FileHeaderCounts = countsByRowId.getOrPut(row.id) {
    val additions = if (row.additions > 0) "+${formatDiffCount(row.additions)}" else null
    val deletions = if (row.deletions > 0) "−${formatDiffCount(row.deletions)}" else null
    val additionsWidth = additions?.let(paint::measureText) ?: 0f
    val deletionsWidth = deletions?.let(paint::measureText) ?: 0f
    val gap = if (additions != null && deletions != null) gapPx else 0f
    FileHeaderCounts(
      additions,
      additionsWidth,
      deletions,
      deletionsWidth,
      additionsWidth + gap + deletionsWidth
    )
  }
}
