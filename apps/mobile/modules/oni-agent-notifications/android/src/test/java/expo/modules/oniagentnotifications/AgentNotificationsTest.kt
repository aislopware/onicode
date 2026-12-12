package expo.modules.oniagentnotifications

import android.app.Activity
import android.app.AlarmManager
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ProcessLifecycleOwner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

abstract class AgentNotificationsFixture {
  protected lateinit var context: Application
  protected lateinit var manager: NotificationManager
  protected lateinit var lifecycle: LifecycleRegistry

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    lifecycle = ProcessLifecycleOwner.get().lifecycle as LifecycleRegistry
    lifecycle.currentState = Lifecycle.State.CREATED

    val launcher = ComponentName(context, Activity::class.java)
    shadowOf(context.packageManager).addActivityIfNotPresent(launcher)
    shadowOf(context.packageManager).addIntentFilterForActivity(
      launcher,
      IntentFilter(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_LAUNCHER)
      }
    )
    AgentNotifications.clear(context)
    AgentNotifications.setStrings(context, emptyMap())
    AgentNotifications.configure(context, "device", "onicode-dev", true)
    AgentNotifications.setThreadOnScreen("/threads/environment/thread")
  }

  protected fun update(alertId: String, active: Boolean) = mapOf(
    "device_id" to "device",
    "environment_id" to "environment",
    "updated_at" to System.currentTimeMillis().toString(),
    "active" to active.toString(),
    "activity_title" to "1 active agent",
    "activity_body" to "Test thread · Working",
    "activity_path" to "/threads/environment/thread",
    "alert_id" to alertId,
    "alert_group" to "environment/thread",
    "alert_title" to "Test thread",
    "alert_body" to "Done: Test project",
    "alert_path" to "/threads/environment/thread",
  )

  protected val threadAlertId = "/threads/environment/thread".hashCode()
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsTest : AgentNotificationsFixture() {
  @Test
  fun alertHistoryEvictsOnlyTheOldestEntryAfterCapacity() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    for (id in 0..64) AgentNotifications.receive(context, update("alert-$id", false))
    lifecycle.currentState = Lifecycle.State.CREATED
    for (id in 1..64) AgentNotifications.receive(context, update("alert-$id", false))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("alert-0", false))
    assertEquals(threadAlertId, manager.activeNotifications.single().id)
  }

  @Test
  fun alertsStackByEnvironment() {
    AgentNotifications.receive(context, update("grouped", false))
    assertEquals(
      "oni-agent-alert:environment",
      manager.activeNotifications.single().notification.group
    )
  }

  @Test
  fun missingLauncherDoesNotDiscardTheAlert() {
    shadowOf(context.packageManager).removeActivity(ComponentName(context, Activity::class.java))
    AgentNotifications.receive(context, update("no-launcher", false))
    assertEquals(
      "Test thread",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun foregroundAlertsForThreadsThatAreNotOnScreen() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.setThreadOnScreen("/threads/environment/other")
    AgentNotifications.receive(context, update("elsewhere", false))
    assertEquals("oni-agent-alert", manager.activeNotifications.single().tag)
  }

  @Test
  fun foregroundSuppressesAlertsWhileOngoingActivityStillUpdatesAndClears() {
    lifecycle.currentState = Lifecycle.State.RESUMED

    AgentNotifications.receive(context, update("attention", true))

    val ongoing = manager.activeNotifications.single()
    assertEquals("oni-agent-activity", ongoing.tag)
    assertEquals("1 active agent", ongoing.notification.extras.getString(Notification.EXTRA_TITLE))
    assertTrue(ongoing.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)

    AgentNotifications.receive(context, update("completion", false))

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun retryOfForegroundSuppressedAlertDoesNotAppearAfterBackgrounding() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val suppressed = update("foreground-completion", false)
    AgentNotifications.receive(context, suppressed)
    lifecycle.currentState = Lifecycle.State.CREATED

    AgentNotifications.receive(context, suppressed)

    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.receive(context, update("later-background-completion", false))

    assertEquals(threadAlertId, manager.activeNotifications.single().id)
  }

  @Test
  fun returningToForegroundSuppressesNewAlertsWithoutRemovingPreviousOnes() {
    AgentNotifications.receive(context, update("background-completion", false))
    lifecycle.currentState = Lifecycle.State.RESUMED

    AgentNotifications.receive(context, update("foreground-completion", false))

    assertEquals(threadAlertId, manager.activeNotifications.single().id)
  }

  @Test
  fun groupedAlertDisplaysEveryThreadAndRetriesStaySilent() {
    val titles = (1..5).map { "Thread $it " + "x".repeat(111) }.joinToString(", ")
    val grouped = update("group-completion", false) + mapOf(
      "alert_title" to "5 agents finished",
      "alert_body" to titles,
      "alert_path" to "/",
    )

    AgentNotifications.receive(context, grouped)
    AgentNotifications.receive(
      context,
      grouped + ("alert_body" to "A retry must not replace this alert")
    )

    val alert = manager.activeNotifications.single()
    assertEquals("5 agents finished", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(titles, alert.notification.extras.getString(Notification.EXTRA_BIG_TEXT))
    assertEquals(
      "onicode-dev://",
      shadowOf(alert.notification.contentIntent).savedIntent.dataString
    )
  }

  @Test
  fun foregroundGroupForOtherThreadsAlertsOnceAcrossBackgroundRetry() {
    val grouped = update("group-attention", true) + mapOf(
      "alert_title" to "2 agents need attention",
      "alert_body" to "First thread, Second thread",
      "alert_path" to "/",
    )
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, grouped)
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-alert" })
    lifecycle.currentState = Lifecycle.State.CREATED
    AgentNotifications.receive(context, grouped)

    assertEquals(2, manager.activeNotifications.size)
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-alert" })
  }

  @Test
  fun reconfiguringTheSameDevicePreservesCardsDeduplicationAndDismissal() {
    val message = update("attention", true)
    AgentNotifications.receive(context, message)
    AgentNotifications.configure(context, "device", "onicode-dev", true)
    assertEquals(2, manager.activeNotifications.size)
    AgentNotifications.dismiss(context, "environment")
    AgentNotifications.configure(context, "device", "onicode-dev", true)
    AgentNotifications.receive(context, message)
    assertEquals("oni-agent-alert", manager.activeNotifications.single().tag)
  }

  @Test
  fun changingDeviceClearsOldCardsAndRejectsOldPushes() {
    AgentNotifications.receive(context, update("attention", true))
    AgentNotifications.configure(context, "different-device", "onicode-dev", true)
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.clear(context)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun expandedActivityShowsFiveRowsAndUsesThePriorityThreadRoute() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val lines =
      listOf(
        "Approval: First · Project",
        "Input: Second · Project",
        "Failed: Third · Project",
        "Working: Fourth · Project",
        "Done: Fifth · Project"
      )
    AgentNotifications.receive(
      context,
      update("attention", true) +
        lines.mapIndexed { index, line -> "activity_line_$index" to line }.toMap()
    )
    val card = manager.activeNotifications.single().notification
    assertEquals(lines.joinToString("\n"), card.extras.getString(Notification.EXTRA_BIG_TEXT))
    assertEquals(
      "onicode-dev://threads/environment/thread",
      shadowOf(card.contentIntent).savedIntent.dataString
    )
  }

  @Test
  fun quietWorkUsesAbsoluteEnvironmentLifetimeInsteadOfTenMinuteRemoval() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val expiresAt = System.currentTimeMillis() + 2 * 60 * 60 * 1000L
    AgentNotifications.receive(
      context,
      update("work", true) + ("activity_expires_at" to expiresAt.toString())
    )
    val card = manager.activeNotifications.single().notification
    assertTimeout(card, 119 * 60 * 1000L..120 * 60 * 1000L)
  }

  @Test
  fun finishedCardIsRetainedSilentlyWithoutOngoingFlagAndExpiresAtTheOriginalDeadline() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val expiresAt = System.currentTimeMillis() + 15 * 60 * 1000L
    val finished = update("finished", false) + mapOf(
      "activity_title" to "Agent work failed",
      "activity_body" to "Failed: Test thread · Project",
      "activity_expires_at" to expiresAt.toString(),
    )
    AgentNotifications.receive(context, finished)
    val card = manager.activeNotifications.single().notification
    assertEquals("Agent work failed", card.extras.getString(Notification.EXTRA_TITLE))
    assertFalse(card.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertTimeout(card, 1..15 * 60 * 1000L)
    AgentNotifications.receive(
      context,
      finished + ("activity_expires_at" to (System.currentTimeMillis() - 1).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun dismissalIncludesFinishedReplaysAndANewRunRearmsTheCard() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.dismiss(context, "environment")
    val finished =
      update("finished", false) +
        ("activity_expires_at" to (System.currentTimeMillis() + 900000).toString())
    AgentNotifications.receive(context, finished)
    AgentNotifications.receive(context, finished)
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("new-work", true))
    assertEquals("oni-agent-activity", manager.activeNotifications.single().tag)
    AgentNotifications.configure(context, "device", "onicode-dev", false)
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun severalThreadsListEveryRowWithItsStatusAndActionsFollowThePriorityThread() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val title = "A long thread title that should wrap rather than disappear"
    val data = update("attention", true) + mapOf(
      "activity_line_0" to "Approval	$title	Project",
      "activity_line_1" to "Working	Another thread	Other project",
      "activity_phase" to "waiting_for_approval",
      "activity_active_count" to "8",
      "activity_attention_count" to "1",
    )
    AgentNotifications.receive(context, data)
    val card = manager.activeNotifications.single().notification
    assertEquals("1 needs you", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("8 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Approval $title · Project\nWorking Another thread · Other project",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(
      "Approval $title · Project",
      card.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    assertEquals(listOf("Approve", "Dismiss"), card.actions.map { it.title.toString() })
    assertEquals(
      "onicode-dev://threads/environment/thread",
      shadowOf(card.actions[0].actionIntent).savedIntent.dataString
    )
    assertEquals("Approve", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))

    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_phase" to "waiting_for_input",
        "activity_attention_count" to "2",
        "activity_path" to "/threads/another-environment/another-thread",
      )
    )
    val next = manager.activeNotifications.single().notification
    assertEquals("2 need you", next.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Answer", next.actions[0].title.toString())
    assertEquals(
      "onicode-dev://threads/another-environment/another-thread",
      shadowOf(next.actions[0].actionIntent).savedIntent.dataString
    )
    assertEquals("Answer", next.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
  }

  @Test
  fun waitingCardsIgnoreMutableThreadTimestampsEvenAfterRename() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val now = System.currentTimeMillis()
    for (phase in listOf("waiting_for_approval", "waiting_for_input")) {
      val status = if (phase == "waiting_for_approval") "Approval" else "Input"
      for ((title, updatedAt) in listOf("Original" to now - 1200000L, "Renamed" to now)) {
        AgentNotifications.receive(
          context,
          update("waiting", true) + mapOf(
            "activity_line_0" to "$status\t$title\tProject",
            "activity_phase" to phase,
            "activity_since" to updatedAt.toString()
          )
        )
        val card = manager.activeNotifications.single().notification
        assertEquals(title, card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
        assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
      }
    }
  }

  @Test
  fun aSingleThreadUsesItsTitleAndNeverShowsAProgressBar() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val data = update("work", true) + mapOf(
      "activity_line_0" to "Working	Update dashboard	Project",
      "activity_phase" to "running",
    )
    AgentNotifications.receive(context, data)
    val working = manager.activeNotifications.single().notification
    assertEquals(
      "Update dashboard",
      working.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals(
      "Working Project",
      working.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(null, working.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals("Working", working.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertFalse(working.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
    for (phase in listOf(
      "waiting_for_approval",
      "waiting_for_input",
      "stale",
      "failed",
      "completed"
    )) {
      val active = phase != "failed" && phase != "completed"
      AgentNotifications.receive(
        context,
        data + mapOf(
          "activity_phase" to phase,
          "active" to active.toString(),
          "activity_expires_at" to (System.currentTimeMillis() + 900000).toString(),
        )
      )
      val card = manager.activeNotifications.single().notification
      assertEquals(
        "android.app.Notification\$BigTextStyle",
        card.extras.getString(Notification.EXTRA_TEMPLATE)
      )
      assertEquals(active, NotificationCompat.isRequestPromotedOngoing(card))
      if (!active) {
        assertEquals(null, card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
        assertEquals(0, card.actions?.size ?: 0)
      }
    }
  }

  @Test
  fun rowsWithoutAPhaseStillSelectTheNativeStateAndAction() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(
      context,
      update("input", true) + mapOf(
        "activity_line_0" to "Input	Choose an icon	Project",
      )
    )
    val card = manager.activeNotifications.single().notification
    assertEquals("Choose an icon", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Answer", card.actions.first().title.toString())
    assertEquals(2, card.actions.size)
    assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
  }

  @Test
  fun multipleAgentsUseTheChipCountAndFinishedThreadsRemainInTheSummary() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val data = update("multiple", true) + mapOf(
      "activity_line_0" to "Working	Build feature	Project",
      "activity_line_1" to "Done	Write tests	Project",
      "activity_phase" to "running",
      "activity_active_count" to "2",
    )
    AgentNotifications.receive(context, data)
    val card = manager.activeNotifications.single().notification
    assertEquals("2 live", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertEquals("2 working", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Project · 2 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Working Build feature\nDone Write tests",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_line_0" to "Done	Write tests	Project",
        "activity_line_1" to "Working	Build feature	Project",
        "activity_phase" to "completed",
        "activity_active_count" to "1",
      )
    )
    val leading = manager.activeNotifications.single().notification
    assertEquals("Done", leading.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertEquals("1 done", leading.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    // Rows stop at five, so the environment's count is the one that covers every result.
    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_line_0" to "Done	Write tests	Project",
        "activity_line_1" to "Working	Build feature	Project",
        "activity_phase" to "completed",
        "activity_active_count" to "1",
        "activity_done_count" to "7",
      )
    )
    assertEquals(
      "7 done",
      manager.activeNotifications.single().notification.extras
        .getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    AgentNotifications.receive(context, data + ("activity_active_count" to "15"))
    assertEquals(
      "9+ live",
      manager.activeNotifications.single().notification.extras
        .getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_line_0" to "Failed	Build feature	Project",
        "activity_phase" to "failed",
        "activity_active_count" to "0",
        "active" to "false",
        "activity_expires_at" to (System.currentTimeMillis() + 900000).toString(),
      )
    )
    val finished = manager.activeNotifications.single().notification
    assertEquals(
      "Finished, 1 failed",
      finished.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals("Project · 2 threads", finished.extras.getString(Notification.EXTRA_SUB_TEXT))
  }

  @Test
  fun eachEnvironmentKeepsItsOwnOngoingCard() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("first", true))
    AgentNotifications.receive(
      context,
      update("second", true) + mapOf(
        "environment_id" to "other-environment",
        "activity_title" to "Other environment",
        "activity_path" to "/threads/other-environment/thread",
      )
    )
    val cards = manager.activeNotifications.filter { it.tag == "oni-agent-activity" }
    assertEquals(
      setOf("1 active agent", "Other environment"),
      cards.map { it.notification.extras.getString(Notification.EXTRA_TITLE) }.toSet()
    )

    AgentNotifications.dismiss(context, "environment")
    assertEquals(
      "Other environment",
      manager.activeNotifications.single { it.tag == "oni-agent-activity" }
        .notification.extras.getString(Notification.EXTRA_TITLE)
    )
    AgentNotifications.receive(
      context,
      update("finished", false) + ("environment_id" to "other-environment")
    )
    assertTrue(manager.activeNotifications.none { it.tag == "oni-agent-activity" })
  }

  @Test
  fun clearingOneEnvironmentLeavesTheOthers() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("first", true))
    AgentNotifications.receive(
      context,
      update("second", true) + ("environment_id" to "other-environment")
    )
    AgentNotifications.clearEnvironment(context, "environment")
    assertEquals(
      AgentNotifications.activityId("other-environment"),
      manager.activeNotifications.single { it.tag == "oni-agent-activity" }.id
    )
  }

  @Test
  fun messagesWithoutActivityLeaveTheCardAlone() {
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.receive(context, update("alert-only", false) - "active")
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
    assertTrue(manager.activeNotifications.any { it.id == threadAlertId })
  }

  @Test
  fun anotherDevicesPushIsIgnored() {
    AgentNotifications.receive(context, update("elsewhere", true) + ("device_id" to "other-device"))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  private fun assertTimeout(card: Notification, expected: LongRange) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      assertTrue(card.timeoutAfter in expected)
      assertTrue(
        shadowOf(context.getSystemService(AlarmManager::class.java)).scheduledAlarms.isEmpty()
      )
    } else {
      val alarm = shadowOf(
        context.getSystemService(AlarmManager::class.java)
      ).scheduledAlarms.single()
      assertTrue(alarm.triggerAtTime - System.currentTimeMillis() in expected)
      assertEquals(AlarmManager.RTC_WAKEUP, alarm.type)
    }
  }

  @Test
  @Config(sdk = [24, 25])
  fun legacyExpiryRemovesOnlyTheCardAndCannotRemoveANewerRun() {
    val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
    val expiresAt = System.currentTimeMillis() + 900000
    AgentNotifications.receive(
      context,
      update("done", false) + ("activity_expires_at" to expiresAt.toString())
    )
    val oldExpiry = alarms.scheduledAlarms.single().operation!!
    AgentNotifications.receive(context, update("next-run", true))
    assertEquals(1, alarms.scheduledAlarms.size)
    val receiver = AgentActivityExpiryReceiver()
    receiver.onReceive(context, shadowOf(oldExpiry).savedIntent)
    AgentNotifications.expire(context, "environment", expiresAt + 60_000)
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
    AgentNotifications.expire(context, "environment", expiresAt + 2 * 60 * 60 * 1000L)
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-alert" })
    assertTrue(manager.activeNotifications.none { it.tag == "oni-agent-activity" })
    assertTrue(alarms.scheduledAlarms.isEmpty())
  }

  @Test
  @Config(sdk = [24, 25])
  fun legacyExpiryIsCancelledOnDismissDisableAndClear() {
    val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.dismiss(context, "environment")
    assertTrue(alarms.scheduledAlarms.isEmpty())
    AgentNotifications.configure(context, "device", "onicode-dev", false)
    AgentNotifications.configure(context, "device", "onicode-dev", true)
    AgentNotifications.receive(context, update("work", true))
    assertEquals(1, alarms.scheduledAlarms.size)
    AgentNotifications.configure(context, "device", "onicode-dev", false)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    AgentNotifications.configure(context, "device", "onicode-dev", true)
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.clear(context)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun alertsAndActivityUseVersionAppropriatePriorityAndPromotion() {
    AgentNotifications.receive(context, update("work", true))
    val alert = manager.activeNotifications.single { it.tag == "oni-agent-alert" }.notification
    val card = manager.activeNotifications.single { it.tag == "oni-agent-activity" }.notification
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      assertEquals(Notification.PRIORITY_HIGH, alert.priority)
      assertTrue(alert.defaults and Notification.DEFAULT_SOUND != 0)
      assertEquals(Notification.PRIORITY_LOW, card.priority)
      assertEquals(0, card.defaults)
    } else {
      assertEquals(
        NotificationManager.IMPORTANCE_HIGH,
        manager.getNotificationChannel(alert.channelId).importance
      )
      assertEquals(
        NotificationManager.IMPORTANCE_LOW,
        manager.getNotificationChannel(card.channelId).importance
      )
    }
    assertTrue(NotificationCompat.isRequestPromotedOngoing(card))
    assertFalse(NotificationCompat.isRequestPromotedOngoing(alert))
    // Robolectric's API 36 image predates the shipped Live Update rules;
    // its hasPromotableCharacteristics() incorrectly requires colorization.
    assertFalse(card.extras.getBoolean(NotificationCompat.EXTRA_COLORIZED))
    assertTrue(card.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertEquals(Notification.VISIBILITY_PRIVATE, card.visibility)
    assertTrue(alert.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
    assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
  }

  @Test
  fun liveUpdateChipChangesWithActivityAndClearsOnCompletion() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true))
    assertEquals(
      "Active",
      manager.activeNotifications.single().notification.extras
        .getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    AgentNotifications.receive(context, update("input", true) + ("activity_chip" to "Review"))
    val activeCard = manager.activeNotifications.single().notification
    assertEquals(
      "Review",
      activeCard.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    assertTrue(NotificationCompat.isRequestPromotedOngoing(activeCard))

    AgentNotifications.receive(
      context,
      update("done", false) + mapOf(
        "activity_chip" to "Review",
        "activity_expires_at" to (System.currentTimeMillis() + 900000).toString()
      )
    )
    val finishedCard = manager.activeNotifications.single().notification
    assertEquals(null, finishedCard.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertFalse(NotificationCompat.isRequestPromotedOngoing(finishedCard))
    assertFalse(finishedCard.flags and Notification.FLAG_ONGOING_EVENT != 0)
  }

  @Test
  fun blankTitleCannotMakeAnActivityIneligibleForPromotion() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true) + ("activity_title" to "  "))
    assertEquals(
      "Agent activity",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun expiredMalformedAndFutureMessagesCannotDisplayOrPoisonLaterUpdates() {
    val invalid = update("invalid", true)
    AgentNotifications.receive(context, invalid - "updated_at")
    AgentNotifications.receive(context, invalid + ("updated_at" to "invalid"))
    AgentNotifications.receive(
      context,
      invalid + ("updated_at" to (System.currentTimeMillis() - 24 * 60 * 60 * 1000L - 1).toString())
    )
    AgentNotifications.receive(
      context,
      invalid + ("updated_at" to (System.currentTimeMillis() + 3600000).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("valid", true))
    assertEquals(2, manager.activeNotifications.size)
  }

  @Test
  fun deniedPermissionDoesNotConsumeAnAlertBeforeTheUserAllowsNotifications() {
    shadowOf(manager).setNotificationsEnabled(false)
    val message = update("attention", true)
    AgentNotifications.receive(context, message)
    assertTrue(manager.activeNotifications.isEmpty())
    shadowOf(manager).setNotificationsEnabled(true)
    AgentNotifications.receive(context, message)
    assertEquals(2, manager.activeNotifications.size)
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsCompletionTest : AgentNotificationsFixture() {
  private fun finished(alertId: String, expiresAt: Long) = update(alertId, false) + mapOf(
    "activity_line_0" to "Done\tTest thread\tTest project",
    "activity_phase" to "completed",
    "activity_expires_at" to expiresAt.toString(),
  )

  @Test
  fun backgroundCompletionAlertsAndClearsOngoingActivity() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("running", true))
    lifecycle.currentState = Lifecycle.State.CREATED

    val expiresAt = System.currentTimeMillis() + 900000
    val completion = finished("completion", expiresAt)
    AgentNotifications.receive(context, completion)
    AgentNotifications.receive(context, completion)
    AgentNotifications.receive(context, completion.filterKeys { !it.startsWith("alert_") })

    val alert = manager.activeNotifications.single()
    assertEquals("oni-agent-alert", alert.tag)
    assertEquals("Test thread", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertFalse(alert.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
    AgentNotifications.receive(context, update("next-run", true))
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })

    // An alert for another thread, or a card that also lists another result, stays.
    AgentNotifications.receive(
      context,
      finished("other-thread", expiresAt + 60000) + ("alert_path" to "/threads/other/thread")
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
    AgentNotifications.receive(
      context,
      finished("with-muted-result", expiresAt + 120000) +
        ("activity_line_1" to "Done\tMuted thread\tOther project")
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
  }

  @Test
  @Config(sdk = [26, 33, 36])
  fun blockedAlertChannelKeepsTheFinishedCard() {
    manager.getNotificationChannel("agent-alerts").importance = NotificationManager.IMPORTANCE_NONE
    AgentNotifications.receive(
      context,
      finished("completion", System.currentTimeMillis() + 900000)
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
  }

  @Test
  fun reorderedPushesNeitherEraseANewerCardNorPutOlderNewsOverNewer() {
    val now = System.currentTimeMillis()
    AgentNotifications.receive(context, update("new", true) + ("updated_at" to now.toString()))
    AgentNotifications.receive(
      context,
      finished("older-alert", now + 900000) + ("updated_at" to (now - 1000).toString())
    )
    assertEquals(2, manager.activeNotifications.size)
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
    assertEquals(
      now,
      manager.activeNotifications.single { it.id == threadAlertId }.notification.`when`
    )
    // A newer replay of a finish can show its card before the original alert lands.
    val finish = finished("finish", now + 960000)
    AgentNotifications.receive(
      context,
      finish.filterKeys { !it.startsWith("alert_") } + ("updated_at" to (now + 2000).toString())
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-activity" })
    AgentNotifications.receive(context, finish + ("updated_at" to (now + 1000).toString()))
    assertTrue(manager.activeNotifications.none { it.tag == "oni-agent-activity" })
    assertEquals(
      now + 1000,
      manager.activeNotifications.single { it.id == threadAlertId }.notification.`when`
    )
    AgentNotifications.receive(
      context,
      finished("previous-run", now + 900000) + ("updated_at" to now.toString())
    )
    AgentNotifications.receive(
      context,
      finish.filterKeys { !it.startsWith("alert_") } + ("updated_at" to (now + 3000).toString())
    )
    assertTrue(manager.activeNotifications.none { it.tag == "oni-agent-activity" })
    shadowOf(manager).setNotificationsEnabled(false)
    AgentNotifications.receive(context, update("revoked-permission", true))
    assertEquals(now + 1000, manager.activeNotifications.single().notification.`when`)
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsThreadAlertTest : AgentNotificationsFixture() {
  @Test
  fun aThreadKeepsOneAlertAndAnEnvironmentsThreadsShareOneSilentSummary() {
    val other = "/threads/environment/other"
    AgentNotifications.receive(context, update("first", false))
    AgentNotifications.receive(
      context,
      update("second", false) + ("alert_body" to "Needs approval: Test project")
    )

    val alert = manager.activeNotifications.single()
    assertEquals(
      "Needs approval: Test project",
      alert.notification.extras.getString(Notification.EXTRA_TEXT)
    )

    AgentNotifications.receive(context, update("elsewhere", false) + ("alert_path" to other))

    val summary = manager.activeNotifications.single {
      it.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0
    }
    assertEquals("oni-agent-alert:environment", summary.notification.group)
    assertEquals(3, manager.activeNotifications.size)
    assertEquals(null, summary.notification.sound)

    AgentNotifications.clear(context)
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun aLatePushStaysAwayAfterTheNewerAlertIsDismissed() {
    val now = System.currentTimeMillis()
    AgentNotifications.receive(context, update("newer", false) + ("updated_at" to now.toString()))
    manager.cancel("oni-agent-alert", threadAlertId)
    AgentNotifications.receive(
      context,
      update("older", false) + ("updated_at" to (now - 1000).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())

    // Only the last 64 threads are remembered, the oldest first to go.
    for (index in 1..64) {
      AgentNotifications.receive(
        context,
        update("thread-$index", false) + ("alert_path" to "/threads/environment/$index")
      )
    }
    manager.cancelAll()
    AgentNotifications.receive(
      context,
      update("forgotten", false) + ("updated_at" to (now - 2000).toString())
    )
    assertEquals(threadAlertId, manager.activeNotifications.single().id)
  }

  @Test
  fun openingAThreadClearsItsAlertAndASummaryWithNothingLeftToGather() {
    val other = "/threads/environment/other"
    AgentNotifications.configure(context, "device", "onicode-dev", false)
    AgentNotifications.receive(context, update("here", false))
    AgentNotifications.receive(context, update("elsewhere", false) + ("alert_path" to other))
    assertEquals(3, manager.activeNotifications.size)

    AgentNotifications.clearThread(context, other)

    assertEquals(threadAlertId, manager.activeNotifications.single().id)

    AgentNotifications.clearThread(context, "/threads/environment/thread")
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun delayedAlertsWithinTwentyFourHoursStillPostWhileStaleActivityIsSkipped() {
    val now = System.currentTimeMillis()
    val thirtyMinutesAgo = now - 30 * 60 * 1000L
    AgentNotifications.receive(
      context,
      update("delayed-alert", true) + ("updated_at" to thirtyMinutesAgo.toString())
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-alert" })
    assertTrue(manager.activeNotifications.none { it.tag == "oni-agent-activity" })

    // Alerts older than 24 hours are dropped.
    val twentyFiveHoursAgo = now - 25 * 60 * 60 * 1000L
    AgentNotifications.receive(
      context,
      update("expired-alert", false) + mapOf(
        "updated_at" to twentyFiveHoursAgo.toString(),
        "alert_path" to "/threads/environment/old"
      )
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "oni-agent-alert" })
  }

  @Test
  fun clearEnvironmentCancelsAlertsAndSummaryWithoutTouchingOtherEnvironments() {
    AgentNotifications.configure(context, "device", "onicode-dev", false)
    AgentNotifications.receive(
      context,
      update("a1", false) + ("alert_path" to "/threads/environment/t1")
    )
    AgentNotifications.receive(
      context,
      update("a2", false) + ("alert_path" to "/threads/environment/t2")
    )
    AgentNotifications.receive(
      context,
      update("other", false) + mapOf(
        "environment_id" to "other-environment",
        "alert_path" to "/threads/other-environment/t1"
      )
    )
    assertEquals(4, manager.activeNotifications.size)

    AgentNotifications.clearEnvironment(context, "environment")
    val remaining = manager.activeNotifications.single()
    assertEquals("oni-agent-alert", remaining.tag)
    assertEquals("oni-agent-alert:other-environment", remaining.notification.group)
    assertEquals(
      listOf("/threads/other-environment/t1"),
      AgentNotifications.activeAlertPaths(context)
    )
    val activeAlerts = AgentNotifications.activeAlerts(context)
    assertEquals(1, activeAlerts.size)
    assertEquals("/threads/other-environment/t1", activeAlerts.single()["path"])
    assertTrue((activeAlerts.single()["deliveredAtMs"] as Double) > 0.0)
  }

  @Test
  fun clearThreadRebuildsGroupSummaryWhenTwoOrMoreAlertsRemain() {
    AgentNotifications.configure(context, "device", "onicode-dev", false)
    val now = System.currentTimeMillis()
    val t1 = "/threads/environment/t1"
    val t2 = "/threads/environment/t2"
    val t3 = "/threads/environment/t3"
    AgentNotifications.receive(
      context,
      update("a1", false) +
        mapOf("alert_title" to "One", "alert_path" to t1, "updated_at" to (now - 3000).toString())
    )
    AgentNotifications.receive(
      context,
      update("a2", false) +
        mapOf("alert_title" to "Two", "alert_path" to t2, "updated_at" to (now - 2000).toString())
    )
    AgentNotifications.receive(
      context,
      update("a3", false) +
        mapOf("alert_title" to "Three", "alert_path" to t3, "updated_at" to (now - 1000).toString())
    )

    AgentNotifications.clearThread(context, t3)
    val summary = manager.activeNotifications.single {
      it.tag == "oni-agent-alert-summary:oni-agent-alert:environment"
    }.notification
    assertEquals("Two", summary.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals(
      "onicode-dev://threads/environment/t2",
      shadowOf(summary.contentIntent).savedIntent.dataString
    )
    val lines = summary.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.map {
      it.toString()
    }
    assertEquals(2, lines?.size)
    assertTrue(lines?.none { it.startsWith("Three") } == true)
  }

  @Test
  fun startingPhaseWithMultipleActiveAgentsShowsLiveCountChip() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(
      context,
      update("starting-multi", true) + mapOf(
        "activity_line_0" to "Connecting\tFirst\tProject",
        "activity_line_1" to "Connecting\tSecond\tProject",
        "activity_phase" to "starting",
        "activity_active_count" to "2",
      )
    )
    val card = manager.activeNotifications.single { it.tag == "oni-agent-activity" }.notification
    assertEquals("2 live", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsLanguageTest : AgentNotificationsFixture() {
  private val russian = mapOf(
    "locale" to "ru",
    "alertChannel" to "Оповещения агентов",
    "activityChannel" to "Текущая активность агентов",
    "needYou" to "{count, plural, one {{count} ждёт вас} few {{count} ждут вас} " +
      "many {{count} ждут вас} other {{count} ждут вас}}",
    "activeCount" to "{count, plural, one {{count} активный} few {{count} активных} " +
      "many {{count} активных} other {{count} активных}}",
    "workingCount" to "{count, plural, one {{count} работает} few {{count} работают} " +
      "many {{count} работают} other {{count} работают}}",
    "statusApproval" to "Одобрение",
    "statusWorking" to "Работает",
    "chipApprove" to "Одобр.",
    "chipLive" to "{count} акт.",
    "actionApprove" to "Одобрить",
    "actionDismiss" to "Скрыть",
  )

  private fun card() =
    manager.activeNotifications.single { it.tag == "oni-agent-activity" }.notification

  private fun title() = card().extras.getCharSequence(Notification.EXTRA_TITLE).toString()

  private fun chip() = card().extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)

  private fun several(attention: Int) = update("several", true) + mapOf(
    "activity_line_0" to "Approval\tFirst\tProject",
    "activity_line_1" to "Working\tSecond\tProject",
    "activity_phase" to "waiting_for_approval",
    "activity_active_count" to "5",
    "activity_attention_count" to attention.toString(),
  )

  @Test
  fun cardsUseTheSavedLanguageAndItsPlurals() {
    AgentNotifications.setStrings(context, russian)
    // Opting out and back in, or a new install id, must not bring English back.
    AgentNotifications.clear(context)
    AgentNotifications.configure(context, "device", "onicode-dev", true)

    AgentNotifications.receive(context, several(1))
    assertEquals("1 ждёт вас", title())
    assertEquals("Project · 5 активных", card().extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Одобрение First\nРаботает Second",
      card().extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(listOf("Одобрить", "Скрыть"), card().actions.map { it.title.toString() })
    assertEquals("Одобр.", chip())

    AgentNotifications.receive(context, several(22))
    assertEquals("22 ждут вас", title())

    val running = several(0) + ("activity_phase" to "running")
    AgentNotifications.receive(context, running + ("activity_active_count" to "21"))
    assertEquals("21 работает", title())
    assertEquals("9+ акт.", chip())
  }

  @Test
  fun missingAndMalformedTextsStayEnglish() {
    AgentNotifications.setStrings(
      context,
      mapOf("locale" to "ru", "needYou" to "{count, plural, one {", "actionDismiss" to " ")
    )
    AgentNotifications.receive(context, several(2))
    assertEquals("2 need you", title())
    assertEquals(listOf("Approve", "Dismiss"), card().actions.map { it.title.toString() })

    // English text takes English plurals: 21 is singular in Russian.
    AgentNotifications.setStrings(context, mapOf("locale" to "ru"))
    AgentNotifications.receive(context, several(21))
    assertEquals("21 need you", title())
  }

  @Test
  @Config(sdk = [26, 33, 36])
  fun aLanguageSwitchRenamesTheChannels() {
    AgentNotifications.setStrings(context, russian)
    assertEquals(
      listOf("Оповещения агентов", "Текущая активность агентов"),
      listOf("agent-alerts", "agent-activity").map {
        manager.getNotificationChannel(it).name.toString()
      }
    )
  }

  @Test
  fun singleVisibleRowWithHigherThreadCountStillShowsSummaryCount() {
    AgentNotifications.receive(
      context,
      update("unlinkable", true) + mapOf(
        "activity_line_0" to "Working\tFirst\tProject",
        "activity_phase" to "running",
        "activity_active_count" to "2",
        "activity_attention_count" to "0",
      )
    )
    assertEquals("2 working", title())
  }

  @Test
  fun multipleActiveThreadsWithNoVisibleRowsDoesNotCrash() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(
      context,
      update("no-rows", true) + mapOf(
        "activity_title" to "Onicode",
        "activity_body" to "2 agents working",
        "activity_phase" to "running",
        "activity_active_count" to "2",
        "activity_attention_count" to "0",
      )
    )
    val card = manager.activeNotifications.single().notification
    assertEquals("Onicode", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("2 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
  }
}
