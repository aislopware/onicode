// @effect-diagnostics nodeBuiltinImport:off - the fake obu writes image files where it is told.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type OniError, ThreadId } from "@onicode/contracts";
import type { LocatorExpr } from "@onicode/locator-engine/expression";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ObuDataError } from "../../browserUse/ObuDataSessions.ts";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import { codeModeThreadDirs } from "../codeModePaths.ts";
import { testExecContext, testLiveThreadLayer, testThreadId } from "../codeModeTestkit.ts";
import * as HubPolicy from "../HubPolicy.ts";
import * as BrowserDriver from "./BrowserDriver.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

type Answer = (sent: Sent) => Effect.Effect<unknown, ObuDataError>;

const obuError = (
  code: string,
  extra: Partial<ConstructorParameters<typeof ObuDataError>[0]> = {},
) => new ObuDataError({ code, message: `obu: ${code}`, dispatched: "no", ...extra });

/** A workspace cwd, the real policy and media, an `obu data` client answering from `answer`. */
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
    const layer = Layer.mergeAll(HubPolicy.layer, countedMedia, CodeModeLanes.layer).pipe(
      Layer.provideMerge(GitVcsDriver.layer),
      Layer.provide(testLiveThreadLayer()),
      Layer.provideMerge(
        ServerConfig.layerTest(root, { prefix: "code-mode-browser-state" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    const sent: Array<Sent> = [];
    const client = {
      call: (method: string, params: unknown) =>
        Effect.suspend(() => {
          const entry = { method, params: params as Record<string, unknown> };
          sent.push(entry);
          return answer(entry);
        }),
    };
    return yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const ctx = testExecContext("return 1;", { cwd: root, provider: "antigravity" });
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
  it.effect("maps obu's error codes per spec-ui §2.5", () =>
    Effect.gen(function* () {
      const table: ReadonlyArray<readonly [ObuDataError, string, string | undefined, unknown]> = [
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

  it.effect("confines setInputFiles paths before obu sees them", () =>
    withDriver(
      () => Effect.succeed({ readback: ["a.txt"] }),
      ({ driver, sent, root, stateDir }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const otherMedia = codeModeThreadDirs(stateDir, ThreadId.make("another-thread")).media;
          for (const file of [
            path.join(NodeOS.homedir(), ".ssh", "id_ed25519"),
            path.join(otherMedia, "img.png"),
          ]) {
            const exit = yield* Effect.exit(
              driver.ui().perform(expr, "h1", "setInputFiles", { files: [file] }),
            );
            assert.strictEqual(
              (failureOf(exit) as OniError | undefined)?.code,
              "permission_denied",
              file,
            );
          }
          assert.isFalse(sent.some((entry) => entry.method === "perform"));
          yield* driver.ui().perform(expr, "h1", "setInputFiles", { files: ["upload/a.txt"] });
          const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root));
          assert.deepStrictEqual(sent.at(-1)?.params, {
            tab: "tab-1",
            h: "h1",
            action: "setInputFiles",
            args: { files: [path.join(realRoot, "upload", "a.txt")] },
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
      () => Effect.succeed({ content: [] }),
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
            sent.map((entry) => entry.params),
            [
              { tab: "tab-1", tool: "state", args: { op: "cookies" } },
              { tab: "tab-1", tool: "state", args: { op: "block" } },
              { tab: "tab-1", tool: "state", args: { op: "set-ls", name: "a", value: "b" } },
              { tab: "tab-1", tool: "state", args: { op: "block", clear: true } },
            ],
          );
        }),
    ),
  );

  it.effect("obu.vision writes into a media slot and returns its image", () =>
    withDriver(
      (entry) =>
        writeImage((entry.params.args as Record<string, unknown>).path).pipe(
          Effect.as({ content: [{ type: "text", text: "viewport 1x1" }] }),
        ),
      ({ driver, sent, stateDir }) =>
        Effect.gen(function* () {
          const result = yield* driver.obu.vision("tab-1", { format: "png" });
          const args = sent[0]?.params.args as Record<string, unknown>;
          assert.strictEqual(sent[0]?.params.tool, "vision");
          assert.isTrue(
            String(args.path).startsWith(codeModeThreadDirs(stateDir, testThreadId).media),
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

  it.effect("an isError result fails upstream_error and ingests nothing", () =>
    withDriver(
      (entry) =>
        writeImage((entry.params.args as Record<string, unknown>).path).pipe(
          Effect.as({
            content: [{ type: "text", text: "vision file not written" }],
            isError: true,
          }),
        ),
      ({ driver, sent, ingested }) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(driver.obu.vision("tab-1", {}));
          const failure = failureOf(exit) as OniError | undefined;
          assert.strictEqual(failure?.code, "upstream_error");
          assert.strictEqual(failure?.message, "vision file not written");
          assert.strictEqual(ingested(), 0);
          const slot = String((sent[0]?.params.args as Record<string, unknown> | undefined)?.path);
          const fs = yield* FileSystem.FileSystem;
          assert.isFalse(yield* fs.exists(slot).pipe(Effect.orDie));
        }),
    ),
  );

  it.effect("obu.evaluate sends eval in JSON mode and parses its value", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, unknown]> = [
        ['{"a":1}', { a: 1 }],
        ["null", null],
        ["", null],
        ["undefined", null],
      ];
      for (const [text, expected] of cases) {
        yield* withDriver(
          () => Effect.succeed({ content: [{ type: "text", text }] }),
          ({ driver, sent }) =>
            Effect.gen(function* () {
              assert.deepStrictEqual(
                yield* driver.obu.evaluate("tab-1", "document.title"),
                expected,
              );
              assert.deepStrictEqual(sent[0]?.params, {
                tab: "tab-1",
                tool: "act",
                args: { action: "eval", js: "document.title", format: "json" },
              });
            }),
        );
      }
    }),
  );

  it.effect("reads a tab's url and title from tabs.list, tab_not_found when it is gone", () =>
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
          assert.isTrue(sent.every((entry) => entry.method === "tabs.list"));
        }),
    ),
  );

  it.effect("screenshot writes the slot and returns the ingested image", () =>
    withDriver(
      (entry) =>
        writeImage(entry.params.path).pipe(
          Effect.as({
            path: entry.params.path,
            width: 1,
            height: 1,
            bytes: PNG_1X1.byteLength,
            mimeType: "image/png",
          }),
        ),
      ({ driver, sent }) =>
        Effect.gen(function* () {
          const image = yield* driver
            .ui({ format: "png" })
            .screenshot({ root: expr.root, h: "h1" });
          assert.strictEqual(image.mimeType, "image/png");
          assert.deepStrictEqual(
            { ...sent[0]?.params, path: undefined },
            { tab: "tab-1", h: "h1", path: undefined, format: "png" },
          );
        }),
    ),
  );
});
