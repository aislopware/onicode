import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ExecId, OniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as CodeModeBreakers from "../CodeModeBreakers.ts";
import { cellReaders, type ExecContext, makeCells } from "../CodeModeContext.ts";
import * as CodeModeInterpreter from "../CodeModeInterpreter.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import type { OpSpec } from "../CodeModeRegistry.ts";
import * as CodeModeSpills from "../CodeModeSpills.ts";
import { CodeModeStateStore } from "../CodeModeStateStore.ts";
import {
  permissiveHubPolicyLayer,
  testExecContext,
  testRegistryLayer,
} from "../codeModeTestkit.ts";
import * as CodeModeVmRunner from "../CodeModeVmRunner.ts";
import * as StateOpRuns from "./stateOpRuns.ts";
import { STATE_OPS } from "./stateOps.ts";

const isOniError = Schema.is(OniError);
const encoder = new TextEncoder();
/** A Map that holds itself, in the codec's text. */
const SELF_MAP = '{"$t":"m","v":[["k",1],["self",{"$t":"ref","i":0}]]}';

type StoreCall = readonly [string, ...ReadonlyArray<unknown>];

/** The store as the runs see it; `recorded` answers `callResult` by seq, from `ops` or a var read. */
const fakeStore = (
  calls: Array<StoreCall>,
  recorded: Map<number, Uint8Array>,
  ops: ReadonlyMap<number, string> = new Map(),
) =>
  Layer.mock(CodeModeStateStore)({
    list: () =>
      Effect.succeed([
        { name: "cfg", type: "Map", size: 40, exec: "exec-1" as ExecId, pinned: false },
      ]),
    history: (threadId, name, limit) =>
      Effect.sync(() => {
        calls.push(["history", threadId, name, limit]);
        return [];
      }),
    get: (threadId, name, at) =>
      Effect.sync(() => {
        calls.push(["get", threadId, name, at]);
        return { type: "Map", bytes: encoder.encode(SELF_MAP) };
      }),
    remove: (input) => Effect.sync(() => void calls.push(["remove", input])),
    pin: (threadId, name) => Effect.sync(() => void calls.push(["pin", threadId, name])),
    calls: (threadId, execId, page) =>
      Effect.sync(() => {
        calls.push(["calls", threadId, execId, page]);
        return { rows: [] };
      }),
    callResult: (_threadId, _execId, seq) =>
      Effect.succeed({ op: ops.get(seq) ?? "oni.vars.get", bytes: recorded.get(seq)! }),
  });

const layerWith = (store: ReturnType<typeof fakeStore>) => {
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-state-ops" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const registry = Layer.unwrap(
    Effect.gen(function* () {
      const runs = yield* StateOpRuns.makeRuns;
      const ops: ReadonlyArray<OpSpec> = STATE_OPS.map((meta) => ({
        ...meta,
        run: runs[meta.op as keyof typeof runs],
      }));
      return testRegistryLayer(ops);
    }),
  );
  const interpreter = CodeModeInterpreter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        registry,
        permissiveHubPolicyLayer,
        CodeModeLanes.layer,
        CodeModeBreakers.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer)),
  );
  return Layer.mergeAll(
    interpreter,
    CodeModeVmRunner.layerInProcessWith(STATE_OPS.map((op) => op.op)),
  ).pipe(Layer.provide(store), Layer.provideMerge(base));
};

/** Runs `code` through the real gate; returns its value and what the interpreter recorded. */
const runScript = Effect.fnUntraced(function* (code: string) {
  const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
  const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
  const cells = makeCells({ background: false, capabilities: new Set(["code-mode"]) });
  const ctx: ExecContext = testExecContext(code, cellReaders(cells));
  const exit = yield* runner
    .run({
      execId: ctx.execId,
      source: ctx.manifest.source,
      limits: { ...CodeModeVmRunner.CODE_MODE_VM_LIMITS, endAt: Number.MAX_SAFE_INTEGER },
      gate: (message) => interpreter.gate(ctx, message),
    })
    .pipe(Effect.scoped, Effect.exit);
  return { exit, ctx, calls: interpreter.calls(ctx), tainted: cells.tainted.value };
});

const valueOf = <A>(exit: Exit.Exit<{ readonly value: A }, unknown>) =>
  Exit.isSuccess(exit) ? exit.value.value : assert.fail(`script failed: ${String(exit.cause)}`);

describe("oni.vars and oni.exec call history", () => {
  it.effect("a saved value comes back whole, and its recorded result reads back the same", () => {
    const calls: Array<StoreCall> = [];
    const recorded = new Map<number, Uint8Array>();
    return Effect.gen(function* () {
      const first = yield* runScript(
        [
          "const v = await oni.vars.get('cfg', { exec: 'exec-1', seq: 2 });",
          "const listed = await oni.vars.list();",
          "return [v instanceof Map, v.get('k'), v.get('self') === v, listed[0].name];",
        ].join("\n"),
      );
      assert.deepEqual(valueOf(first.exit), [true, 1, true, "cfg"]);
      assert.deepEqual(calls[0], ["get", first.ctx.threadId, "cfg", { execId: "exec-1", seq: 2 }]);
      assert.deepEqual(
        first.calls.map((call) => [call.op, call.status, call.result?.[0]]),
        [
          ["oni.vars.get", "ok", 2],
          ["oni.vars.list", "ok", 0],
        ],
      );
      first.calls.forEach((call, index) => recorded.set(index, call.result!));
      recorded.set(2, new Uint8Array([1, 7, 8]));

      const second = yield* runScript(
        [
          "const map = await oni.exec.callResult('exec-x', 0);",
          "const rows = await oni.exec.callResult('exec-x', 1);",
          "const bytes = await oni.exec.callResult('exec-x', 2);",
          "return [map instanceof Map && map.get('self') === map, rows[0].pinned, bytes instanceof Uint8Array && [...bytes]];",
        ].join("\n"),
      );
      assert.deepEqual(valueOf(second.exit), [true, false, [7, 8]]);
    }).pipe(Effect.provide(layerWith(fakeStore(calls, recorded))));
  });

  it.effect(
    "a recorded result of a source, a fetch or another exec's result taints its reader",
    () => {
      const json = new Uint8Array([0, ...encoder.encode('"x"')]);
      const ops = new Map([
        [0, "oni.vars.get"],
        [1, "oni.issues.read"],
        [2, "oni.fetch.get"],
        [3, "oni.exec.wait"],
        [4, "mcp.gone.tool"],
      ]);
      const recorded = new Map([...ops.keys()].map((seq) => [seq, json]));
      return Effect.gen(function* () {
        const tainted = [];
        for (const seq of ops.keys()) {
          const read = yield* runScript(`return await oni.exec.callResult('exec-x', ${seq});`);
          assert.strictEqual(valueOf(read.exit), "x");
          tainted.push(read.tainted);
        }
        assert.deepEqual(tainted, [false, true, true, true, true]);
      }).pipe(Effect.provide(layerWith(fakeStore([], recorded, ops))));
    },
  );

  it.effect("delete names the calling exec and run; history and calls default their limits", () => {
    const calls: Array<StoreCall> = [];
    return Effect.gen(function* () {
      const { exit, ctx } = yield* runScript(
        [
          "await oni.vars.delete('cfg');",
          "await oni.vars.pin('rows');",
          "await oni.vars.history('cfg');",
          "await oni.exec.calls('exec-1', { cursor: 3 });",
          "return true;",
        ].join("\n"),
      );
      assert.isTrue(valueOf(exit));
      assert.deepEqual(calls, [
        ["remove", { threadId: ctx.threadId, execId: ctx.execId, runId: ctx.runId, name: "cfg" }],
        ["pin", ctx.threadId, "rows"],
        ["history", ctx.threadId, "cfg", 100],
        ["calls", ctx.threadId, "exec-1", { cursor: 3, limit: 500 }],
      ]);
    }).pipe(Effect.provide(layerWith(fakeStore(calls, new Map()))));
  });

  it.effect("refuses a limit outside its range before reaching the store", () => {
    const calls: Array<StoreCall> = [];
    return Effect.gen(function* () {
      const { exit } = yield* runScript("return await oni.vars.history('cfg', { limit: 0 });");
      const failure = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
      const error = failure?._tag === "Fail" ? failure.error : undefined;
      assert.isTrue(isOniError(error));
      assert.strictEqual(isOniError(error) ? error.code : undefined, "invalid_arguments");
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(layerWith(fakeStore(calls, new Map()))));
  });
});
