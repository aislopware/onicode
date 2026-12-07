import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as CodeModeGrants from "./CodeModeGrants.ts";

const threadId = ThreadId.make("thread-grants");

const run = <A, E>(effect: Effect.Effect<A, E, CodeModeGrants.CodeModeGrants>) =>
  effect.pipe(Effect.provide(CodeModeGrants.layer));

describe("CodeModeGrants push hooks", () => {
  it.effect("each approved push takes one grant for exactly its cwd and digest", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        const push = { threadId, cwd: "/repo", digest: "hooks-a" };
        yield* grants.putPushHooks(push);
        yield* grants.putPushHooks(push);
        assert.isFalse(yield* grants.consumePushHooks({ ...push, digest: "hooks-b" }));
        assert.isFalse(yield* grants.consumePushHooks({ ...push, cwd: "/other" }));
        assert.isTrue(yield* grants.consumePushHooks(push));
        assert.isTrue(yield* grants.consumePushHooks(push));
        assert.isFalse(yield* grants.consumePushHooks(push));
      }),
    ),
  );

  it.effect("endTurn drops the thread's unused grants and leaves other threads'", () =>
    run(
      Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        const other = ThreadId.make("thread-other");
        yield* grants.putPushHooks({ threadId, cwd: "/repo", digest: "hooks-a" });
        yield* grants.putPushHooks({ threadId: other, cwd: "/repo", digest: "hooks-a" });
        yield* grants.endTurn(threadId);
        assert.isFalse(
          yield* grants.consumePushHooks({ threadId, cwd: "/repo", digest: "hooks-a" }),
        );
        assert.isTrue(
          yield* grants.consumePushHooks({ threadId: other, cwd: "/repo", digest: "hooks-a" }),
        );
      }),
    ),
  );
});
