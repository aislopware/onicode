import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ExecId, OniError } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import { build, type SavedDeclaration, type StateBuild } from "./CodeModeStateTransform.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";

const isOniError = Schema.is(OniError);
const execId = "exec-run" as ExecId;
const opNames = CODE_MODE_OP_CATALOGUE.map((op) => op.op);

const runners = [
  ["in-process", CodeModeVmRunner.layerInProcessWith(opNames)],
  ["worker", CodeModeVmRunner.layerWorker],
] as const;

const built = (
  code: string,
  hydrated: Record<string, unknown> = {},
  declarations: ReadonlyArray<SavedDeclaration> = [],
): StateBuild => {
  const out = build({ code, hydratedNames: Object.keys(hydrated), declarations });
  if (isOniError(out)) assert.fail(`${out.reason}: ${out.message}`);
  return out;
};

/** A hydrated value in the codec's text, as the store would hand it over. */
const codecText = (value: unknown): string => JSON.stringify(value);

interface RunOptions {
  readonly hydrated?: Record<string, unknown>;
  readonly modules?: ReadonlyArray<{ readonly name: string; readonly source: string }>;
  readonly gate?: CodeModeVmRunner.VmRunInput["gate"];
  readonly cpuMs?: number;
}

const runBuilt = Effect.fnUntraced(function* (out: StateBuild, options: RunOptions = {}) {
  const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
  const captures: Array<CodeModeVmRunner.VmCapture> = [];
  const exit = yield* runner
    .run({
      execId,
      source: out.vm,
      lineMap: out.vmLineMap,
      limits: {
        ...CodeModeVmRunner.CODE_MODE_VM_LIMITS,
        ...(options.cpuMs === undefined ? {} : { cpuMs: options.cpuMs }),
        endAt: Number.MAX_SAFE_INTEGER,
      },
      gate: options.gate ?? (() => Effect.succeed({ _tag: "Json", value: null })),
      modules: [
        ...(options.modules ?? []),
        ...(out.threadModule === undefined
          ? []
          : [{ name: "oni:thread", source: out.threadModule }]),
      ],
      hydrated: Object.entries(options.hydrated ?? {}).map(([name, value]) => ({
        name,
        text: codecText(value),
      })),
      onCapture: (capture) => Effect.sync(() => void captures.push(capture)),
    })
    .pipe(Effect.scoped, Effect.exit);
  return { exit, captures };
});

const decoder = new TextDecoder();
/** name → decoded text of each final, and the overwritten entries in order. */
const summary = (capture: CodeModeVmRunner.VmCapture | undefined) => ({
  finals: Object.fromEntries(
    (capture?.values ?? [])
      .filter((value) => value.kind === "final")
      .map((value) => [value.name, JSON.parse(decoder.decode(value.bytes))] as const),
  ),
  history: (capture?.values ?? [])
    .filter((value) => value.kind === "overwritten")
    .map((value) => [value.name, JSON.parse(decoder.decode(value.bytes)), value.line, value.col]),
  notPersisted: capture?.notPersisted ?? {},
});

const failureOf = <A>(exit: Exit.Exit<A, OniError>) => {
  if (Exit.isSuccess(exit)) return assert.fail("expected a failure");
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (failure === undefined || failure._tag !== "Fail")
    return assert.fail("expected a typed failure");
  return failure.error;
};

describe.each(runners)("CodeModeVmRunner state mode (%s)", (name, layer) => {
  const test = name === "worker" ? it.live : it.effect;
  const provide = Effect.provide(layer.pipe(Layer.provide(NodeServices.layer)));

  test("runs the module with packages, hydrated values and saved declarations", () =>
    Effect.gen(function* () {
      const out = built(
        [
          'import { parse } from "yaml";',
          "const rows: number[] = parse(text).map(parseRow);",
          "total = total + rows.length;",
          "new Box(rows.length).v * 10 + total;",
        ].join("\n"),
        { text: "", total: 0 },
        [
          {
            name: "parseRow",
            execId: "exec-1" as ExecId,
            source: "function parseRow(raw: string): number { return Number(raw); }",
          },
          {
            name: "Box",
            execId: "exec-1" as ExecId,
            source: "class Box { constructor(public v: number) {} }",
          },
        ],
      );
      const { exit, captures } = yield* runBuilt(out, {
        hydrated: { text: "1,2,3", total: 4 },
        modules: [{ name: "yaml", source: "export const parse = (text) => text.split(',');" }],
      });
      assert.deepEqual(Exit.isSuccess(exit) ? exit.value.value : exit, 37);
      assert.lengthOf(captures, 1);
      assert.deepEqual(summary(captures[0]), {
        finals: { rows: [1, 2, 3], text: "1,2,3", total: 7 },
        history: [["total", 4, 3, 1]],
        notPersisted: {},
      });
    }).pipe(provide));

  test("a redeclared saved name and two aliases of one object are saved as the script left them", () =>
    Effect.gen(function* () {
      const out = built(
        "let err;\nconst a = { n: 1 };\nconst b = a;\nb.n = 2;\n[typeof err, a === b]",
        { err: "old" },
      );
      const { exit, captures } = yield* runBuilt(out, { hydrated: { err: "old" } });
      assert.deepEqual(Exit.isSuccess(exit) ? exit.value.value : exit, ["undefined", true]);
      const values = captures[0]?.values ?? [];
      assert.deepEqual(
        values.map((value) => [value.name, value.kind, value.type]),
        [
          ["err", "final", "undefined"],
          ["a", "final", "object"],
          ["b", "final", "object"],
        ],
      );
      assert.deepEqual(
        values.slice(1).map((value) => JSON.parse(decoder.decode(value.bytes))),
        [{ n: 2 }, { n: 2 }],
      );
    }).pipe(provide));

  test("captures before a throw and maps its position to the user's line", () =>
    Effect.gen(function* () {
      const out = built("let done = 1;\ndone = 2;\nthrow new Error('boom');");
      const { exit, captures } = yield* runBuilt(out);
      const error = failureOf(exit);
      assert.strictEqual(error.reason, "script_threw");
      assert.strictEqual((error.data as { line?: number }).line, 3);
      assert.deepEqual(summary(captures[0]).finals, { done: 2 });
      assert.deepEqual(summary(captures[0]).history, [["done", 1, 2, 1]]);
    }).pipe(provide));

  test("a loop keeps only the first and last value its assignments replaced", () =>
    Effect.gen(function* () {
      const out = built(
        "let t = 0;\nfor (let i = 1; i <= 1000; i++) t += i;\nlet u = 1;\nu = 2;\nt",
      );
      const { captures } = yield* runBuilt(out);
      assert.deepEqual(summary(captures[0]), {
        finals: { t: 500_500, u: 2 },
        history: [
          ["t", 0, 2, 33],
          ["t", 499_500, 2, 33],
          ["u", 1, 4, 1],
        ],
        notPersisted: {},
      });
    }).pipe(provide));

  test("captures after a CPU interrupt", () =>
    Effect.gen(function* () {
      const out = built("let spins = 7;\nfor (;;) {}");
      const { exit, captures } = yield* runBuilt(out, { cpuMs: 20 });
      assert.strictEqual(failureOf(exit).reason, "cpu_limit");
      assert.deepEqual(summary(captures[0]).finals, { spins: 7 });
    }).pipe(provide));

  test("captures on Stop from inside the release", () =>
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>();
      const out = built("const seen = [1, 2];\nawait oni.threads.read({ threadId: 't' });\nseen");
      const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
      const captures: Array<CodeModeVmRunner.VmCapture> = [];
      const fiber = yield* runner
        .run({
          execId,
          source: out.vm,
          lineMap: out.vmLineMap,
          limits: { ...CodeModeVmRunner.CODE_MODE_VM_LIMITS, endAt: Number.MAX_SAFE_INTEGER },
          gate: () => Deferred.succeed(called, undefined).pipe(Effect.andThen(Effect.never)),
          modules: [],
          hydrated: [],
          onCapture: (capture) => Effect.sync(() => void captures.push(capture)),
        })
        .pipe(Effect.scoped, Effect.forkChild);
      yield* Deferred.await(called);
      yield* Fiber.interrupt(fiber);
      assert.lengthOf(captures, 1);
      assert.deepEqual(summary(captures[0]).finals, { seen: [1, 2] });
    }).pipe(provide));

  test("rebuilds a codec reply in the VM", () =>
    Effect.gen(function* () {
      const out = built(
        "const v = await oni.threads.read({ threadId: 't' });\n[v instanceof Map, v.get('k'), v.get('self') === v]",
      );
      const { exit } = yield* runBuilt(out, {
        gate: () =>
          Effect.succeed({
            _tag: "Codec",
            value: JSON.stringify({
              $t: "m",
              v: [
                ["k", 1],
                ["self", { $t: "ref", i: 0 }],
              ],
            }),
          }),
      });
      assert.deepEqual(Exit.isSuccess(exit) ? exit.value.value : exit, [true, 1, true]);
    }).pipe(provide));

  test("reports a missing module as a compile error", () =>
    Effect.gen(function* () {
      const out = built('import { x } from "left-pad";\nx');
      const { exit, captures } = yield* runBuilt(out);
      const error = failureOf(exit);
      assert.strictEqual(error.reason, "compile_error");
      assert.include(error.message, "left-pad");
      assert.lengthOf(captures, 0);
    }).pipe(provide));
});

it.effect("each saved value counts a file's worth toward the capture budget", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 20_000 }, (_, index) => `v${index}`);
    const out = built(`${names.map((name, index) => `const ${name} = ${index};`).join("\n")}\n0`);
    const { captures } = yield* runBuilt(out);
    const { finals, notPersisted } = summary(captures[0]);
    // 64 MiB of capture at 4 KiB a value, less the values' own text.
    assert.isAbove(Object.keys(finals).length, 16_000);
    assert.isBelow(Object.keys(finals).length, 16_384);
    assert.strictEqual(Object.keys(finals).length + Object.keys(notPersisted).length, 20_000);
    assert.strictEqual(notPersisted.v19999, "too_large");
  }).pipe(Effect.provide(runners[0][1].pipe(Layer.provide(NodeServices.layer)))),
);
