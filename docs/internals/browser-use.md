# Browser use

Agents browse with Onicode's built-in browser driver (`@onicode/obu-core`,
ported from `oni-browser-use`). Every thread runs code mode, so its `browser.*`
ops talk to a per-thread Bun worker over bidirectional Node IPC
([`ObuWorkerSessions`](../../apps/server/src/browserUse/ObuWorkerSessions.ts));
no provider session gets a browser MCP server, and no external `obu` binary is
downloaded. [`BrowserUseService`](../../apps/server/src/browserUse/BrowserUseService.ts)
selects one of three targets (`panel`, `isolated`, `personal`) and shares the
pinned Bun runtime with code mode.

## The panel keeps its engine

The Browser panel's pages stay Playwright pages. Frame streaming, human
takeover, recording, downloads, profiles and the desktop webview relay are all
built on them. What `@onicode/obu-core` replaces is the agent's half: reading a
page and acting on it.

So the worker does not launch a browser for the panel. It runs the panel lane
inside the worker process and talks to
[`PanelCdpHost`](../../apps/server/src/preview/PanelCdpHost.ts) over the
worker's Node IPC channel: reverse `PanelCdpRpcs` on channel `"r"` handle
target listing/open/close/attach/detach/capture, and ordered raw CDP frames on
channel `"p"` carry page commands and events directly to `ServerBrowserDrivers`.
There is no loopback HTTP/WS bridge or path secret.

## What `PanelCdpHost` decides

- **Whose tabs.** An attach session is scoped to one worker incarnation and one
  MCP credential scope (`hostAssignmentKey`). It lists only the tabs that
  scope's agent may act on, so `Target.getTargets` cannot show another thread's
  pages. Changing the provider session or target re-keys the worker and closes
  the old attach scope.
- **Target ids are derived**, from the thread and tab id. The bridge keeps no
  table, and obu names files after the id.
- **Tabs open and close through `PreviewAutomationBroker`**, the same path as
  `preview_open`. A tab created over raw CDP would be one the panel never
  shows. obu's blank start tab maps to the tab the agent already owns.
- **Control is checked per command, not queued.** A driver pipelines commands
  and waits on events between them; putting them in `SessionControl`'s queue
  can deadlock. Each command is refused while a human holds the tab.
- **A pointer walk reaches the page as one move.** A driver walks the pointer
  to its target in many small moves, and Chromium answers each on the page's
  next frame. A tab nobody watches paints too rarely for that, so the bridge
  forwards only where the pointer came to rest. A drag's moves all pass.
- **A sized capture is the page's, not the panel's.** obu sizes a page for one
  `vision` capture with `Emulation.setDeviceMetricsOverride` and clears it
  after. A desktop page takes the override itself. Playwright holds a headless
  page's metrics and would not see another session's override, so that page is
  resized through its viewport and keeps the browser's own pixel ratio. The
  tab's viewport setting never changes, and
  [`ServerBrowser`](../../apps/server/src/preview/ServerBrowser.ts) restores the
  page when the driver clears the override or detaches, even while a human
  holds the tab. Sets, clears and a desktop tab's captures run one at a time in
  the order they arrived: obu pipelines them, and a clear that overtook its set
  or landed between two tiles would leave the page or the image at the wrong
  size. A size change the page does not answer within five seconds gives up
  its turn. The session detaches only after that restore, since a clear sent
  to a detached session reaches no page.
- **A desktop tab is captured in tiles.** Chromium paints only about as much of
  a webview as the app window could show, and repeats the page across any
  larger capture. The server captures a larger clip as tiles within the painted
  size and joins them ([`pngTiles`](../../apps/server/src/preview/pngTiles.ts)).
  Tiles are always PNG; a JPEG or WebP capture is encoded from the joined image
  by a canvas in the page's isolated world, as the server has no image encoder.
  Tiles step by CSS pixels that are whole output pixels too, so they meet
  without a seam at a fractional ratio. A clip is refused before any tile is
  taken when no such step exists, when the joined image, held whole in memory,
  would pass 40 megapixels (obu's own cap, so a page it cut to fit is never
  refused here), or when it needs more than 256 tiles. The joined
  image is as large as its tiles came back, so Chromium's rounding of a clip's
  last part pixel is kept. `fromSurface: false` would
  capture the app window around the tab, so it is dropped. A visible tab the
  panel shows scaled down captures soft.
- **A hidden window paints nothing.** With the app window minimized or fully
  covered, a desktop tab answers no capture, and no CDP command wakes it. An
  agent works with nobody at the desktop, so its new tab is checked once: when
  the desktop page answers no capture, the server runs the tab headless, as it
  does with no desktop at all. A desktop tab whose window is hidden later
  fails a capture after three seconds with a message that tells the agent to
  open the page in a new tab, instead of hanging until obu gives up on the
  browser. Chromium saves the page's emulation when a clipped capture begins
  and puts it back when the capture is answered, however late. So until such
  a capture has answered and the driver's current size has been applied again,
  the tab takes no other capture. A clear that arrives while such a capture is
  out is not sent: Chromium would drop the size to go back to and leave the
  webview at the capture's. The repair sends it once the capture has answered,
  and the driver is told the page is still sized when that takes more than
  five seconds.
- **Panel captures stay on the server; WS lanes cap at 120 MiB.** On the panel
  lane, screenshot captures go through reverse RPC `PanelCapture` so image
  bytes are decoded and written atomically into the exec's `CodeModeMedia` slot
  on the server without crossing Node JSON IPC (and keeping the 40 MP tile cap
  and `restoreViewport`). On `isolated` and `personal` WebSocket lanes, Bun's
  WebSocket client caps a single frame at 128 MiB, so captures scale down to
  fit within 120 MiB base64 (~24 MP) and emit a note when downscaled.
- **Panel `beforeunload` stays with the panel prompt.** The worker skips
  auto-answering `beforeunload` on the panel lane so the panel's Leave/Stay UI
  handles it, while keeping dialog policy for `alert`/`confirm`/`prompt`.
- **Page-scoped domains only.** `Browser`, `Storage`, `SystemInfo` and the
  rest of `Target` reach other tabs, the profile or the host, and are refused.
  The table is [`previewCdpPolicy`](../../apps/server/src/preview/previewCdpPolicy.ts).

`ProviderSessionManager` is built below the layer that owns `ServerBrowser`
and the broker, so `PanelCdpHost` takes them late through `bind`
(`PanelCdpHost.layerBackend`). Both layer levels must provide the same
`PanelCdpHost.layer` reference, or each gets a host of its own.

## One way to work a page

While obu drives the panel, the session's credential carries the
`preview-driver` capability, and `preview_navigate`, `preview_snapshot`,
`preview_act`, `preview_evaluate` and `preview_wait_for` are left out of its
tool list. Two ways to read and act on one page make an agent mix their
element refs. The capability is part of the credential, so changing the target
issues a new one.

Onicode's instructions tell an agent that `browser.*` is its browser and that
it starts none of its own. Which browser that is, `browser.info()` says.

## Code mode drives the page through `ObuWorkerRpcs`

A thread's `browser.*` ops talk to a per-thread `@onicode/obu-core` Bun worker
over typed Effect RPC on Node's JSON IPC channel
([`ObuWorkerSessions`](../../apps/server/src/browserUse/ObuWorkerSessions.ts)),
with no RPC pings or automatic reconnects so a crashed worker fails in-flight
actions with `dispatched: "unknown"` instead of re-dispatching them. Locators
run in `@onicode/locator-engine`: the worker embeds `@onicode/locator-engine/bundle`
directly, evaluates the matcher in the page's isolated reader world (never
calling `Runtime.enable` except inside a bracketed console read), and the
server runs the retry loop and actionability rules. One driver works a page at
a time, so the engine holds the tab's lane for an action's whole loop. `perform`
is strict: a refusal (covered, moving, disabled, stale) dispatches nothing and
the engine re-observes, with no JS `click()` fallback. `PanelCdpHost` attaches
`PANEL_RESTRICTED` and `PANEL_CONTROL` (`controlReason`) error data to CDP
refusals so the worker forwards them cleanly as `ObuWorkerError`. `ObuEvaluate`
returns `{ value, notes }` directly up to 1 MiB (failing `RESULT_TOO_LARGE`
above that) rather than wrapping notices in `{ data, note }`.

## One home, one session per thread

Every thread shares `<state>/browser-use` as `OBU_HOME`, so logins, site
knowledge and the fingerprint carry over, and `OBU_SESSION` keeps each
thread's tab record apart inside it. Because workers are separate processes and
Node/Bun have no `flock`, shared profile templates and HTTP cache slots use
`O_EXCL` marker files (`pid ts`, stale on dead PID or 120 s); a Rust `obu`
binary and the TypeScript worker must never share an `OBU_HOME`. Archiving or
deleting a thread closes its own tabs via `CloseOwnTabs` RPC and tears down the
worker ([`BrowserUseSessionReactor`](../../apps/server/src/browserUse/BrowserUseSessionReactor.ts)).
Stopping a `personal`-target worker never tree-kills descendants so the user's
browser is never terminated.

The worker bundle is built into `apps/server/dist/obu-worker.mjs` (and embedded
as a Node SEA asset for `build-exe`), then materialized to
`<state>/browser-use/worker/<sha16>/worker.mjs` via `BunChild.materializeRuntime`
because Bun cannot execute files inside an Electron ASAR. Dev server runs
`packages/obu-core/src/worker/main.ts` directly from source.

The worker nudges the pointer every few seconds while its agent is idle, for as
long as its process lives. A pointer move with no button down therefore counts
as no use of a tab: it refreshes no idle clock on the server and holds no focus
on the desktop, or a tab an agent once touched would never rest.
