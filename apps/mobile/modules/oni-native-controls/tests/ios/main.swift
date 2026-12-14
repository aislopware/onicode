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
  view.updateTraitsIfNeeded()
  let unfoldedDuoCommands = view.buildKeyCommands(isPad: false)
  let unfoldedCmdK = unfoldedDuoCommands.first { $0.input == "k" && $0.modifierFlags == .command }
  expect(unfoldedCmdK?.discoverabilityTitle == "Command Palette", "unfolded Duo should bind Cmd+K to Command Palette")
  expect(unfoldedDuoCommands.contains { $0.input == "1" && $0.modifierFlags == .command }, "unfolded Duo should enable Cmd+1 thread jump")
  expect(unfoldedDuoCommands.contains { $0.input == "9" && $0.modifierFlags == .command }, "unfolded Duo should enable Cmd+9 thread jump")

  // Folded iPhone Duo / ordinary iPhone (phone idiom + compact width) keeps Cmd+K on Focus Search and omits Cmd+1..9.
  view.traitOverrides.horizontalSizeClass = .compact
  view.updateTraitsIfNeeded()
  let foldedDuoCommands = view.buildKeyCommands(isPad: false)
  let foldedCmdK = foldedDuoCommands.first { $0.input == "k" && $0.modifierFlags == .command }
  expect(foldedCmdK?.discoverabilityTitle == "Focus Search", "folded Duo should bind Cmd+K to Focus Search")
  expect(!foldedDuoCommands.contains { $0.input == "1" && $0.modifierFlags == .command }, "folded Duo should omit Cmd+1 thread jump")

  // iPad in compact Slide Over still retains iPad shortcuts.
  let compactPadCommands = view.buildKeyCommands(isPad: true)
  let compactPadCmdK = compactPadCommands.first { $0.input == "k" && $0.modifierFlags == .command }
  expect(compactPadCmdK?.discoverabilityTitle == "Command Palette", "compact iPad should keep Cmd+K on Command Palette")
  expect(compactPadCommands.contains { $0.input == "1" && $0.modifierFlags == .command }, "compact iPad should keep Cmd+1 thread jump")

  // View-controller first responders (such as OniNativeImageViewer) must be recognized so focus isn't stolen.
  final class StubFirstResponderVC: UIViewController {
    var fakeFirstResponder = false
    override var isFirstResponder: Bool { fakeFirstResponder }
  }
  let rootVC = UIViewController()
  let childVC = StubFirstResponderVC()
  rootVC.addChild(childVC)
  expect(rootVC.oniControllerFirstResponder() == nil, "no first responder when child VC is inactive")
  childVC.fakeFirstResponder = true
  expect(rootVC.oniControllerFirstResponder() === childVC, "controller first responder must be discovered through child hierarchy")
}

@MainActor
private func runSharePresentationTests() {
  let presenter = UIViewController()
  presenter.view.frame = CGRect(x: 0, y: 0, width: 800, height: 1000)
  let source = UIView(frame: CGRect(x: 40, y: 60, width: 120, height: 44))

  // Unfolded iPhone Duo (phone idiom + regular width): keeps popover anchored and does not clobber with .automatic.
  let unfolded = UIActivityViewController(activityItems: ["hello"], applicationActivities: nil)
  try! configureShareActivity(
    unfolded,
    title: "Share",
    source: source,
    presenter: presenter,
    context: SharePresentationContext(
      isPad: false, presenterSizeClass: .regular, windowSizeClass: .regular, sourceAttached: true
    )
  )
  expect(unfolded.modalPresentationStyle == .popover, "unfolded Duo must keep popover presentation style")
  expect(unfolded.popoverPresentationController?.sourceView === source, "unfolded Duo should anchor to attached source")
  expect(unfolded.popoverPresentationController?.sourceRect == source.bounds, "unfolded Duo should use source bounds")

  // Compact sheet presented inside an unfolded iPhone Duo regular-width window must still anchor popover.
  let sheetOnDuo = UIActivityViewController(activityItems: ["hello"], applicationActivities: nil)
  try! configureShareActivity(
    sheetOnDuo,
    title: nil,
    source: nil,
    presenter: presenter,
    context: SharePresentationContext(
      isPad: false, presenterSizeClass: .compact, windowSizeClass: .regular, sourceAttached: false
    )
  )
  expect(sheetOnDuo.modalPresentationStyle == .popover, "sheet in regular Duo window must keep popover style")
  expect(sheetOnDuo.popoverPresentationController?.sourceView === presenter.view, "sheet in Duo window must anchor to presenter.view")
  expect(sheetOnDuo.popoverPresentationController?.permittedArrowDirections == [], "fallback center anchor should suppress arrows")

  // Unmounted source (window == nil) falls back to presenter.view instead of crashing on detached sourceView.
  let detachedSource = UIActivityViewController(activityItems: ["hello"], applicationActivities: nil)
  try! configureShareActivity(
    detachedSource,
    title: nil,
    source: source,
    presenter: presenter,
    context: SharePresentationContext(
      isPad: false, presenterSizeClass: .regular, windowSizeClass: .regular, sourceAttached: false
    )
  )
  expect(detachedSource.popoverPresentationController?.sourceView === presenter.view, "detached source must fall back to presenter.view")

  // Folded Duo / regular iPhone (phone idiom + compact presenter + compact window) adapts off .popover.
  let compactPhone = UIActivityViewController(activityItems: ["hello"], applicationActivities: nil)
  try! configureShareActivity(
    compactPhone,
    title: nil,
    source: source,
    presenter: presenter,
    context: SharePresentationContext(
      isPad: false, presenterSizeClass: .compact, windowSizeClass: .compact, sourceAttached: true
    )
  )
  expect(
    compactPhone.modalPresentationStyle != .popover && compactPhone.popoverPresentationController == nil,
    "compact phone should adapt off popover presentation"
  )

  // Share items preserve URL objects for rich iOS link previews and plain strings for messages.
  let urlItems = shareActivityItems(message: nil, url: "https://github.com/aislopware/onicode/pull/1156")
  expect(urlItems.count == 1 && (urlItems[0] as? URL)?.host == "github.com", "valid URL should be passed as URL")
  let msgItems = shareActivityItems(message: "Response text", url: nil)
  expect(msgItems.count == 1 && (msgItems[0] as? String) == "Response text", "message should be passed as String")
  let fallbackItems = shareActivityItems(message: nil, url: "not a url")
  expect(fallbackItems.count == 1 && (fallbackItems[0] as? String) == "not a url", "scheme-less url should fall back to String")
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
  runSharePresentationTests()
  runHingeStateTests()
  runOrientationTests()
  print("oni-native-controls tests passed")
}
