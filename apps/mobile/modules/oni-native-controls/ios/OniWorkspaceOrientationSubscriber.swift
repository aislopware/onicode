import ExpoModulesCore
import UIKit

public final class OniWorkspaceOrientationSubscriber: ExpoAppDelegateSubscriber {
  private static let hingeWindows = NSHashTable<UIWindow>.weakObjects()

  /// A screen that reads better sideways, such as the remote desktop, is open. Main thread only.
  static var freeRotation = false {
    didSet {
      guard freeRotation != oldValue else { return }
      for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
        for window in scene.windows {
          window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        }
      }
    }
  }

  static func allowHingeOrientations(in window: UIWindow) {
    guard !hingeWindows.contains(window) else { return }
    hingeWindows.add(window)
    window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
  }

  static func supportedOrientations(
    isPad: Bool,
    padOrientations: [String],
    freeRotation: Bool,
    isHingeWindow: Bool
  ) -> UIInterfaceOrientationMask {
    if isPad {
      return padOrientations == ["UIInterfaceOrientationPortrait"] ? .portrait : .all
    }
    if freeRotation { return .allButUpsideDown }
    return isHingeWindow ? .allButUpsideDown : .portrait
  }

  public func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
    let orientations = Bundle.main.object(forInfoDictionaryKey: "UISupportedInterfaceOrientations~ipad") as? [String] ?? []
    return Self.supportedOrientations(
      isPad: UIDevice.current.userInterfaceIdiom == .pad,
      padOrientations: orientations,
      freeRotation: Self.freeRotation,
      isHingeWindow: window.map { Self.hingeWindows.contains($0) } == true
    )
  }
}
