import ExpoModulesCore
import UIKit

final class OniPresentationSources {
  private class Entry {
    weak var view: UIView?
    init(_ view: UIView) { self.view = view }
  }

  /// The same file embedded twice registers twice; removing one copy keeps the other.
  private var entries: [String: [Entry]] = [:]

  func register(_ view: UIView, identifier: String) {
    var list = (entries[identifier] ?? []).filter { $0.view != nil && $0.view !== view }
    list.append(Entry(view))
    entries[identifier] = list
  }

  func remove(_ view: UIView, identifier: String) {
    let list = (entries[identifier] ?? []).filter { $0.view != nil && $0.view !== view }
    entries[identifier] = list.isEmpty ? nil : list
  }

  func view(for identifier: String) -> UIView? {
    let views = (entries[identifier] ?? []).compactMap(\.view)
    // Prefer an on-screen copy, the latest first; use the child bounds, not the wrapper's stretched ones.
    let source = views.last(where: { view in
      guard let window = view.window else { return false }
      return window.bounds.intersects(view.convert(view.bounds, to: window))
    }) ?? views.last
    return source?.subviews.first
  }
}

final class OniPresentationSourceView: ExpoView {
  weak var sources: OniPresentationSources?
  var identifier = "" {
    didSet {
      sources?.remove(self, identifier: oldValue)
      if !identifier.isEmpty { sources?.register(self, identifier: identifier) }
    }
  }

  deinit {
    sources?.remove(self, identifier: identifier)
  }
}

final class OniContextSheetSizeView: ExpoView {
  var contentHeight: CGFloat = 0 {
    didSet { updateSheet() }
  }
  private weak var configuredSheet: UISheetPresentationController?
  private var appliedHeight: CGFloat = 0

  override func didMoveToWindow() {
    super.didMoveToWindow()
    // The modal's presentation controller is attached after the content view.
    DispatchQueue.main.async { [weak self] in self?.updateSheet() }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    updateSheet()
  }

  private func updateSheet() {
    guard window != nil, contentHeight > 0 else { return }
    var responder: UIResponder? = self
    while let current = responder {
      if let controller = current as? UIViewController,
         controller.presentingViewController != nil,
         let sheet = controller.sheetPresentationController {
        guard configuredSheet !== sheet || abs(appliedHeight - contentHeight) > 1 else { return }
        configuredSheet = sheet
        appliedHeight = contentHeight
        let height = contentHeight
        let identifier = UISheetPresentationController.Detent.Identifier("oni-context-content")
        sheet.animateChanges {
          sheet.detents = [.custom(identifier: identifier) { context in
            min(height, context.maximumDetentValue * 0.92)
          }]
          sheet.selectedDetentIdentifier = identifier
          sheet.prefersGrabberVisible = true
          sheet.prefersScrollingExpandsWhenScrolledToEdge = false
        }
        return
      }
      responder = current.next
    }
  }
}

struct SharePresentationContext {
  let isPad: Bool
  let presenterSizeClass: UIUserInterfaceSizeClass
  let windowSizeClass: UIUserInterfaceSizeClass?
  let sourceAttached: Bool

  init(
    isPad: Bool,
    presenterSizeClass: UIUserInterfaceSizeClass,
    windowSizeClass: UIUserInterfaceSizeClass?,
    sourceAttached: Bool
  ) {
    self.isPad = isPad
    self.presenterSizeClass = presenterSizeClass
    self.windowSizeClass = windowSizeClass
    self.sourceAttached = sourceAttached
  }

  init(presenter: UIViewController, source: UIView?) {
    let attached = source?.window != nil
    let window = (attached ? source?.window : nil) ?? presenter.viewIfLoaded?.window
    self.init(
      isPad: presenter.traitCollection.userInterfaceIdiom == .pad,
      presenterSizeClass: presenter.traitCollection.horizontalSizeClass,
      windowSizeClass: window?.traitCollection.horizontalSizeClass,
      sourceAttached: attached
    )
  }
}

func shareActivityItems(message: String?, url: String?) -> [Any] {
  var items: [Any] = []
  if let message, !message.isEmpty {
    items.append(message)
  }
  if let url, !url.isEmpty {
    if let parsed = URL(string: url), parsed.scheme != nil {
      items.append(parsed)
    } else {
      items.append(url)
    }
  }
  return items
}

func configureShareActivity(
  _ activity: UIActivityViewController,
  title: String?,
  source: UIView?,
  presenter: UIViewController,
  context: SharePresentationContext? = nil
) throws {
  let resolved = context ?? SharePresentationContext(presenter: presenter, source: source)
  let attachedSource = resolved.sourceAttached ? source : nil
  guard let origin = attachedSource ?? presenter.view else {
    throw NSError(
      domain: "OniNativePresentation",
      code: 2,
      userInfo: [NSLocalizedDescriptionKey: "The presenting screen is no longer open."]
    )
  }
  if let title, !title.isEmpty {
    activity.title = title
  }
  activity.overrideUserInterfaceStyle = attachedSource?.traitCollection.userInterfaceStyle
    ?? presenter.traitCollection.userInterfaceStyle

  // Compact phone windows adapt the share scene as a sheet. Regular-width windows (iPad,
  // unfolded iPhone Duo, or a compact sheet inside a regular window) need an attached popover anchor.
  if !resolved.isPad && resolved.presenterSizeClass == .compact && resolved.windowSizeClass == .compact {
    activity.modalPresentationStyle = .automatic
    return
  }
  if let popover = activity.popoverPresentationController {
    popover.sourceView = origin
    popover.sourceRect = attachedSource?.bounds
      ?? CGRect(x: origin.bounds.midX, y: origin.bounds.midY, width: 1, height: 1)
    if attachedSource == nil {
      popover.permittedArrowDirections = []
    }
  }
}

func presentFileShare(
  url: URL,
  title: String,
  source: UIView?,
  presenter: UIViewController,
  promise: Promise
) throws {
  guard url.isFileURL, FileManager.default.isReadableFile(atPath: url.path) else {
    throw NSError(
      domain: "OniNativePresentation",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: "The file is no longer available."]
    )
  }

  let activity = UIActivityViewController(activityItems: [url], applicationActivities: nil)
  try configureShareActivity(activity, title: title, source: source, presenter: presenter)
  activity.completionWithItemsHandler = { _, _, _, _ in promise.resolve(nil) }
  presenter.present(activity, animated: true)
}

func presentContentShare(
  message: String?,
  url: String?,
  title: String?,
  presenter: UIViewController,
  promise: Promise
) throws {
  let items = shareActivityItems(message: message, url: url)
  guard !items.isEmpty else {
    throw NSError(
      domain: "OniNativePresentation",
      code: 3,
      userInfo: [NSLocalizedDescriptionKey: "There is nothing to share."]
    )
  }

  let activity = UIActivityViewController(activityItems: items, applicationActivities: nil)
  try configureShareActivity(activity, title: title, source: nil, presenter: presenter)
  activity.completionWithItemsHandler = { _, _, _, _ in promise.resolve(nil) }
  presenter.present(activity, animated: true)
}
