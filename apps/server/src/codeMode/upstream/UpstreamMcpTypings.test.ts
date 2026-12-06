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
    assert.deepEqual(yield* typings.takeChanges(thread), []);

    yield* typings.listed(thread, "linear", {
      tools: [listIssues, tool({ name: "$secret", inputSchema: { type: "object" } })],
      resources: true,
    });
    const text = yield* read(linearFile);
    assert.include(text, "interface McpServers {\n  readonly linear: {");
    assert.include(text, '    /** Lists issues. */\n    "list-issues"(args: {');
    assert.include(text, "      readonly team: string;");
    assert.include(text, "count?: number;\n    } & { [key: string]: any }>;");
    assert.include(text, '    // "$secret" is left out: names starting with $ belong to Onicode.');
    assert.include(text, "    readonly $resources: {");
    const index = yield* read(path.join(dir, "index.d.ts"));
    assert.include(index, "// linear: mcp-linear.d.ts\n");
    assert.include(index, "// google-drive: mcp-google-drive.d.ts (loading)");
    // The first listing after prime is not news: the index line already pointed the model here.
    assert.deepEqual(yield* typings.takeChanges(thread), []);

    yield* typings.listed(thread, "linear", {
      tools: [listIssues, tool({ name: "$secret", inputSchema: { type: "object" } })],
      resources: true,
    });
    assert.deepEqual(yield* typings.takeChanges(thread), []);

    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: false });
    assert.notInclude(yield* read(linearFile), "$resources");
    const [first] = yield* typings.takeChanges(thread);
    assert.match(first ?? "", /^linear \(typings [0-9a-f]{8}\)$/);
    assert.deepEqual(yield* typings.takeChanges(thread), []);
    // A later change of the same server reads differently, so a note filter keyed on text keeps it.
    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: true });
    const [second] = yield* typings.takeChanges(thread);
    assert.match(second ?? "", /^linear \(typings [0-9a-f]{8}\)$/);
    assert.notStrictEqual(second, first);

    yield* typings.failed(thread, "google-drive", "sign_in_required");
    assert.include(
      yield* read(path.join(dir, "index.d.ts")),
      "// google-drive: mcp-google-drive.d.ts (could not be listed)",
    );
    // A server that was listed keeps its file and its place when a later listing fails.
    yield* typings.failed(thread, "linear", "upstream_timeout");
    assert.include(yield* read(path.join(dir, "index.d.ts")), "// linear: mcp-linear.d.ts\n");

    yield* typings.setServers(thread, ["google-drive", "sentry"]);
    assert.isFalse(yield* exists(linearFile));
    assert.deepEqual(yield* typings.takeChanges(thread), ["linear (removed)", "sentry (loading)"]);

    // A listing that lands after its server left the thread writes nothing.
    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: false });
    assert.isFalse(yield* exists(linearFile));

    yield* typings.forgetThread(thread);
    assert.isFalse(yield* exists(dir));
    assert.deepEqual(yield* typings.hostCheckDts(thread), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the host-check copy keeps exact inputs and returns Promise<any>", () =>
  Effect.gen(function* () {
    const typings = yield* UpstreamMcpTypings.UpstreamMcpTypings;
    yield* typings.setServers(thread, ["linear", "github"]);
    yield* typings.listed(thread, "linear", { tools: [listIssues], resources: true });

    const files = yield* typings.hostCheckDts(thread);
    assert.deepEqual(
      files.map((file) => file.path),
      ["code-mode-mcp-docs/index.d.ts", "code-mode-mcp-docs/mcp-linear.d.ts"],
    );
    const linear = files[1]!.text;
    assert.include(linear, "readonly team: string;");
    assert.include(
      linear,
      '"list-issues"(args: {\n      readonly team: string;\n    }): Promise<any>;',
    );
    assert.include(linear, "list(): Promise<any>;");
    assert.notInclude(linear, "count");
    yield* typings.forgetThread(thread);
  }).pipe(Effect.provide(layerTest)),
);

it("quotes server names that are not identifiers in the access hint", () => {
  const text = UpstreamMcpTypings.serverTypings(
    "google-drive",
    {
      tools: [tool({ name: "search", inputSchema: { type: "object", properties: {} } })],
      resources: false,
    },
    "open",
  );
  assert.include(text, 'call them as mcp["google-drive"].<tool>(args).');
  assert.include(text, '  readonly "google-drive": {');
  assert.include(text, "    search(args?: { readonly [key: string]: never }): Promise<unknown>;");
  assert.equal(UpstreamMcpTypings.serverFileName("a.b"), "mcp-a%2eb.d.ts");
});
