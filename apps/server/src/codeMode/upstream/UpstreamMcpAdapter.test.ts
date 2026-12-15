import { assert, describe, it } from "@effect/vitest";
import { type ImageRef, oniError, type OniError } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { McpClientError, McpSchema } from "effect/ai";

import { McpSignInNotices } from "../../mcp/McpSignInNotices.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import { type ExecContext, ScriptCallNote } from "../CodeModeContext.ts";
import { CodeModeMcpApps, type McpAppCall } from "../CodeModeMcpApps.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import { HubApprovalRegistry, type HubInputAsk } from "../HubApprovalRegistry.ts";
import { HubExecControl } from "../HubExecControl.ts";
import {
  matchesResourcePrefix,
  RESOURCE_READ_MAX_BYTES,
  shouldTriggerResourceLinkFollow,
  UpstreamMcpAdapter,
  layer as adapterLayer,
} from "./UpstreamMcpAdapter.ts";
import { type UpstreamCallInput, UpstreamMcpPool } from "./UpstreamMcpPool.ts";

const isMcpClientError = Schema.is(McpClientError.McpClientError);
import type { UpstreamListing } from "./UpstreamMcpTypings.ts";

const tool = (
  name: string,
  annotations?: McpSchema.Tool["annotations"],
  _meta?: McpSchema.Tool["_meta"],
) =>
  new McpSchema.Tool({
    name,
    inputSchema: { type: "object" },
    ...(annotations === undefined ? {} : { annotations }),
    ...(_meta === undefined ? {} : { _meta }),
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
    {
      tools: [
        tool(
          "search",
          { readOnlyHint: true, openWorldHint: false },
          { ui: { resourceUri: "ui://docs/results" } },
        ),
      ],
      resources: true,
    },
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
  readonly resourceReads: Array<{ readonly server: string; readonly uri: string }>;
  readonly asked: Array<HubInputAsk>;
  readonly announced: Array<string>;
  readonly detached: Array<unknown>;
  /** Each ask, with whether the exec was shown waiting meanwhile. */
  readonly askedWhileWaiting: Array<boolean>;
  readonly apps: Array<McpAppCall>;
}

const fakeMetrics = () => {
  const counts: Array<{
    readonly name: string;
    readonly value: number;
    readonly attributes: Record<string, string>;
  }> = [];
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, value, { attributes }) => {
      counts.push({ name, value, attributes });
    },
    distribution: () => undefined,
  };
  return { counts, sink };
};

const makeLayer = (options: {
  readonly listed?: ReadonlyMap<string, UpstreamListing>;
  readonly call?: (
    input: UpstreamCallInput,
    attempt: number,
  ) => Effect.Effect<McpSchema.CallToolResult, McpClientError.McpClientError>;
  readonly listResources?: Effect.Effect<
    ReadonlyArray<McpSchema.Resource>,
    McpClientError.McpClientError
  >;
  readonly readResource?:
    | Effect.Effect<McpSchema.ReadResourceResult, McpClientError.McpClientError>
    | ((
        uri: string,
        server: string,
      ) => Effect.Effect<McpSchema.ReadResourceResult, McpClientError.McpClientError>);
  /** The pool's background half is full. */
  readonly backgroundFull?: boolean;
  /** A detach under way: the hub's detach returns once this opens. */
  readonly detachGate?: Deferred.Deferred<void>;
}) => {
  const listed = options.listed ?? LISTED;
  const harness: Harness = {
    calls: [],
    resourceReads: [],
    asked: [],
    announced: [],
    detached: [],
    askedWhileWaiting: [],
    apps: [],
  };
  let waiting = false;
  const layer = adapterLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(UpstreamMcpPool)({
          listed: () => listed,
          serversForThread: () => Effect.succeed([...listed.keys()]),
          call: (input) =>
            Effect.suspend(() => {
              harness.calls.push(input);
              return (
                options.call?.(input, harness.calls.length) ??
                Effect.succeed(new McpSchema.CallToolResult({ content: [] }))
              );
            }),
          listResources: () => options.listResources ?? Effect.succeed([]),
          readResource: (_threadId, server, uri) =>
            Effect.suspend(() => {
              harness.resourceReads.push({ server, uri });
              if (typeof options.readResource === "function") {
                return options.readResource(uri, server);
              }
              return (
                options.readResource ??
                Effect.succeed({ contents: [] } as McpSchema.ReadResourceResult)
              );
            }),
        }),
        Layer.mock(CodeModeMedia)({
          ingestBytes: (_ctx, _bytes, mimeType) =>
            mimeType === "image/png"
              ? Effect.succeed(IMAGE)
              : Effect.fail(oniError("invalid_arguments", "unsupported image")),
          attachedPath: () => "/media/image.png",
        }),
        Layer.mock(CodeModeMcpApps)({
          capture: (_ctx, call) => Effect.sync(() => void harness.apps.push(call)),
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
  ...testExecContext(),
  isBackground: () => true,
});

const run = (name: string, args: unknown, ctx: ExecContext = background()) =>
  Effect.gen(function* () {
    const adapter = yield* UpstreamMcpAdapter;
    const spec = adapter.op(testThreadId, name);
    if (spec === undefined) return yield* Effect.die(`no op ${name}`);
    return yield* spec.run(ctx, args);
  });

const runWithNote = (name: string, args: unknown, ctx: ExecContext = background()) =>
  Effect.gen(function* () {
    const noteCell: { note?: string } = {};
    const value = yield* run(name, args, ctx).pipe(Effect.provideService(ScriptCallNote, noteCell));
    return { value, note: noteCell.note };
  });

const failureOf = (exit: Exit.Exit<unknown, OniError>) => {
  if (Exit.isSuccess(exit)) return undefined;
  const reason = exit.cause.reasons.find((entry) => entry._tag === "Fail");
  return reason?._tag === "Fail" ? reason.error : undefined;
};

describe("UpstreamMcpAdapter ops", () => {
  it.effect("tools and resources resolve from the last listing, with their access", () => {
    const { layer } = makeLayer({});
    return Effect.gen(function* () {
      const adapter = yield* UpstreamMcpAdapter;
      const ops = adapter.ops(testThreadId).map((op) => ({
        op: op.op,
        access: op.access,
        directEquivalent: op.directEquivalent,
      }));
      assert.deepEqual(ops, [
        {
          op: "mcp.docs.$resources.list",
          access: "read",
          directEquivalent: "mcp__docs__$resources_list",
        },
        {
          op: "mcp.docs.$resources.read",
          access: "read",
          directEquivalent: "mcp__docs__$resources_read",
        },
        {
          op: "mcp.docs.search",
          access: "read",
          directEquivalent: "mcp__docs__search",
        },
        {
          op: "mcp.linear.create_issue",
          access: "write",
          directEquivalent: "mcp__linear__create_issue",
        },
        {
          op: "mcp.linear.list_issues",
          access: "read",
          directEquivalent: "mcp__linear__list_issues",
        },
      ]);
      // A server that declared no resources has none, and `$` names are Onicode's.
      assert.isUndefined(adapter.op(testThreadId, "mcp.linear.$resources.list"));
      assert.isUndefined(adapter.op(testThreadId, "mcp.linear.$secret"));
      assert.isUndefined(adapter.op(testThreadId, "mcp.gone.list_issues"));
      // Missing tool and unknown server produce actionable not_found suggestions.
      const missingTool = yield* adapter.describeMissing!(testThreadId, "linear", "list_issue");
      assert.strictEqual(missingTool?.code, "not_found");
      assert.include(missingTool?.hint ?? "", "list_issues");
      const missingServer = yield* adapter.describeMissing!(testThreadId, "gone", "anything");
      assert.strictEqual(missingServer?.code, "not_found");
      assert.include(missingServer?.message ?? "", "linear");
      assert.include(missingServer?.message ?? "", "docs");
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
      case: "multiple JSON object text blocks become an array",
      result: new McpSchema.CallToolResult({
        content: [
          { type: "text", text: '{"id":1}' },
          { type: "text", text: '{"id":2}' },
        ],
      }),
      value: [{ id: 1 }, { id: 2 }],
    },
    {
      case: "multiple mixed/prose text blocks join with newline (primitives stay text)",
      result: new McpSchema.CallToolResult({
        content: [
          { type: "text", text: "42" },
          { type: "text", text: "second paragraph" },
        ],
      }),
      value: "42\nsecond paragraph",
    },
    {
      case: "an image among other blocks returns unwrapped value without { content }",
      result: new McpSchema.CallToolResult({
        content: [
          { type: "text", text: "see" },
          { type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
          { type: "image", data: new Uint8Array([1]), mimeType: "image/x-raw" },
        ],
      }),
      value: "see",
      noteIncludes: ["2 images", "mcp.linear.list_issues.$raw(args)"],
    },
    {
      case: "single lossless integer parses as number",
      result: new McpSchema.CallToolResult({ content: [{ type: "text", text: "42" }] }),
      value: 42,
    },
    {
      case: "large snowflake ID stays string (number precision guard)",
      result: new McpSchema.CallToolResult({
        content: [{ type: "text", text: "1234567890123456789" }],
      }),
      value: "1234567890123456789",
    },
    {
      case: "Slack timestamp with trailing zeros stays string (number precision guard)",
      result: new McpSchema.CallToolResult({
        content: [{ type: "text", text: "1712345678.000100" }],
      }),
      value: "1712345678.000100",
    },
    {
      case: "rung 3: embedded resource with JSON text",
      result: new McpSchema.CallToolResult({
        content: [
          {
            type: "resource",
            resource: { uri: "doc://item", mimeType: "application/json", text: '{"ok":true}' },
          },
        ],
      }),
      value: { ok: true },
    },
    {
      case: "rung 4: single image returns ImageRef[] array",
      result: new McpSchema.CallToolResult({
        content: [{ type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }],
      }),
      value: [IMAGE],
    },
    {
      case: "rung 4: supported + unsupported image returns supported ImageRef[] and notes dropped",
      result: new McpSchema.CallToolResult({
        content: [
          { type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
          { type: "image", data: new Uint8Array([1]), mimeType: "image/x-raw" },
        ],
      }),
      value: [IMAGE],
      noteIncludes: ["1 image", "mcp.linear.list_issues.$raw(args)"],
    },
    {
      case: "rung 5: only unsupported image falls back to null without leaking base64",
      result: new McpSchema.CallToolResult({
        content: [{ type: "image", data: new Uint8Array([1]), mimeType: "image/x-raw" }],
      }),
      value: null,
      noteIncludes: ["1 image", "mcp.linear.list_issues.$raw(args)"],
    },
    {
      case: "rung 5: empty content returns null",
      result: new McpSchema.CallToolResult({ content: [] }),
      value: null,
    },
  ] as const)("maps a call result: $case", (testCase) => {
    const { layer } = makeLayer({ call: () => Effect.succeed(testCase.result) });
    return Effect.gen(function* () {
      const exit = yield* runWithNote("mcp.linear.list_issues", {}).pipe(Effect.exit);
      if ("value" in testCase) {
        assert.isTrue(Exit.isSuccess(exit));
        if (Exit.isSuccess(exit)) {
          assert.deepEqual(exit.value.value, testCase.value);
          if ("noteIncludes" in testCase) {
            for (const part of testCase.noteIncludes) {
              assert.include(exit.value.note ?? "", part);
            }
          } else {
            assert.isUndefined(exit.value.note);
          }
        }
      } else {
        const error = failureOf(exit);
        assert.strictEqual(error?.code, testCase.expected.code);
        assert.deepEqual(error?.data, testCase.expected.data);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "warns when a write tool drops non-text blocks and exposes full content + images on .$raw",
    () => {
      const result = new McpSchema.CallToolResult({
        content: [
          { type: "text", text: "see" },
          { type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
          { type: "image", data: new Uint8Array([1]), mimeType: "image/x-raw" },
          { type: "audio", data: new Uint8Array([9]), mimeType: "audio/wav" },
          {
            type: "resource",
            resource: {
              uri: "doc://bin",
              mimeType: "application/octet-stream",
              blob: new Uint8Array([4]),
            },
          },
          { type: "resource_link", uri: "https://example.com/a", name: "a" },
        ],
        _meta: { traceId: "t-1" },
      });
      const metrics = fakeMetrics();
      const { layer } = makeLayer({ call: () => Effect.succeed(result) });
      return Effect.gen(function* () {
        const normal = yield* runWithNote("mcp.linear.create_issue", { title: "x" });
        assert.strictEqual(normal.value, "see");
        assert.include(normal.note ?? "", "2 images");
        assert.include(normal.note ?? "", "1 link");
        assert.include(normal.note ?? "", "1 embedded resource");
        assert.include(normal.note ?? "", "1 audio block");
        assert.include(normal.note ?? "", "re-runs the tool");
        assert.include(normal.note ?? "", "mcp.linear.create_issue.$raw(args)");

        const raw = yield* runWithNote("mcp.linear.$raw.create_issue", { title: "x" });
        assert.isUndefined(raw.note);
        assert.deepEqual(raw.value, {
          value: "see",
          content: [
            { type: "text", text: "see" },
            IMAGE,
            { type: "image", data: "AQ==", mimeType: "image/x-raw" },
            { type: "audio", data: "CQ==", mimeType: "audio/wav" },
            {
              type: "resource",
              resource: { uri: "doc://bin", mimeType: "application/octet-stream", blob: "BA==" },
            },
            { type: "resource_link", uri: "https://example.com/a", name: "a" },
          ],
          links: [{ uri: "https://example.com/a", name: "a" }],
          images: [IMAGE],
          _meta: { traceId: "t-1" },
        });
        assert.isTrue(metrics.counts.some((entry) => entry.name === "code_mode.mcp_raw_call"));
        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_dropped_blocks")
            .map((entry) => [entry.attributes.kind, entry.value]),
          [
            ["image", 2],
            ["link", 1],
            ["resource", 1],
            ["audio", 1],
          ],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect(
    "$raw inherits exact write/read access metadata, rejects $ tools, and still throws on isError",
    () => {
      const { layer } = makeLayer({
        call: () =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              content: [{ type: "text", text: "bad raw" }],
              isError: true,
            }),
          ),
      });
      return Effect.gen(function* () {
        const adapter = yield* UpstreamMcpAdapter;
        const rawWrite = adapter.op(testThreadId, "mcp.linear.$raw.create_issue");
        assert.strictEqual(rawWrite?.access, "write");
        assert.strictEqual(rawWrite?.directEquivalent, "mcp__linear__create_issue");
        assert.strictEqual(rawWrite?.tool, "create_issue");

        const rawRead = adapter.op(testThreadId, "mcp.linear.$raw.list_issues");
        assert.strictEqual(rawRead?.access, "read");
        assert.strictEqual(rawRead?.directEquivalent, "mcp__linear__list_issues");
        assert.strictEqual(rawRead?.tool, "list_issues");

        assert.isUndefined(adapter.op(testThreadId, "mcp.linear.$raw.$secret"));
        assert.isUndefined(adapter.op(testThreadId, "mcp.docs.$raw.$resources.read"));
        assert.isUndefined(adapter.op(testThreadId, "mcp.linear.$raw.$raw.list_issues"));

        const missingRaw = yield* adapter.describeMissing!(
          testThreadId,
          "linear",
          "$raw.list_issue",
        );
        assert.strictEqual(missingRaw?.code, "not_found");
        assert.include(missingRaw?.hint ?? "", "list_issues");

        const error = failureOf(yield* run("mcp.linear.$raw.list_issues", {}).pipe(Effect.exit));
        assert.strictEqual(error?.code, "upstream_error");
        assert.deepEqual(error?.data, { server: "linear", tool: "list_issues", text: "bad raw" });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a call to a tool that declares an MCP App hands the app its document and call", () => {
    const html = "<p>hits</p>";
    const { layer, harness } = makeLayer({
      call: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({ content: [], structuredContent: { hits: 1 } }),
        ),
      readResource: Effect.succeed({
        contents: [
          {
            uri: "ui://docs/results",
            mimeType: "text/html;profile=mcp-app",
            blob: new TextEncoder().encode(html),
          },
        ],
      } as McpSchema.ReadResourceResult),
    });
    return Effect.gen(function* () {
      assert.deepEqual(yield* run("mcp.docs.search", { q: "x" }), { hits: 1 });
      yield* run("mcp.linear.list_issues", {});
      assert.deepEqual(harness.apps, [
        {
          server: "docs",
          tool: "search",
          resourceUri: "ui://docs/results",
          // Blobs as base64, the way the app snapshot reads a `resources/read` answer.
          contents: [
            {
              uri: "ui://docs/results",
              mimeType: "text/html;profile=mcp-app",
              blob: Buffer.from(html).toString("base64"),
            },
          ],
          arguments: { q: "x" },
          result: { content: [], structuredContent: { hits: 1 } },
        },
      ]);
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
        const ctx = testExecContext();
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
        yield* run("mcp.linear.create_issue", {}, testExecContext()).pipe(Effect.exit),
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
        yield* run("mcp.linear.create_issue", {}, testExecContext()).pipe(Effect.exit),
      );
      assert.strictEqual(error?.code, "unavailable");
      assert.strictEqual(error?.reason, "background_full");
      assert.deepEqual(error?.data, { server: "linear", tool: "create_issue" });
      assert.deepEqual(harness.asked, []);
      assert.strictEqual(harness.calls.length, 1);
    }).pipe(Effect.provide(layer));
  });
});

/** A pool whose listings start from `cached` and re-list to `servers`, logging each listing. */
const listingLayer = (
  servers: Readonly<Record<string, ReadonlyArray<McpSchema.Tool> | McpClientError.McpClientError>>,
  cached: Readonly<Record<string, ReadonlyArray<McpSchema.Tool>>> = {},
) => {
  const seen: Array<string> = [];
  const announced: Array<string> = [];
  const listings = new Map<string, UpstreamListing>(
    Object.entries(cached).map(([server, tools]) => [server, { tools, resources: false }]),
  );
  const layer = adapterLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(UpstreamMcpPool)({
          serversForThread: () => Effect.succeed(Object.keys(servers)),
          listed: () => listings,
          tools: (_threadId, server, options) =>
            Effect.suspend(() => {
              seen.push(`${options?.refresh === true ? "refresh" : "list"} ${server}`);
              const current = listings.get(server);
              if (current !== undefined && options?.refresh !== true) {
                return Effect.succeed(current.tools);
              }
              const listed = servers[server]!;
              if (isMcpClientError(listed)) return Effect.fail(listed);
              const listing = { tools: [...listed], resources: false };
              listings.set(server, listing);
              return Effect.succeed(listing.tools);
            }),
        }),
        Layer.mock(CodeModeMedia)({ attachedPath: () => "" }),
        Layer.mock(CodeModeMcpApps)({}),
        Layer.mock(McpSignInNotices)({
          announce: (_threadId, server) => Effect.sync(() => void announced.push(server)),
        }),
      ),
    ),
  );
  return { layer, seen, announced };
};

describe("UpstreamMcpAdapter.resolve", () => {
  it.effect("lists a server on first use; a tool added since a cached list re-lists once", () => {
    const { layer, seen } = listingLayer(
      { linear: [tool("list_issues"), tool("create_issue")], cold: [tool("ping")] },
      { linear: [tool("list_issues")] },
    );
    return Effect.gen(function* () {
      const adapter = yield* UpstreamMcpAdapter;
      const cached = yield* adapter.resolve(testThreadId, "mcp.linear.list_issues");
      assert.strictEqual(cached?.op, "mcp.linear.list_issues");
      assert.deepEqual(seen, []);

      const added = yield* adapter.resolve(testThreadId, "mcp.linear.create_issue");
      assert.strictEqual(added?.op, "mcp.linear.create_issue");
      assert.deepEqual(seen, ["list linear", "refresh linear"]);

      seen.length = 0;
      assert.isUndefined(yield* adapter.resolve(testThreadId, "mcp.linear.nope"));
      // The list was cached, so it re-listed once more before giving up.
      assert.deepEqual(seen, ["list linear", "refresh linear"]);

      seen.length = 0;
      assert.isUndefined(yield* adapter.resolve(testThreadId, "mcp.cold.nope"));
      // This call fetched the list itself: no second listing.
      assert.deepEqual(seen, ["list cold"]);

      seen.length = 0;
      assert.isUndefined(yield* adapter.resolve(testThreadId, "mcp.github.search"));
      assert.deepEqual(seen, []);

      // `$raw.<tool>` resolves through cold/cached listings and preserves the tool's access.
      const rawCold = yield* adapter.resolve(testThreadId, "mcp.cold.$raw.ping");
      assert.strictEqual(rawCold?.op, "mcp.cold.$raw.ping");
      assert.strictEqual(rawCold?.access, "write");
      assert.strictEqual(rawCold?.directEquivalent, "mcp__cold__ping");
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      case: "sign-in",
      fail: clientError(new McpClientError.HttpError({ status: 401 })),
      reason: "sign_in_required",
    },
    {
      case: "timeout",
      fail: clientError(new McpClientError.TimeoutError({ operation: "tools/list" })),
      reason: "upstream_timeout",
    },
    {
      case: "transport",
      fail: clientError(new McpClientError.TransportError({ description: "refused" })),
      reason: "upstream_unreachable",
    },
  ])("a server that cannot be listed fails the call: $case", (testCase) => {
    const { layer, announced } = listingLayer({ linear: testCase.fail });
    return Effect.gen(function* () {
      const adapter = yield* UpstreamMcpAdapter;
      const error = failureOf(
        yield* adapter.resolve(testThreadId, "mcp.linear.list_issues").pipe(Effect.exit),
      );
      assert.deepEqual([error?.code, error?.reason], ["unavailable", testCase.reason]);
      // The thread offers the sign-in, as it does when a call itself gets a 401.
      assert.deepEqual(announced, testCase.reason === "sign_in_required" ? ["linear"] : []);
    }).pipe(Effect.provide(layer));
  });
});

const FOLLOW_LISTED = new Map<string, UpstreamListing>([
  ...LISTED,
  [
    "jm",
    {
      tools: [tool("query", { readOnlyHint: true }), tool("mutate")],
      resources: true,
    },
  ],
]);

describe("UpstreamMcpAdapter truncated preview auto-follow", () => {
  it.effect(
    "adopts a whitespace-matching compact resource for a pretty-printed preview, depth-1 only, and keeps captureApp on the original result",
    () => {
      const preview = '{\n  "items": [\n    { "id": 1 },\n    { "id": 2... [truncated]';
      const fullBody = '{"items":[{"id":1},{"id":2,"nextLink":"jm://nested/should-not-follow"}]}';
      const callResult = new McpSchema.CallToolResult({
        content: [
          { type: "text", text: preview },
          {
            type: "resource_link",
            uri: "doc://full-results",
            name: "full-results",
            mimeType: "application/json",
          },
        ],
      });
      const metrics = fakeMetrics();
      const { layer, harness } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () => Effect.succeed(callResult),
        readResource: (uri) =>
          uri === "ui://docs/results"
            ? Effect.succeed({
                contents: [{ uri, mimeType: "text/html", text: "<p>app</p>" }],
              } as McpSchema.ReadResourceResult)
            : Effect.succeed({
                contents: [{ uri, mimeType: "application/json", text: fullBody }],
              } as McpSchema.ReadResourceResult),
      });
      return Effect.gen(function* () {
        const res = yield* runWithNote("mcp.docs.search", { q: "x" });
        assert.deepEqual(res.value, {
          items: [{ id: 1 }, { id: 2, nextLink: "jm://nested/should-not-follow" }],
        });
        assert.isUndefined(res.note);
        // Exactly one resource read for auto-follow (plus one for the MCP app ui:// URI); never recursive.
        assert.deepEqual(
          harness.resourceReads.map((entry) => entry.uri),
          ["doc://full-results", "ui://docs/results"],
        );
        // captureApp still receives the original tool result (preview + link).
        assert.lengthOf(harness.apps, 1);
        assert.deepEqual(harness.apps[0]?.result, {
          content: [
            { type: "text", text: preview },
            {
              type: "resource_link",
              uri: "doc://full-results",
              name: "full-results",
              mimeType: "application/json",
            },
          ],
        });
        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          ["adopted"],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect("adopts a >= 4096-char plain text preview and skips auto-follow on .$raw", () => {
    const preview = "A".repeat(4_096);
    const fullText = `${"A".repeat(4_096)} tail`;
    const { layer, harness } = makeLayer({
      listed: FOLLOW_LISTED,
      call: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [
              { type: "text", text: preview },
              { type: "resource_link", uri: "jm://log/1", name: "log", mimeType: "text/plain" },
            ],
          }),
        ),
      readResource: () =>
        Effect.succeed({
          contents: [{ uri: "jm://log/1", mimeType: "text/plain", text: fullText }],
        } as McpSchema.ReadResourceResult),
    });
    return Effect.gen(function* () {
      const normal = yield* runWithNote("mcp.jm.query", {});
      assert.strictEqual(normal.value, fullText);
      assert.isUndefined(normal.note);
      assert.lengthOf(harness.resourceReads, 1);

      harness.resourceReads.length = 0;
      const raw = yield* runWithNote("mcp.jm.$raw.query", {});
      assert.strictEqual(harness.resourceReads.length, 0);
      assert.deepEqual(raw.value, {
        value: preview,
        content: [
          { type: "text", text: preview },
          { type: "resource_link", uri: "jm://log/1", name: "log", mimeType: "text/plain" },
        ],
        links: [{ uri: "jm://log/1", name: "log", mimeType: "text/plain" }],
        images: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "falls back without throwing on prefix_mismatch (unrelated text) and binary_resource (binary resource)",
    () => {
      const preview = '{"items":[{"id":1';
      const metrics = fakeMetrics();
      let mode: "unrelated" | "binary" = "unrelated";
      const { layer } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              content: [
                { type: "text", text: preview },
                {
                  type: "resource_link",
                  uri: "jm://res/1",
                  name: "res",
                  mimeType: "application/json",
                },
              ],
            }),
          ),
        readResource: () =>
          Effect.succeed(
            mode === "unrelated"
              ? ({
                  contents: [
                    { uri: "jm://res/1", mimeType: "application/json", text: '{"other":true}' },
                  ],
                } as McpSchema.ReadResourceResult)
              : ({
                  contents: [
                    {
                      uri: "jm://res/1",
                      mimeType: "application/octet-stream",
                      blob: new Uint8Array([1, 2]),
                    },
                  ],
                } as McpSchema.ReadResourceResult),
          ),
      });
      return Effect.gen(function* () {
        const first = yield* runWithNote("mcp.jm.query", {});
        assert.strictEqual(first.value, preview);
        assert.include(first.note ?? "", "jm://res/1");
        assert.include(first.note ?? "", 'mcp.jm.$resources.read({ uri: "jm://res/1" })');
        assert.include(first.note ?? "", "prefix_mismatch");

        mode = "binary";
        const second = yield* runWithNote("mcp.jm.query", {});
        assert.strictEqual(second.value, preview);
        assert.include(second.note ?? "", "binary_resource");

        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          ["prefix_mismatch", "binary_resource"],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect("never throws when a write tool's auto-follow fails (read_failed)", () => {
    const preview = '{"created":[{"id":1';
    const metrics = fakeMetrics();
    const { layer } = makeLayer({
      listed: FOLLOW_LISTED,
      call: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [
              { type: "text", text: preview },
              {
                type: "resource_link",
                uri: "jm://write/42",
                name: "write",
                mimeType: "application/json",
              },
            ],
          }),
        ),
      readResource: Effect.fail(
        clientError(new McpClientError.TransportError({ description: "gone" })),
      ),
    });
    return Effect.gen(function* () {
      const res = yield* runWithNote("mcp.jm.mutate", { x: 1 });
      assert.strictEqual(res.value, preview);
      assert.include(res.note ?? "", "read_failed");
      assert.include(res.note ?? "", 'mcp.jm.$resources.read({ uri: "jm://write/42" })');
      assert.deepEqual(
        metrics.counts
          .filter((entry) => entry.name === "code_mode.mcp_link_follow")
          .map((entry) => entry.attributes.outcome),
        ["read_failed"],
      );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
    );
  });

  it.effect("falls back on 20s timeout without throwing", () => {
    const preview = '{"rows":[{"id":1';
    const metrics = fakeMetrics();
    const { layer } = makeLayer({
      listed: FOLLOW_LISTED,
      call: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [
              { type: "text", text: preview },
              {
                type: "resource_link",
                uri: "jm://slow/1",
                name: "slow",
                mimeType: "application/json",
              },
            ],
          }),
        ),
      readResource: Effect.never,
    });
    return Effect.gen(function* () {
      const fiber = yield* runWithNote("mcp.jm.query", {}).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("20 seconds");
      const res = yield* Fiber.join(fiber);
      assert.strictEqual(res.value, preview);
      assert.include(res.note ?? "", "timeout");
      assert.include(res.note ?? "", 'mcp.jm.$resources.read({ uri: "jm://slow/1" })');
      assert.deepEqual(
        metrics.counts
          .filter((entry) => entry.name === "code_mode.mcp_link_follow")
          .map((entry) => entry.attributes.outcome),
        ["timeout"],
      );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
    );
  });

  it.effect(
    "enforces the 8 MiB cap on auto-follow (too_large fallback) while explicit $resources.read still succeeds on a 9 MiB resource",
    () => {
      const preview = '{"blob":"';
      const oversized = `${preview}${"x".repeat(9 * 1024 * 1024)}"}`;
      assert.isAbove(oversized.length, RESOURCE_READ_MAX_BYTES);
      const metrics = fakeMetrics();
      const { layer } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              content: [
                { type: "text", text: preview },
                {
                  type: "resource_link",
                  uri: "jm://huge/1",
                  name: "huge",
                  mimeType: "application/json",
                },
              ],
            }),
          ),
        readResource: () =>
          Effect.succeed({
            contents: [{ uri: "jm://huge/1", mimeType: "application/json", text: oversized }],
          } as McpSchema.ReadResourceResult),
      });
      return Effect.gen(function* () {
        const res = yield* runWithNote("mcp.jm.mutate", {});
        assert.strictEqual(res.value, preview);
        assert.include(res.note ?? "", "too_large");
        assert.include(res.note ?? "", 'mcp.jm.$resources.read({ uri: "jm://huge/1" })');
        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          ["too_large"],
        );

        // Explicit `$resources.read` is not capped at 8 MiB so the fallback hint actually succeeds.
        const direct = (yield* run("mcp.jm.$resources.read", {
          uri: "jm://huge/1",
        })) as ReadonlyArray<{ readonly uri: string; readonly text?: string }>;
        assert.lengthOf(direct, 1);
        assert.strictEqual(direct[0]?.uri, "jm://huge/1");
        assert.strictEqual(direct[0]?.text, oversized);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect(
    "falls back with too_large instead of throwing when a < 8 MiB escaped resource exceeds the 12 MiB JSON reply cap",
    () => {
      const preview = "A".repeat(4_096);
      // 2.5M ESC chars: ~2.4 MiB UTF-8 (< 8 MiB), but JSON-escaped to ~15 MiB (> 12 MiB reply cap).
      const escapedBody = `${preview}${"\u001b".repeat(2_500_000)}`;
      assert.isBelow(escapedBody.length, RESOURCE_READ_MAX_BYTES);
      const metrics = fakeMetrics();
      const { layer } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              content: [
                { type: "text", text: preview },
                {
                  type: "resource_link",
                  uri: "jm://ansi/1",
                  name: "ansi",
                  mimeType: "text/plain",
                },
              ],
            }),
          ),
        readResource: () =>
          Effect.succeed({
            contents: [{ uri: "jm://ansi/1", mimeType: "text/plain", text: escapedBody }],
          } as McpSchema.ReadResourceResult),
      });
      return Effect.gen(function* () {
        const res = yield* runWithNote("mcp.jm.mutate", {});
        assert.strictEqual(res.value, preview);
        assert.include(res.note ?? "", "too_large");
        assert.include(res.note ?? "", 'mcp.jm.$resources.read({ uri: "jm://ansi/1" })');
        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          ["too_large"],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect(
    "requires whole-preview prefix match: rejects trailing nextCursor footer, shorter resource, and divergence past 2000 chars",
    () => {
      const base = "X".repeat(2_500);
      const scenarios: ReadonlyArray<{
        readonly preview: string;
        readonly resource: string;
      }> = [
        // 6 KB preview with trailing nextCursor footer not present in resource
        {
          preview: `${"A".repeat(6_000)}\nnextCursor: "cur-2"`,
          resource: `${"A".repeat(6_000)}\nmore rows without cursor`,
        },
        // Shorter 3 KB resource vs 6 KB preview
        {
          preview: "B".repeat(6_000),
          resource: "B".repeat(3_000),
        },
        // Matches past 2,000 chars then diverges at char 2,501
        {
          preview: `${base}PREVIEW_TAIL${"C".repeat(1_600)}`,
          resource: `${base}DIFFERENT_TAIL${"C".repeat(2_000)}`,
        },
      ];
      let index = 0;
      const metrics = fakeMetrics();
      const { layer } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              content: [
                { type: "text", text: scenarios[index]!.preview },
                {
                  type: "resource_link",
                  uri: `jm://check/${index}`,
                  name: "check",
                  mimeType: "text/plain",
                },
              ],
            }),
          ),
        readResource: () =>
          Effect.succeed({
            contents: [
              {
                uri: `jm://check/${index}`,
                mimeType: "text/plain",
                text: scenarios[index]!.resource,
              },
            ],
          } as McpSchema.ReadResourceResult),
      });
      return Effect.gen(function* () {
        for (let i = 0; i < scenarios.length; i += 1) {
          index = i;
          const res = yield* runWithNote("mcp.jm.query", {});
          assert.strictEqual(res.value, scenarios[i]!.preview);
          assert.include(res.note ?? "", "prefix_mismatch");
        }
        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          ["prefix_mismatch", "prefix_mismatch", "prefix_mismatch"],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect("adopts a short plain-text preview with an explicit trailing truncation marker", () => {
    const preview = "row1\nrow2\n[truncated]";
    const fullText = "row1\nrow2\nrow3\nrow4";
    const { layer, harness } = makeLayer({
      listed: FOLLOW_LISTED,
      call: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [
              { type: "text", text: preview },
              { type: "resource_link", uri: "jm://rows/1", name: "rows", mimeType: "text/plain" },
            ],
          }),
        ),
      readResource: () =>
        Effect.succeed({
          contents: [{ uri: "jm://rows/1", mimeType: "text/plain", text: fullText }],
        } as McpSchema.ReadResourceResult),
    });
    return Effect.gen(function* () {
      const res = yield* runWithNote("mcp.jm.query", {});
      assert.strictEqual(res.value, fullText);
      assert.isUndefined(res.note);
      assert.lengthOf(harness.resourceReads, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "truncates very long display URIs in stderr notes and does not repeat rawHint when resources are unavailable",
    () => {
      const longUri = `data:application/json;base64,${"A".repeat(400)}`;
      let mode: "long" | "no_resources_with_image" = "long";
      const { layer } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(
            mode === "long"
              ? new McpSchema.CallToolResult({
                  content: [
                    { type: "text", text: '{"items":[{"id":1' },
                    {
                      type: "resource_link",
                      uri: longUri,
                      name: "inline",
                      mimeType: "application/json",
                    },
                  ],
                })
              : new McpSchema.CallToolResult({
                  content: [
                    { type: "text", text: '{"items":[{"id":1' },
                    {
                      type: "resource_link",
                      uri: "linear://full",
                      name: "full",
                      mimeType: "application/json",
                    },
                    { type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
                  ],
                }),
          ),
        readResource: Effect.fail(
          clientError(new McpClientError.TransportError({ description: "nope" })),
        ),
      });
      return Effect.gen(function* () {
        const longRes = yield* runWithNote("mcp.jm.query", {});
        assert.isString(longRes.note);
        assert.include(longRes.note!, "…");
        assert.notInclude(longRes.note!, longUri);
        assert.isBelow(longRes.note!.length, 400);

        mode = "no_resources_with_image";
        const noRes = yield* runWithNote("mcp.linear.list_issues", {});
        assert.isString(noRes.note);
        assert.include(noRes.note!, "1 image");
        // rawHint appears exactly once even when canReadResource is false and other blocks dropped.
        assert.strictEqual(noRes.note!.split("mcp.linear.list_issues.$raw(args)").length - 1, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it("handles 100 KB whitespace previews linearly without ReDoS", () => {
    const spacesBracket = `{"x": "${" ".repeat(100_000)}[not a marker]`;
    const newlinesTail = `{"x": "${"\n".repeat(100_000)}tail`;
    const spacesMarked = `{"x": "${" ".repeat(100_000)}... [truncated]`;
    assert.isTrue(shouldTriggerResourceLinkFollow([spacesBracket]));
    assert.isFalse(matchesResourcePrefix(spacesBracket, '{"x":"different"}'));
    assert.isTrue(shouldTriggerResourceLinkFollow([newlinesTail]));
    assert.isFalse(matchesResourcePrefix(newlinesTail, '{"x":"different"}'));
    assert.isTrue(matchesResourcePrefix(spacesMarked, '{"x":"full-value"}'));
  });

  it.effect(
    "records skipped without reading for http(s) URIs, leading-whitespace http(s) URIs, valid >= 4 KB JSON, short prose with json mimeType, servers without resources, multiple links, and non-truncated previews",
    () => {
      const valid6KbJson = JSON.stringify({ data: "v".repeat(6_000) });
      const scenarios: ReadonlyArray<{
        readonly op: string;
        readonly content: McpSchema.CallToolResult["content"];
        readonly expectedValue?: unknown;
      }> = [
        {
          op: "mcp.jm.query",
          content: [
            { type: "text", text: '{"items":[{"id":1' },
            {
              type: "resource_link",
              uri: "https://example.com/full.json",
              name: "ext",
              mimeType: "application/json",
            },
          ],
        },
        {
          op: "mcp.jm.query",
          content: [
            { type: "text", text: '{"items":[{"id":1' },
            {
              type: "resource_link",
              uri: " https://example.com/leading-space.json",
              name: "ext-space",
              mimeType: "application/json",
            },
          ],
        },
        {
          op: "mcp.jm.query",
          content: [
            { type: "text", text: valid6KbJson },
            {
              type: "resource_link",
              uri: "jm://complete/6kb",
              name: "complete",
              mimeType: "application/json",
            },
          ],
          expectedValue: { data: "v".repeat(6_000) },
        },
        {
          op: "mcp.jm.query",
          content: [
            { type: "text", text: "Created report." },
            {
              type: "resource_link",
              uri: "jm://report/1",
              name: "report",
              mimeType: "application/json",
            },
          ],
          expectedValue: "Created report.",
        },
        {
          op: "mcp.linear.list_issues",
          content: [
            { type: "text", text: '{"items":[{"id":1' },
            {
              type: "resource_link",
              uri: "linear://full",
              name: "full",
              mimeType: "application/json",
            },
          ],
        },
        {
          op: "mcp.jm.query",
          content: [
            { type: "text", text: '{"items":[{"id":1' },
            { type: "resource_link", uri: "jm://a", name: "a", mimeType: "application/json" },
            { type: "resource_link", uri: "jm://b", name: "b", mimeType: "application/json" },
          ],
        },
        {
          op: "mcp.jm.query",
          content: [
            { type: "text", text: "Created file /tmp/out.txt" },
            { type: "resource_link", uri: "file:///tmp/out.txt", name: "out.txt" },
          ],
        },
      ];
      let index = 0;
      const metrics = fakeMetrics();
      const { layer, harness } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(new McpSchema.CallToolResult({ content: scenarios[index]!.content })),
      });
      return Effect.gen(function* () {
        for (let i = 0; i < scenarios.length; i += 1) {
          index = i;
          const res = yield* runWithNote(scenarios[i]!.op, {});
          assert.isString(res.note);
          if ("expectedValue" in scenarios[i]!) {
            assert.deepEqual(res.value, scenarios[i]!.expectedValue);
          }
        }
        assert.deepEqual(harness.resourceReads, []);
        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          scenarios.map(() => "skipped"),
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );

  it.effect(
    "adopts jm360-mcp >512-char bracketed truncation notices, boundary-overlapping delimiters, and classifies empty/binary resources distinctly",
    () => {
      const fullPayload = {
        status: 200,
        body: {
          derivedStartDate: null,
          items: Array.from({ length: 40 }, (_, i) => ({ id: i, title: `item-${i}` })),
        },
      };
      const fullJson = JSON.stringify(fullPayload, null, 2);
      const cutAt = 400;
      // Matches real jm360-mcp 546-char `[Cut at ...]` notice (including nested `string[]` brackets).
      const jm360Notice =
        "\n…\n\n[Cut at 20,000 of 41,669 characters. It is { status: number; body: an object with keys items: string[], derivedStartDate, derivedDueDate, hasProjectAttributes, spentTime, laborCosts, _embedded, _type, id, displayId, lockVersion, subject, description, … }. The whole result is kept for 24 hours as res_HIURJp91Spwx7ayhBtU0DQ: in the sandbox, `jm360-mcp result res_HIURJp91Spwx7ayhBtU0DQ` prints it as JSON, for jq; or read the resource jm360://results/res_HIURJp91Spwx7ayhBtU0DQ. Narrower arguments (a filter, a page size) give a shorter answer.]";
      assert.isAbove(jm360Notice.length, 512);
      const jm360Preview = `${fullJson.slice(0, cutAt)}${jm360Notice}`;

      // True boundary overlap including >3-char overlap (`[tru` in `[truncated]` vs `[true,false]`).
      assert.isTrue(matchesResourcePrefix('{"price": 1... [truncated]', '{"price": 1.5}'));
      assert.isTrue(matchesResourcePrefix('{"items": [truncated]', '{"items": [true,false]}'));
      assert.isTrue(
        matchesResourcePrefix(
          '{"items":[Cut at 20,000 of 40,000 characters. Read the resource jm360://r/1.]',
          '{"items":[1,2,3]}',
        ),
      );
      assert.isTrue(
        matchesResourcePrefix(
          '{"items":\n[  Cut at 20,000 of 40,000 characters. Read the resource jm360://r/1.]',
          '{"items":[1,2,3]}',
        ),
      );
      // Multi-digit `Showing 10 of 100` notice.
      assert.isTrue(
        shouldTriggerResourceLinkFollow(["line 1\nShowing 10 of 100 lines\nRead resource foo://1"]),
      );
      assert.isTrue(
        matchesResourcePrefix(
          "line 1\nShowing 10 of 100 lines\nRead resource foo://1",
          "line 1\nline 2\nline 3",
        ),
      );
      // Nested parentheses inside a truncation notice.
      assert.isTrue(
        matchesResourcePrefix(
          '{"items":[1,2 (output truncated; call get(id) for full output)',
          '{"items":[1,2,3]}',
        ),
      );
      // Thousands-grouped counts inside bracketed notices must still match, while JSON number lists fail.
      assert.isTrue(
        matchesResourcePrefix('{"items":[1,2 (1,000 more lines omitted)', '{"items":[1,2,3]}'),
      );
      assert.isTrue(
        shouldTriggerResourceLinkFollow(["row1\n[21,669 more characters]", "[1,500+ more lines]"]),
      );
      assert.isTrue(shouldTriggerResourceLinkFollow(["row1\n(1,000 more lines omitted)"]));
      assert.isTrue(shouldTriggerResourceLinkFollow(["row1\n[1,500+ more lines]"]));
      // Negative security/correctness guards: JSON data, unrelated trailing lines, and mid-line divergences must NEVER match.
      assert.isFalse(matchesResourcePrefix('{"items":[1,234,"output truncated"]', '{"items":[]}'));
      assert.isFalse(matchesResourcePrefix('{"items":[1e5, "output truncated"]', '{"items":[]}'));
      assert.isFalse(
        matchesResourcePrefix('{"items":\nOutput truncated\nUNRELATED BODY', '{"items":[1,2]}'),
      );
      assert.isFalse(shouldTriggerResourceLinkFollow(["line 1\nOutput truncated\nUNRELATED BODY"]));
      assert.isFalse(matchesResourcePrefix('{"items":[{"type":"resource"}]', '{"items":[]}'));
      assert.isFalse(
        matchesResourcePrefix(
          '{"ok":true,"items":[\n  {"name":"full"}\n]',
          '{"ok":true,"items":{"different":1}}',
        ),
      );
      assert.isFalse(matchesResourcePrefix('{"items":[null, "output truncated"]', '{"items":[]}'));
      assert.isFalse(matchesResourcePrefix('{"msg":"showing 5 items"}', '{"msg":"none"}'));
      assert.isFalse(matchesResourcePrefix("size (5 bytes)", "size 5"));
      assert.isFalse(shouldTriggerResourceLinkFollow(["Uploaded avatar.png (4096 bytes)"]));
      assert.isFalse(shouldTriggerResourceLinkFollow(["Saved (resource)"]));
      assert.isTrue(
        shouldTriggerResourceLinkFollow(["row1\nOutput truncated\nRead resource foo://1"]),
      );

      let scenario = 0;
      const metrics = fakeMetrics();
      const { layer } = makeLayer({
        listed: FOLLOW_LISTED,
        call: () =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              content:
                scenario === 0
                  ? [
                      { type: "text", text: jm360Preview },
                      {
                        type: "resource_link",
                        uri: "jm360://results/res_HIURJp91Spwx7ayhBtU0DQ",
                        name: "res_HIURJp91Spwx7ayhBtU0DQ",
                      },
                    ]
                  : scenario === 1
                    ? [
                        { type: "text", text: '{"partial":' },
                        { type: "resource_link", uri: "jm://empty/1", name: "empty" },
                      ]
                    : [
                        { type: "text", text: '{"partial":' },
                        { type: "resource_link", uri: "jm://bin/1", name: "bin" },
                      ],
            }),
          ),
        readResource: () =>
          Effect.succeed(
            (scenario === 0
              ? {
                  contents: [
                    {
                      uri: "jm360://results/res_HIURJp91Spwx7ayhBtU0DQ",
                      mimeType: "application/json",
                      text: fullJson,
                    },
                  ],
                }
              : scenario === 1
                ? { contents: [] }
                : {
                    contents: [
                      {
                        uri: "jm://bin/1",
                        mimeType: "application/octet-stream",
                        blob: new Uint8Array([1, 2, 3, 4]),
                      },
                    ],
                  }) as McpSchema.ReadResourceResult,
          ),
      });
      return Effect.gen(function* () {
        scenario = 0;
        const adopted = yield* runWithNote("mcp.jm.query", {});
        assert.deepEqual(adopted.value, fullPayload);
        assert.isUndefined(adopted.note);

        scenario = 1;
        const emptyRes = yield* runWithNote("mcp.jm.query", {});
        assert.strictEqual(emptyRes.value, '{"partial":');
        assert.include(emptyRes.note ?? "", "empty_resource");

        scenario = 2;
        const binRes = yield* runWithNote("mcp.jm.query", {});
        assert.strictEqual(binRes.value, '{"partial":');
        assert.include(binRes.note ?? "", "binary_resource");

        assert.deepEqual(
          metrics.counts
            .filter((entry) => entry.name === "code_mode.mcp_link_follow")
            .map((entry) => entry.attributes.outcome),
          ["adopted", "empty_resource", "binary_resource"],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
    },
  );
});
