import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** `/v1/agent-device` session bindings: `"{principal}:{session}"` → lease id, memory only. */
export class UnifiedSessions extends Context.Service<
  UnifiedSessions,
  {
    readonly bind: (principal: string, session: string, leaseId: string) => Effect.Effect<void>;
    readonly get: (principal: string, session: string) => Effect.Effect<string | undefined>;
    readonly dropLease: (leaseId: string) => Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/hub/UnifiedSessions") {
  static readonly layer = Layer.sync(UnifiedSessions, () => {
    const sessions = new Map<string, string>();
    const key = (principal: string, session: string) => `${principal}:${session}`;
    return UnifiedSessions.of({
      bind: Effect.fn("UnifiedSessions.bind")(
        (principal: string, session: string, leaseId: string) =>
          Effect.sync(() => {
            sessions.set(key(principal, session), leaseId);
          }),
      ),
      get: Effect.fn("UnifiedSessions.get")((principal: string, session: string) =>
        Effect.sync(() => sessions.get(key(principal, session))),
      ),
      dropLease: Effect.fn("UnifiedSessions.dropLease")((leaseId: string) =>
        Effect.sync(() => {
          for (const [at, bound] of sessions) if (bound === leaseId) sessions.delete(at);
        }),
      ),
    });
  });
}
