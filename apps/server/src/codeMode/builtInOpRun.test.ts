import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { IssueOperationError, type OniError, OrchestratorMcpFailure } from "@onicode/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { ForgeRetryInFlightError } from "./ForgeRetryKeys.ts";
import * as BuiltInOpRun from "./builtInOpRun.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import type { CodeModeOpRow } from "./codeModeOps.ts";
import type { OpRuns } from "./CodeModeRegistry.ts";
import { testExecContext } from "./codeModeTestkit.ts";

// 1×1 transparent PNG.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const ReturnTool = Tool.make("t_return", {
  parameters: Schema.Struct({ threadId: Schema.String, count: Schema.optional(Schema.Number) }),
  success: Schema.Struct({ ok: Schema.Boolean, threadId: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});
const ErrorTool = Tool.make("t_error", {
  parameters: Schema.Struct({ reason: Schema.String, count: Schema.optional(Schema.Number) }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  failure: Schema.Union([IssueOperationError, ForgeRetryInFlightError]),
});
const ActionTool = Tool.make("t_action", {
  parameters: Schema.Struct({
    threadId: Schema.String,
    action: Schema.Literals(["pin", "unpin"]),
  }),
  success: Schema.Struct({ action: Schema.String }),
  failureMode: "return",
});
const SnapshotTool = Tool.make("preview_snapshot", {
  parameters: Schema.Struct({
    pixels: Schema.Boolean,
    includeImage: Schema.optional(Schema.Boolean),
    save: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    url: Schema.String,
    screenshot: Schema.Struct({
      mimeType: Schema.optional(Schema.Literal("image/png")),
      data: Schema.optional(Schema.String),
      width: Schema.Number,
      height: Schema.Number,
    }),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});
const DeviceTool = Tool.make("device_screenshot", {
  parameters: Schema.Struct({}),
  success: Schema.Struct({
    deviceId: Schema.String,
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/png"),
      data: Schema.String,
      width: Schema.Number,
      height: Schema.Number,
    }),
  }),
});

const TestToolkit = Toolkit.make(ReturnTool, ErrorTool, ActionTool, SnapshotTool, DeviceTool);
const actions: Array<{
  readonly action: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly execId: string | undefined;
}> = [];

const handlers = McpToolAccess.toLayer(TestToolkit, {
  t_return: McpToolAccess.reads(({ threadId }) =>
    threadId === "missing"
      ? Effect.fail(
          new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
        )
      : Effect.succeed({ ok: true, threadId }),
  ),
  t_error: McpToolAccess.reads(({ reason }) =>
    Effect.fail(
      reason === "in-flight"
        ? new ForgeRetryInFlightError({ op: "create_issue" })
        : new IssueOperationError({
            operation: "read",
            detail: "It failed.",
            ...(reason === "none" ? {} : { reason: reason as "not-found" | "rate-limited" }),
            ...(reason === "rate-limited" ? { retryAt: 5_000 } : {}),
          }),
    ),
  ),
  t_action: McpToolAccess.reads(({ action }) =>
    Effect.gen(function* () {
      const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      actions.push({
        action,
        capabilities: scope._tag === "Some" ? [...scope.value.capabilities] : [],
        execId: scope._tag === "Some" ? scope.value.codeExec?.execId : undefined,
      });
      return { action };
    }),
  ),
  preview_snapshot: McpToolAccess.reads(({ pixels }) =>
    Effect.succeed({
      url: "https://example.com/page",
      screenshot: {
        width: 1,
        height: 1,
        ...(pixels ? { mimeType: "image/png" as const, data: PNG_BASE64 } : {}),
      },
    }),
  ),
  device_screenshot: McpToolAccess.reads(() =>
    Effect.succeed({
      deviceId: "device-1",
      screenshot: { mimeType: "image/png" as const, data: PNG_BASE64, width: 1, height: 1 },
    }),
  ),
});

const row = (
  op: string,
  tool: string,
  fixed?: CodeModeOpRow["fixed"],
  omitResult?: ReadonlyArray<string>,
): CodeModeOpRow => ({
  op,
  tool,
  server: "onicode",
  access: "read",
  directOnly: false,
  ...(fixed === undefined ? {} : { fixed }),
  ...(omitResult === undefined ? {} : { omitResult }),
  docsSchema: Schema.Struct({}),
  docsResultSchema: Schema.Struct({}),
});

const ROWS: ReadonlyArray<CodeModeOpRow> = [
  row("oni.test.return", "t_return"),
  row("oni.test.returnBare", "t_return", undefined, ["threadId"]),
  row("oni.test.error", "t_error"),
  row("oni.test.pin", "t_action", { action: "pin" }),
  row("oni.preview.snapshot", "preview_snapshot", { save: false }),
  row("oni.preview.saveSnapshot", "preview_snapshot", { save: true }),
  row("oni.device.screenshot", "device_screenshot"),
];

const layer = Layer.mergeAll(
  CodeModeMedia.layer,
  McpToolAccess.HandlersLayer.layer(handlers),
  SecureRandom.layerWebCrypto,
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-built-in" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const withRuns = <A, E>(body: (runs: OpRuns) => Effect.Effect<A, E, FileSystem.FileSystem>) =>
  Effect.gen(function* () {
    const runs = yield* BuiltInOpRun.makeRuns({ toolkit: TestToolkit, handlers }, ROWS);
    return yield* body(runs);
  }).pipe(Effect.provide(layer));

const failureOf = (exit: Exit.Exit<unknown, OniError>) => {
  assert.isTrue(Exit.isFailure(exit));
  const reason = Exit.isFailure(exit)
    ? exit.cause.reasons.find((entry) => entry._tag === "Fail")
    : undefined;
  return (reason as { readonly error: OniError }).error;
};

const containsBase64 = (value: unknown): boolean =>
  typeof value === "string"
    ? value.includes(PNG_BASE64.slice(0, 24))
    : typeof value === "object" && value !== null
      ? Object.values(value).some(containsBase64)
      : false;

describe("builtInOpRun", () => {
  it.effect("a return-mode tool's failure fails the op; its success is the encoded result", () =>
    withRuns((runs) =>
      Effect.gen(function* () {
        const ctx = testExecContext("return 1;");
        const missing = failureOf(
          yield* runs["oni.test.return"]!(ctx, { threadId: "missing" }).pipe(Effect.exit),
        );
        assert.strictEqual(missing.code, "not_found");
        assert.strictEqual(missing.message, "No such thread.");
        const found = yield* runs["oni.test.return"]!(ctx, { threadId: "t-1" });
        assert.deepEqual(found, { ok: true, threadId: "t-1" });
        // A row's omitResult keys (device_open's quickStart, the theme guide) never reach the script.
        assert.deepEqual(yield* runs["oni.test.returnBare"]!(ctx, { threadId: "t-1" }), {
          ok: true,
        });
      }),
    ),
  );

  it.effect("an error-mode tool's failure maps by reason", () =>
    withRuns((runs) =>
      Effect.gen(function* () {
        const ctx = testExecContext("return 1;");
        const run = (reason: string) =>
          runs["oni.test.error"]!(ctx, { reason }).pipe(Effect.exit, Effect.map(failureOf));
        assert.strictEqual((yield* run("not-found")).code, "not_found");
        const limited = yield* run("rate-limited");
        assert.strictEqual(limited.code, "rate_limited");
        assert.deepEqual(limited.data, { retryAfterMs: 5_000 });
        assert.strictEqual((yield* run("none")).code, "upstream_error");
        assert.deepInclude(yield* run("in-flight"), {
          code: "conflict",
          reason: "retry_in_flight",
        });
      }),
    ),
  );

  it.effect("a parameter failure in either mode is decode_failed and names every field", () =>
    withRuns((runs) =>
      Effect.gen(function* () {
        const ctx = testExecContext("return 1;");
        const cases = [
          ["oni.test.return", { threadId: 1, count: "x" }, "threadId"],
          ["oni.test.error", { reason: 2, count: "x" }, "reason"],
        ] as const;
        for (const [op, args, field] of cases) {
          const error = failureOf(yield* runs[op]!(ctx, args).pipe(Effect.exit));
          assert.strictEqual(error.code, "invalid_arguments", op);
          assert.strictEqual(error.reason, "decode_failed", op);
          assert.include(error.message, `["${field}"]`, op);
          assert.include(error.message, `["count"]`, op);
        }
      }),
    ),
  );

  it.effect("a split's fixed arguments reach the handler once, as the exec's live caller", () =>
    withRuns((runs) =>
      Effect.gen(function* () {
        actions.length = 0;
        // A newer credential narrowed the exec since its entry scope was captured.
        const ctx = testExecContext("return 1;", { capabilities: () => new Set(["code-mode"]) });
        const result = yield* runs["oni.test.pin"]!(ctx, { threadId: "t-1" });
        assert.deepEqual(result, { action: "pin" });
        assert.deepEqual(actions, [
          { action: "pin", capabilities: ["code-mode"], execId: ctx.execId },
        ]);
      }),
    ),
  );

  it.effect("image ops return an image reference and no base64; saveSnapshot saves the PNG", () =>
    withRuns((runs) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const ctx = testExecContext("return 1;");
        const noPixels = failureOf(
          yield* runs["oni.preview.snapshot"]!(ctx, { pixels: false, includeImage: true }).pipe(
            Effect.exit,
          ),
        );
        assert.strictEqual(noPixels.code, "invalid_arguments");
        assert.strictEqual(
          noPixels.message,
          "Preview snapshot did not contain requested PNG pixels.",
        );

        const plain = (yield* runs["oni.preview.snapshot"]!(ctx, { pixels: true })) as Record<
          string,
          unknown
        >;
        assert.isUndefined(plain.image);
        assert.isFalse(containsBase64(plain));

        const saved = (yield* runs["oni.preview.saveSnapshot"]!(ctx, { pixels: true })) as {
          readonly image?: { readonly id: string };
          readonly screenshotPath?: string;
        };
        assert.match(saved.image?.id ?? "", /^img-/);
        assert.isTrue(yield* fs.exists(saved.screenshotPath ?? "/missing"));
        assert.isFalse(containsBase64(saved));

        const device = (yield* runs["oni.device.screenshot"]!(ctx, {})) as {
          readonly deviceId: string;
          readonly image?: { readonly id: string };
        };
        assert.strictEqual(device.deviceId, "device-1");
        assert.match(device.image?.id ?? "", /^img-/);
        assert.isFalse(containsBase64(device));
      }),
    ),
  );
});
