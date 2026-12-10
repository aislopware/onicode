import { NodeHttpServer } from "@effect/platform-node";
import { EnvironmentId, type PushDeviceId, ThreadId } from "@onicode/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Toolkit } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PushActivityRelay from "./PushActivityRelay.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const NoTools = Toolkit.make();
const serve = (capabilities: { readonly linkPushActivity?: boolean }) =>
  servePeer(
    descriptorOf("environment-box", "Box", capabilities),
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
  );

const request = {
  label: "Laptop",
  deviceIds: ["device-phone-1" as PushDeviceId],
  threads: [
    {
      environmentId: EnvironmentId.make("environment-laptop"),
      threadId: ThreadId.make("thread-1"),
      projectTitle: "site",
      threadTitle: "Ship it",
      phase: "running" as const,
      headline: "Working",
      modelTitle: "Claude",
      updatedAt: "2026-12-01T00:00:00.000Z",
      deepLink: "/threads/environment-laptop/thread-1",
    },
  ],
};

const makeLaptop = Effect.gen(function* () {
  const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
  const relay = yield* PushActivityRelay.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    relay: Context.get(relay, PushActivityRelay.PushActivityRelay),
  };
});

it.effect("shows agents on a linked environment's card only through the link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const box = yield* serve({ linkPushActivity: true });
      const a = yield* makeLaptop;
      yield* linkTo(a.links, box);

      const covered = yield* a.relay.report(EnvironmentId.make("environment-box"), request);
      expect(covered).toEqual(request.deviceIds);
      expect(yield* Ref.get(box.relayed)).toEqual([request]);

      // Revoking the link's session stops what the linked environment sends it.
      const [session] = yield* box.linkedSessions;
      expect(session).toBeDefined();
      yield* box.auth.revokeSession(session!.sessionId);
      const refused = yield* a.relay
        .report(EnvironmentId.make("environment-box"), request)
        .pipe(Effect.flip);
      expect(refused.reason).toBe("EnvironmentHttpUnauthorizedError");
      expect(yield* Ref.get(box.relayed)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("asks nothing of a linked environment from before cards took other environments", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const box = yield* serve({});
      const a = yield* makeLaptop;
      yield* linkTo(a.links, box);
      const refused = yield* a.relay
        .report(EnvironmentId.make("environment-box"), request)
        .pipe(Effect.flip);
      expect(refused.reason).toBe("version");
      expect(yield* Ref.get(box.requested)).not.toContain("/api/peer-link/push-activity");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
