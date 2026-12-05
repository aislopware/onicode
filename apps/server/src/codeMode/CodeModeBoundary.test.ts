import { assert, describe, it } from "@effect/vitest";
import { type CodeModeManifestEntry, ExecId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CodeModeBoundary from "./CodeModeBoundary.ts";
import { runCodeInputDigest } from "./codeModeHash.ts";
import { noPushHooksLayer, testThreadId } from "./codeModeTestkit.ts";

const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
} as const;

const baseInput = (code: string): CodeModeBoundary.BoundaryInput => ({
  threadId: testThreadId,
  provider: "claude",
  input: { code },
  policy,
  liveMode: "default",
  rules: "none",
  writesEnabled: false,
  fullAccess: true,
});

const boundaryLayer = CodeModeBoundary.layer.pipe(Layer.provide(noPushHooksLayer));

const decide = (input: CodeModeBoundary.BoundaryInput) =>
  CodeModeBoundary.CodeModeBoundary.use((boundary) => boundary.decide(input)).pipe(
    Effect.provide(boundaryLayer),
  );

const card = (decision: CodeModeBoundary.BoundaryDecision) =>
  CodeModeBoundary.CodeModeBoundary.use((boundary) => Effect.succeed(boundary.card(decision))).pipe(
    Effect.provide(boundaryLayer),
  );

describe("CodeModeBoundary", () => {
  it.effect("an allowed read: one row, the expansion digest, a card with summary then script", () =>
    Effect.gen(function* () {
      const code = "const a = await oni.threads.read({ threadId: 't' });\nreturn a;";
      const decision = yield* decide(baseInput(code));
      assert.strictEqual(decision._tag, "Allow");
      assert.deepEqual(
        decision.entries.map((entry) => [entry.op, entry.access, entry.disposition]),
        [["oni.threads.read", "read", "allow"]],
      );
      assert.strictEqual(
        decision.manifestDigest,
        CodeModeBoundary.expansionDigest([{ op: "oni.threads.read" }]),
      );
      assert.notStrictEqual(decision.manifestDigest, decision.manifest?.digest);
      const shown = yield* card(decision);
      assert.strictEqual(
        shown.prompt,
        `Run a script that may call 1 Onicode tool:\n- oni.threads.read (read)\n\n${code}`,
      );
      assert.strictEqual(shown.codeMode?.script, code);
      assert.deepEqual(shown.codeMode?.manifest, decision.entries);
      assert.isUndefined(shown.pushHooks);
    }),
  );

  it.effect(
    "a namespace wildcard expands to every op under it; a write with writes off denies",
    () =>
      Effect.gen(function* () {
        const decision = yield* decide(
          baseInput(
            "const k = await oni.fs.read({ path: 'a' }); await oni.threads.organize[k](); return 1;",
          ),
        );
        assert.strictEqual(decision._tag, "Deny");
        const ops = decision.entries.map((entry) => entry.op);
        assert.include(ops, "oni.threads.organize.pin");
        assert.include(ops, "oni.threads.organize.markUnread");
        assert.isTrue(
          ops.every((op) => op === "oni.fs.read" || op.startsWith("oni.threads.organize.")),
        );
        assert.isTrue(
          decision.entries.every(
            (entry) => entry.disposition === (entry.access === "write" ? "deny" : "allow"),
          ),
        );
      }),
  );

  it.effect("an escaped op reference expands to the op itself", () =>
    Effect.gen(function* () {
      const decision = yield* decide(
        baseInput("const f = oni.threads.list; const g = [f]; return await g[0]({});"),
      );
      assert.include(
        decision.entries.map((entry) => entry.op),
        "oni.threads.list",
      );
    }),
  );

  it.effect(
    "the expansion digest is the op set: same ops, same digest; another op changes it",
    () =>
      Effect.gen(function* () {
        const once = yield* decide(baseInput("return await oni.threads.read({ threadId: 't' });"));
        const twice = yield* decide(
          baseInput(
            "await oni.threads.read({ threadId: 'a' });\nreturn await oni.threads.read({ threadId: 'b' });",
          ),
        );
        const more = yield* decide(
          baseInput(
            "await oni.threads.list({});\nreturn await oni.threads.read({ threadId: 'b' });",
          ),
        );
        assert.strictEqual(once.manifestDigest, twice.manifestDigest);
        assert.notStrictEqual(once.inputDigest, twice.inputDigest);
        assert.notStrictEqual(once.manifestDigest, more.manifestDigest);
      }),
  );

  it.effect(
    "a Claude ask rule on run_code asks; directOnly ops deny; ops off the catalogue drop",
    () =>
      Effect.gen(function* () {
        const asked = yield* decide({
          ...baseInput("return await oni.threads.read({ threadId: 't' });"),
          rules: [{ behavior: "ask", rule: "mcp__onicode__run_code" }],
        });
        assert.strictEqual(asked._tag, "Ask");
        const unreadable = yield* decide({
          ...baseInput("return await oni.threads.read({ threadId: 't' });"),
          rules: "unreadable",
        });
        assert.strictEqual(unreadable._tag, "Ask");
        const directOnly = yield* decide({
          ...baseInput("return await oni.secrets.request({});"),
          writesEnabled: true,
        });
        assert.strictEqual(directOnly._tag, "Deny");
        const unknown = yield* decide(baseInput("return await oni.nowhere.here({});"));
        assert.strictEqual(unknown._tag, "Allow");
        assert.deepEqual(unknown.entries, []);
        assert.strictEqual(
          (yield* card(unknown)).prompt.split("\n")[0],
          "Run a script that calls no Onicode tools.",
        );
      }),
  );

  it.effect("agy decides code calls against its execute disposition", () =>
    Effect.gen(function* () {
      const agy = (code: string, runtimeMode: "approval-required" | "auto") =>
        decide({
          ...baseInput(code),
          provider: "antigravity",
          policy: { ...policy, runtimeMode },
          liveMode: runtimeMode,
          writesEnabled: true,
        });
      const read = "return await oni.threads.read({ threadId: 't' });";
      const write = "return await oni.threads.rename({ threadId: 't', title: 'x' });";
      assert.strictEqual((yield* agy(read, "approval-required"))._tag, "Ask");
      assert.strictEqual((yield* agy(write, "auto"))._tag, "Allow");
    }),
  );

  it.effect("a script that cannot be approved is a Reject with no rows", () =>
    Effect.gen(function* () {
      const decision = yield* decide(baseInput("eval('x');"));
      assert.strictEqual(decision._tag, "Reject");
      assert.strictEqual(decision.error?.reason, "manifest_rejected");
      assert.deepEqual(decision.entries, []);
      assert.isUndefined(decision.manifest);
    }),
  );

  it.effect(
    "background joins the digest and the card; false hashes as absent; from and fresh join it",
    () =>
      Effect.gen(function* () {
        const code = "return await oni.threads.read({ threadId: 't' });";
        const plain = yield* decide(baseInput(code));
        const off = yield* decide({ ...baseInput(code), input: { code, background: false } });
        const on = yield* decide({ ...baseInput(code), input: { code, background: true } });
        assert.strictEqual(off.inputDigest, plain.inputDigest);
        assert.notStrictEqual(on.inputDigest, plain.inputDigest);
        assert.strictEqual(on.codeSha256, plain.codeSha256);
        assert.isUndefined((yield* card(plain)).codeMode?.background);
        const shown = yield* card(on);
        assert.isTrue(shown.codeMode?.background);
        assert.include(shown.prompt, `\n${CodeModeBoundary.BACKGROUND_CARD_LINE}\n\n${code}`);
        const fresh = runCodeInputDigest({ code, fresh: true });
        const freshOff = runCodeInputDigest({ code, fresh: false });
        const from = runCodeInputDigest({ code, from: ExecId.make("exec-1") });
        assert.strictEqual(freshOff, plain.inputDigest);
        assert.notStrictEqual(fresh, plain.inputDigest);
        assert.notStrictEqual(from, plain.inputDigest);
        const hydrated = [{ name: "a", kind: "value", sha: "s1" }];
        const packages = [{ name: "yaml", version: "2.8.0", integrity: "sha512-x" }];
        assert.strictEqual(
          runCodeInputDigest({ code }, { hydrated: [], packages: [] }),
          plain.inputDigest,
        );
        assert.notStrictEqual(runCodeInputDigest({ code }, { hydrated }), plain.inputDigest);
        assert.notStrictEqual(
          runCodeInputDigest({ code }, { hydrated }),
          runCodeInputDigest({ code }, { hydrated: [{ ...hydrated[0]!, sha: "s2" }] }),
        );
        assert.notStrictEqual(runCodeInputDigest({ code }, { packages }), plain.inputDigest);
      }),
  );

  it.effect("the card shows at most 200 rows and says how many more", () =>
    Effect.gen(function* () {
      const entries: ReadonlyArray<CodeModeManifestEntry> = Array.from(
        { length: 205 },
        (_, index) => ({
          op: `oni.test.op${String(index).padStart(3, "0")}`,
          tool: "t",
          access: "write",
          disposition: "ask",
        }),
      );
      const shown = yield* card({
        _tag: "Ask",
        script: "return 1;",
        entries,
        inputDigest: "",
        codeSha256: "",
        manifestDigest: "",
      });
      assert.lengthOf(shown.codeMode?.manifest ?? [], CodeModeBoundary.CODE_MODE_CARD_MAX_ENTRIES);
      assert.isTrue(shown.codeMode?.manifestTruncated);
      assert.include(shown.prompt, "- oni.test.op000 (write, ask)");
      assert.include(shown.prompt, "- and 5 more\n\nreturn 1;");
    }),
  );
});
