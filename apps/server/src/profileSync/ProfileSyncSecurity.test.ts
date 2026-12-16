import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  type RepositoryIdentity,
  type ServerSettings,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { isSecureBrokerSyncTransport } from "../secrets/brokerTransport.ts";
import { readWsUnlockTransportContext } from "../ws.ts";
import { generateMemberKeys, type MemberKeyPair, ProfileCrypto } from "./ProfileCrypto.ts";
import { openProfileLedger, ProfileLedger } from "./ProfileLedger.ts";
import { makeWithOptions } from "./ProfileSyncService.ts";

const FIXED_ISO = IsoDateTime.make("2026-12-09T12:00:00.000Z");
const sampleProjectId = ProjectId.make("project:profile-sync-security");

const settingsWith = (partial: Partial<ServerSettings>): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...partial,
});

const makeMemoryCrypto = () =>
  Effect.gen(function* () {
    const keysRef = yield* Ref.make<Option.Option<MemberKeyPair>>(Option.none());
    return ProfileCrypto.of({
      loadMemberKeys: () => Ref.get(keysRef),
      ensureMemberKeys: () =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(keysRef);
          if (Option.isSome(existing)) return existing.value;
          const created = generateMemberKeys();
          yield* Ref.set(keysRef, Option.some(created));
          return created;
        }),
      rotateMemberKeys: () =>
        Effect.gen(function* () {
          const created = generateMemberKeys();
          yield* Ref.set(keysRef, Option.some(created));
          return created;
        }),
      deleteMemberKeys: () => Ref.set(keysRef, Option.none()),
    });
  });

const makeProfileSyncNode = (input: {
  readonly environmentId: string;
  readonly label: string;
  readonly initialSettings?: ServerSettings;
}) =>
  Effect.gen(function* () {
    const ledger = yield* openProfileLedger(":memory:");
    const crypto = yield* makeMemoryCrypto();
    const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);
    let currentSettings: ServerSettings = input.initialSettings ?? DEFAULT_SERVER_SETTINGS;

    const serviceLayer = Layer.mergeAll(
      Layer.succeed(ProfileLedger, ledger),
      Layer.succeed(ProfileCrypto, crypto),
      Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
    );

    const sync = yield* makeWithOptions({
      environmentId: EnvironmentId.make(input.environmentId),
      label: input.label,
      platform: { os: "darwin", arch: "arm64" },
      hooks: {
        getServerSettings: () => Effect.succeed(currentSettings),
        applyServerSettings: (next) =>
          Effect.sync(() => {
            currentSettings = next;
          }),
      },
    }).pipe(Effect.provide(serviceLayer));

    return {
      sync,
      ledger,
      getSettings: () => currentSettings,
    };
  });

describe("ProfileSync & Broker Transport Security Invariants", () => {
  it("refuses plaintext LAN broker approver sync transport", () => {
    assert.isFalse(
      isSecureBrokerSyncTransport({
        isLoopback: false,
        isTls: false,
        isTailscale: false,
      }),
    );
    assert.isTrue(
      isSecureBrokerSyncTransport({
        isLoopback: true,
        isTls: false,
        isTailscale: false,
      }),
    );
    assert.isTrue(
      isSecureBrokerSyncTransport({
        isLoopback: false,
        isTls: true,
        isTailscale: false,
      }),
    );
    assert.isTrue(
      isSecureBrokerSyncTransport({
        isLoopback: false,
        isTls: false,
        isTailscale: true,
      }),
    );
  });

  it.effect(
    "verifies Tailscale IPv4 CGNAT peers via whois for broker sync while blocking unverified CGNAT and LAN",
    () =>
      Effect.gen(function* () {
        const pairedSession: EnvironmentAuth.AuthenticatedSession = {
          sessionId: AuthSessionId.make("sess-paired"),
          subject: "paired:device-1",
          scopes: [],
        };
        const tailnetSession: EnvironmentAuth.AuthenticatedSession = {
          sessionId: AuthSessionId.make("sess-tailnet"),
          subject: `${EnvironmentAuth.TAILNET_SESSION_SUBJECT_PREFIX}node-123`,
          scopes: [],
        };
        const makeReq = (socket: {
          readonly remoteAddress: string;
          readonly remotePort: number;
          readonly localAddress: string;
          readonly encrypted?: boolean;
        }) =>
          ({
            headers: {},
            source: { socket },
          }) as unknown as HttpServerRequest.HttpServerRequest;

        const wsUrl = new URL("ws://100.64.1.1:3773/ws");

        let whoisQueried: string | null = null;
        const verifiedCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "100.64.1.2",
            remotePort: 54321,
            localAddress: "100.64.1.1",
            encrypted: false,
          }),
          wsUrl,
          pairedSession,
          {
            verifyTailnetPeer: (target) => {
              whoisQueried = target;
              return Effect.succeed(true);
            },
          },
        );
        assert.strictEqual(whoisQueried, "100.64.1.2:54321");
        assert.isTrue(verifiedCtx.isTailscale);
        assert.isTrue(isSecureBrokerSyncTransport(verifiedCtx));

        const unverifiedCgnatCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "100.64.1.2",
            remotePort: 54321,
            localAddress: "100.64.1.1",
            encrypted: false,
          }),
          wsUrl,
          pairedSession,
          { verifyTailnetPeer: () => Effect.succeed(false) },
        );
        assert.isFalse(unverifiedCgnatCtx.isTailscale);
        assert.isFalse(isSecureBrokerSyncTransport(unverifiedCgnatCtx));

        let lanQueried = false;
        const lanCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "192.168.1.50",
            remotePort: 54321,
            localAddress: "192.168.1.10",
            encrypted: false,
          }),
          new URL("ws://192.168.1.10:3773/ws"),
          pairedSession,
          {
            verifyTailnetPeer: () => {
              lanQueried = true;
              return Effect.succeed(true);
            },
          },
        );
        assert.isFalse(lanQueried);
        assert.isFalse(lanCtx.isTailscale);

        const tailnetSubjectCtx = yield* readWsUnlockTransportContext(
          makeReq({
            remoteAddress: "100.64.1.2",
            remotePort: 54321,
            localAddress: "100.64.1.1",
            encrypted: false,
          }),
          wsUrl,
          tailnetSession,
        );
        assert.isTrue(tailnetSubjectCtx.isTailscale);
      }),
  );

  it.effect(
    "syncs ServerSettings.providerPools as Class A entries without requiring approvals",
    () =>
      Effect.gen(function* () {
        const poolId = "claude-managed" as keyof ServerSettings["providerPools"];
        const pooledSettings = settingsWith({
          providerPools: {
            [poolId]: {
              driver: "claudeAgent" as never,
              mode: "priority_drain",
              autoFailover: false,
              preferSameEgressZone: true,
              members: [
                { instanceId: "claudeAgent" as never, role: "primary" },
                { instanceId: "claude-au" as never, role: "spillover" },
              ],
            },
          },
        });
        const nodeA = yield* makeProfileSyncNode({
          environmentId: "env-pool-a",
          label: "Node A",
          initialSettings: pooledSettings,
        });
        yield* nodeA.sync.createProfile({ profileName: "Pool Fleet" });
        yield* nodeA.sync.publishLocalSettingsChange({
          userSettings: pooledSettings,
          explicitlyChangedKeys: new Set(["providerPools"]),
        });
        const poolEntry = yield* nodeA.ledger.getEntry("provider-pool", poolId);
        assert.isNotNull(poolEntry);
        const legacyAggregate = yield* nodeA.ledger.getEntry("settings", "providerPools");
        assert.isNull(legacyAggregate);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("derives canonical repoScopeKey and remoteUrlAtBind strictly server-side", () =>
    Effect.gen(function* () {
      const repoBindingsCtx = yield* Layer.build(
        RepoBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      );
      const repoBindings = Context.get(repoBindingsCtx, RepoBindings.RepoBindingRepository);
      const ledger = yield* openProfileLedger(":memory:");
      const crypto = yield* makeMemoryCrypto();
      const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);
      const syncWithRepo = yield* makeWithOptions({
        environmentId: EnvironmentId.make("env-b5"),
        label: "B5 Server",
        platform: { os: "darwin", arch: "arm64" },
        listProjects: () =>
          Effect.succeed([
            {
              projectId: sampleProjectId,
              title: "Profile Sync Security",
              workspaceRoot: "/work/onicode",
              createdAt: FIXED_ISO,
            },
          ]),
        readRepositoryIdentity: () =>
          Effect.succeed({
            canonicalKey: "github.com/aislopware/onicode",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:aislopware/onicode.git",
            },
          } as unknown as RepositoryIdentity),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ProfileLedger, ledger),
            Layer.succeed(ProfileCrypto, crypto),
            Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
            Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
          ),
        ),
      );
      const bound = yield* syncWithRepo.bindRepoProject({
        projectId: sampleProjectId,
        repoScopeKey: "github.com/spoofed/client::subpath",
        boundVia: "confirmed",
      });
      assert.strictEqual(bound.repoScopeKey, "github.com/aislopware/onicode");
      assert.strictEqual(bound.remoteUrlAtBind, "git@github.com:aislopware/onicode.git");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
