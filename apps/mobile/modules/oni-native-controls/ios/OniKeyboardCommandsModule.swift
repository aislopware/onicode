import ExpoModulesCore
import UIKit

public final class OniKeyboardCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OniKeyboardCommands")

    View(OniKeyboardCommandsView.self) {
      Prop("enabledCommands") { (view: OniKeyboardCommandsView, commands: [String]) in
        view.setEnabledCommands(commands)
      }
      // JS supplies translated titles keyed by command id; "find" names Command-F and
      // "threadJump" is a pattern with an {index} placeholder.
      Prop("titles") { (view: OniKeyboardCommandsView, titles: [String: String]) in
        view.setTitles(titles)
      }
      Events("onCommand")
    }
  }
}

public final class OniKeyboardCommandsView: ExpoView {
  let onCommand = EventDispatcher()
  private var enabledCommands = Set<String>()
  private var titles: [String: String] = [:]
  private let shortcutInputView = UIView(frame: .zero)

  public override var canBecomeFirstResponder: Bool { true }

  // This responder handles hardware shortcuts, so reclaiming it must not show a software keyboard.
  public override var inputView: UIView? { shortcutInputView }

  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(openCommandPalette) || action == #selector(paletteNext) || action == #selector(palettePrevious) || action == #selector(paletteDismiss),
       let input = window?.oniFirstResponder as? UITextInput,
       input.markedTextRange != nil {
      return false
    }
    return super.canPerformAction(action, withSender: sender)
  }

  public override var keyCommands: [UIKeyCommand]? {
    buildKeyCommands(isPad: UIDevice.current.userInterfaceIdiom == .pad)
  }

  func buildKeyCommands(isPad: Bool) -> [UIKeyCommand] {
    let usesWideShortcuts = isPad || traitCollection.horizontalSizeClass == .regular
    var commands = [
      enabledCommand("newTask", input: "n", modifiers: .command, action: #selector(newTask), title: "New Task"),
      enabledCommand("focusSearch", input: "f", modifiers: .command, action: #selector(focusSearch), title: "Find", titleKey: "find"),
      usesWideShortcuts
        ? enabledCommand("commandPalette", input: "k", modifiers: .command, action: #selector(openCommandPalette), title: "Command Palette")
        : enabledCommand("focusSearch", input: "k", modifiers: .command, action: #selector(focusSearch), title: "Focus Search"),
      enabledCommand("paletteNext", input: UIKeyCommand.inputDownArrow, modifiers: [], action: #selector(paletteNext), title: "Next Result"),
      enabledCommand("palettePrevious", input: UIKeyCommand.inputUpArrow, modifiers: [], action: #selector(palettePrevious), title: "Previous Result"),
      enabledCommand("paletteDismiss", input: UIKeyCommand.inputEscape, modifiers: [], action: #selector(paletteDismiss), title: "Close Command Palette"),
      enabledCommand("back", input: "[", modifiers: .command, action: #selector(goBack), title: "Back"),
      enabledCommand("files", input: "f", modifiers: [.command, .shift], action: #selector(openFiles), title: "Open Files"),
      enabledCommand("terminal", input: "t", modifiers: [.command, .shift], action: #selector(openTerminal), title: "Open Terminal"),
      enabledCommand("review", input: "r", modifiers: [.command, .shift], action: #selector(openReview), title: "Open Review"),
      enabledCommand(
        "copyThreadReference",
        input: "c",
        modifiers: [.command, .shift],
        action: #selector(copyThreadReference),
        title: "Copy PR Link or Thread"
      ),
      enabledCommand("toggleSidebar", input: "\\", modifiers: .command, action: #selector(handleToggleSidebar), title: "Toggle Sidebar"),
      enabledCommand("cycleHost", input: "h", modifiers: [.command, .shift], action: #selector(cycleHost), title: "Next Machine"),
    ].compactMap { $0 }
    if usesWideShortcuts {
      commands += (1...9).compactMap { index in
        enabledCommand(
          "thread.jump.\(index)",
          input: String(index),
          modifiers: .command,
          action: #selector(jumpToThread(_:)),
          title: titles["threadJump"]?.replacingOccurrences(of: "{index}", with: String(index)) ?? "Go to Thread \(index)"
        )
      }
    }
    return commands
  }

  func setEnabledCommands(_ commands: [String]) {
    enabledCommands = Set(commands)
    reloadKeyCommands()
  }

  func setTitles(_ titles: [String: String]) {
    guard titles != self.titles else { return }
    self.titles = titles
    reloadKeyCommands()
  }

  // UIKit asks for the key commands again when the first responder changes.
  private func reloadKeyCommands() {
    if isFirstResponder {
      resignFirstResponder()
    }
    reclaimFirstResponderIfAvailable()
  }

  private func enabledCommand(
    _ identifier: String,
    input: String,
    modifiers: UIKeyModifierFlags,
    action: Selector,
    title: String,
    titleKey: String? = nil
  ) -> UIKeyCommand? {
    guard enabledCommands.contains(identifier) else { return nil }
    return command(input, modifiers: modifiers, action: action, title: titles[titleKey ?? identifier] ?? title)
  }

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    inputAssistantItem.leadingBarButtonGroups = []
    inputAssistantItem.trailingBarButtonGroups = []
    registerForTraitChanges([UITraitHorizontalSizeClass.self]) { (view: OniKeyboardCommandsView, _: UITraitCollection) in
      view.reloadKeyCommands()
    }
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UITextView.textDidEndEditingNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UITextField.textDidEndEditingNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    reclaimFirstResponderIfAvailable()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    reclaimFirstResponderIfAvailable()
  }

  private func command(
    _ input: String,
    modifiers: UIKeyModifierFlags,
    action: Selector,
    title: String
  ) -> UIKeyCommand {
    let command = UIKeyCommand(input: input, modifierFlags: modifiers, action: action)
    command.discoverabilityTitle = title
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  @objc private func newTask() { emit("newTask") }
  @objc private func openCommandPalette() { emit("commandPalette") }
  @objc private func paletteNext() { emit("paletteNext") }
  @objc private func palettePrevious() { emit("palettePrevious") }
  @objc private func paletteDismiss() { emit("paletteDismiss") }
  @objc private func jumpToThread(_ sender: UIKeyCommand) {
    guard let input = sender.input else { return }
    emit("thread.jump.\(input)")
  }
  @objc private func focusSearch() { emit("focusSearch") }
  @objc private func goBack() { emit("back") }
  @objc private func openFiles() { emit("files") }
  @objc private func openTerminal() { emit("terminal") }
  @objc private func openReview() { emit("review") }
  @objc private func copyThreadReference() { emit("copyThreadReference") }
  @objc private func handleToggleSidebar() { emit("toggleSidebar") }
  @objc private func cycleHost() { emit("cycleHost") }

  private func emit(_ command: String) {
    onCommand(["command": command])
  }

  @objc private func reclaimFirstResponderIfAvailable() {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window?.oniFirstResponder == nil else { return }
      self.becomeFirstResponder()
    }
  }
}

extension UIWindow {
  var oniFirstResponder: UIResponder? {
    if let responder = rootViewController?.oniControllerFirstResponder() { return responder }
    return oniSubviewFirstResponder
  }
}

extension UIViewController {
  func oniControllerFirstResponder() -> UIResponder? {
    var visited = Set<ObjectIdentifier>()
    return oniControllerFirstResponder(visited: &visited)
  }

  private func oniControllerFirstResponder(visited: inout Set<ObjectIdentifier>) -> UIResponder? {
    guard visited.insert(ObjectIdentifier(self)).inserted else { return nil }
    if isFirstResponder { return self }
    // UIKit forwards presentedViewController from children to their presenting ancestor; visited deduplicates.
    if let presented = presentedViewController,
       let responder = presented.oniControllerFirstResponder(visited: &visited) {
      return responder
    }
    for child in children {
      if let responder = child.oniControllerFirstResponder(visited: &visited) {
        return responder
      }
    }
    return nil
  }
}

extension UIView {
  var oniSubviewFirstResponder: UIResponder? {
    if isFirstResponder { return self }
    for subview in subviews {
      if let responder = subview.oniSubviewFirstResponder { return responder }
    }
    return nil
  }
}
