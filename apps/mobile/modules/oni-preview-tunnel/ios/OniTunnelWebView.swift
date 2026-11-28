import ExpoModulesCore
import Network
import WebKit

/// A webview whose loopback is another environment's: `localhost` requests go to a SOCKS
/// listener in this process, which carries each connection over the environment's tunnel.
final class OniTunnelWebView: ExpoView, WKNavigationDelegate {
  let onAccessRequest = EventDispatcher()
  let onNavigationChange = EventDispatcher()
  let onLoadError = EventDispatcher()
  let onPageScroll = EventDispatcher()
  let onAuthRequest = EventDispatcher()
  let onAuthCancel = EventDispatcher()

  private var webView: WKWebView?
  private var proxyPort: UInt16?
  private var environmentId: String?
  private var pendingUrl: String?
  private var requestedUrl: URL?
  /// A link that failed before its page committed leaves the old page current, so retry it.
  private var failedUrl: URL?
  private var observations: [NSKeyValueObservation] = []
  private var reportedScrollY: CGFloat = 0
  private var scrolledDistance: CGFloat = 0
  private var lastOffsetY: CGFloat = 0
  private var topInset: CGFloat = 0
  private let authChallenges = OniAuthChallenges()

  /// JavaScript remounts the view for another environment, so only the first one counts.
  func setEnvironment(_ environmentId: String) {
    guard self.environmentId == nil else { return }
    self.environmentId = environmentId
    OniEnvironmentProxy.forEnvironment(environmentId).attach(self) { [weak self] port in
      self?.proxyPort = port
      self?.attachWebView()
    }
  }

  private func attachWebView() {
    guard webView == nil, let proxyPort, let environmentId else { return }
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = OniEnvironmentProxy.forEnvironment(environmentId)
      .store(proxyPort: proxyPort)
    let webView = WKWebView(frame: bounds, configuration: configuration)
    webView.navigationDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    // The page scrolls under the browser bar, like Safari; `topInset` keeps its top clear.
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.isOpaque = false
    applyTopInset(to: webView)
    webView.isInspectable = true
    addSubview(webView)
    self.webView = webView
    observations = [
      webView.observe(\.url) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.title) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.isLoading) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.canGoBack) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.canGoForward) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.themeColor) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.underPageBackgroundColor) { [weak self] _, _ in self?.reportNavigation() },
      webView.scrollView.observe(\.contentOffset) { [weak self] scrollView, _ in
        self?.reportScroll(scrollView)
      },
    ]
    if let pendingUrl { load(pendingUrl) }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    webView?.frame = bounds
    if let webView { applyIndicatorInsets(to: webView) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    if let webView { applyIndicatorInsets(to: webView) }
  }

  /// The scroll indicator runs from under the bar to above the home indicator.
  private func applyIndicatorInsets(to webView: WKWebView) {
    let insets = UIEdgeInsets(top: topInset, left: 0, bottom: safeAreaInsets.bottom, right: 0)
    if webView.scrollView.verticalScrollIndicatorInsets != insets {
      webView.scrollView.verticalScrollIndicatorInsets = insets
    }
  }

  func load(_ url: String) {
    guard let webView else {
      pendingUrl = url
      return
    }
    pendingUrl = nil
    guard let target = URL(string: url).map(OniLoopback.standIn), webView.url != target else {
      return
    }
    requestedUrl = target
    webView.load(URLRequest(url: target))
  }

  /// Opens `url`, even when it is the address already showing.
  func navigate(_ url: String) {
    guard let webView else {
      pendingUrl = url
      return
    }
    guard let target = URL(string: url).map(OniLoopback.standIn) else { return }
    requestedUrl = target
    webView.load(URLRequest(url: target))
  }

  func setTopInset(_ inset: CGFloat) {
    guard inset != topInset else { return }
    topInset = inset
    if let webView { applyTopInset(to: webView) }
  }

  /// A page resting at its top stays there when the bar grows or shrinks.
  private func applyTopInset(to webView: WKWebView) {
    let scrollView = webView.scrollView
    let atTop = scrollView.contentOffset.y <= -scrollView.contentInset.top + 1
    scrollView.contentInset.top = topInset
    applyIndicatorInsets(to: webView)
    if atTop { scrollView.contentOffset.y = -topInset }
  }

  /// A nil username cancels, and the page shows the site's own 401 response.
  func resolveAuth(_ requestId: String, username: String?, password: String?) {
    let credential = username.map {
      URLCredential(user: $0, password: password ?? "", persistence: .forSession)
    }
    authChallenges.resolve(requestId, credential: credential)
  }

  func goBack() { webView?.goBack() }
  func goForward() { webView?.goForward() }
  // After a failed load the webview may show no page or the previous one, so retry what failed.
  func reload() {
    guard let environmentId else { return reloadPage() }
    OniEnvironmentProxy.forEnvironment(environmentId).ensureListening { [weak self] _ in
      self?.reloadPage()
    }
  }

  private func reloadPage() {
    guard let webView else { return }
    if let target = failedUrl ?? (webView.url == nil ? requestedUrl : nil) {
      failedUrl = nil
      webView.load(URLRequest(url: target))
    } else {
      webView.reload()
    }
  }

  /// Reports how far the user has scrolled, in steps, enough for the bar to follow its direction.
  private func reportScroll(_ scrollView: UIScrollView) {
    // Rubber-banding past either end isn't scrolling, or the bounce back would flip the bar.
    let top = -scrollView.adjustedContentInset.top
    let bottom = max(
      top,
      scrollView.contentSize.height - scrollView.bounds.height
        + scrollView.adjustedContentInset.bottom
    )
    let offset = min(max(scrollView.contentOffset.y, top), bottom)
    defer { lastOffsetY = offset }
    // WebKit's own offset changes while loading aren't the user scrolling.
    let userScrolling = scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating
    if userScrolling { scrolledDistance = max(0, scrolledDistance + offset - lastOffsetY) }
    if offset <= top + 1 { scrolledDistance = 0 }
    let y = scrolledDistance
    guard abs(y - reportedScrollY) >= 24 || (y == 0 && reportedScrollY != 0) else { return }
    reportedScrollY = y
    onPageScroll(["y": y])
  }

  private func reportNavigation() {
    guard let webView else { return }
    onNavigationChange([
      "url": webView.url.map(OniLoopback.shown)?.absoluteString ?? "",
      "title": webView.title ?? "",
      "loading": webView.isLoading,
      "canGoBack": webView.canGoBack,
      "canGoForward": webView.canGoForward,
      // What Safari tints its bar with: the page's theme-color, else its background.
      "pageColor": Self.hex(webView.themeColor ?? webView.underPageBackgroundColor) ?? "",
    ])
  }

  private static func hex(_ color: UIColor?) -> String? {
    var (red, green, blue, alpha): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
    guard let color, color.getRed(&red, green: &green, blue: &blue, alpha: &alpha), alpha > 0
    else { return nil }
    let byte = { (value: CGFloat) in Int((min(max(value, 0), 1) * 255).rounded()) }
    return String(format: "#%02x%02x%02x", byte(red), byte(green), byte(blue))
  }

  func webView(
    _ webView: WKWebView,
    didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    let nsError = error as NSError
    if !(nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) {
      let failing = nsError.userInfo[NSURLErrorFailingURLStringErrorKey] as? String
      failedUrl = failing.flatMap(URL.init(string:)) ?? requestedUrl
    }
    reportError(error)
  }

  /// Links and redirects to loopback go to the stand-in host, which is the one the proxy carries.
  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    let url = navigationAction.request.url
    let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
    // Loading it would open a server on this device. A new window's link leaves this page be.
    if let url, let host = url.host(percentEncoded: false), OniLoopback.isUncarried(host) {
      decisionHandler(.cancel)
      guard navigationAction.targetFrame?.isMainFrame == true else { return }
      failedUrl = url
      onLoadError(["code": -1, "description": "", "url": url.absoluteString, "cause": "address"])
      return
    }
    guard let url, isMainFrame, OniLoopback.standIn(url) != url
    else { return decisionHandler(.allow) }
    decisionHandler(.cancel)
    // The same request at the stand-in host, so a form keeps its method, headers and body.
    var request = navigationAction.request
    let target = OniLoopback.standIn(url)
    request.url = target
    requestedUrl = target
    webView.load(request)
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    // A challenge never follows its own navigation's start, so one still asked is abandoned.
    let requestIds = authChallenges.cancelAll()
    if !requestIds.isEmpty { onAuthCancel(["requestIds": requestIds]) }
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    failedUrl = nil
    // Clear only until a page commits, so loading shows the sheet rather than a white flash.
    // A transparent canvas would draw a page that sets no background on the dark sheet.
    webView.isOpaque = true
  }

  /// Asks the user for a site's own Basic or Digest sign-in; WebKit keeps handling the rest.
  func webView(
    _ webView: WKWebView,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping @MainActor @Sendable (
      URLSession.AuthChallengeDisposition, URLCredential?
    ) -> Void
  ) {
    let space = challenge.protectionSpace
    let method = space.authenticationMethod
    guard
      method == NSURLAuthenticationMethodHTTPBasic || method == NSURLAuthenticationMethodHTTPDigest,
      !space.isProxy()
    else { return completionHandler(.performDefaultHandling, nil) }
    let origin = Self.origin(of: space)
    let realm = space.realm ?? ""
    let requestId = authChallenges.add(origin: origin, realm: realm) { credential in
      // Unanswered, WebKit loads on without credentials and shows the site's 401 page.
      completionHandler(credential == nil ? .performDefaultHandling : .useCredential, credential)
    }
    guard let requestId else { return }
    onAuthRequest(["requestId": requestId, "origin": origin, "realm": realm])
  }

  /// The origin as the page knows it: a stand-in host shows as localhost.
  private static func origin(of space: URLProtectionSpace) -> String {
    var components = URLComponents()
    components.scheme = space.protocol
    components.host = space.host
    let defaultPort = space.protocol == NSURLProtectionSpaceHTTPS ? 443 : 80
    if space.port > 0 && space.port != defaultPort { components.port = space.port }
    return components.url.map(OniLoopback.shown)?.absoluteString ?? space.host
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    reportError(error)
  }

  private func reportError(_ error: Error) {
    let error = error as NSError
    if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
    let failingUrl = (error.userInfo[NSURLErrorFailingURLStringErrorKey] as? String)
      .flatMap(URL.init(string:)).map(OniLoopback.shown)
    // Only loopback pages go through the tunnel, so only they carry its failure.
    let tunneled = failingUrl?.host(percentEncoded: false).map(OniLoopback.isLoopbackHost) ?? true
    onLoadError([
      "code": error.code,
      "description": error.localizedDescription,
      "url": failingUrl?.absoluteString ?? "",
      "debug": "\(error.domain) \(error.code), port \(proxyPort.map(String.init) ?? "none"), " + OniTunnelDiagnostics.shared.summary,
      "cause": tunneled
        ? environmentId.flatMap { OniEnvironmentProxy.forEnvironment($0).lastFailure?.rawValue } ?? ""
        : "",
    ])
  }
}

/// Each environment keeps one listener on one port for the app's life, restarted there if iOS tore
/// it down, and one in-memory data store pointed at it, so cookies survive closing or maximizing a
/// page and never reach another environment's pages. A store saved on disk kept an old launch's
/// proxy port on devices. Access requests go to the newest live view. Main thread only.
private final class OniEnvironmentProxy {
  nonisolated(unsafe) private static var proxies: [String: OniEnvironmentProxy] = [:]

  nonisolated(unsafe) private static var foregroundObserver: NSObjectProtocol?

  static func forEnvironment(_ environmentId: String) -> OniEnvironmentProxy {
    if let proxy = proxies[environmentId] { return proxy }
    // A real device can drop listening sockets while the app is suspended; the simulator never does.
    foregroundObserver = foregroundObserver ?? NotificationCenter.default.addObserver(
      forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
    ) { _ in
      for proxy in proxies.values { proxy.ensureListening { _ in } }
    }
    let proxy = OniEnvironmentProxy()
    proxies[environmentId] = proxy
    return proxy
  }

  private var views: [WeakView] = []
  private var listener: OniSocksListener?
  private var port: UInt16?
  private var waiting: [(UInt16) -> Void] = []
  private var dataStore: WKWebsiteDataStore?

  func store(proxyPort: UInt16) -> WKWebsiteDataStore {
    if let dataStore { return dataStore }
    let store = WKWebsiteDataStore.nonPersistent()
    var proxy = ProxyConfiguration(
      socksv5Proxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: proxyPort)!)
    )
    // Only the stand-in host and its subdomains belong to the environment; the rest loads directly.
    proxy.matchDomains = [OniLoopback.standInHost]
    proxy.allowFailover = false
    store.proxyConfigurations = [proxy]
    dataStore = store
    return store
  }

  func attach(_ view: OniTunnelWebView, onReady: @escaping (UInt16) -> Void) {
    views = views.filter { $0.view != nil } + [WeakView(view: view)]
    ensureListening(onReady)
  }

  /// Starts the listener, or restarts it on its port if iOS tore it down.
  func ensureListening(_ onReady: @escaping (UInt16) -> Void) {
    if let port, listener?.isListening == true { return onReady(port) }
    waiting.append(onReady)
    guard waiting.count == 1 else { return }
    startListener(attempt: 0)
  }

  private func startListener(attempt: Int) {
    listener?.stop()
    let listener = OniSocksListener { [weak self] completion in
      OniTunnelAccess.shared.request(
        ask: { requestId in
          DispatchQueue.main.async {
            guard let view = self?.views.last(where: { $0.view != nil })?.view else {
              return OniTunnelAccess.shared.resolve(requestId: requestId, url: nil)
            }
            view.onAccessRequest(["requestId": requestId])
          }
        },
        completion: completion
      )
    }
    self.listener = listener
    listener.start(
      port: port,
      onReady: { [weak self] port in DispatchQueue.main.async { self?.ready(port) } },
      onFailed: { [weak self, weak listener] in
        DispatchQueue.main.async {
          guard let self, let listener, self.listener === listener else { return }
          if self.waiting.isEmpty { return self.ensureListening { _ in } }
          // Startup failed before it was ready: try again shortly, then give the waiters up so
          // a later reload starts over instead of queueing behind a listener that never came.
          guard attempt < 4 else {
            self.listener = nil
            self.waiting = []
            return
          }
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            guard self.listener === listener, !self.waiting.isEmpty else { return }
            self.startListener(attempt: attempt + 1)
          }
        }
      }
    )
  }

  var lastFailure: OniTunnelFailure? { listener?.lastFailure }

  private func ready(_ port: UInt16) {
    self.port = port
    let waiting = self.waiting
    self.waiting = []
    for onReady in waiting { onReady(port) }
  }
}

private struct WeakView {
  weak var view: OniTunnelWebView?
}

/// Real iPhones never send loopback addresses to a webview's proxy (the simulator does), so the
/// view loads them under a stand-in host the proxy does carry, and shows `localhost` instead.
/// It is as long as `localhost`, so the proxy can swap the two in plain HTTP without
/// changing a message's length. A `.localhost` subdomain keeps its labels in front of it.
enum OniLoopback {
  static let standInHost = "onil.test"

  /// The names of the environment's `localhost`, which it dials at 127.0.0.1 and then ::1; another
  /// loopback address, ::1 included, could reach a different server there.
  static func isLoopbackHost(_ host: String) -> Bool {
    let host = normalized(host)
    return host == "localhost" || host.hasSuffix(".localhost") || IPv4Address(host) == .loopback
  }

  /// A loopback address other than the environment's `localhost`, which the stand-in can't carry.
  static func isUncarried(_ host: String) -> Bool {
    let normalized = normalized(host)
    let ipv6 = IPv6Address(normalized)
    let ipv4 = IPv4Address(normalized) ?? ipv6?.asIPv4
    return (ipv4?.rawValue.first == 127 || ipv6?.isLoopback == true) && !isLoopbackHost(host)
  }

  static func isStandIn(_ host: String) -> Bool {
    let host = normalized(host)
    return host == standInHost || host.hasSuffix("." + standInHost)
  }

  static func standIn(_ url: URL) -> URL {
    guard let typed = url.host(percentEncoded: false), isLoopbackHost(typed) else { return url }
    let host = normalized(typed)
    let subdomain = host.hasSuffix(".localhost") ? String(host.dropLast("localhost".count)) : ""
    return replacingHost(url, with: subdomain + standInHost)
  }

  static func shown(_ url: URL) -> URL {
    guard let host = url.host(percentEncoded: false), isStandIn(host) else { return url }
    return replacingHost(url, with: String(normalized(host).dropLast(standInHost.count)) + "localhost")
  }

  /// Lowercased, without IPv6 brackets or a fully qualified name's trailing dot.
  private static func normalized(_ host: String) -> String {
    var host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    if host.hasSuffix(".") { host.removeLast() }
    return host
  }

  private static func replacingHost(_ url: URL, with host: String) -> URL {
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      return url
    }
    components.host = host
    return components.url ?? url
  }
}
