// oxlint-disable effecttsgo/node-builtin-import -- runs a local HTTP fixture server, reads PNG screenshots, and checks live Chrome child processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as RpcClient from "effect/rpc/RpcClient";

import * as ChromeDiscovery from "../browser/ChromeDiscovery.ts";
import { makeClientProtocol, makeLink } from "../rpc/ipcProtocol.ts";
import { ObuWorkerRpcs } from "../rpc/ObuWorkerRpcs.ts";
import { OBU_WORKER_PROTOCOL, type StepsExpr } from "../rpc/schemas.ts";
import { makeIpcPair } from "../testing/inMemoryIpc.ts";
import { OBU_CORE_VERSION, serveOnLink } from "./ObuWorkerServer.ts";

const platform = HostProcess.Platform.defaultValue();
const isWindows = platform === "win32";
const configuredChrome = process.env.CHROME_PATH?.trim();
const discoveredChrome =
  configuredChrome !== undefined && configuredChrome.length > 0
    ? configuredChrome
    : ChromeDiscovery.discoverChromeWith({ platform });
const noChrome =
  discoveredChrome === undefined || !ChromeDiscovery.isExecutable(discoveredChrome, platform);

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const parsePngHeader = (bytes: Uint8Array) => {
  assert.isAtLeast(bytes.byteLength, 24);
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    assert.strictEqual(bytes[i], PNG_MAGIC[i]);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
};

const findLiveProcessesNaming = (needle: string): ReadonlyArray<number> => {
  if (isWindows) return [];
  try {
    const output = NodeChildProcess.execFileSync("ps", ["-ww", "-A", "-o", "pid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    });
    const pids: Array<number> = [];
    for (const line of output.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || !trimmed.includes(needle)) continue;
      const space = trimmed.search(/\s/u);
      const pidStr = space === -1 ? trimmed : trimmed.slice(0, space);
      const pid = Number(pidStr);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
};

const MAIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OBU Real Chromium Fixture</title>
  <style>
    body { font-family: sans-serif; margin: 16px; }
    .tall-section { height: 2200px; background: linear-gradient(#f5f5f5, #cccccc); margin-top: 24px; padding: 16px; }
    iframe { width: 320px; height: 120px; border: 1px solid #999; display: block; margin-top: 12px; }
  </style>
</head>
<body>
  <header>
    <h1>OBU Real Chromium Fixture</h1>
    <nav aria-label="Primary">
      <a id="second-link" href="/second">Go to Second Page</a>
    </nav>
  </header>
  <main>
    <section aria-label="Controls">
      <div>
        <label for="name-input">Full Name</label>
        <input id="name-input" type="text" placeholder="Enter full name" />
      </div>
      <div>
        <label for="plan-select">Plan</label>
        <select id="plan-select">
          <option value="free">Free</option>
          <option value="pro">Pro</option>
          <option value="team">Team</option>
        </select>
      </div>
      <div>
        <label><input id="agree-box" type="checkbox" /> Agree to terms</label>
      </div>
      <div>
        <button id="inc-btn" type="button">Increment</button>
        <output id="counter">0</output>
      </div>
      <div id="shadow-host"></div>
      <div>
        <button id="alert-btn" type="button">Trigger Alert</button>
        <button id="confirm-btn" type="button">Trigger Confirm</button>
        <button id="prompt-btn" type="button">Trigger Prompt</button>
      </div>
      <iframe id="child-frame" title="Child Frame" src="/frame"></iframe>
    </section>
    <section class="tall-section" aria-label="Scrollable Area">
      <h2>Tall Scrollable Section</h2>
      <p>Bottom content for full-page screenshot verification.</p>
    </section>
  </main>
  <footer>Fixture Footer</footer>
  <script>
    window.__shadowClicks = 0;
    window.__alerted = false;
    window.__confirmResult = null;
    window.__promptResult = null;

    document.getElementById("inc-btn").addEventListener("click", () => {
      const out = document.getElementById("counter");
      out.textContent = String(Number(out.textContent || "0") + 1);
    });

    const host = document.getElementById("shadow-host");
    const root = host.attachShadow({ mode: "open" });
    const shadowBtn = document.createElement("button");
    shadowBtn.id = "shadow-btn";
    shadowBtn.type = "button";
    shadowBtn.textContent = "Shadow Action";
    shadowBtn.addEventListener("click", () => {
      window.__shadowClicks += 1;
    });
    root.appendChild(shadowBtn);

    document.getElementById("alert-btn").addEventListener("click", () => {
      window.__alerted = true;
      alert("Fixture alert message");
    });
    document.getElementById("confirm-btn").addEventListener("click", () => {
      window.__confirmResult = confirm("Confirm fixture action?");
    });
    document.getElementById("prompt-btn").addEventListener("click", () => {
      window.__promptResult = prompt("Enter fixture token:", "default-val");
    });
  </script>
</body>
</html>`;

const FRAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Fixture Child Frame</title></head>
<body>
  <main>
    <h2>Inside Iframe</h2>
    <button id="frame-btn" type="button">Frame Button</button>
    <span id="frame-count">0</span>
  </main>
  <script>
    document.getElementById("frame-btn").addEventListener("click", () => {
      const el = document.getElementById("frame-count");
      el.textContent = String(Number(el.textContent || "0") + 1);
    });
  </script>
</body>
</html>`;

const SECOND_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Second Fixture Page</title></head>
<body>
  <main>
    <h1>Second Page</h1>
    <p>Secondary tab content.</p>
  </main>
</body>
</html>`;

const startFixtureServer = Effect.acquireRelease(
  Effect.callback<{ readonly server: NodeHttp.Server; readonly baseUrl: string }>((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      const url = request.url ?? "/";
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (url === "/frame") {
        response.end(FRAME_HTML);
        return;
      }
      if (url === "/second") {
        response.end(SECOND_HTML);
        return;
      }
      response.end(MAIN_HTML);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as NodeNet.AddressInfo;
      resume(Effect.succeed({ server, baseUrl: `http://127.0.0.1:${addr.port}` }));
    });
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
    }),
);

const makeTempDir = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-obu-chrome-e2e-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
);

describe("ObuWorkerServer real headless Chromium E2E", () => {
  it.live.skipIf(noChrome)(
    "drives real headless Chromium across Navigate, ObuSee, Observe/Perform (DOM, Shadow DOM, iframe), dialogs, ObuEvaluate, Screenshots, multi-tab, and clean Shutdown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl } = yield* startFixtureServer;
          const tempRoot = yield* makeTempDir;
          const obuHome = NodePath.join(tempRoot, "obu-home");
          const shotsDir = NodePath.join(tempRoot, "shots");
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.mkdir(obuHome, { recursive: true }),
              NodeFSP.mkdir(shotsDir, { recursive: true }),
            ]),
          );

          const pair = makeIpcPair();
          const serverLink = yield* makeLink(pair.server);
          const workerLink = yield* makeLink(pair.worker);

          const serverHandle = yield* serveOnLink(workerLink, {
            env: {
              OBU_CHROME_FLAGS: "--headless=new --window-size=1280,720",
            },
          });

          const clientProtocol = yield* makeClientProtocol(serverLink, "f");
          const client = yield* RpcClient.make(ObuWorkerRpcs).pipe(
            Effect.provideService(RpcClient.Protocol, clientProtocol),
          );

          const initRes = yield* client.Init({
            protocol: OBU_WORKER_PROTOCOL,
            buildHash: "real-chromium-e2e",
            home: obuHome,
            sessionName: "real-chromium-e2e",
            target: "isolated",
            ...(discoveredChrome === undefined ? {} : { chromePath: discoveredChrome }),
            noActivate: true,
          });
          assert.strictEqual(initRes.version, OBU_CORE_VERSION);
          assert.strictEqual(initRes.lane, "agent");

          const navRes = yield* client.Navigate({ kind: "goto", url: `${baseUrl}/` });
          assert.strictEqual(navRes.url, `${baseUrl}/`);
          assert.strictEqual(navRes.title, "OBU Real Chromium Fixture");
          assert.strictEqual(navRes.status, 200);

          if (!isWindows) {
            assert.isAbove(findLiveProcessesNaming(obuHome).length, 0);
          }

          // ObuSee returns interactive refs covering standard controls and Open Shadow DOM.
          const seen = yield* client.ObuSee({ args: {} });
          assert.include(seen.text, "OBU Real Chromium Fixture");
          assert.include(seen.text, "Increment");
          assert.include(seen.text, "Shadow Action");
          assert.include(seen.text, "Go to Second Page");
          assert.match(seen.text, /\[[a-z]+\d+\]/i);

          const outline = yield* client.ObuSee({ args: { mode: "outline" } });
          assert.include(outline.text, "OBU Real Chromium Fixture");

          const observeHandle = (expr: StepsExpr, tab?: string) =>
            Effect.gen(function* () {
              const obs = yield* client.Observe({
                ...(tab === undefined ? {} : { tab }),
                expr,
                waitMs: 5_000,
              });
              assert.isFalse("unchanged" in obs);
              if ("unchanged" in obs) {
                return yield* Effect.die("expected observation nodes");
              }
              assert.isAbove(obs.nodes.length, 0);
              const handle = obs.nodes[0]?.h;
              if (handle === undefined) {
                return yield* Effect.die("expected observation handle");
              }
              return handle;
            });

          // Fill text input, select option, check checkbox, click button, Shadow DOM button, and iframe button.
          const nameHandle = yield* observeHandle({
            steps: [{ k: "role", role: "textbox", name: { s: "Full Name" } }],
          });
          const fillRes = yield* client.Perform({
            h: nameHandle,
            action: { type: "fill", value: "Ada Lovelace" },
          });
          assert.strictEqual(fillRes.readback, "Ada Lovelace");
          assert.strictEqual(
            (yield* client.Read({ h: nameHandle, what: "inputValue" })).value,
            "Ada Lovelace",
          );

          const planHandle = yield* observeHandle({
            steps: [{ k: "role", role: "combobox", name: { s: "Plan" } }],
          });
          const selectRes = yield* client.Perform({
            h: planHandle,
            action: { type: "selectOption", values: [{ s: "Pro" }] },
          });
          assert.deepStrictEqual(selectRes.readback, ["pro"]);

          const agreeHandle = yield* observeHandle({
            steps: [{ k: "role", role: "checkbox", name: { s: "Agree to terms" } }],
          });
          const checkRes = yield* client.Perform({
            h: agreeHandle,
            action: { type: "check" },
          });
          assert.strictEqual(checkRes.readback, true);
          assert.strictEqual((yield* client.Read({ h: agreeHandle, what: "checked" })).value, true);

          const incHandle = yield* observeHandle({
            steps: [{ k: "role", role: "button", name: { s: "Increment" } }],
          });
          yield* client.Perform({ h: incHandle, action: { type: "click" } });

          const shadowHandle = yield* observeHandle({
            steps: [{ k: "role", role: "button", name: { s: "Shadow Action" } }],
          });
          yield* client.Perform({ h: shadowHandle, action: { type: "click" } });

          const frameBtnHandle = yield* observeHandle({
            steps: [
              { k: "css", selector: "#child-frame" },
              { k: "frame" },
              { k: "role", role: "button", name: { s: "Frame Button" } },
            ],
          });
          yield* client.Perform({ h: frameBtnHandle, action: { type: "click" } });

          // ObuEvaluate returns structured { value, notes } confirming all DOM mutations.
          const evalDom = yield* client.ObuEvaluate({
            js: `({
              name: document.getElementById("name-input").value,
              plan: document.getElementById("plan-select").value,
              agreed: document.getElementById("agree-box").checked,
              counter: document.getElementById("counter").textContent,
              shadowClicks: window.__shadowClicks,
              frameCount: document.getElementById("child-frame").contentDocument.getElementById("frame-count").textContent,
            })`,
          });
          assert.isArray(evalDom.notes);
          assert.deepStrictEqual(evalDom.value, {
            name: "Ada Lovelace",
            plan: "pro",
            agreed: true,
            counter: "1",
            shadowClicks: 1,
            frameCount: "1",
          });

          // JS dialogs (alert, confirm, prompt) auto-handle cleanly without hanging.
          const alertHandle = yield* observeHandle({
            steps: [{ k: "role", role: "button", name: { s: "Trigger Alert" } }],
          });
          const alertRes = yield* client.Perform({ h: alertHandle, action: { type: "click" } });
          assert.deepStrictEqual(alertRes.dialog, {
            type: "alert",
            message: "Fixture alert message",
          });

          yield* client.DialogPolicy({ mode: "dismiss" });
          const confirmHandle = yield* observeHandle({
            steps: [{ k: "role", role: "button", name: { s: "Trigger Confirm" } }],
          });
          const confirmRes = yield* client.Perform({ h: confirmHandle, action: { type: "click" } });
          assert.deepStrictEqual(confirmRes.dialog, {
            type: "confirm",
            message: "Confirm fixture action?",
          });

          yield* client.DialogPolicy({ mode: "accept", promptText: "obu-token-42" });
          const promptHandle = yield* observeHandle({
            steps: [{ k: "role", role: "button", name: { s: "Trigger Prompt" } }],
          });
          const promptRes = yield* client.Perform({ h: promptHandle, action: { type: "click" } });
          assert.deepStrictEqual(promptRes.dialog, {
            type: "prompt",
            message: "Enter fixture token:",
          });

          const dialogEval = yield* client.ObuEvaluate({
            js: `({
              alerted: window.__alerted,
              confirmResult: window.__confirmResult,
              promptResult: window.__promptResult,
            })`,
          });
          assert.deepStrictEqual(dialogEval.value, {
            alerted: true,
            confirmResult: false,
            promptResult: "obu-token-42",
          });

          // Viewport and fullPage screenshots produce valid PNGs with fullPage height > viewport height.
          const viewportPath = NodePath.join(shotsDir, "viewport.png");
          const fullPagePath = NodePath.join(shotsDir, "full-page.png");
          const viewportShot = yield* client.Screenshot({ path: viewportPath, format: "png" });
          const fullShot = yield* client.Screenshot({
            path: fullPagePath,
            format: "png",
            fullPage: true,
          });

          assert.strictEqual(viewportShot.mimeType, "image/png");
          assert.strictEqual(fullShot.mimeType, "image/png");
          assert.isAbove(viewportShot.bytes, 0);
          assert.isAbove(fullShot.bytes, 0);
          assert.isAbove(fullShot.height, viewportShot.height);

          const viewportHeader = parsePngHeader(
            yield* Effect.promise(() => NodeFSP.readFile(viewportPath)),
          );
          const fullHeader = parsePngHeader(
            yield* Effect.promise(() => NodeFSP.readFile(fullPagePath)),
          );
          assert.strictEqual(viewportHeader.width, viewportShot.width);
          assert.strictEqual(viewportHeader.height, viewportShot.height);
          assert.strictEqual(fullHeader.width, fullShot.width);
          assert.strictEqual(fullHeader.height, fullShot.height);
          assert.isAbove(fullHeader.height, viewportHeader.height);

          // Multi-tab lifecycle: TabsOpen -> TabsList -> ObuEvaluate on second tab -> CloseOwnTabs.
          const tabsBefore = yield* client.TabsList();
          assert.isAtLeast(tabsBefore.tabs.length, 1);

          const openedTab = yield* client.TabsOpen({ url: `${baseUrl}/second` });
          const tabsAfterOpen = yield* client.TabsList();
          assert.strictEqual(tabsAfterOpen.tabs.length, tabsBefore.tabs.length + 1);
          assert.isTrue(tabsAfterOpen.tabs.some((tab) => tab.id === openedTab.id));

          const secondHeading = yield* client.ObuEvaluate({
            tab: openedTab.id,
            js: 'document.querySelector("h1")?.textContent ?? ""',
          });
          assert.strictEqual(secondHeading.value, "Second Page");

          const closedOwn = yield* client.CloseOwnTabs({ forget: true });
          assert.isAtLeast(closedOwn.closed, 1);
          assert.deepStrictEqual(closedOwn.kept, []);
          const tabsAfterClose = yield* client.TabsList();
          assert.isFalse(tabsAfterClose.tabs.some((tab) => tab.id === openedTab.id));

          // Shutdown tears down the worker and leaves zero live Chrome processes.
          yield* client.Shutdown();
          yield* serverHandle.shutdownComplete;

          if (!isWindows) {
            assert.deepStrictEqual(findLiveProcessesNaming(obuHome), []);
          }
        }),
      ),
  );
});
