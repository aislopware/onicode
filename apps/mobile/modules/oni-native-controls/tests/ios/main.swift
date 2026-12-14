import Foundation
import UIKit

private func expect(_ condition: Bool, _ message: String) {
  if !condition {
    fputs("FAIL: \(message)\n", stderr)
    exit(1)
  }
}

@MainActor
private func runKeyboardCommandTests() {
  let view = OniKeyboardCommandsView(appContext: nil)
  view.setEnabledCommands([
    "commandPalette",
    "focusSearch",
    "newTask",
    "thread.jump.1",
    "thread.jump.9",
  ])

  // Unfolded iPhone Duo (phone idiom + regular horizontal size class) gets Command Palette + Cmd+1..9.
  view.traitOverrides.horizontalSizeClass = .regular
  let unfoldedDuoCommands = view.buildKeyCommands(isPad: false)
  let unfoldedCmdK = unfoldedDuoCommands.first { $0.input == "k" && $0.modifierFlags == .command }
  expect(unfoldedCmdK?.discoverabilityTitle == "Command Palette", "unfolded Duo should bind Cmd+K to Command Palette")
  expect(unfoldedDuoCommands.contains { $0.input == "1" && $0.modifierFlags == .command }, "unfolded Duo should enable Cmd+1 thread jump")
  expect(unfoldedDuoCommands.contains { $0.input == "9" && $0.modifierFlags == .command }, "unfolded Duo should enable Cmd+9 thread jump")

  // Folded iPhone Duo / ordinary iPhone (phone idiom + compact width) keeps Cmd+K on Focus Search and omits Cmd+1..9.
  view.traitOverrides.horizontalSizeClass = .compact
  let foldedDuoCommands = view.buildKeyCommands(isPad: false)
  let foldedCmdK = foldedDuoCommands.first { $0.input == "k" && $0.modifierFlags == .command }
  expect(foldedCmdK?.discoverabilityTitle == "Focus Search", "folded Duo should bind Cmd+K to Focus Search")
  expect(!foldedDuoCommands.contains { $0.input == "1" && $0.modifierFlags == .command }, "folded Duo should omit Cmd+1 thread jump")

  // iPad in compact Slide Over still retains iPad shortcuts.
  let compactPadCommands = view.buildKeyCommands(isPad: true)
  let compactPadCmdK = compactPadCommands.first { $0.input == "k" && $0.modifierFlags == .command }
  expect(compactPadCmdK?.discoverabilityTitle == "Command Palette", "compact iPad should keep Cmd+K on Command Palette")
  expect(compactPadCommands.contains { $0.input == "1" && $0.modifierFlags == .command }, "compact iPad should keep Cmd+1 thread jump")
}

private func runHingeStateTests() {
  // Initial hinge arrival on iPhone Duo sets hasHinge=true and reports a change.
  let initial = OniLayoutMetricsView.nextHingeState(currentHasHinge: nil, currentStatus: nil, updateStatus: 3)
  expect(initial.hasHinge && initial.status == 3 && initial.changed, "initial hinge update should publish")

  // Continuous angle jitter within the same status does not trigger redundant publishes.
  let jitter = OniLayoutMetricsView.nextHingeState(currentHasHinge: true, currentStatus: 3, updateStatus: 3)
  expect(jitter.hasHinge && jitter.status == 3 && !jitter.changed, "same hinge status should not republish")

  // Folding from fullyOpen (3) to partiallyOpen (2) republishes so book-posture division regions update.
  let bookPosture = OniLayoutMetricsView.nextHingeState(currentHasHinge: true, currentStatus: 3, updateStatus: 2)
  expect(bookPosture.hasHinge && bookPosture.status == 2 && bookPosture.changed, "hinge status transition should republish")

  // Temporary detachment preserves hasHinge capability.
  let detached = OniLayoutMetricsView.nextHingeState(currentHasHinge: true, currentStatus: 2, updateStatus: nil)
  expect(detached.hasHinge && detached.status == nil && detached.changed, "detachment must preserve hasHinge=true")
}

private func runOrientationTests() {
  expect(
    OniWorkspaceOrientationSubscriber.supportedOrientations(
      isPad: false, padOrientations: [], freeRotation: false, isHingeWindow: false
    ) == .portrait,
    "ordinary phone stays portrait-locked"
  )
  expect(
    OniWorkspaceOrientationSubscriber.supportedOrientations(
      isPad: false, padOrientations: [], freeRotation: false, isHingeWindow: true
    ) == .allButUpsideDown,
    "iPhone Duo hinge window unlocks landscape orientations"
  )
  expect(
    OniWorkspaceOrientationSubscriber.supportedOrientations(
      isPad: false, padOrientations: [], freeRotation: true, isHingeWindow: false
    ) == .allButUpsideDown,
    "freeRotation unlocks orientations on non-hinge phone"
  )
  expect(
    OniWorkspaceOrientationSubscriber.supportedOrientations(
      isPad: true, padOrientations: [], freeRotation: false, isHingeWindow: false
    ) == .all,
    "iPad allows all orientations by default"
  )
  expect(
    OniWorkspaceOrientationSubscriber.supportedOrientations(
      isPad: true, padOrientations: ["UIInterfaceOrientationPortrait"], freeRotation: false, isHingeWindow: false
    ) == .portrait,
    "portrait-only iPad Info.plist stays portrait"
  )
}

MainActor.assumeIsolated {
  runKeyboardCommandTests()
  runHingeStateTests()
  runOrientationTests()
  print("oni-native-controls tests passed")
}
