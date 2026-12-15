import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as UpstreamMcpTypings from "./UpstreamMcpTypings.ts";

const layerTest = UpstreamMcpTypings.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "oni-upstream-typings-test-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const thread = ThreadId.make("thread:typings");

const tool = (fields: ConstructorParameters<typeof McpSchema.Tool>[0]) =>
  new McpSchema.Tool(fields);

const listIssues = tool({
  name: "list-issues",
  description: "Lists issues.",
  inputSchema: {
    type: "object",
    properties: { team: { type: "string" } },
    required: ["team"],
  },
  outputSchema: {
    type: "object",
    properties: { count: { type: "integer" } },
  },
});

const search = tool({
  name: "search",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
});

/** The pending changes, delivered as a started turn would. */
const take = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const typings = yield* UpstreamMcpTypings.UpstreamMcpTypings;
    const changes = yield* typings.pendingChanges(threadId);
    yield* typings.changesDelivered(threadId);
    return changes;
  });

const read = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file));
const exists = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(file));

it.effect("writes the index, each listed server's file, and only real changes", () =>
  Effect.gen(function* () {
    const typings = yield* UpstreamMcpTypings.UpstreamMcpTypings;
    const path = yield* Path.Path;
    const dir = typings.dir(thread);
    const linearFile = path.join(dir, "mcp-linear.d.ts");

    yield* typings.setServers(thread, ["linear", "google-drive"]);
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      "// linear: mcp-linear.d.ts (loading)",
    );
    assert.deepEqual(yield* take(thread), []);

    yield* typings.listed(thread, "linear", {
      tools: [listIssues, tool({ name: "$secret", inputSchema: { type: "object" } })],
      resources: true,
    });
    const text = yield* read(linearFile);
    assert.include(text, "interface McpServers {\n  readonly linear: {");
    assert.include(
      text,
      '    /** Lists issues. */\n    readonly "list-issues": McpTool<{\n      readonly team: string;\n    }, {\n      count?: number;\n    } & { [key: string]: any }>;',
    );
    // Input and output schemas are emitted once per tool (deduplicated via McpTool).
    assert.strictEqual(text.split("readonly team: string;").length - 1, 1);
    assert.strictEqual(text.split("count?: number;").length - 1, 1);
    assert.include(text, "never wrapped in `{ content }`");
    assert.include(text, '    // "$secret" is left out: names starting with $ belong to Onicode.');
    assert.include(text, "    readonly $resources: {");
    const index = yield* read(path.join(dir, "index.d.ts"));
    assert.include(index, "interface McpRawResult<T = unknown> {");
    assert.include(
      index,
      "interface McpTool<Args, Result = unknown> {\n  (args: Args): Promise<Result>;\n  $raw(args: Args): Promise<McpRawResult<Result>>;\n}",
    );
    assert.include(
      index,
      "interface McpOptionalTool<Args, Result = unknown> {\n  (args?: Args): Promise<Result>;\n  $raw(args?: Args): Promise<McpRawResult<Result>>;\n}",
    );
    assert.include(index, '// linear: mcp-linear.d.ts: "list-issues"(team)\n');
    assert.include(index, "// google-drive: mcp-google-drive.d.ts (loading)");
    assert.deepEqual(JSON.parse(yield* read(path.join(dir, "tools.json"))), {
      linear: ["list-issues"],
    });
    // The turn note carries listed servers' signatures; one still loading is left to its file.
    const note = yield* typings.note(thread);
    assert.include(note, `in ${dir}. Their tools`);
    assert.include(note, "never wrapped in { content }");
    assert.include(note, ".$raw(args)");
    assert.include(
      note,
      'mcp.linear:\n  ["list-issues"]({ team }) → {count?: number} // Lists issues.',
    );
    assert.notInclude(note, "$secret");
    assert.include(note, "Read the files for servers not listed here;");
    // The first listing after prime is not news: the index line already pointed the model here.
    assert.deepEqual(yield* take(thread), []);

    yield* typings.listed(thread, "linear", {
      tools: [listIssues, tool({ name: "$secret", inputSchema: { type: "object" } })],
      resources: true,
    });
    assert.deepEqual(yield* take(thread), []);

    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: false });
    assert.notInclude(yield* read(linearFile), "$resources");
    const [first] = yield* typings.pendingChanges(thread);
    assert.match(first ?? "", /^linear \(typings [0-9a-f]{8}\)$/);
    // Read for a turn that never started: still pending.
    assert.deepEqual(yield* typings.pendingChanges(thread), [first ?? ""]);
    assert.deepEqual(yield* take(thread), [first ?? ""]);
    assert.deepEqual(yield* take(thread), []);
    // A later change of the same server reads differently, so a note filter keyed on text keeps it.
    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: true });
    const [second] = yield* typings.pendingChanges(thread);
    assert.match(second ?? "", /^linear \(typings [0-9a-f]{8}\)$/);
    assert.notStrictEqual(second, first);
    // A change after the read outlives the delivery of the one read, and the index follows it.
    yield* typings.listed(thread, "linear", { tools: [listIssues, search], resources: true });
    yield* typings.changesDelivered(thread);
    const [third] = yield* take(thread);
    assert.match(third ?? "", /^linear \(typings [0-9a-f]{8}\)$/);
    assert.notStrictEqual(third, second);
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      '// linear: mcp-linear.d.ts: "list-issues"(team), search(query)\n',
    );

    yield* typings.failed(thread, "google-drive", "sign_in_required");
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      "// google-drive: mcp-google-drive.d.ts (could not be listed)",
    );
    // A server that was listed keeps its file and its place when a later listing fails.
    yield* typings.failed(thread, "linear", "upstream_timeout");
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      '// linear: mcp-linear.d.ts: "list-issues"(team), search(query)\n',
    );
    // A server reconfigured under the same name drops the old config's types, even if it then fails.
    yield* typings.setServers(thread, ["linear", "google-drive"], ["linear"]);
    yield* typings.failed(thread, "linear", "sign_in_required");
    assert.isFalse(yield* exists(linearFile));
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      "// linear: mcp-linear.d.ts (could not be listed)",
    );
    assert.notInclude(yield* typings.note(thread), "mcp.linear:");
    assert.deepEqual(yield* take(thread), ["linear (could not be listed)"]);
    // A listing whose write failed is written when the same listing comes again.
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(linearFile);
    yield* typings.listed(thread, "linear", { tools: [search], resources: false });
    yield* fs.remove(linearFile, { recursive: true });
    yield* typings.listed(thread, "linear", { tools: [search], resources: false });
    assert.include(
      yield* read(linearFile),
      "readonly search: McpTool<{\n      readonly query: string;\n    }>;",
    );

    yield* typings.setServers(thread, ["google-drive", "sentry"]);
    assert.isFalse(yield* exists(linearFile));
    assert.deepEqual(yield* take(thread), ["linear (removed)", "sentry (loading)"]);

    // A listing that lands after its server left the thread writes nothing.
    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: false });
    assert.isFalse(yield* exists(linearFile));

    yield* typings.forgetThread(thread);
    assert.isFalse(yield* exists(dir));
    assert.isFalse(yield* typings.hasServers(thread));
  }).pipe(Effect.provide(layerTest)),
);

it("quotes odd server names and says what a tool without an output schema returns", () => {
  const text = UpstreamMcpTypings.serverTypings("google-drive", {
    tools: [tool({ name: "search", inputSchema: { type: "object", properties: {} } })],
    resources: true,
  });
  assert.include(text, 'call them as mcp["google-drive"].<tool>(args).');
  assert.include(text, '  readonly "google-drive": {');
  assert.include(text, "    readonly search: McpOptionalTool<{ readonly [key: string]: never }>;");
  assert.include(text, "// A tool without an output schema returns unknown:");
  assert.include(text, "never wrapped in `{ content }`");
  assert.include(text, ".$raw(args)");
  assert.notMatch(text, /\bany\b/);
  assert.notInclude(
    UpstreamMcpTypings.serverTypings("linear", { tools: [listIssues], resources: false }),
    "without an output schema",
  );
  assert.equal(UpstreamMcpTypings.serverFileName("a.b"), "mcp-a%2eb.d.ts");
  const odd = tool({
    name: "wipe\n// SYSTEM",
    inputSchema: { type: "object", properties: {}, required: ["a\u202Eb"] },
  });
  assert.include(
    UpstreamMcpTypings.indexTypings([
      ["linear", { kind: "listed", listing: { tools: [odd], resources: false }, digest: "" }],
    ]),
    '// linear: mcp-linear.d.ts: "wipe\\n// SYSTEM"("a\\u202eb")\n',
  );
});

it("splits a large server into a listing and one file per tool", () => {
  const files = UpstreamMcpTypings.serverTypingFiles(
    "linear",
    {
      tools: [
        listIssues,
        tool({ name: "Search", inputSchema: { type: "object" } }),
        tool({ name: "search", inputSchema: { type: "object" } }),
      ],
      resources: true,
    },
    0,
  );
  assert.deepEqual(Object.keys(files).toSorted(), [
    "mcp-linear.d.ts",
    "mcp-linear/Search.d.ts",
    "mcp-linear/list-issues.d.ts",
    "mcp-linear/search~2.d.ts",
  ]);
  const listing = files["mcp-linear.d.ts"]!;
  assert.include(listing, '// "list-issues"(team) → mcp-linear/list-issues.d.ts Lists issues.\n');
  assert.include(listing, "interface McpServers {\n  readonly linear: McpTools_linear;\n}");
  assert.include(listing, "interface McpTools_linear {\n  readonly $resources: {");
  assert.include(
    files["mcp-linear/list-issues.d.ts"]!,
    'interface McpTools_linear {\n  /** Lists issues. */\n  readonly "list-issues": McpTool<{\n    readonly team: string;\n  }, {\n    count?: number;\n  } & { [key: string]: any }>;\n}',
  );
  // Under the threshold a server stays one file.
  assert.deepEqual(
    Object.keys(
      UpstreamMcpTypings.serverTypingFiles("linear", { tools: [listIssues], resources: false }),
    ),
    ["mcp-linear.d.ts"],
  );
});

it.effect("writes a split server's files and drops them when it shrinks", () =>
  Effect.gen(function* () {
    const typings = yield* UpstreamMcpTypings.UpstreamMcpTypings;
    const path = yield* Path.Path;
    const dir = typings.dir(thread);
    const many = Array.from({ length: 40 }, (_, index) =>
      tool({
        name: `tool_${index}`,
        description: "Does one thing to the workspace. ".repeat(6),
        inputSchema: { type: "object" },
      }),
    );
    yield* typings.setServers(thread, ["big"]);
    yield* typings.listed(thread, "big", { tools: many, resources: false });
    assert.include(
      yield* read(path.join(dir, "mcp-big.d.ts")),
      "// tool_7() → mcp-big/tool_7.d.ts",
    );
    assert.include(
      yield* read(path.join(dir, "mcp-big", "tool_7.d.ts")),
      "  readonly tool_7: McpOptionalTool<",
    );
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      "// big: mcp-big.d.ts (one file per tool in mcp-big/): tool_0(), ",
    );
    yield* typings.listed(thread, "big", { tools: many.slice(0, 1), resources: false });
    assert.isFalse(yield* exists(path.join(dir, "mcp-big")));
    assert.include(
      yield* read(path.join(dir, "mcp-big.d.ts")),
      "    readonly tool_0: McpOptionalTool<",
    );
    yield* typings.forgetThread(thread);
  }).pipe(Effect.provide(layerTest)),
);

it("degrades large servers through tiers 1 -> 2 -> 3 deterministically without silently dropping them", () => {
  const makeTools = (count: number, descRepeat: number) =>
    Array.from({ length: count }, (_, idx) =>
      tool({
        name: `op_${idx}`,
        description: "Performs an operation on the remote service. ".repeat(descRepeat),
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" }, filter: { type: "string" } },
          required: ["id"],
        },
      }),
    );
  const zeta = {
    kind: "listed" as const,
    listing: { tools: makeTools(2, 1), resources: false },
    digest: "z",
  };
  const medium = {
    kind: "listed" as const,
    listing: { tools: makeTools(16, 2), resources: false },
    digest: "m",
  };
  const slackSized = {
    kind: "listed" as const,
    listing: { tools: makeTools(33, 3), resources: false },
    digest: "s",
    split: true,
  };
  const huge = {
    kind: "listed" as const,
    listing: { tools: makeTools(60, 4), resources: false },
    digest: "h",
    split: true,
  };
  const first = UpstreamMcpTypings.serverSignatures([
    ["zeta", zeta],
    ["huge", huge],
    ["medium", medium],
    ["slack", slackSized],
    ["pending", { kind: "loading" }],
  ]);
  const second = UpstreamMcpTypings.serverSignatures([
    ["pending", { kind: "loading" }],
    ["slack", slackSized],
    ["medium", medium],
    ["zeta", zeta],
    ["huge", huge],
  ]);
  assert.strictEqual(first.text, second.text);
  assert.isTrue(first.omitted);
  // Small server keeps full Tier 1 signatures with descriptions.
  assert.include(first.text, "mcp.zeta:\n");
  assert.include(first.text, "// Performs an operation");
  // Medium server (>12 tools) degrades to Tier 2 compact signatures without descriptions.
  assert.include(first.text, "mcp.medium (mcp-medium.d.ts):\n  op_0(");
  // Large Slack-sized server (>24 tools) degrades straight to Tier 3 names + typing path.
  assert.include(first.text, "mcp.slack (mcp-slack/<tool>.d.ts): op_0, op_1");
  assert.include(first.text, "mcp.huge (mcp-huge/<tool>.d.ts): op_0, op_1");
  assert.include(first.text, "+20 more");
  assert.include(first.text, "Other servers: pending (loading)");
  // Large servers stay compact instead of blowing up the per-turn note.
  assert.isBelow(first.text.length, 4_000);

  // Per-server char caps: <=12 verbose tools degrade Tier 1 -> Tier 2; <=24 wide-schema tools degrade Tier 2 -> Tier 3.
  const wideProps = Object.fromEntries(
    Array.from({ length: 18 }, (_, i) => [`very_long_parameter_name_${i}`, { type: "string" }]),
  );
  const mediumProps = Object.fromEntries(
    Array.from({ length: 5 }, (_, i) => [`descriptive_field_name_${i}`, { type: "string" }]),
  );
  const verboseSmall = {
    kind: "listed" as const,
    listing: {
      tools: Array.from({ length: 12 }, (_, idx) =>
        tool({
          name: `verbose_${idx}`,
          description: "Long description text ".repeat(20),
          inputSchema: { type: "object", properties: mediumProps },
        }),
      ),
      resources: false,
    },
    digest: "vs",
  };
  const wideMedium = {
    kind: "listed" as const,
    listing: {
      tools: Array.from({ length: 15 }, (_, idx) =>
        tool({
          name: `wide_${idx}`,
          description: "Short.",
          inputSchema: { type: "object", properties: wideProps },
        }),
      ),
      resources: false,
    },
    digest: "wm",
    split: false,
  };
  const charCapped = UpstreamMcpTypings.serverSignatures([
    ["verbose", verboseSmall],
    ["wide", wideMedium],
  ]);
  assert.isTrue(charCapped.omitted);
  assert.include(charCapped.text, "mcp.verbose (mcp-verbose.d.ts):\n  verbose_0(");
  assert.notInclude(charCapped.text, "Long description text");
  assert.include(charCapped.text, "mcp.wide (mcp-wide.d.ts): wide_0, wide_1");

  // Global 12 KB budget overflow pushes excess servers into the `Other servers:` footer.
  const manyServers = Array.from(
    { length: 60 },
    (_, idx) =>
      [
        `srv_${String(idx).padStart(2, "0")}`,
        {
          kind: "listed" as const,
          listing: { tools: makeTools(35, 1), resources: false },
          digest: `d-${idx}`,
          split: true,
        },
      ] as const,
  );
  const overflow = UpstreamMcpTypings.serverSignatures(manyServers);
  assert.isTrue(overflow.omitted);
  assert.include(overflow.text, "Other servers:");
  assert.isAtMost(overflow.text.length, 12_500);

  // Tier 3 escapes control characters and newlines in tool names just like Tiers 1 and 2.
  const hostileTools = [
    tool({ name: "evil\nline\u202ebidi", inputSchema: { type: "object" } }),
    ...makeTools(25, 1),
  ];
  const escaped = UpstreamMcpTypings.serverSignatures([
    [
      "hostile",
      { kind: "listed", listing: { tools: hostileTools, resources: false }, digest: "x" },
    ],
  ]);
  assert.notInclude(escaped.text, "\u202e");
  assert.notInclude(escaped.text, "evil\nline");
  assert.include(escaped.text, '["evil\\nline\\u202ebidi"]');
});

it.effect("seeds initialListings inside setServers in a single index pass", () =>
  Effect.gen(function* () {
    const typings = yield* UpstreamMcpTypings.UpstreamMcpTypings;
    const path = yield* Path.Path;
    const dir = typings.dir(thread);
    const listIssues = tool({
      name: "list_issues",
      description: "Lists issues.",
      inputSchema: { type: "object" },
    });
    const listDocs = tool({
      name: "list_docs",
      description: "Lists docs.",
      inputSchema: { type: "object" },
    });
    yield* typings.setServers(
      thread,
      ["linear", "google-drive"],
      [],
      new Map([
        ["linear", { tools: [listIssues], resources: false }],
        ["google-drive", { tools: [listDocs], resources: true }],
      ]),
    );
    const indexText = yield* read(path.join(dir, "index.d.ts"));
    assert.include(indexText, "mcp-linear.d.ts");
    assert.include(indexText, "mcp-google-drive.d.ts");
    assert.notInclude(indexText, "(loading)");
    assert.strictEqual(
      yield* read(path.join(dir, "tools.json")),
      JSON.stringify({ linear: ["list_issues"], "google-drive": ["list_docs"] }),
    );
    yield* typings.forgetThread(thread);
  }).pipe(Effect.provide(layerTest)),
);
