#!/bin/bash
set -euo pipefail
module_dir=$(cd "$(dirname "$0")/.." && pwd)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
# Compile the real HTTP rewriter, stand-in mapping and auth challenges; nothing else is needed.
python3 - "$module_dir" "$output/main.swift" <<'PYTHON'
import sys
from pathlib import Path
module = Path(sys.argv[1])
rewriter = (module / "ios/OniHttpRewriter.swift").read_text()
web_view = (module / "ios/OniTunnelWebView.swift").read_text()
loopback = web_view[web_view.index("enum OniLoopback") :]
challenges = (module / "ios/OniAuthChallenges.swift").read_text().removeprefix("import Foundation\n")
tests = (module / "tests/ios/main.swift").read_text()
Path(sys.argv[2]).write_text("import Network\n" + rewriter + loopback + challenges + "\n" + tests)
PYTHON
xcrun swiftc "$output/main.swift" -o "$output/tunnel-tests"
"$output/tunnel-tests"
