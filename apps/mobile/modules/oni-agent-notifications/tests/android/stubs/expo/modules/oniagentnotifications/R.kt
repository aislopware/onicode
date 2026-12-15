@file:Suppress(
  "ClassNaming",
  "ObjectPropertyNaming",
  "ktlint:standard:class-naming",
  "ktlint:standard:property-naming"
)

package expo.modules.oniagentnotifications

// Stand-in for aapt2-generated R.java; framework ids resolve under Robolectric's Config.NONE.
object R {
  object color {
    const val agent_activity_working = android.R.color.holo_blue_dark
    const val agent_activity_attention = android.R.color.holo_orange_dark
    const val agent_activity_input = android.R.color.holo_orange_dark
    const val agent_activity_waiting = android.R.color.darker_gray
    const val agent_activity_done = android.R.color.holo_green_dark
    const val agent_activity_failed = android.R.color.holo_red_dark
  }

  object drawable {
    const val agent_activity_mark = android.R.drawable.ic_dialog_info
  }
}
