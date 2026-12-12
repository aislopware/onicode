// oxlint-disable effecttsgo/node-builtin-import -- the fake worker writes image files where it is told.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OniError } from "@onicode/contracts";
import type { LocatorExpr } from "@onicode/locator-engine/expression";
import { ObuWorkerError } from "@onicode/obu-core/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { ObuWorkerClient } from "../../browserUse/ObuWorkerSessions.ts";
import * as ServerConfig from "../../config.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import { codeModeThreadDirs } from "../codeModePaths.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import * as BrowserDriver from "./BrowserDriver.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

interface Sent {
  readonly method: keyof ObuWorkerClient;
  readonly payload: unknown;
}

type Answer = (sent: Sent) => Effect.Effect<unknown, ObuWorkerError>;

const obuError = (
  code: string,
  extra: Partial<ConstructorParameters<typeof ObuWorkerError>[0]> = {},
) => new ObuWorkerError({ code, message: `obu: ${code}`, dispatched: "no", ...extra });

const makeFakeClient = (sent: Array<Sent>, answer: Answer): ObuWorkerClient => {
  const invoke = <A>(method: keyof ObuWorkerClient, payload?: unknown) =>
    Effect.suspend(() => {
      const entry: Sent = { method, payload };
      sent.push(entry);
      return answer(entry) as Effect.Effect<A, ObuWorkerError>;
    });
  return {
    Observe: (payload) => invoke("Observe", payload),
    Perform: (payload) => invoke("Perform", payload),
    Read: (payload) => invoke("Read", payload),
    ReadAll: (payload) => invoke("ReadAll", payload),
    Keyboard: (payload) => invoke("Keyboard", payload),
    Navigate: (payload) => invoke("Navigate", payload),
    TabsList: () => invoke("TabsList", {}),
    TabsOpen: (payload) => invoke("TabsOpen", payload),
    TabsClose: (payload) => invoke("TabsClose", payload),
    TabMeta: (payload) => invoke("TabMeta", payload),
    DialogPolicy: (payload) => invoke("DialogPolicy", payload),
    ExpectDialog: (payload) => invoke("ExpectDialog", payload),
    DialogsList: (payload) => invoke("DialogsList", payload),
    DownloadsList: (payload) => invoke("DownloadsList", payload),
    WaitForDownload: (payload) => invoke("WaitForDownload", payload),
    WaitFor: (payload) => invoke("WaitFor", payload),
    ViewportSet: (payload) => invoke("ViewportSet", payload),
    EmulateMedia: (payload) => invoke("EmulateMedia", payload),
    PageLogs: (payload) => invoke("PageLogs", payload),
    BlockUrls: (payload) => invoke("BlockUrls", payload),
    Screenshot: (payload) => invoke("Screenshot", payload),
    ObuSee: (payload) => invoke("ObuSee", payload),
    ObuVision: (payload) => invoke("ObuVision", payload),
    ObuState: (payload) => invoke("ObuState", payload),
    ObuEvaluate: (payload) => invoke("ObuEvaluate", payload),
    CloseOwnTabs: (payload) => invoke("CloseOwnTabs", payload),
    Status: () => invoke("Status", {}),
  };
};

/** A workspace cwd, the real media, an OBU worker client answering from `answer`. */
const withDriver = <A, E>(
  answer: Answer,
  body: (input: {
    readonly driver: BrowserDriver.BrowserDriver;
    readonly sent: ReadonlyArray<Sent>;
    readonly root: string;
    readonly stateDir: string;
    readonly ingested: () => number;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "code-mode-browser-" });
    let ingestCount = 0;
    const countedMedia = Layer.effect(
      CodeModeMedia.CodeModeMedia,
      Effect.map(CodeModeMedia.CodeModeMedia, (media) =>
        CodeModeMedia.CodeModeMedia.of({
          ...media,
          ingestFile: (slot) => {
            ingestCount += 1;
            return media.ingestFile(slot);
          },
        }),
      ),
    ).pipe(Layer.provide(CodeModeMedia.layer));
    const layer = Layer.mergeAll(countedMedia, CodeModeLanes.layer).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(root, { prefix: "code-mode-browser-state" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    const sent: Array<Sent> = [];
    const client = makeFakeClient(sent, answer);
    return yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const ctx = testExecContext({ cwd: root, provider: "antigravity" });
      const driver = yield* BrowserDriver.make(ctx, client);
      return yield* body({
        driver,
        sent,
        root,
        stateDir: config.stateDir,
        ingested: () => ingestCount,
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const failureOf = <A>(exit: Exit.Exit<A, unknown>) => {
  const reason = Exit.isFailure(exit)
    ? exit.cause.reasons.find((candidate) => candidate._tag === "Fail")
    : undefined;
  return reason?._tag === "Fail"
    ? (reason.error as OniError & { readonly _tag?: string })
    : undefined;
};

const expr: LocatorExpr = {
  surface: "browser",
  root: { kind: "page", threadId: testThreadId, tab: "tab-1" },
  steps: [{ k: "role", role: "button" }],
};

const writeImage = (path: unknown) =>
  Effect.promise(() => NodeFSP.writeFile(String(path), PNG_1X1));

describe("BrowserDriver", () => {
  it.effect("maps obu worker error codes per spec-ui §2.5", () =>
    Effect.gen(function* () {
      const table: ReadonlyArray<readonly [ObuWorkerError, string, string | undefined, unknown]> = [
        [obuError("TAB_NOT_FOUND"), "not_found", "tab_not_found", undefined],
        [obuError("BROWSER_CLOSED"), "unavailable", "browser_closed", undefined],
        [obuError("CONSENT_DECLINED"), "permission_denied", "host_authorization", undefined],
        [obuError("PANEL_RESTRICTED"), "unavailable", "panel_cdp_restricted", undefined],
        [
          obuError("PANEL_CONTROL", { controlReason: "humanControl" }),
          "conflict",
          "human_control",
          { controlReason: "humanControl" },
        ],
        [
          obuError("PANEL_CONTROL", { controlReason: "closed" }),
          "not_found",
          "tab_not_found",
          undefined,
        ],
        [obuError("BAD_ARGUMENT"), "invalid_arguments", "unsupported_argument", undefined],
        [obuError("BAD_LOCATOR"), "invalid_arguments", "bad_locator", undefined],
        [
          obuError("RESULT_TOO_LARGE", { dispatched: "unknown" }),
          "result_too_large",
          undefined,
          { driverCode: "RESULT_TOO_LARGE", dispatched: "unknown" },
        ],
        // The matcher itself failed: an internal fault, not the script's locator.
        [
          obuError("BAD_MATCHER"),
          "upstream_error",
          undefined,
          { driverCode: "BAD_MATCHER", dispatched: "no" },
        ],
        [
          obuError("NAVIGATION_FAILED", { status: 429, retryAfterMs: 3000 }),
          "rate_limited",
          undefined,
          { retryAfterMs: 3000 },
        ],
        [
          obuError("NAVIGATION_FAILED", { dispatched: "unknown" }),
          "upstream_error",
          undefined,
          { driverCode: "NAVIGATION_FAILED", dispatched: "unknown" },
        ],
      ];
      for (const [error, code, reason, data] of table) {
        const exit = yield* withDriver(
          () => Effect.fail(error),
          ({ driver }) =>
            Effect.exit(driver.navigate("tab-1", "goto", { url: "https://example.com" })),
        );
        const failure = failureOf(exit) as OniError | undefined;
        assert.strictEqual(failure?.code, code, error.code);
        assert.strictEqual(failure?.reason, reason, error.code);
        if (data !== undefined) assert.deepStrictEqual(failure?.data, data, error.code);
      }
    }),
  );

  it.effect(
    "perform turns refusals into Refusal and a non-file target into unsupported_argument",
    () =>
      Effect.gen(function* () {
        const covered = yield* withDriver(
          () => Effect.fail(obuError("COVERED", { by: "div#overlay" })),
          ({ driver }) => Effect.exit(driver.ui().perform(expr, "h1", "click", {})),
        );
        const refusal = failureOf(covered);
        assert.strictEqual(refusal?._tag, "Refusal");
        assert.deepStrictEqual(
          refusal?._tag === "Refusal" ? { ...(refusal as object) } : undefined,
          { _tag: "Refusal", code: "COVERED", dispatched: "no", detail: "div#overlay" },
        );
        // A click went out before the readback, whatever obu claims about it.
        for (const dispatched of ["no", "unknown"] as const) {
          const notToggled = yield* withDriver(
            () => Effect.fail(obuError("NOT_TOGGLED", { dispatched })),
            ({ driver }) => Effect.exit(driver.ui().perform(expr, "h1", "check", {})),
          );
          assert.deepStrictEqual(
            { ...(failureOf(notToggled) as object) },
            { _tag: "NotToggled", dispatched: "unknown" },
          );
        }
        const notFile = yield* withDriver(
          () => Effect.fail(obuError("BAD_ARGUMENT")),
          ({ driver, root }) =>
            Effect.exit(
              driver.ui().perform(expr, "h1", "setInputFiles", { files: [`${root}/a.txt`] }),
            ),
        );
        assert.strictEqual(
          (failureOf(notFile) as OniError | undefined)?.reason,
          "unsupported_argument",
        );
      }),
  );

  it.effect("resolves setInputFiles paths against the checkout before the worker sees them", () =>
    withDriver(
      () => Effect.succeed({ readback: ["a.txt"] }),
      ({ driver, sent, root }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          yield* driver.ui().perform(expr, "h1", "setInputFiles", { files: ["upload/a.txt"] });
          const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root));
          assert.deepStrictEqual(sent.at(-1)?.payload, {
            tab: "tab-1",
            h: "h1",
            action: { type: "setInputFiles", files: [path.join(realRoot, "upload", "a.txt")] },
          });
        }),
    ),
  );

  it.effect("perform reports the dialog it opened", () =>
    withDriver(
      () => Effect.succeed({ dialog: { type: "confirm", message: "Sure?" } }),
      ({ driver }) =>
        Effect.gen(function* () {
          const dialogs: Array<BrowserDriver.BrowserDialog> = [];
          const result = yield* driver
            .ui({ onDialog: (dialog) => dialogs.push(dialog) })
            .perform(expr, "h1", "click", {});
          assert.deepStrictEqual(result, { dialog: { type: "confirm", message: "Sure?" } });
          assert.deepStrictEqual(dialogs, [{ type: "confirm", message: "Sure?" }]);
        }),
    ),
  );

  it.effect("refuses obu arguments that would mutate under a read or bypass the domain", () =>
    withDriver(
      () => Effect.succeed({ text: "ok", images: [], notes: [] }),
      ({ driver, sent }) =>
        Effect.gen(function* () {
          const refused = [
            driver.obu.see("tab-1", { url: "https://example.com" }),
            driver.obu.see("tab-1", { block: "images" }),
            driver.obu.see("tab-1", { clear: true }),
            driver.obu.vision("tab-1", { url: "https://example.com" }),
            driver.obu.vision("tab-1", { path: "/tmp/x.png" }),
            driver.obu.state("tab-1", { op: "open-tab", url: "https://example.com" }),
            driver.obu.state("tab-1", { op: "set-cookie", name: "a", value: "b" }),
            driver.obu.state("tab-1", { op: "block", classes: "images" }),
            driver.obu.setState("tab-1", { op: "save", name: "s" }),
            driver.obu.setState("tab-1", { op: "switch-tab", target_id: "t" }),
            driver.obu.setState("tab-1", { op: "compress", mode: "on" }),
            driver.obu.setState("tab-1", { op: "block" }),
          ];
          for (const effect of refused) {
            const failure = failureOf(yield* Effect.exit(effect)) as OniError | undefined;
            assert.strictEqual(failure?.reason, "unsupported_argument");
          }
          assert.strictEqual(sent.length, 0);
          yield* driver.obu.state("tab-1", { op: "cookies" });
          yield* driver.obu.state("tab-1", { op: "block" });
          yield* driver.obu.setState("tab-1", { op: "set-ls", name: "a", value: "b" });
          yield* driver.obu.setState("tab-1", { op: "block", clear: true });
          assert.deepStrictEqual(
            sent.map((entry) => [entry.method, entry.payload]),
            [
              ["ObuState", { tab: "tab-1", op: { op: "cookies" } }],
              ["ObuState", { tab: "tab-1", op: { op: "block" } }],
              ["ObuState", { tab: "tab-1", op: { op: "set-ls", name: "a", value: "b" } }],
              ["ObuState", { tab: "tab-1", op: { op: "block", clear: true } }],
            ],
          );
        }),
    ),
  );

  it.effect("obu.vision writes into a media slot and returns its image", () =>
    withDriver(
      (entry) => {
        const payload = entry.payload as { readonly path: string };
        return writeImage(payload.path).pipe(
          Effect.as({ text: "viewport 1x1", path: payload.path, width: 1, height: 1 }),
        );
      },
      ({ driver, sent, stateDir }) =>
        Effect.gen(function* () {
          const result = yield* driver.obu.vision("tab-1", { format: "png" });
          const payload = sent[0]?.payload as { readonly path: string; readonly format: string };
          assert.strictEqual(sent[0]?.method, "ObuVision");
          assert.strictEqual(payload.format, "png");
          assert.isTrue(
            String(payload.path).startsWith(codeModeThreadDirs(stateDir, testThreadId).media),
          );
          assert.strictEqual(result.text, "viewport 1x1");
          assert.strictEqual(result.images.length, 1);
          assert.deepStrictEqual(
            { width: result.images[0]?.width, height: result.images[0]?.height },
            { width: 1, height: 1 },
          );
        }),
    ),
  );

  it.effect("a worker failure in obu.vision fails upstream_error and ingests nothing", () =>
    withDriver(
      (entry) => {
        const payload = entry.payload as { readonly path: string };
        return writeImage(payload.path).pipe(
          Effect.andThen(
            Effect.fail(
              new ObuWorkerError({
                code: "TOOL_ERROR",
                message: "vision file not written",
                dispatched: "no",
              }),
            ),
          ),
        );
      },
      ({ driver, sent, ingested }) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(driver.obu.vision("tab-1", {}));
          const failure = failureOf(exit) as OniError | undefined;
          assert.strictEqual(failure?.code, "upstream_error");
          assert.strictEqual(failure?.message, "vision file not written");
          assert.strictEqual(ingested(), 0);
          const slot = String((sent[0]?.payload as { readonly path?: string } | undefined)?.path);
          const fs = yield* FileSystem.FileSystem;
          assert.isFalse(yield* fs.exists(slot).pipe(Effect.orDie));
        }),
    ),
  );

  it.effect("obu.evaluate calls ObuEvaluate and returns value, notes, and dialog", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [unknown, unknown]> = [
        [{ a: 1 }, { a: 1 }],
        [null, null],
        ["plain", "plain"],
      ];
      for (const [value, expected] of cases) {
        yield* withDriver(
          () =>
            Effect.succeed({ value, notes: ["note-1"], dialog: { type: "alert", message: "hi" } }),
          ({ driver, sent }) =>
            Effect.gen(function* () {
              const seen: Array<BrowserDriver.BrowserDialog> = [];
              assert.deepStrictEqual(
                yield* driver.obu.evaluate("tab-1", "document.title", {
                  ref: "e1",
                  onDialog: (dialog) => seen.push(dialog),
                }),
                { value: expected, notes: ["note-1"], dialog: { type: "alert", message: "hi" } },
              );
              assert.deepStrictEqual(seen, [{ type: "alert", message: "hi" }]);
              assert.strictEqual(sent[0]?.method, "ObuEvaluate");
              assert.deepStrictEqual(sent[0]?.payload, {
                tab: "tab-1",
                js: "document.title",
                ref: "e1",
              });
            }),
        );
      }
    }),
  );

  it.effect("reads a tab's url and title from TabsList, tab_not_found when it is gone", () =>
    withDriver(
      () =>
        Effect.succeed({
          tabs: [
            { id: "tab-1", url: "https://a.test/", title: "A", active: false },
            { id: "tab-2", url: "https://b.test/", title: "B", active: true },
          ],
        }),
      ({ driver, sent }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* driver.tab("tab-1"), {
            id: "tab-1",
            url: "https://a.test/",
            title: "A",
            active: false,
          });
          assert.strictEqual((yield* driver.tab()).id, "tab-2");
          const gone = failureOf(yield* Effect.exit(driver.tab("tab-9"))) as OniError | undefined;
          assert.strictEqual(gone?.reason, "tab_not_found");
          assert.isTrue(sent.every((entry) => entry.method === "TabsList"));
        }),
    ),
  );

  it.effect("screenshot writes the slot and returns the ingested image", () =>
    withDriver(
      (entry) => {
        const payload = entry.payload as { readonly path: string };
        return writeImage(payload.path).pipe(
          Effect.as({
            path: payload.path,
            width: 1,
            height: 1,
            bytes: PNG_1X1.byteLength,
            mimeType: "image/png",
          }),
        );
      },
      ({ driver, sent }) =>
        Effect.gen(function* () {
          const image = yield* driver
            .ui({ format: "png" })
            .screenshot({ root: expr.root, h: "h1" });
          assert.strictEqual(image.mimeType, "image/png");
          assert.strictEqual(sent[0]?.method, "Screenshot");
          assert.deepStrictEqual(
            { ...(sent[0]?.payload as object), path: undefined },
            { tab: "tab-1", h: "h1", path: undefined, format: "png" },
          );
        }),
    ),
  );

  it.effect(
    "wires readAll, diagnostics, single-RPC keyboard delayMs, and setInputFiles failure",
    () =>
      withDriver(
        (entry) => {
          switch (entry.method) {
            case "ReadAll":
              return Effect.succeed({ values: ["Alpha", "Beta"] });
            case "TabMeta":
              return Effect.succeed({ id: "tab-1", url: "https://app.test/", title: "App" });
            case "PageLogs":
              return Effect.succeed({
                console: [
                  { level: "log", text: "ok", timestampMs: 1 },
                  { level: "error", text: "boom", source: "app.js", timestampMs: 2 },
                ],
                network: [
                  {
                    requestId: "r1",
                    method: "GET",
                    url: "https://app.test/ok",
                    resourceType: "fetch",
                    status: 200,
                    startedAtMs: 1,
                  },
                  {
                    requestId: "r2",
                    method: "POST",
                    url: "https://app.test/api",
                    resourceType: "fetch",
                    status: 500,
                    failed: true,
                    errorText: "Server Error",
                    startedAtMs: 2,
                  },
                ],
              });
            case "Keyboard":
              return Effect.succeed({});
            case "Perform":
              return Effect.succeed({
                readback: {
                  files: ["a.txt"],
                  verified: false,
                  delivered: false,
                  note: "upload did not attach any files",
                },
              });
            default:
              return Effect.succeed({});
          }
        },
        ({ driver, sent, root }) =>
          Effect.gen(function* () {
            const ui = driver.ui();
            assert.deepStrictEqual(yield* ui.readAll!(expr, "textContent"), ["Alpha", "Beta"]);
            assert.deepStrictEqual(yield* ui.diagnostics!(expr.root), {
              url: "https://app.test/",
              title: "App",
              recentErrors: [{ level: "error", text: "boom", source: "app.js" }],
              failedRequests: [
                {
                  method: "POST",
                  url: "https://app.test/api",
                  status: 500,
                  errorText: "Server Error",
                },
              ],
            });

            yield* driver.keyboard("tab-1", "type", "hello", 25);
            const kbCalls = sent.filter((entry) => entry.method === "Keyboard");
            assert.strictEqual(kbCalls.length, 1);
            assert.deepStrictEqual(kbCalls[0]?.payload, {
              tab: "tab-1",
              op: "type",
              text: "hello",
              delayMs: 25,
            });

            const uploadExit = yield* Effect.exit(
              ui.perform(expr, "h1", "setInputFiles", { files: [`${root}/a.txt`] }),
            );
            const failure = failureOf(uploadExit) as OniError | undefined;
            assert.strictEqual(failure?.code, "conflict");
            assert.strictEqual(failure?.reason, "NOT_ACTIONABLE");
          }),
      ),
  );

  it.effect("wires first-class cookies, storage, logs, waits, viewport, media, and blockUrls", () =>
    withDriver(
      (entry) => {
        switch (entry.method) {
          case "ObuState": {
            const op = (entry.payload as { readonly op: { readonly op: string } }).op.op;
            if (op === "cookies") {
              return Effect.succeed({
                text: "sid=1",
                notes: [],
                data: [
                  {
                    name: "sid",
                    value: "1",
                    domain: "app.test",
                    path: "/",
                    secure: true,
                    httpOnly: false,
                  },
                ],
              });
            }
            if (op === "ls") {
              return Effect.succeed({ text: "k=v", notes: [], data: { k: "v" } });
            }
            return Effect.succeed({ text: "ok", notes: [] });
          }
          case "WaitFor":
            return Effect.succeed({ matched: true, url: "https://app.test/done" });
          case "DialogsList":
            return Effect.succeed({
              dialogs: [{ type: "alert", message: "Hi", handled: true, accepted: true }],
            });
          case "DownloadsList":
            return Effect.succeed({
              downloads: [
                {
                  guid: "d1",
                  url: "https://app.test/a.pdf",
                  suggestedFilename: "a.pdf",
                  state: "completed",
                },
              ],
            });
          case "WaitForDownload":
            return Effect.succeed({
              download: {
                guid: "d2",
                url: "https://app.test/b.pdf",
                suggestedFilename: "b.pdf",
                state: "completed",
              },
            });
          case "PageLogs":
            return Effect.succeed({
              console: [{ level: "info", text: "ready", timestampMs: 1 }],
              network: [
                {
                  requestId: "n1",
                  method: "GET",
                  url: "https://app.test/",
                  resourceType: "document",
                  status: 200,
                  startedAtMs: 1,
                },
              ],
            });
          default:
            return Effect.succeed({});
        }
      },
      ({ driver, sent }) =>
        Effect.gen(function* () {
          assert.strictEqual(
            (yield* driver.cookies("tab-1", { domain: "app.test" }))[0]?.name,
            "sid",
          );
          yield* driver.setCookie("tab-1", { name: "a", value: "b", url: "https://app.test/" });
          yield* driver.deleteCookie("tab-1", { name: "a", domain: "app.test" });
          assert.deepStrictEqual(yield* driver.storage("tab-1", "local"), { k: "v" });
          yield* driver.setStorage("tab-1", "session", "x", "1");
          yield* driver.removeStorage("tab-1", "session", "x");
          yield* driver.clearStorage("tab-1", "local");
          assert.strictEqual(
            yield* driver.waitForURL("tab-1", { re: "done$", flags: "i" }, { timeout: 2000 }),
            "https://app.test/done",
          );
          yield* driver.waitForLoadState("tab-1", "networkidle", { timeout: 3000 });
          yield* driver.expectDialog("tab-1", {
            accept: true,
            promptText: "ok",
            matchText: "sure",
          });
          assert.strictEqual((yield* driver.dialogs("tab-1")).length, 1);
          assert.strictEqual((yield* driver.downloads("tab-1")).length, 1);
          assert.strictEqual(
            (yield* driver.waitForDownload("tab-1", { timeout: 5000 })).guid,
            "d2",
          );
          assert.strictEqual(
            (yield* driver.console("tab-1", { clear: true, limit: 10 })).length,
            1,
          );
          assert.strictEqual((yield* driver.network("tab-1", { limit: 10 })).length, 1);
          yield* driver.setViewportSize("tab-1", { width: 1280, height: 720, scale: 2 });
          yield* driver.emulateMedia("tab-1", { colorScheme: "dark" });
          yield* driver.blockUrls("tab-1", ["*.png"]);

          const waitForUrlCall = sent.find(
            (entry) =>
              entry.method === "WaitFor" &&
              (entry.payload as { readonly kind?: string }).kind === "url",
          );
          assert.deepStrictEqual(waitForUrlCall?.payload, {
            tab: "tab-1",
            kind: "url",
            pattern: "/done$/i",
            timeoutMs: 2000,
          });
        }),
    ),
  );

  it.effect(
    "rewrites obu-core tabs.list/tabs.open names in error messages without double-rewriting",
    () =>
      withDriver(
        () =>
          Effect.fail(
            new ObuWorkerError({
              code: "TAB_NOT_FOUND",
              message:
                "Tab gone. Call tabs.list to inspect open tabs or tabs.open to open one (not browser.tabs).",
              dispatched: "no",
            }),
          ),
        ({ driver }) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              driver.navigate("tab-1", "goto", { url: "https://example.com" }),
            );
            const failure = failureOf(exit);
            assert.include(failure?.message ?? "", "browser.tabs()");
            assert.include(failure?.message ?? "", "browser.newPage()");
            assert.notInclude(failure?.message ?? "", "tabs.list");
            assert.notInclude(failure?.message ?? "", "tabs.open");
            assert.include(failure?.message ?? "", "(not browser.tabs)");
          }),
      ),
  );
});
