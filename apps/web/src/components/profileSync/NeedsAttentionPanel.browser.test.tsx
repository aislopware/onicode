import {
  EnvironmentId,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  type ProfileSyncAttentionItem,
  type ProfileSyncPendingApproval,
  type ProfileSyncSettingsRestoreRecord,
} from "@onicode/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type { EnvironmentAttentionBucket } from "../../state/profileSync";
import { toastManager } from "../ui/toast";
import { NeedsAttentionPanel } from "./NeedsAttentionPanel";

const laptopEnvId = EnvironmentId.make("env-laptop");
const serverEnvId = EnvironmentId.make("env-server");
const originMemberId = ProfileMemberId.make("mem-origin");
const profileId = ProfileId.make("prof-1");

const trueAtom = Atom.make(true);

const mockSyncState = vi.hoisted(() => ({
  joinedEnvironments: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>,
  historyRecords: [] as ReadonlyArray<ProfileSyncSettingsRestoreRecord>,
  approvePermissionSpy: vi.fn((_envId: EnvironmentId, _input?: unknown) => undefined),
  rejectPermissionSpy: vi.fn((_envId: EnvironmentId, _input?: unknown) => undefined),
}));

vi.mock("../../state/profileSync", () => {
  const cmd = { permissionAtom: () => trueAtom };
  return {
    useProfileSyncAttentionSummary: () => ({
      buckets: [],
      joinedEnvironments: mockSyncState.joinedEnvironments,
      totalCount: 0,
      pendingApprovalCount: 0,
      hasCritical: false,
    }),
    profileSyncEnvironment: {
      approve: {
        permissionAtom: (envId: EnvironmentId, input?: unknown) => {
          mockSyncState.approvePermissionSpy(envId, input);
          return trueAtom;
        },
      },
      rejectApproval: {
        permissionAtom: (envId: EnvironmentId, input?: unknown) => {
          mockSyncState.rejectPermissionSpy(envId, input);
          return trueAtom;
        },
      },
      approveBatch: cmd,
      rejectBatch: cmd,
      trustSkillOrigin: cmd,
      rollbackSkill: cmd,
      revertEntry: cmd,
      discardFutureEntry: cmd,
      resolveDispute: cmd,
      bindRepo: cmd,
      unlinkRepo: cmd,
      clearWorkflowTriggerQuarantine: cmd,
      history: Object.assign(
        (target: { readonly environmentId: EnvironmentId; readonly input: unknown }) => ({
          kind: "history",
          target,
        }),
        { permissionAtom: () => trueAtom },
      ),
      repoBindings: () => null,
    },
  };
});

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (request: { readonly kind?: string } | null) => {
    if (request?.kind === "history") {
      return {
        data: { kind: "settings", settings: mockSyncState.historyRecords },
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    return { data: null, error: null, isPending: false, refresh: vi.fn() };
  },
}));

function makeApproval(
  overrides: Partial<ProfileSyncPendingApproval> = {},
): ProfileSyncPendingApproval {
  return {
    ns: "skill",
    key: "deploy-helper",
    execHash: "sha256:abc123",
    originMemberId,
    originLabel: "Studio Mac",
    summary: "Updated deploy script for production rollouts",
    detail: "+ echo 'deploying'\n- echo 'old'",
    targetUrls: ["https://api.example.com/deploy"],
    secretNames: ["DEPLOY_TOKEN"],
    warnings: ["Contains binary file under bin/ that will be skipped on arm64"],
    isUpdate: true,
    canAutoAcceptUpdates: true,
    requiredScopes: ["settings:write"],
    updatedAt: "2026-12-09T09:00:00.000Z",
    ...overrides,
  };
}

function makeBucket(
  environmentId: EnvironmentId,
  label: string,
  approvals: ReadonlyArray<ProfileSyncPendingApproval>,
  attention: ReadonlyArray<ProfileSyncAttentionItem> = [],
): EnvironmentAttentionBucket {
  return {
    environmentId,
    label,
    status: {
      enabled: true,
      profileId,
      profileName: "Personal",
      memberId: ProfileMemberId.make(`mem-${environmentId}`),
      replicaId: ProfileReplicaId.make(`rep-${environmentId}`),
      clockState: "ok",
      memberCount: 2,
      connectedPeerCount: 1,
      pendingApprovalCount: approvals.length,
      attentionCount: attention.length,
      tombstoneCount: 0,
      blobBytes: 0,
      relay: null,
      lastReconciledAt: null,
    },
    approvals,
    attention,
    totalCount: approvals.length + attention.length,
    hasCritical: attention.some((item) => item.kind === "future_clock"),
  };
}

describe("NeedsAttentionPanel", () => {
  it("renders diff/warnings, checks dynamic approval scopes, fans out approval per checked env, and triggers unslop opt-in on skill updates only", async () => {
    mockSyncState.joinedEnvironments = [];
    mockSyncState.historyRecords = [];
    mockSyncState.approvePermissionSpy.mockClear();
    mockSyncState.rejectPermissionSpy.mockClear();

    const skillUpdate = makeApproval({ isUpdate: true, canAutoAcceptUpdates: true });
    const onApprove = vi.fn().mockResolvedValue(true);
    const onTrustSkillOrigin = vi.fn().mockResolvedValue(true);

    await using screen = await render(
      <NeedsAttentionPanel
        environmentId={laptopEnvId}
        bucketsOverride={[
          makeBucket(laptopEnvId, "Laptop", [skillUpdate]),
          makeBucket(serverEnvId, "Build Server", [skillUpdate]),
        ]}
        onApproveOverride={onApprove}
        onTrustSkillOriginOverride={onTrustSkillOrigin}
      />,
    );

    expect(mockSyncState.approvePermissionSpy).toHaveBeenCalledWith(laptopEnvId, {
      ns: "skill",
      key: "deploy-helper",
    });
    expect(mockSyncState.approvePermissionSpy).toHaveBeenCalledWith(serverEnvId, {
      ns: "skill",
      key: "deploy-helper",
    });
    expect(mockSyncState.rejectPermissionSpy).toHaveBeenCalledWith(laptopEnvId, {
      ns: "skill",
      key: "deploy-helper",
    });

    await expect.element(screen.getByText("Needs attention on Laptop")).toBeVisible();
    await expect.element(screen.getByText("https://api.example.com/deploy")).toBeVisible();
    await expect.element(screen.getByText("DEPLOY_TOKEN")).toBeVisible();
    await expect.element(screen.getByText(/Contains binary file under bin\//)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Inspect diff" }));
    await expect.element(screen.getByText(/\+ echo 'deploying'/)).toBeVisible();

    const peerCheckbox = screen.getByRole("checkbox", { name: "Build Server" });
    await expect.element(peerCheckbox).toBeVisible();
    await userEvent.click(peerCheckbox);

    const autoAcceptCheckbox = screen.getByRole("checkbox", {
      name: /Automatically accept future updates to deploy-helper from Studio Mac/,
    });
    await expect.element(autoAcceptCheckbox).toBeVisible();
    await expect
      .element(
        screen.getByText(
          /Allows any process that can write to Studio Mac's skills folder to automatically update instructions\/commands for agents on this machine\./,
        ),
      )
      .toBeVisible();
    await userEvent.click(autoAcceptCheckbox);

    await userEvent.click(screen.getByRole("button", { name: "Approve on 2 machines" }));

    expect(onApprove).toHaveBeenCalledTimes(2);
    expect(onApprove).toHaveBeenNthCalledWith(1, {
      environmentId: laptopEnvId,
      ns: "skill",
      key: "deploy-helper",
      execHash: "sha256:abc123",
    });
    expect(onApprove).toHaveBeenNthCalledWith(2, {
      environmentId: serverEnvId,
      ns: "skill",
      key: "deploy-helper",
      execHash: "sha256:abc123",
    });
    expect(onTrustSkillOrigin).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      skillSlug: "deploy-helper",
      originMemberId,
      enabled: true,
    });
  });

  it("hides unslop auto-accept opt-in on fresh skill installs and handles future_clock discard", async () => {
    const freshInstall = makeApproval({
      key: "brand-new-skill",
      isUpdate: false,
      canAutoAcceptUpdates: true,
    });
    const futureClockItem: ProfileSyncAttentionItem = {
      id: "att-future-1",
      ns: "settings",
      key: "defaultModelSelection",
      kind: "future_clock",
      title: "Held change from future clock",
      detail: "Change timestamp is ahead of local wall clock.",
      activatesAt: "2026-12-09T10:30:00.000Z",
      createdAt: "2026-12-09T09:00:00.000Z",
    };
    const onDiscardFuture = vi.fn().mockResolvedValue(true);

    await using screen = await render(
      <NeedsAttentionPanel
        environmentId={laptopEnvId}
        bucketsOverride={[makeBucket(laptopEnvId, "Laptop", [freshInstall], [futureClockItem])]}
        onApproveOverride={vi.fn().mockResolvedValue(true)}
        onDiscardFutureOverride={onDiscardFuture}
      />,
    );

    await expect.element(screen.getByText("brand-new-skill")).toBeVisible();
    await expect
      .element(screen.getByText(/Automatically accept future updates/))
      .not.toBeInTheDocument();

    await expect.element(screen.getByText("Held change from future clock")).toBeVisible();
    await expect.element(screen.getByText(/Activates in/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(onDiscardFuture).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      ns: "settings",
      key: "defaultModelSelection",
    });
  });

  it("renders recent skill update history with revoke and rollback even when 0 pending approvals exist", async () => {
    mockSyncState.joinedEnvironments = [{ environmentId: laptopEnvId, label: "Laptop" }];
    mockSyncState.historyRecords = [
      {
        id: "skill-rb-1",
        ns: "skill-rollback",
        key: "deploy-helper",
        prevValueJson: {},
        replacedAt: "2026-12-09T09:15:00.000Z",
        byMemberId: originMemberId,
        diffSummary: "Auto-accepted skill update for deploy-helper",
      },
    ];
    const onTrustSkillOrigin = vi.fn().mockResolvedValue(true);
    const onRollbackSkill = vi.fn().mockResolvedValue(true);

    await using screen = await render(
      <NeedsAttentionPanel
        onTrustSkillOriginOverride={onTrustSkillOrigin}
        onRollbackSkillOverride={onRollbackSkill}
      />,
    );

    await expect.element(screen.getByText("Everything is up to date")).toBeVisible();
    await expect.element(screen.getByText("Recent auto-applied changes")).toBeVisible();
    await expect
      .element(screen.getByText("Auto-accepted skill update for deploy-helper"))
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Revoke auto-accept" }));
    expect(onTrustSkillOrigin).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      skillSlug: "deploy-helper",
      originMemberId,
      enabled: false,
    });

    await userEvent.click(screen.getByRole("button", { name: "Roll back" }));
    expect(onRollbackSkill).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      skillSlug: "deploy-helper",
    });
  });

  it("shows a warning toast when enabling skill auto-accept fails after approval", async () => {
    mockSyncState.joinedEnvironments = [];
    mockSyncState.historyRecords = [];
    const addToastSpy = vi.spyOn(toastManager, "add");
    const skillUpdate = makeApproval({ isUpdate: true, canAutoAcceptUpdates: true });
    const onApprove = vi.fn().mockResolvedValue(true);
    const onTrustSkillOrigin = vi.fn().mockResolvedValue(false);

    await using screen = await render(
      <NeedsAttentionPanel
        environmentId={laptopEnvId}
        bucketsOverride={[makeBucket(laptopEnvId, "Laptop", [skillUpdate])]}
        onApproveOverride={onApprove}
        onTrustSkillOriginOverride={onTrustSkillOrigin}
      />,
    );

    await userEvent.click(
      screen.getByRole("checkbox", {
        name: /Automatically accept future updates to deploy-helper from Studio Mac/,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(addToastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: expect.stringContaining("auto-accept could not be enabled"),
      }),
    );
    addToastSpy.mockRestore();
  });
});
