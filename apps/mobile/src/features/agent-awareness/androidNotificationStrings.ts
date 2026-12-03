import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

/**
 * Copy for the Android notifications in the active language, keyed as `AgentText` in
 * AgentNotificationText.kt. Counted texts are ICU patterns: the counts arrive in a push, which
 * Android shows without JS.
 */
export function androidNotificationStrings(locale: string): Readonly<Record<string, string>> {
  return {
    locale,
    alertChannel: m(msg("Agent alerts")),
    activityChannel: m(msg("Ongoing agent activity")),

    activity: m(msg("Agent activity")),
    allFinished: m(msg({ context: "every agent stopped working" })`All finished`),
    needYou: m(msg("{count, plural, one {{count} needs you} other {{count} need you}}")),
    failedCount: m(msg("{count, plural, one {{count} failed} other {{count} failed}}")),
    finishedFailedCount: m(
      msg("{count, plural, one {Finished, {count} failed} other {Finished, {count} failed}}"),
    ),
    doneCount: m(msg("{count, plural, one {{count} done} other {{count} done}}")),
    workingCount: m(msg("{count, plural, one {{count} working} other {{count} working}}")),
    activeCount: m(msg("{count, plural, one {{count} active} other {{count} active}}")),
    threadCount: m(msg("{count, plural, one {{count} thread} other {{count} threads}}")),

    statusConnecting: m(msg({ context: "thread status" })`Connecting`),
    statusWorking: m(msg({ context: "thread status" })`Working`),
    statusApproval: m(msg({ context: "thread status, waiting for approval" })`Approval`),
    statusInput: m(msg({ context: "thread status, waiting for user input" })`Input`),
    statusWaiting: m(msg({ context: "thread status" })`Waiting`),
    statusDone: m(msg({ context: "thread status, turn finished" })`Done`),
    statusFailed: m(msg({ context: "thread status" })`Failed`),

    // The status bar shows about seven characters.
    chipActive: m(msg({ context: "status bar chip, 7 characters" })`Active`),
    chipLive: m(msg({ context: "status bar chip, 7 characters" })`{count} live`),
    chipWorking: m(msg({ context: "status bar chip, 7 characters" })`Working`),
    chipApprove: m(msg({ context: "status bar chip, 7 characters" })`Approve`),
    chipAnswer: m(msg({ context: "status bar chip, 7 characters" })`Answer`),
    chipWaiting: m(msg({ context: "status bar chip, 7 characters" })`Waiting`),
    chipDone: m(msg({ context: "status bar chip, 7 characters" })`Done`),
    chipFailed: m(msg({ context: "status bar chip, 7 characters" })`Failed`),

    actionOpen: m(msg({ context: "notification button, opens the thread" })`Open`),
    actionApprove: m(msg({ context: "notification button" })`Approve`),
    actionAnswer: m(msg({ context: "notification button" })`Answer`),
    actionDismiss: m(msg("Dismiss")),
  };
}
