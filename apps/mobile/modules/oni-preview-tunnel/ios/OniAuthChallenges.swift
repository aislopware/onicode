import Foundation

/// A page's HTTP auth challenges waiting for the user, one ask per origin and realm. A nil answer
/// cancels. WebKit throws when a challenge's handler is dropped uncalled, so whatever is left is
/// cancelled on the next navigation and when this store goes.
@MainActor
final class OniAuthChallenges {
  private struct Ask {
    let requestId: String
    let origin: String
    let realm: String
    var answers: [(URLCredential?) -> Void]
  }

  private var asks: [Ask] = []

  /// The new ask's id, or nil when the same origin and realm is already asked and this joins it.
  func add(origin: String, realm: String, answer: @escaping (URLCredential?) -> Void) -> String? {
    if let index = asks.firstIndex(where: { $0.origin == origin && $0.realm == realm }) {
      asks[index].answers.append(answer)
      return nil
    }
    let requestId = UUID().uuidString
    asks.append(Ask(requestId: requestId, origin: origin, realm: realm, answers: [answer]))
    return requestId
  }

  func resolve(_ requestId: String, credential: URLCredential?) {
    guard let index = asks.firstIndex(where: { $0.requestId == requestId }) else { return }
    for answer in asks.remove(at: index).answers { answer(credential) }
  }

  /// The ids of the asks it cancelled, whose prompts JavaScript closes.
  @discardableResult
  func cancelAll() -> [String] {
    let cancelled = asks
    asks = []
    for answer in cancelled.flatMap(\.answers) { answer(nil) }
    return cancelled.map(\.requestId)
  }

  // Its view is released on the main thread, as UIKit requires, which WebKit's handlers need too.
  deinit { MainActor.assumeIsolated { _ = cancelAll() } }
}
