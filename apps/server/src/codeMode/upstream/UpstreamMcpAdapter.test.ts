import { assert, describe, it } from "@effect/vitest";
import { type ImageRef, oniError, type OniError } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpClientError, McpSchema } from "effect/ai";

import { McpSignInNotices } from "../../mcp/McpSignInNotices.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeMcpApps, type McpAppCall } from "../CodeModeMcpApps.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import { HubApprovalRegistry, type HubInputAsk } from "../HubApprovalRegistry.ts";
import { HubExecControl } from "../HubExecControl.ts";
import { UpstreamMcpAdapter, layer as adapterLayer } from "./UpstreamMcpAdapter.ts";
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
  readonly asked: Array<HubInputAsk>;
  readonly announced: Array<string>;
  readonly detached: Array<unknown>;
  /** Each ask, with whether the exec was shown waiting meanwhile. */
  readonly askedWhileWaiting: Array<boolean>;
  readonly apps: Array<McpAppCall>;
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
    apps: [],
  };
  let waiting = false;
  const layer = adapterLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(UpstreamMcpPool)({
          listed: () => LISTED,
          serversForThread: () => Effect.succeed([...LISTED.keys()]),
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
