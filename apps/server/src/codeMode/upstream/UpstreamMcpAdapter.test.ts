import { assert, describe, it } from "@effect/vitest";
import { type ImageRef, oniError, type OniError } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { McpClientError, McpSchema } from "effect/ai";

import { McpSignInNotices } from "../../mcp/McpSignInNotices.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import { HubApprovalRegistry, type HubInputAsk } from "../HubApprovalRegistry.ts";
import { HubExecControl } from "../HubExecControl.ts";
import { HubPolicy } from "../HubPolicy.ts";
import { UpstreamMcpAdapter, layer as adapterLayer } from "./UpstreamMcpAdapter.ts";
import { type UpstreamCallInput, UpstreamMcpPool } from "./UpstreamMcpPool.ts";
import type { UpstreamListing } from "./UpstreamMcpTypings.ts";

const tool = (name: string, annotations?: McpSchema.Tool["annotations"]) =>
  new McpSchema.Tool({
    name,
    inputSchema: { type: "object" },
    ...(annotations === undefined ? {} : { annotations }),
  });

const LISTED = new Map<string, UpstreamListing>([
  [
    "linear",
    {
      tools: [tool("list_issues", { readOnlyHint: true }), tool("create_issue"), tool("$secret")],
      resources: false,
    },
  ],
  [
    "docs",
    { tools: [tool("search", { readOnlyHint: true, openWorldHint: false })], resources: true },
  ],
]);

const IMAGE: ImageRef = {
  id: "img-1",
  mimeType: "image/png",
  width: 1,
  height: 1,
  bytes: 3,
  sha256: "abc",
};

const clientError = (reason: McpClientError.McpClientErrorReason) =>
  new McpClientError.McpClientError({ reason });

const inputRequired = (requestState: string) =>
  clientError(
    new McpClientError.InputRequiredError({
      result: {
        inputRequests: {
          confirm: {
            method: "elicitation/create",
            params: { mode: "url", message: "Approve", elicitationId: "e", url: "https://x" },
          },
        },
        requestState,
      },
    }),
  );

interface Harness {
  readonly calls: Array<UpstreamCallInput>;
  readonly asked: Array<HubInputAsk>;
  readonly announced: Array<string>;
  readonly detached: Array<unknown>;
  /** Each ask, with whether the exec was shown waiting meanwhile. */
  readonly askedWhileWaiting: Array<boolean>;
}

const makeLayer = (options: {
  readonly call?: (
    input: UpstreamCallInput,
    attempt: number,
  ) => Effect.Effect<McpSchema.CallToolResult, McpClientError.McpClientError>;
  readonly listResources?: Effect.Effect<
    ReadonlyArray<McpSchema.Resource>,
    McpClientError.McpClientError
  >;
  readonly readResource?: Effect.Effect<
    McpSchema.ReadResourceResult,
    McpClientError.McpClientError
  >;
  /** Fails the live re-check after the user answered. */
  readonly checkAfterAnswer?: OniError;
  /** The pool's background half is full. */
  readonly backgroundFull?: boolean;
  /** A detach under way: the hub's detach returns once this opens. */
  readonly detachGate?: Deferred.Deferred<void>;
}) => {
  const harness: Harness = {
    calls: [],
    asked: [],
    announced: [],
    detached: [],
    askedWhileWaiting: [],
  };
  let waiting = false;
  const layer = adapterLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(UpstreamMcpPool)({
          listed: () => LISTED,
          call: (input) =>
            Effect.suspend(() => {
              harness.calls.push(input);
              return (
                options.call?.(input, harness.calls.length) ??
                Effect.succeed(new McpSchema.CallToolResult({ content: [] }))
              );
            }),
          listResources: () => options.listResources ?? Effect.succeed([]),
          readResource: () =>
            options.readResource ??
            Effect.succeed({ contents: [] } as McpSchema.ReadResourceResult),
        }),
        Layer.mock(HubPolicy)({
          check: () =>
            harness.asked.length > 0 && options.checkAfterAnswer !== undefined
              ? Effect.fail(options.checkAfterAnswer)
              : Effect.void,
        }),
        Layer.mock(CodeModeMedia)({
          ingestBytes: (_ctx, _bytes, mimeType) =>
            mimeType === "image/png"
              ? Effect.succeed(IMAGE)
              : Effect.fail(oniError("invalid_arguments", "unsupported image")),
          attachedPath: () => "/media/image.png",
        }),
        Layer.mock(McpSignInNotices)({
          announce: (_threadId, server) =>
            Effect.sync(() => {
              harness.announced.push(server);
            }),
        }),
        Layer.mock(HubApprovalRegistry)({
          ask: (input) =>
            Effect.sync(() => {
              harness.asked.push(input);
              harness.askedWhileWaiting.push(waiting);
              return { action: "accept" };
            }),
        }),
        Layer.mock(HubExecControl)({
          detach: (execId, cause, waitingOn) =>
            options.backgroundFull === true
              ? Effect.fail(oniError("unavailable", "full", { reason: "background_full" }))
              : (options.detachGate === undefined
                  ? Effect.void
                  : Deferred.await(options.detachGate)
                ).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      harness.detached.push({ execId, cause, waitingOn });
                    }),
                  ),
                ),
          waitingOnUser: (_execId, effect) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                waiting = true;
              }),
              () => effect,
              () =>
                Effect.sync(() => {
                  waiting = false;
                }),
            ),
        }),
      ),
    ),
  );
  return { layer, harness };
};

const background = (): ExecContext => ({
  ...testExecContext("return 1;"),
  isBackground: () => true,
});

const run = (name: string, args: unknown, ctx: ExecContext = background()) =>
  Effect.gen(function* () {
    const adapter = yield* UpstreamMcpAdapter;
    const spec = adapter.op(testThreadId, name);
    if (spec === undefined) return yield* Effect.die(`no op ${name}`);
    return yield* spec.run(ctx, args);
  });

const failureOf = (exit: Exit.Exit<unknown, OniError>) => {
  if (Exit.isSuccess(exit)) return undefined;
  const reason = exit.cause.reasons.find((entry) => entry._tag === "Fail");
  return reason?._tag === "Fail" ? reason.error : undefined;
};

describe("UpstreamMcpAdapter ops", () => {
  it.effect("tools and resources resolve from the last listing, with access and taint", () => {
    const { layer } = makeLayer({});
    return Effect.gen(function* () {
      const adapter = yield* UpstreamMcpAdapter;
      const ops = adapter.ops(testThreadId).map((op) => ({
        op: op.op,
        access: op.access,
        directEquivalent: op.directEquivalent,
        taintSource: op.taintSource,
        publishSink: op.publishSink,
      }));
      assert.deepEqual(ops, [
        {
          op: "mcp.docs.$resources.list",
          access: "read",
          directEquivalent: "mcp__docs__$resources_list",
          taintSource: true,
          publishSink: undefined,
        },
        {
          op: "mcp.docs.$resources.read",
          access: "read",
          directEquivalent: "mcp__docs__$resources_read",
          taintSource: true,
          publishSink: undefined,
        },
        // A closed-world read is no taint source.
        {
          op: "mcp.docs.search",
          access: "read",
          directEquivalent: "mcp__docs__search",
          taintSource: undefined,
          publishSink: undefined,
        },
        {
          op: "mcp.linear.create_issue",
          access: "write",
          directEquivalent: "mcp__linear__create_issue",
          taintSource: undefined,
          publishSink: true,
        },
        {
          op: "mcp.linear.list_issues",
          access: "read",
          directEquivalent: "mcp__linear__list_issues",
          taintSource: true,
          publishSink: undefined,
        },
      ]);
      // A server that declared no resources has none, and `$` names are Onicode's.
      assert.isUndefined(adapter.op(testThreadId, "mcp.linear.$resources.list"));
      assert.isUndefined(adapter.op(testThreadId, "mcp.linear.$secret"));
      assert.isUndefined(adapter.op(testThreadId, "mcp.gone.list_issues"));
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      case: "isError",
      result: new McpSchema.CallToolResult({
        content: [{ type: "text", text: "boom" }],
        isError: true,
      }),
      expected: {
        code: "upstream_error",
        data: { server: "linear", tool: "list_issues", text: "boom" },
      },
    },
    {
      case: "structuredContent",
      result: new McpSchema.CallToolResult({ content: [], structuredContent: { count: 2 } }),
      value: { count: 2 },
    },
    {
      case: "one JSON text block",
      result: new McpSchema.CallToolResult({ content: [{ type: "text", text: '{"a":1}' }] }),
      value: { a: 1 },
    },
    {
      case: "one plain text block",
      result: new McpSchema.CallToolResult({ content: [{ type: "text", text: "hello" }] }),
      value: "hello",
    },
    {
      case: "an image among other blocks",
      result: new McpSchema.CallToolResult({
        content: [
          { type: "text", text: "see" },
          { type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
          { type: "image", data: new Uint8Array([1]), mimeType: "image/x-raw" },
        ],
      }),
      value: {
        content: [
          { type: "text", text: "see" },
          IMAGE,
          { type: "image", data: "AQ==", mimeType: "image/x-raw" },
        ],
      },
    },
  ] as const)("maps a call result: $case", (testCase) => {
    const { layer } = makeLayer({ call: () => Effect.succeed(testCase.result) });
    return Effect.gen(function* () {
      const exit = yield* run("mcp.linear.list_issues", {}).pipe(Effect.exit);
      if ("value" in testCase) {
        assert.deepEqual(exit, Exit.succeed(testCase.value));
      } else {
        const error = failureOf(exit);
        assert.strictEqual(error?.code, testCase.expected.code);
        assert.deepEqual(error?.data, testCase.expected.data);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      case: "401",
      reason: new McpClientError.HttpError({ status: 401 }),
      code: "unavailable",
      why: "sign_in_required",
      announced: ["linear"],
    },
    {
      case: "429 in seconds",
      reason: new McpClientError.HttpError({ status: 429, retryAfter: "3" }),
      code: "rate_limited",
      retryAfterMs: 3000,
    },
    {
      case: "429 as an HTTP date",
      reason: new McpClientError.HttpError({
        status: 429,
        retryAfter: "Thu, 01 Jan 1970 00:00:05 GMT",
      }),
      code: "rate_limited",
      retryAfterMs: 5000,
    },
    {
      case: "429 unreadable",
      reason: new McpClientError.HttpError({ status: 429, retryAfter: "soon" }),
      code: "rate_limited",
    },
    {
      case: "500",
      reason: new McpClientError.HttpError({ status: 500 }),
      code: "upstream_error",
    },
    {
      case: "timeout",
      reason: new McpClientError.TimeoutError({ operation: "tools/call" }),
      code: "unavailable",
      why: "upstream_timeout",
    },
    {
      case: "transport",
      reason: new McpClientError.TransportError({ description: "refused" }),
      code: "unavailable",
      why: "upstream_unreachable",
    },
    {
      case: "closed",
      reason: new McpClientError.ClosedError({ description: "gone" }),
      code: "unavailable",
      why: "upstream_unreachable",
    },
    {
      case: "tool error",
      reason: new McpClientError.ToolError({
        result: new McpSchema.CallToolResult({ content: [{ type: "text", text: "bad" }] }),
      }),
      code: "upstream_error",
    },
  ] as const)("maps a client error: $case", (testCase) => {
    const { layer, harness } = makeLayer({ call: () => Effect.fail(clientError(testCase.reason)) });
    return Effect.gen(function* () {
      const error = failureOf(yield* run("mcp.linear.list_issues", {}).pipe(Effect.exit));
      assert.strictEqual(error?.code, testCase.code);
      assert.strictEqual(error?.reason, "why" in testCase ? testCase.why : undefined);
      assert.strictEqual(
        (error?.data as { retryAfterMs?: number } | undefined)?.retryAfterMs,
        "retryAfterMs" in testCase ? testCase.retryAfterMs : undefined,
      );
      assert.deepEqual(harness.announced, "announced" in testCase ? [...testCase.announced] : []);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "resources list and read; an image blob becomes an ImageRef; input on a read is refused",
    () => {
      const resource = new McpSchema.Resource({ uri: "doc://a", name: "a" });
      const { layer } = makeLayer({
        listResources: Effect.succeed([resource]),
        readResource: Effect.succeed({
          contents: [
            { uri: "doc://a", mimeType: "text/plain", text: "hi" },
            { uri: "doc://b", mimeType: "image/png", blob: new Uint8Array([1, 2, 3]) },
          ],
        } as McpSchema.ReadResourceResult),
      });
      return Effect.gen(function* () {
        assert.deepEqual(yield* run("mcp.docs.$resources.list", {}), [
          { uri: "doc://a", name: "a" },
        ]);
        assert.deepEqual(yield* run("mcp.docs.$resources.read", { uri: "doc://a" }), [
          { uri: "doc://a", mimeType: "text/plain", text: "hi" },
          { uri: "doc://b", mimeType: "image/png", image: IMAGE },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("an input request on a resource read is unsupported", () => {
    const { layer } = makeLayer({ readResource: Effect.fail(inputRequired("s")) });
    return Effect.gen(function* () {
      const error = failureOf(
        yield* run("mcp.docs.$resources.read", { uri: "doc://a" }).pipe(Effect.exit),
      );
      assert.strictEqual(error?.code, "upstream_error");
      assert.strictEqual(error?.reason, "unsupported_input_request");
    }).pipe(Effect.provide(layer));
  });
});

describe("UpstreamMcpAdapter input requests", () => {
  it.effect("a background call asks, then resumes with the answers and the unchanged state", () => {
    const { layer, harness } = makeLayer({
      call: (_input, attempt) =>
        attempt === 1
          ? Effect.fail(inputRequired("state-1"))
          : Effect.succeed(
              new McpSchema.CallToolResult({ content: [], structuredContent: { done: true } }),
            ),
    });
    return Effect.gen(function* () {
      const ctx = background();
      assert.deepEqual(yield* run("mcp.linear.create_issue", { title: "x" }, ctx), { done: true });
      assert.deepEqual(
        harness.asked.map((entry) => [
          entry.execId,
          entry.server,
          entry.tool,
          entry.request.method,
        ]),
        [[ctx.execId, "linear", "create_issue", "elicitation/create"]],
      );
      // The exec shows waiting while the card is open.
      assert.deepEqual(harness.askedWhileWaiting, [true]);
      assert.deepEqual(harness.calls[1], {
        threadId: testThreadId,
        server: "linear",
        tool: "create_issue",
        args: { title: "x" },
        inputResponses: { confirm: { action: "accept" } },
        requestState: "state-1",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "a call whose script another call is detaching asks only once the detach is done",
    () => {
      const detachGate = Deferred.makeUnsafe<void>();
      const { layer, harness } = makeLayer({
        call: (_input, attempt) =>
          attempt === 1
            ? Effect.fail(inputRequired("s"))
            : Effect.succeed(new McpSchema.CallToolResult({ content: [] })),
        detachGate,
      });
      return Effect.gen(function* () {
        // The other call's detach already moved the script to the background; its item is not
        // written until that detach completes.
        const call = yield* run("mcp.linear.create_issue", {}).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        assert.deepEqual(harness.asked, []);
        yield* Deferred.succeed(detachGate, undefined);
        yield* Fiber.join(call);
        assert.strictEqual(harness.asked.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a mode that changed while the card waited cancels upstream and fails the call", () => {
    const changed = oniError("permission_denied", "changed", { reason: "mode_changed" });
    const cancel = Deferred.makeUnsafe<UpstreamCallInput>();
    // The upstream never answers the cancel; the script must not wait for it.
    const { layer } = makeLayer({
      call: (input, attempt) =>
        attempt === 1
          ? Effect.fail(inputRequired("s"))
          : Deferred.succeed(cancel, input).pipe(Effect.andThen(Effect.never)),
      checkAfterAnswer: changed,
    });
    return Effect.gen(function* () {
      const error = failureOf(yield* run("mcp.linear.create_issue", {}).pipe(Effect.exit));
      assert.strictEqual(error?.reason, "mode_changed");
      const sent = yield* Deferred.await(cancel);
      assert.deepEqual(sent.inputResponses, { confirm: { action: "cancel" } });
      assert.strictEqual(sent.requestState, "s");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "a foreground call detaches in place, waiting on that tool, before anyone is asked",
    () => {
      const { layer, harness } = makeLayer({
        call: (_input, attempt) =>
          attempt === 1
            ? Effect.fail(inputRequired("s"))
            : Effect.succeed(new McpSchema.CallToolResult({ content: [] })),
      });
      return Effect.gen(function* () {
        const ctx = testExecContext("return 1;");
        yield* run("mcp.linear.create_issue", {}, ctx);
        assert.deepEqual(harness.detached, [
          {
            execId: ctx.execId,
            cause: "input_request",
            waitingOn: { server: "linear", tool: "create_issue" },
          },
        ]);
        assert.strictEqual(harness.asked.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("an input request no card can answer fails in the foreground, without a detach", () => {
    const { layer, harness } = makeLayer({
      call: () =>
        Effect.fail(
          clientError(
            new McpClientError.InputRequiredError({
              result: {
                inputRequests: {
                  sample: {
                    method: "sampling/createMessage",
                    params: { messages: [], maxTokens: 1 },
                  },
                },
              },
            }),
          ),
        ),
    });
    return Effect.gen(function* () {
      const error = failureOf(
        yield* run("mcp.linear.create_issue", {}, testExecContext("return 1;")).pipe(Effect.exit),
      );
      assert.strictEqual(error?.reason, "unsupported_input_request");
      assert.deepEqual(harness.detached, []);
      assert.deepEqual(harness.asked, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a refused detach fails only that call with background_full and asks nothing", () => {
    const { layer, harness } = makeLayer({
      call: () => Effect.fail(inputRequired("s")),
      backgroundFull: true,
    });
    return Effect.gen(function* () {
      const error = failureOf(
        yield* run("mcp.linear.create_issue", {}, testExecContext("return 1;")).pipe(Effect.exit),
      );
      assert.strictEqual(error?.code, "unavailable");
      assert.strictEqual(error?.reason, "background_full");
      assert.deepEqual(error?.data, { server: "linear", tool: "create_issue" });
      assert.deepEqual(harness.asked, []);
      assert.strictEqual(harness.calls.length, 1);
    }).pipe(Effect.provide(layer));
  });
});
