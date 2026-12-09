import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  IsoDateTime,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ProfileSyncPendingApproval,
  type ProfileSyncReconcileResult,
  type ProfileSyncStatus,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createProfileSyncEnvironmentAtoms } from "./profileSync.ts";
import { createSecretProvidersEnvironmentAtoms } from "./secretProviders.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROFILE_ALPHA = ProfileId.make("profile-alpha");

const sessionWithScopes = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
  },
  scopes: [...scopes],
  permissions: [...scopes],
});

const statusFor = (profileId: ProfileId | null, pendingApprovalCount = 0): ProfileSyncStatus => ({
  enabled: true,
  profileId,
  profileName: profileId === null ? null : "Alpha",
  memberId: profileId === null ? null : ProfileMemberId.make("member-1"),
  replicaId: profileId === null ? null : ProfileReplicaId.make("replica-1"),
  clockState: "ok",
  memberCount: profileId === null ? 0 : 2,
  connectedPeerCount: profileId === null ? 0 : 1,
  pendingApprovalCount,
  attentionCount: 0,
  tombstoneCount: 0,
  blobBytes: 0,
  relay: null,
  lastReconciledAt: null,
});

const makeTarget = (environmentId: EnvironmentId) =>
  new PrimaryConnectionTarget({
    environmentId,
    label: environmentId,
    httpBaseUrl: `https://${environmentId}.example.test`,
    wsBaseUrl: `wss://${environmentId}.example.test`,
  });

const makeSupervisor = (environmentId: EnvironmentId, client: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const session = { client: client as unknown as WsRpcProtocolClient } as RpcSession;
    return EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: makeTarget(environmentId),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make(Option.some(session)),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
      closed: Effect.never,
    });
  });

describe("profileSync client-runtime state", () => {
  it.effect("derives environmentProfileIdMapAtom from each environment's status query", () =>
    Effect.gen(function* () {
      const supA = yield* makeSupervisor(ENV_A, {
        [WS_METHODS.profileSyncStatus]: () => Effect.succeed(statusFor(PROFILE_ALPHA)),
      });
      const supB = yield* makeSupervisor(ENV_B, {
        [WS_METHODS.profileSyncStatus]: () => Effect.succeed(statusFor(null)),
      });
      const supervisors = new Map<
        EnvironmentId,
        EnvironmentSupervisor.EnvironmentSupervisor["Service"]
      >([
        [ENV_A, supA],
        [ENV_B, supB],
      ]);
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (environmentId, effect) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          ),
        followStream: (environmentId, stream) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          ),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      );
      const atoms = createProfileSyncEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );
      const mapAtom = atoms.environmentProfileIdMapAtom([ENV_B, ENV_A, ENV_A]);
      const unmount = registry.mount(mapAtom);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));

      yield* AtomRegistry.toStream(registry, mapAtom).pipe(
        Stream.filter((map) => map.get(ENV_A) === PROFILE_ALPHA && map.has(ENV_B)),
        Stream.runHead,
      );

      const resolved = registry.get(mapAtom);
      expect(resolved.get(ENV_A)).toBe(PROFILE_ALPHA);
      expect(resolved.get(ENV_B)).toBeNull();
    }),
  );

  it.effect(
    "computes dynamic permission scopes for profileSync, admin, workflow, and secretProviders commands",
    () =>
      Effect.gen(function* () {
        const sup = yield* makeSupervisor(ENV_A, {});
        const environments = EnvironmentRegistry.EnvironmentRegistry.of({
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, sup),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, sup),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
        );
        const atoms = createProfileSyncEnvironmentAtoms(runtime);
        const secretProviders = createSecretProvidersEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );
        registry.mount(sessions(ENV_A));

        expect(atoms.approve.requiredScopes({ ns: "workflow", key: "deploy" })).toEqual([
          AuthTerminalOperateScope,
          AuthProvidersManageScope,
        ]);
        expect(
          atoms.approve.requiredScopes({ ns: "settings-exec", key: "defaultProjectScripts" }),
        ).toEqual([AuthOrchestrationOperateScope, AuthSettingsWriteScope]);
        expect(
          atoms.approve.requiredScopes({
            ns: "repo-exec",
            key: "org/repo/defaultProjectScripts",
          }),
        ).toEqual([AuthOrchestrationOperateScope, AuthSettingsWriteScope]);
        expect(atoms.approve.requiredScopes({ ns: "mcp", key: "linear" })).toEqual([
          AuthProvidersManageScope,
          AuthSettingsWriteScope,
        ]);

        expect(atoms.create.requiredScopes()).toEqual([
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
        ]);
        expect(atoms.setWorkflowTriggersEnabled.requiredScopes()).toEqual([
          AuthTerminalOperateScope,
        ]);
        expect(secretProviders.unlock.requiredScopes()).toEqual([AuthProvidersManageScope]);

        // Workflow approval requires both terminal:operate and providers:manage.
        registry.set(
          sessions(ENV_A),
          AsyncResult.success(sessionWithScopes([AuthProvidersManageScope])),
        );
        expect(
          registry.get(atoms.approve.permissionAtom(ENV_A, { ns: "workflow", key: "ci" })),
        ).toBe(false);
        expect(registry.get(secretProviders.unlock.permissionAtom(ENV_A))).toBe(true);

        registry.set(
          sessions(ENV_A),
          AsyncResult.success(
            sessionWithScopes([AuthTerminalOperateScope, AuthProvidersManageScope]),
          ),
        );
        expect(
          registry.get(atoms.approve.permissionAtom(ENV_A, { ns: "workflow", key: "ci" })),
        ).toBe(true);
      }),
  );

  it.effect("refreshes status and pendingApprovals after reconcile succeeds", () =>
    Effect.gen(function* () {
      let statusReads = 0;
      let pendingReads = 0;
      let pendingCount = 1;
      const sampleApproval: ProfileSyncPendingApproval = {
        ns: "mcp",
        key: "linear",
        execHash: "sha256:abc123",
        originMemberId: ProfileMemberId.make("member-2"),
        originLabel: "Work Mac",
        summary: "Add Linear MCP server",
        targetUrls: ["https://mcp.linear.app/sse"],
        secretNames: ["LINEAR_API_KEY"],
        warnings: [],
        isUpdate: false,
        canAutoAcceptUpdates: false,
        requiredScopes: [AuthProvidersManageScope, AuthSettingsWriteScope],
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      };
      const reconcileResult: ProfileSyncReconcileResult = {
        syncedPeers: 1,
        mergedEntries: 2,
        relayPulledEntries: 0,
        relayPushed: false,
        appliedCount: 2,
        pendingApprovalCount: 0,
      };
      const sup = yield* makeSupervisor(ENV_A, {
        [WS_METHODS.profileSyncStatus]: () =>
          Effect.sync(() => {
            statusReads += 1;
            return statusFor(PROFILE_ALPHA, pendingCount);
          }),
        [WS_METHODS.profileSyncPendingApprovals]: () =>
          Effect.sync(() => {
            pendingReads += 1;
            return { approvals: pendingCount > 0 ? [sampleApproval] : [] };
          }),
        [WS_METHODS.profileSyncReconcile]: () =>
          Effect.sync(() => {
            pendingCount = 0;
            return reconcileResult;
          }),
      });
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, sup),
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, sup),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      );
      const atoms = createProfileSyncEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );
      registry.mount(sessions(ENV_A));
      registry.set(
        sessions(ENV_A),
        AsyncResult.success(sessionWithScopes([AuthSettingsWriteScope])),
      );

      const statusAtom = atoms.profileSyncStatusAtom({ environmentId: ENV_A, input: {} });
      const pendingAtom = atoms.profileSyncPendingApprovalsAtom({
        environmentId: ENV_A,
        input: {},
      });
      const unmountStatus = registry.mount(statusAtom);
      const unmountPending = registry.mount(pendingAtom);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountStatus();
          unmountPending();
        }),
      );

      yield* AtomRegistry.toStream(registry, statusAtom).pipe(
        Stream.filter((r) => AsyncResult.isSuccess(r) && !r.waiting),
        Stream.runHead,
      );
      yield* AtomRegistry.toStream(registry, pendingAtom).pipe(
        Stream.filter((r) => AsyncResult.isSuccess(r) && !r.waiting),
        Stream.runHead,
      );
      expect(statusReads).toBe(1);
      expect(pendingReads).toBe(1);

      const result = yield* atoms.reconcile.run(registry, { environmentId: ENV_A, input: {} });
      expect(result).toEqual(reconcileResult);

      yield* AtomRegistry.toStream(registry, statusAtom).pipe(
        Stream.filter(
          (r) => AsyncResult.isSuccess(r) && !r.waiting && r.value.pendingApprovalCount === 0,
        ),
        Stream.runHead,
      );
      yield* AtomRegistry.toStream(registry, pendingAtom).pipe(
        Stream.filter(
          (r) => AsyncResult.isSuccess(r) && !r.waiting && r.value.approvals.length === 0,
        ),
        Stream.runHead,
      );
      expect(statusReads).toBeGreaterThanOrEqual(2);
      expect(pendingReads).toBeGreaterThanOrEqual(2);
    }),
  );
});
