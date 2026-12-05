import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as CodeModeGrants from "./CodeModeGrants.ts";

const threadId = ThreadId.make("thread-grants");
const grant = (
  overrides: Partial<CodeModeGrants.RunCodeGrantInput> = {},
): CodeModeGrants.RunCodeGrantInput => ({
  threadId,
  inputDigest: "input-a",
  codeSha256: "code-a",
  stage: "approved",
  source: "parity",
  approvedPushDigests: {},
  manifestDigest: "manifest-a",
  dispositions: [{ op: "oni.threads.read", disposition: "allow" }],
  ...overrides,
});

const run = <A, E>(effect: Effect.Effect<A, E, CodeModeGrants.CodeModeGrants>) =>
  effect.pipe(Effect.provide(CodeModeGrants.layer));

describe("CodeModeGrants run_code", () => {
  it.effect("binds Claude grants by toolUseId and agy grants by code, oldest first", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        yield* grants.put(grant({ toolUseId: "tool-1", inputDigest: "input-1" }));
        const first = yield* grants.put(grant({ source: "parity" }));
        const second = yield* grants.put(grant({ source: "user_card" }));

        const claude = yield* grants.peek({
          threadId,
          toolUseId: "tool-1",
          codeSha256: "code-a",
          inputDigest: "input-1",
        });
        assert.strictEqual(claude?.toolUseId, "tool-1");

        const key = { threadId, codeSha256: "code-a", inputDigest: "input-a" };
        assert.strictEqual((yield* grants.consume(key))?.grantId, first);
        assert.strictEqual((yield* grants.consume(key))?.grantId, second);
        // The Claude grant matches the code but hashed other input, and it is left in place.
        const mismatch = yield* Effect.flip(grants.consume(key));
        assert.strictEqual(mismatch.code, "conflict");
        assert.strictEqual(mismatch.reason, "state_changed");
      }),
    ),
  );

  it.effect("prefers the grant whose input digest also matches", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        yield* grants.put(grant({ inputDigest: "input-other" }));
        const exact = yield* grants.put(grant());
        const found = yield* grants.peek({
          threadId,
          codeSha256: "code-a",
          inputDigest: "input-a",
        });
        assert.strictEqual(found?.grantId, exact);
      }),
    ),
  );

  it.effect("peek leaves the grant, consume removes it", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        yield* grants.put(grant());
        const key = { threadId, codeSha256: "code-a", inputDigest: "input-a" };
        assert.isDefined(yield* grants.peek(key));
        assert.isDefined(yield* grants.peek(key));
        assert.isDefined(yield* grants.consume(key));
        assert.isUndefined(yield* grants.peek(key));
      }),
    ),
  );

  it.effect("upsert replaces the provisional grant with the same toolUseId", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        yield* grants.put(grant({ toolUseId: "tool-2", stage: "provisional", source: "auto" }));
        yield* grants.upsert(
          grant({ toolUseId: "tool-2", stage: "approved", source: "user_card" }),
        );
        const key = { threadId, toolUseId: "tool-2", codeSha256: "code-a", inputDigest: "input-a" };
        const found = yield* grants.consume(key);
        assert.strictEqual(found?.stage, "approved");
        assert.strictEqual(found?.source, "user_card");
        assert.isUndefined(yield* grants.peek(key));
      }),
    ),
  );

  it.effect("remove, setPushDigests and endTurn", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        yield* grants.put(grant({ toolUseId: "tool-3" }));
        yield* grants.remove({ threadId, toolUseId: "tool-3" });
        const byTool = {
          threadId,
          toolUseId: "tool-3",
          codeSha256: "code-a",
          inputDigest: "input-a",
        };
        assert.isUndefined(yield* grants.peek(byTool));

        const grantId = yield* grants.put(grant());
        yield* grants.setPushDigests(grantId, { "/repo": "digest-1" });
        const key = { threadId, codeSha256: "code-a", inputDigest: "input-a" };
        assert.deepStrictEqual((yield* grants.peek(key))?.approvedPushDigests, {
          "/repo": "digest-1",
        });

        yield* grants.putPushHooks({ threadId, cwd: "/repo", digest: "hooks" });
        yield* grants.endTurn(threadId);
        assert.isUndefined(yield* grants.peek(key));
        assert.isFalse(yield* grants.consumePushHooks({ threadId, cwd: "/repo", digest: "hooks" }));
      }),
    ),
  );

  it.effect("a noted claim is taken once, and endTurn drops claims", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        const claim = { threadId, codeSha256: "code-a" };
        yield* grants.noteClaim(claim);
        assert.isTrue(yield* grants.takeClaim(claim));
        assert.isFalse(yield* grants.takeClaim(claim));

        yield* grants.noteClaim(claim);
        yield* grants.endTurn(threadId);
        assert.isFalse(yield* grants.takeClaim(claim));
      }),
    ),
  );
});
