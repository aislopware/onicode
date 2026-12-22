import ExpoModulesCore
import UIKit

enum OniComposerClipboard {
  static let fragmentType = "app.onicode.context-fragment"

  // Pasted thread links become chips in JS; packages/shared/src/threadLinks.ts parses them.
  static func hasThreadLink(_ text: String) -> Bool {
    text.contains("oni-thread://v2/") || text.contains("https://app.t3.codes/threads/")
  }

  private static func filteredFragment(for text: String, fragment: String) -> (encoded: Data, attribute: String)? {
    guard let data = fragment.data(using: .utf8),
          var payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let records = payload["records"] as? [[String: Any]] else {
      return nil
    }
    var selected = records.filter { record in
      guard let id = record["contextId"] as? String else { return false }
      return text.contains("/\(id))")
    }
    let screenshots = Set(selected.compactMap { $0["screenshotContextId"] as? String })
    selected.append(contentsOf: records.filter { screenshots.contains($0["contextId"] as? String ?? "") && !text.contains("/\($0["contextId"] as? String ?? ""))") })
    payload["records"] = selected
    guard !selected.isEmpty,
          let encoded = try? JSONSerialization.data(withJSONObject: payload),
          let raw = String(data: encoded, encoding: .utf8) else {
      return nil
    }
    let attribute = raw.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
    return (encoded: encoded, attribute: attribute)
  }

  private static func hasContextFragmentAttribute(_ html: String) -> Bool {
    html.range(
      of: #"^(?:\s*<!DOCTYPE[^>]*>)?\s*<(?:html|div|pre)\b[^>]*\bdata-oni-context-fragment=(?:"[^"]+"|'[^']+')"#,
      options: [.regularExpression, .caseInsensitive]
    ) != nil
  }

  private static func htmlWithFragment(_ existingHtml: String?, text: String, attribute: String) -> Data {
    if let html = existingHtml, !html.isEmpty {
      if hasContextFragmentAttribute(html) {
        return Data(html.utf8)
      }
      if let range = html.range(of: #"<html(?=[\s>])"#, options: [.regularExpression, .caseInsensitive]) {
        var updated = html
        updated.replaceSubrange(range, with: "\(html[range]) data-oni-context-fragment=\"\(attribute)\"")
        return Data(updated.utf8)
      }
      return Data("<div data-oni-context-fragment=\"\(attribute)\">\(html)</div>".utf8)
    }
    let escaped = text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    return Data("<pre data-oni-context-fragment=\"\(attribute)\">\(escaped)</pre>".utf8)
  }

  static func write(text: String, fragment: String) {
    var items: [String: Any] = ["public.utf8-plain-text": text]
    if let filtered = filteredFragment(for: text, fragment: fragment) {
      items[fragmentType] = filtered.encoded
      items["public.html"] = htmlWithFragment(nil, text: text, attribute: filtered.attribute)
    }
    UIPasteboard.general.items = [items]
  }

  static func attach(text: String, fragment: String, expectedText: String? = nil) {
    guard let filtered = filteredFragment(for: text, fragment: fragment) else { return }
    let board = UIPasteboard.general
    guard board.string == (expectedText ?? text) else { return }
    var items = board.items.first ?? ["public.utf8-plain-text": text]
    items["public.utf8-plain-text"] = text
    let existingHtml: String?
    if let htmlData = items["public.html"] as? Data {
      existingHtml = String(data: htmlData, encoding: .utf8)
    } else if let htmlString = items["public.html"] as? String {
      existingHtml = htmlString
    } else {
      existingHtml = nil
    }
    items[fragmentType] = filtered.encoded
    items["public.html"] = htmlWithFragment(existingHtml, text: text, attribute: filtered.attribute)
    board.items = [items]
  }

  static func read() -> [String: String] {
    let board = UIPasteboard.general
    return [
      "text": board.string ?? "",
      "fragment": board.data(forPasteboardType: fragmentType).flatMap { String(data: $0, encoding: .utf8) } ?? "",
      "html": board.data(forPasteboardType: "public.html").flatMap { String(data: $0, encoding: .utf8) } ?? "",
    ]
  }
}

@ExpoModule("OniComposerEditor")
public class OniComposerEditorModule: Module {
  // UIPasteboard is main-thread only, so the member is main-actor isolated.
  @JS
  @MainActor
  func writeContextClipboard(text: String, fragment: String) async {
    OniComposerClipboard.write(text: text, fragment: fragment)
  }

  @JS
  @MainActor
  func attachContextClipboard(text: String, fragment: String, expectedText: String?) async {
    OniComposerClipboard.attach(text: text, fragment: fragment, expectedText: expectedText)
  }

  public func definition() -> ModuleDefinition {
    View(OniComposerEditorView.self) {
      Prop("controlledDocumentJson") { (view: OniComposerEditorView, documentJson: String) in
        view.setControlledDocumentJson(documentJson)
      }
      Prop("themeJson") { (view: OniComposerEditorView, themeJson: String) in
        view.setThemeJson(themeJson)
      }
      Prop("clipboardFragment") { (view: OniComposerEditorView, fragment: String) in
        view.setClipboardFragment(fragment)
      }
      Prop("placeholder") { (view: OniComposerEditorView, placeholder: String) in
        view.setPlaceholder(placeholder)
      }
      Prop("placeholderHint") { (view: OniComposerEditorView, placeholderHint: String) in
        view.setPlaceholderHint(placeholderHint)
      }
      Prop("fontFamily") { (view: OniComposerEditorView, fontFamily: String) in
        view.setFontFamily(fontFamily)
      }
      Prop("fontSize") { (view: OniComposerEditorView, fontSize: Double) in
        view.setFontSize(CGFloat(fontSize))
      }
      Prop("lineHeight") { (view: OniComposerEditorView, lineHeight: Double) in
        view.setLineHeight(CGFloat(lineHeight))
      }
      Prop("contentInsetVertical") { (view: OniComposerEditorView, contentInsetVertical: Double) in
        view.setContentInsetVertical(CGFloat(contentInsetVertical))
      }
      Prop("editable") { (view: OniComposerEditorView, editable: Bool) in
        view.setEditable(editable)
      }
      Prop("readOnly") { (view: OniComposerEditorView, readOnly: Bool) in
        view.setReadOnly(readOnly)
      }
      Prop("scrollEnabled") { (view: OniComposerEditorView, scrollEnabled: Bool) in
        view.setScrollEnabled(scrollEnabled)
      }
      Prop("autoFocus") { (view: OniComposerEditorView, autoFocus: Bool) in
        view.setAutoFocus(autoFocus)
      }
      Prop("autoCorrect") { (view: OniComposerEditorView, autoCorrect: Bool) in
        view.setAutoCorrect(autoCorrect)
      }
      Prop("spellCheck") { (view: OniComposerEditorView, spellCheck: Bool) in
        view.setSpellCheck(spellCheck)
      }
      Prop("submitTitle") { (view: OniComposerEditorView, title: String) in
        view.setSubmitTitle(title)
      }
      Prop("alternateSubmitTitle") { (view: OniComposerEditorView, title: String) in
        view.setAlternateSubmitTitle(title)
      }
      Prop("enterBehavior") { (view: OniComposerEditorView, behavior: String) in
        view.setEnterBehavior(behavior)
      }
      Prop("textPasteThresholdBytes") { (view: OniComposerEditorView, threshold: Int) in
        view.setTextPasteThresholdBytes(threshold)
      }
      Prop("maxInputChars") { (view: OniComposerEditorView, maxInputChars: Int) in
        view.setMaxInputChars(maxInputChars)
      }

      Events(
        "onComposerChange",
        "onComposerSelectionChange",
        "onComposerFocus",
        "onComposerBlur",
        "onComposerSubmit",
        "onComposerPasteImages",
        "onComposerPasteImagesPending",
        "onComposerContextPress",
        "onComposerPasteContext",
        "onComposerPasteText",
        "onComposerContentSizeChange"
      )

      AsyncFunction("focus") { (view: OniComposerEditorView) in
        view.focusEditor()
      }
      AsyncFunction("blur") { (view: OniComposerEditorView) in
        view.blurEditor()
      }
      AsyncFunction("setSelection") { (view: OniComposerEditorView, start: Int, end: Int) in
        view.setSelection(start: start, end: end)
      }
      AsyncFunction("readState") { (view: OniComposerEditorView) -> [String: Any] in
        view.readState()
      }
    }
  }
}
