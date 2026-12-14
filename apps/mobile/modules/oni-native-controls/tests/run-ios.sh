#!/bin/bash
set -euo pipefail
module_dir=$(cd "$(dirname "$0")/.." && pwd)
compiler=$(xcrun --find swiftc)
sim_sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
sim_version=$(xcrun --sdk iphonesimulator --show-sdk-version)
mac_sdk=$(xcrun --sdk macosx --show-sdk-path)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT

# 1. Typecheck the real iPhone Duo and orientation/presentation Swift sources against the real
#    iPhoneSimulator SDK so `#if canImport(UIKit, _version: 9127.0.85)` Duo APIs are compiled directly.
python3 - "$module_dir" "$output/duo-typecheck.swift" "$sim_version" <<'PYTHON'
import re
import sys
from pathlib import Path

module = Path(sys.argv[1])
out_path = Path(sys.argv[2])
sim_version = sys.argv[3]

def strip_expo(text: str) -> str:
    return text.replace("import ExpoModulesCore\n", "")

layout_metrics = strip_expo((module / "ios/OniLayoutMetricsView.swift").read_text())
bleed_view = strip_expo((module / "ios/OniScrollEdgeBleedView.swift").read_text())
orientation = strip_expo((module / "ios/OniWorkspaceOrientationSubscriber.swift").read_text())
keyboard_raw = strip_expo((module / "ios/OniKeyboardCommandsModule.swift").read_text())
keyboard_view = keyboard_raw[keyboard_raw.index("public final class OniKeyboardCommandsView") :]
presentation = strip_expo((module / "ios/OniNativePresentation.swift").read_text())

parts = [int(x) for x in re.findall(r"\d+", sim_version)[:2]]
while len(parts) < 2:
    parts.append(0)
sdk_check = ""
if tuple(parts) >= (27, 1):
    sdk_check = """
#if !canImport(UIKit, _version: 9127.0.85)
#error("iOS 27.1+ SDK must satisfy canImport(UIKit, _version: 9127.0.85) for iPhone Duo support")
#endif
"""

stubs = """
import Foundation
import UIKit

public final class AppContext {}
open class ExpoAppDelegateSubscriber: NSObject {}
open class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable)
  public required init?(coder: NSCoder) { fatalError("init(coder:) is unused") }
}
final class EventDispatcher {
  var payloads: [[String: Any]] = []
  func callAsFunction(_ payload: [String: Any] = [:]) { payloads.append(payload) }
}
struct Promise {
  func resolve(_ value: Any? = nil) {}
  func reject(_ error: Error) {}
  func reject(_ code: String, _ message: String) {}
}
"""

out_path.write_text(
    stubs
    + "\n"
    + sdk_check
    + "\n"
    + orientation
    + "\n"
    + layout_metrics
    + "\n"
    + bleed_view
    + "\n"
    + keyboard_view
    + "\n"
    + presentation
)
PYTHON

"$compiler" -typecheck \
  -module-cache-path "$output/module-cache" \
  -target "$(uname -m)-apple-ios18.0-simulator" \
  -sdk "$sim_sdk" \
  "$output/duo-typecheck.swift"
echo "iOS Simulator ($sim_version) Duo native controls typecheck passed"

# 2. Run UIKit unit tests for orientation, share presentation, and hardware keyboard shortcuts.
python3 - "$module_dir" "$output/main.swift" <<'PYTHON'
import sys
from pathlib import Path

module = Path(sys.argv[1])
out_path = Path(sys.argv[2])

def strip_expo(text: str) -> str:
    return text.replace("import ExpoModulesCore\n", "")

orientation = strip_expo((module / "ios/OniWorkspaceOrientationSubscriber.swift").read_text())
layout_metrics = strip_expo((module / "ios/OniLayoutMetricsView.swift").read_text())
keyboard_raw = strip_expo((module / "ios/OniKeyboardCommandsModule.swift").read_text())
keyboard_view = keyboard_raw[keyboard_raw.index("public final class OniKeyboardCommandsView") :]
presentation = strip_expo((module / "ios/OniNativePresentation.swift").read_text())
tests = (module / "tests/ios/main.swift").read_text()

stubs = """
import Foundation
import UIKit

public final class AppContext {}
open class ExpoAppDelegateSubscriber: NSObject {}
open class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable)
  public required init?(coder: NSCoder) { fatalError("init(coder:) is unused") }
}
final class EventDispatcher {
  var payloads: [[String: Any]] = []
  func callAsFunction(_ payload: [String: Any] = [:]) { payloads.append(payload) }
}
struct Promise {
  func resolve(_ value: Any? = nil) {}
  func reject(_ error: Error) {}
  func reject(_ code: String, _ message: String) {}
}
"""

out_path.write_text(
    stubs
    + "\n"
    + orientation
    + "\n"
    + layout_metrics
    + "\n"
    + keyboard_view
    + "\n"
    + presentation
    + "\n"
    + tests
)
PYTHON

"$compiler" -module-cache-path "$output/module-cache" \
  -target "$(uname -m)-apple-ios18.0-macabi" -sdk "$mac_sdk" \
  -F "$mac_sdk/System/iOSSupport/System/Library/Frameworks" \
  "$output/main.swift" -o "$output/native-controls-tests"
"$output/native-controls-tests"
