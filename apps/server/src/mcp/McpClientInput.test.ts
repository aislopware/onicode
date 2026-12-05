import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { McpSchema } from "effect/ai";

import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const providerInstanceId = ProviderInstanceId.make("antigravity");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-client-input-test"),
  capabilities: new Set(["pull-requests"]),
  issuedAt: 1,
  requestNamespace: "provider-session-client-input-test",
  thread: {
    threadId: ThreadId.make("thread-client-input-test"),
    providerSessionId: "provider-session-client-input-test",
    providerInstanceId,
  },
  client: undefined,
};
const elicitingClient = McpSchema.McpRequestContext.of({
  clientId: 1,
  protocolVersion: "2026-07-28",
  clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
});
/** A client with a session that answers every form with `action`, as agy answers "cancel". */
const sessionClient = (action: "accept" | "decline" | "cancel") =>
  McpSchema.McpServerClient.of({
    clientId: 1,
    clientCapabilities: { elicitation: {} },
    clientInfo: { name: "antigravity", version: "1.5.25" },
    protocolVersion: "2025-06-18",
    initializePayload: {
      protocolVersion: "2025-06-18",
      capabilities: { elicitation: {} },
      clientInfo: { name: "antigravity", version: "1.5.25" },
    },
    getClient: Effect.succeed({
      listRoots: () => Effect.die("unused"),
      createMessage: () => Effect.die("unused"),
      elicit: () => Effect.succeed(action === "accept" ? { action, content: {} } : { action }),
    }),
  });
const ask = McpClientInput.askApproval({
  key: "push-hooks",
  state: "digest-1 1",
  message: "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
});

describe("McpClientInput.askApproval", () => {
  it.effect.each([
    ["unconfirmed", "does not show Onicode's requests (agy, #965)", false],
    ["declined", "shows Onicode's requests itself", true],
  ] as const)("a session client's cancel is %s from an adapter that %s", ([expected, , shown]) =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      if (shown) yield* sessions.showsApprovalRequests(providerInstanceId);
      const answer = yield* ask.pipe(
        Effect.provideService(McpSchema.McpServerClient, sessionClient("cancel")),
        Effect.provideService(McpClientInput.McpClientInput, {
          request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
          sessions,
        }),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpRequestContext, elicitingClient),
      );
      expect(answer).toBe(expected);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("a session client's decline stays declined where nobody shows the request", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const answer = yield* ask.pipe(
        Effect.provideService(McpSchema.McpServerClient, sessionClient("decline")),
        Effect.provideService(McpClientInput.McpClientInput, {
          request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
          sessions,
        }),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpRequestContext, elicitingClient),
      );
      expect(answer).toBe("declined");
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("a client that takes forms but whose call cannot carry one is unconfirmed", () =>
    Effect.gen(function* () {
      const answer = yield* ask.pipe(
        Effect.provideService(McpSchema.McpRequestContext, elicitingClient),
      );
      expect(answer).toBe("unconfirmed");
    }),
  );

  it.effect("only a client that declared no form elicitation is unavailable", () =>
    Effect.gen(function* () {
      const answer = yield* ask.pipe(
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            ...elicitingClient,
            clientCapabilities: new McpSchema.ClientCapabilities({}),
          }),
        ),
      );
      expect(answer).toBe("unavailable");
    }),
  );
});
