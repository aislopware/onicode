# Notes

- `vp run dev:desktop` prints the real ports and the pairing URL. Open the complete pairing URL once. If its token is used or expired, `node apps/server/src/bin.ts pair` prints a fresh one.
- `preview_status` reports `available: false` or `tabId: null` when no tab exists yet; `preview_open` then opens one. The panel is a blocker only if the tools are absent or `preview_open` fails.
- The `Replay (dev)` provider replays recorded turns through the real adapter and orchestration. Its models are scenarios; `showcase` covers thinking, a plan, tool calls, an approval and markdown. Start one with `Ctrl+Alt+Shift+R`, `window.onidev.replay("showcase")` through `preview_evaluate`, or `node apps/server/src/bin.ts thread start --base-dir .onicode --provider devReplay --model showcase <project> "go"`.
- Test with meaningful projects and threads, not an empty database. Stop the test server before writing to its SQLite.
- To share, start with `vp run dev --share` (`dev:desktop` cannot be shared) and give the user a fresh, complete pairing URL you have not opened.
- Stop a process by its terminal session or the PID you captured. The end of your turn is not teardown.
