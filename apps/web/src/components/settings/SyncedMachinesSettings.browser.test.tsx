import {
  EnvironmentId,
  type ManagedPolicySummary,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  type ProfileSyncMemberSummary,
  type ProfileSyncStatus,
} from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { SyncedMachinesSettings } from "./SyncedMachinesSettings";

const laptopEnvId = EnvironmentId.make("env-laptop");
const serverEnvId = EnvironmentId.make("env-server");
const newEnvId = EnvironmentId.make("env-new-box");
const profileId = ProfileId.make("prof-personal");
const selfMemberId = ProfileMemberId.make("mem-laptop");
const stolenMemberId = ProfileMemberId.make("mem-stolen");
const childMemberId = ProfileMemberId.make("mem-child");

const mockState = vi.hoisted(() => ({
  permitted: true,
  status: null as ProfileSyncStatus | null,
  managedPolicy: undefined as ManagedPolicySummary | undefined,
  peerManagedPolicy: undefined as ManagedPolicySummary | undefined,
  peerStatuses: new Map<EnvironmentId, ProfileSyncStatus>(),
  peerSelfAlwaysOn: new Map<
    EnvironmentId,
    { readonly memberId: ProfileMemberId; readonly alwaysOn: boolean }
  >(),
  members: [] as ReadonlyArray<ProfileSyncMemberSummary>,
  machineOverrides: [] as ReadonlyArray<{ readonly ns: string; readonly key: string }>,
  removeMember: vi.fn(),
  reconcile: vi.fn(),
  configureRelay: vi.fn(),
  exportBackup: vi.fn(),
  importBackup: vi.fn(),
  setCredentialSync: vi.fn(),
  setAlwaysOn: vi.fn(),
  refreshPeerQueries: vi.fn(),
  resetAllToShared: vi.fn(),
  resetToShared: vi.fn(),
  profileIds: new Map<EnvironmentId, ProfileId | null>(),
}));

const permittedAtom = Atom.make(true);
const deniedAtom = Atom.make(false);

function makeStatus(overrides: Partial<ProfileSyncStatus> = {}): ProfileSyncStatus {
  return {
    enabled: true,
    profileId,
    profileName: "Personal Fleet",
    memberId: selfMemberId,
    replicaId: ProfileReplicaId.make("rep-laptop"),
    clockState: "ok",
    memberCount: 3,
    connectedPeerCount: 1,
    pendingApprovalCount: 0,
    attentionCount: 0,
    tombstoneCount: 4,
    blobBytes: 2048,
    relay: null,
    lastReconciledAt: "2026-12-09T09:00:00.000Z",
    ...overrides,
  };
}

function makeMembers(): ReadonlyArray<ProfileSyncMemberSummary> {
  return [
    {
      memberId: selfMemberId,
      environmentId: laptopEnvId,
      replicaId: ProfileReplicaId.make("rep-laptop"),
      label: "Workstation",
      alwaysOn: true,
      origins: ["https://workstation.tail.ts.net"],
      status: "active",
      isSelf: true,
      admittedBy: [],
      connected: true,
      lastSyncedAt: "2026-12-09T09:00:00.000Z",
    },
    {
      memberId: stolenMemberId,
      environmentId: serverEnvId,
      replicaId: ProfileReplicaId.make("rep-stolen"),
      label: "Travel Laptop",
      alwaysOn: false,
      origins: ["http://127.0.0.1:41200"],
      status: "active",
      isSelf: false,
      admittedBy: [selfMemberId],
      connected: true,
      lastSyncedAt: "2026-12-08T12:00:00.000Z",
    },
    {
      memberId: childMemberId,
      environmentId: EnvironmentId.make("env-rogue"),
      replicaId: ProfileReplicaId.make("rep-child"),
      label: "Unknown Device",
      alwaysOn: false,
      origins: [],
      status: "active",
      isSelf: false,
      admittedBy: [stolenMemberId],
      connected: false,
      lastSyncedAt: null,
    },
  ];
}

function setup(options: { readonly permitted?: boolean } = {}) {
  mockState.permitted = options.permitted ?? true;
  mockState.status = makeStatus();
  mockState.managedPolicy = undefined;
  mockState.peerManagedPolicy = undefined;
  mockState.peerStatuses = new Map();
  mockState.peerSelfAlwaysOn = new Map();
  mockState.members = makeMembers();
  mockState.machineOverrides = [];
  mockState.profileIds = new Map([
    [laptopEnvId, profileId],
    [newEnvId, null],
  ]);
  mockState.setCredentialSync.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { enabled: false, publishedCount: 0 },
  });
  mockState.setAlwaysOn.mockReset().mockImplementation(
    async (args: {
      readonly environmentId: EnvironmentId;
      readonly input: {
        readonly alwaysOn: boolean;
        readonly expectedProfileId?: ProfileId;
        readonly expectedMemberId?: ProfileMemberId;
      };
    }) => ({
      _tag: "Success",
      value: {
        profileId,
        memberId: args.environmentId === newEnvId ? stolenMemberId : selfMemberId,
        alwaysOn: args.input.alwaysOn,
      },
    }),
  );
  mockState.refreshPeerQueries.mockReset();
  mockState.resetAllToShared.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { clearedCount: 2 },
  });
  mockState.resetToShared.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {},
  });
  mockState.removeMember.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      removedMemberId: stolenMemberId,
      reauthoredCount: 7,
      purgedEntries: 2,
      purgedWithdrawals: 0,
      revokedPeerLink: true,
      revokedSessionCount: 3,
      rotatedRelayKey: true,
    },
  });
  mockState.reconcile.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      syncedPeers: 1,
      mergedEntries: 0,
      relayPulledEntries: 0,
      relayPushed: false,
      appliedCount: 0,
      pendingApprovalCount: 0,
    },
  });
  mockState.configureRelay.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { configured: true, relay: null },
  });
  mockState.exportBackup.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { bytesBase64: "AAAA", entryCount: 12, blobCount: 2 },
  });
  mockState.importBackup.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { profileId, importedEntryCount: 5, importedBlobCount: 1 },
  });
}

vi.mock("../../state/environments", () => {
  const getEnvironments = () => [
    {
      environmentId: laptopEnvId,
      label: "Workstation",
      connection: { phase: "connected" },
      serverConfig: {
        profileId,
        environment: { capabilities: {} },
        ...(mockState.managedPolicy !== undefined
          ? { managedPolicy: mockState.managedPolicy }
          : {}),
      },
    },
    {
      environmentId: newEnvId,
      label: "New Mac Mini",
      connection: { phase: "connected" },
      serverConfig: {
        profileId: null,
        environment: { capabilities: {} },
        ...(mockState.peerManagedPolicy !== undefined
          ? { managedPolicy: mockState.peerManagedPolicy }
          : {}),
      },
    },
  ];
  return {
    usePrimaryEnvironmentId: () => laptopEnvId,
    usePrimaryEnvironment: () => getEnvironments()[0],
    useEnvironmentProviders: () => new Map(),
    useServerConfig: () => undefined,
    useEnvironments: () => ({ environments: getEnvironments() }),
  };
});

vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useServerConfig: () => undefined,
}));

vi.mock("../../state/profileSync", () => {
  const makeCmd = (tag: string) => ({
    tag,
    permissionAtom: () => (mockState.permitted ? permittedAtom : deniedAtom),
  });
  return {
    useHasJoinedSyncProfile: () => mockState.status?.profileId != null,
    profileSyncMachineOverridesListAtom: (idsKey: string) =>
      Atom.make(
        idsKey === ""
          ? []
          : idsKey.split("\n").map((id) =>
              AsyncResult.success({
                overrides: id === laptopEnvId ? mockState.machineOverrides : [],
              }),
            ),
      ),
    profileSyncStatusesAtom: (idsKey: string) =>
      Atom.make(
        idsKey === ""
          ? []
          : idsKey.split("\n").map((id) => {
              const overrideStatus = mockState.peerStatuses.get(id as EnvironmentId);
              if (overrideStatus !== undefined) {
                return AsyncResult.success(overrideStatus);
              }
              return id === laptopEnvId && mockState.status !== null
                ? AsyncResult.success(mockState.status)
                : AsyncResult.initial();
            }),
      ),
    profileSyncMembersListAtom: (idsKey: string) =>
      Atom.make(
        idsKey === ""
          ? []
          : idsKey.split("\n").map((id) => {
              const peerSelf = mockState.peerSelfAlwaysOn.get(id as EnvironmentId);
              if (peerSelf !== undefined) {
                return AsyncResult.success({
                  members: [
                    {
                      ...makeMembers()[1]!,
                      memberId: peerSelf.memberId,
                      environmentId: id as EnvironmentId,
                      alwaysOn: peerSelf.alwaysOn,
                      isSelf: true,
                    },
                  ],
                });
              }
              return AsyncResult.initial();
            }),
      ),
    useProfileSyncAttentionSummary: () => ({
      buckets: [],
      joinedEnvironments: [],
      totalCount: 0,
      pendingApprovalCount: 0,
      hasCritical: false,
    }),
    refreshProfileSyncPeerQueries: mockState.refreshPeerQueries,
    profileSyncEnvironment: {
      status: () => ({ kind: "status" }),
      members: () => ({ kind: "members" }),
      attention: () => ({ kind: "attention" }),
      repoBindings: () => ({ kind: "repoBindings" }),
      machineOverrides: () => ({ kind: "machineOverrides" }),
      memberDigests: () => ({ kind: "memberDigests" }),
      memberExecTrust: () => ({ kind: "memberExecTrust" }),
      setMemberExecTrust: makeCmd("setMemberExecTrust"),
      history: Object.assign(() => ({ kind: "history" }), {
        permissionAtom: () => (mockState.permitted ? permittedAtom : deniedAtom),
      }),
      environmentProfileIdMapAtom: () => Atom.make(mockState.profileIds),
      environmentProfileInfoMapAtom: () =>
        Atom.make(
          new Map(
            Array.from(mockState.profileIds.entries()).map(([id, pid]) => [
              id,
              pid !== null
                ? {
                    profileId: pid,
                    profileName: mockState.status?.profileName ?? "Personal Fleet",
                    memberCount: mockState.status?.memberCount ?? 2,
                    machineOverrideCount: mockState.machineOverrides.length,
                    syncCredentials: mockState.status?.syncCredentials ?? true,
                  }
                : null,
            ]),
          ),
        ),
      reconcile: makeCmd("reconcile"),
      create: makeCmd("create"),
      prepareJoin: makeCmd("prepareJoin"),
      admit: makeCmd("admit"),
      completeJoin: makeCmd("completeJoin"),
      removeMember: makeCmd("removeMember"),
      leave: makeCmd("leave"),
      startCleanEpoch: makeCmd("startCleanEpoch"),
      configureRelay: makeCmd("configureRelay"),
      setCredentialSync: makeCmd("setCredentialSync"),
      setAlwaysOn: makeCmd("setAlwaysOn"),
      resetToShared: makeCmd("resetToShared"),
      resetAllToShared: makeCmd("resetAllToShared"),
      exportBackup: makeCmd("exportBackup"),
      importBackup: makeCmd("importBackup"),
      bindRepo: makeCmd("bindRepo"),
      unlinkRepo: makeCmd("unlinkRepo"),
    },
  };
});

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: (cause: unknown) => String(cause),
  useEnvironmentQuery: (request: { readonly kind?: string } | null) => {
    if (request?.kind === "status") {
      return { data: mockState.status, error: null, isPending: false, refresh: vi.fn() };
    }
    if (request?.kind === "members") {
      return {
        data: { members: mockState.members },
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    if (request?.kind === "attention") {
      return { data: { items: [] }, error: null, isPending: false, refresh: vi.fn() };
    }
    if (request?.kind === "repoBindings") {
      return { data: { bindings: [] }, error: null, isPending: false, refresh: vi.fn() };
    }
    if (request?.kind === "machineOverrides") {
      return {
        data: { overrides: mockState.machineOverrides },
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    return { data: null, error: null, isPending: false, refresh: vi.fn() };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly tag?: string }) => {
    switch (cmd.tag) {
      case "removeMember":
        return mockState.removeMember;
      case "reconcile":
        return mockState.reconcile;
      case "configureRelay":
        return mockState.configureRelay;
      case "exportBackup":
        return mockState.exportBackup;
      case "importBackup":
        return mockState.importBackup;
      case "setCredentialSync":
        return mockState.setCredentialSync;
      case "setAlwaysOn":
        return mockState.setAlwaysOn;
      case "resetAllToShared":
        return mockState.resetAllToShared;
      case "resetToShared":
        return mockState.resetToShared;
      default:
        return vi.fn().mockResolvedValue({ _tag: "Success", value: {} });
    }
  },
}));

describe("SyncedMachinesSettings", () => {
  it("renders roster, opens join wizard, and defaults keepAdmitted unchecked on remove with security checklist", async () => {
    setup({ permitted: true });
    await using screen = await render(<SyncedMachinesSettings />);

    await expect.element(screen.getByText("Personal Fleet")).toBeVisible();
    await expect.element(screen.getByText("Workstation").last()).toBeVisible();
    await expect.element(screen.getByText("Always-on")).toBeVisible();
    await expect.element(screen.getByText("Travel Laptop")).toBeVisible();
    await expect.element(screen.getByText(/SSH/)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Add machine/ }));
    await expect.element(page.getByText("Add machines to sync profile")).toBeVisible();
    await expect
      .element(page.getByRole("checkbox", { name: /Keep differing local settings/ }))
      .not.toBeChecked();
    await expect
      .element(page.getByRole("button", { name: "Add machine", exact: true }))
      .toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));

    const removeButtons = screen.getByRole("button", { name: /Remove & revoke/ });
    await userEvent.click(removeButtons.first());
    await expect.element(page.getByText("Remove and revoke Travel Laptop?")).toBeVisible();

    const keepCheckbox = page.getByRole("checkbox", { name: "Keep Unknown Device" });
    await expect.element(keepCheckbox).toBeVisible();
    await expect.element(keepCheckbox).not.toBeChecked();

    await userEvent.click(page.getByRole("button", { name: "Remove & revoke", exact: true }));
    expect(mockState.removeMember).toHaveBeenCalledWith({
      environmentId: laptopEnvId,
      input: {
        memberId: stolenMemberId,
        keepAdmitted: [],
        revokeSessions: true,
        rollbackRecentExecEntries: true,
      },
    });

    await expect.element(page.getByText("Post-removal security checklist")).toBeVisible();
    await expect.element(page.getByText(/Rotate your Bitwarden API key/)).toBeVisible();
  });

  it("renders relay and backup panels and disables protected actions when permissionAtom denies access", async () => {
    setup({ permitted: false });
    await using screen = await render(<SyncedMachinesSettings initialTab="relay" />);

    await expect.element(screen.getByText("Encrypted backup (.oniprofile.enc)")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Export .oniprofile.enc" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Disable relay" })).toBeDisabled();
  });

  it("pre-fills S3 relay fields from status, respects server member.transport, disables policy-denied actions, and responds to initialTab changes", async () => {
    setup({ permitted: true });
    mockState.status = makeStatus({
      policyDeniedReason: "Disabled by corporate policy",
      relay: {
        kind: "s3",
        enabled: true,
        lastSyncedAt: "2026-12-09T09:00:00.000Z",
        endpoint: "https://acct.r2.cloudflarestorage.com",
        bucket: "team-sync-bucket",
        region: "us-east-1",
        prefix: "profiles/",
        forcePathStyle: true,
      },
    });
    mockState.members = [
      {
        ...makeMembers()[0]!,
        transport: "pipe",
      },
    ];

    await using screen = await render(<SyncedMachinesSettings initialTab="machines" />);

    await expect.element(screen.getByText(/Via desktop app/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Add machine/ })).toBeDisabled();

    await screen.rerender(<SyncedMachinesSettings initialTab="relay" />);

    await expect
      .element(screen.getByLabelText("Endpoint URL"))
      .toHaveValue("https://acct.r2.cloudflarestorage.com");
    await expect.element(screen.getByLabelText("Bucket")).toHaveValue("team-sync-bucket");
    await expect.element(screen.getByLabelText("Region")).toHaveValue("us-east-1");
    await expect.element(screen.getByLabelText("Prefix (optional)")).toHaveValue("profiles/");
    await expect
      .element(screen.getByRole("checkbox", { name: /Use path-style S3 URLs/ }))
      .toBeChecked();
    await expect.element(screen.getByRole("button", { name: /Choose file/ })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Import backup" })).toBeDisabled();
  });

  it("allows removing disputed and unendorsed members and disables Disable relay when relay is already off", async () => {
    setup({ permitted: true });
    mockState.status = makeStatus({ relay: null });
    mockState.members = [
      makeMembers()[0]!,
      {
        ...makeMembers()[1]!,
        memberId: ProfileMemberId.make("mem-disputed"),
        label: "Disputed Laptop",
        status: "disputed",
        isSelf: false,
      },
      {
        ...makeMembers()[2]!,
        memberId: ProfileMemberId.make("mem-unendorsed"),
        label: "Unendorsed Box",
        status: "unendorsed",
        isSelf: false,
      },
      {
        ...makeMembers()[2]!,
        memberId: ProfileMemberId.make("mem-removed"),
        label: "Retired Box",
        status: "removed",
        isSelf: false,
      },
    ];

    await using screen = await render(<SyncedMachinesSettings initialTab="machines" />);

    await expect.element(screen.getByText("Disputed Laptop")).toBeVisible();
    await expect.element(screen.getByText("Unendorsed Box")).toBeVisible();
    // Retired Box is collapsed under "Removed machines (1)" until expanded.
    await userEvent.click(screen.getByRole("button", { name: /Removed machines/ }));
    await expect.element(screen.getByText("Retired Box")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Remove & revoke/ })).toHaveLength(2);

    await screen.rerender(<SyncedMachinesSettings initialTab="relay" />);
    await expect.element(screen.getByRole("button", { name: "Disable relay" })).toBeDisabled();

    mockState.status = makeStatus({
      relay: {
        kind: "folder",
        enabled: true,
        lastSyncedAt: null,
        localPath: "/tmp/onicode-relay",
      },
    });
    await screen.rerender(<SyncedMachinesSettings initialTab="relay" />);
    await expect.element(screen.getByRole("button", { name: "Save relay" })).toBeEnabled();

    await userEvent.click(screen.getByRole("combobox", { name: "Relay backend" }));
    await userEvent.click(page.getByRole("option", { name: "Disabled" }));

    const disableButton = screen.getByRole("button", { name: "Disable relay" });
    await expect.element(disableButton).toBeEnabled();
    await userEvent.click(disableButton);
    expect(mockState.configureRelay).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      input: { config: null },
    });
  });

  it("toggles E2EE credential sync and clears local per-machine overrides via resetAllToShared", async () => {
    setup({ permitted: true });
    mockState.status = makeStatus({
      syncCredentials: true,
      syncedCredentialCount: 4,
      machineOverrideCount: 2,
    });
    mockState.machineOverrides = [
      { ns: "settings", key: "ghqCloneLayout" },
      { ns: "mcp-switch", key: "linear" },
    ];

    await using screen = await render(<SyncedMachinesSettings />);

    await expect.element(screen.getByText(/4 encrypted/)).toBeVisible();
    const credSwitch = screen.getByRole("switch", { name: /Sync credentials/ });
    await expect.element(credSwitch).toBeChecked();
    await userEvent.click(credSwitch);
    expect(mockState.setCredentialSync).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      input: { enabled: false },
    });

    const clearBtn = screen.getByRole("button", { name: /Remove local overrides/ });
    await expect.element(clearBtn).toBeVisible();
    await userEvent.click(clearBtn);
    expect(mockState.resetAllToShared).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      input: {},
    });
  });

  it("renders sync coverage summary with Review and link action, disconnected-peers banner, relay-unusable banner, and hides Set up relay when policy denies relay", async () => {
    setup({ permitted: true });
    mockState.status = makeStatus({
      memberCount: 2,
      connectedPeerCount: 0,
      relay: null,
      coverage: {
        repos: { bound: 12, unbound: 72, remoteChanged: 1 },
        notes: { local: 475, synced: 10, held: 0 },
        instructions: { local: 2, synced: 1, held: 0 },
        settings: { local: 0, synced: 14, held: 1 },
      },
    });
    mockState.members = [
      {
        memberId: selfMemberId,
        environmentId: laptopEnvId,
        replicaId: ProfileReplicaId.make("rep-laptop"),
        label: "Workstation",
        alwaysOn: true,
        origins: [],
        status: "active",
        isSelf: true,
        admittedBy: [],
        connected: true,
        lastSyncedAt: "2026-12-09T09:00:00.000Z",
      },
      {
        memberId: stolenMemberId,
        environmentId: serverEnvId,
        replicaId: ProfileReplicaId.make("rep-stolen"),
        label: "Travel Laptop",
        alwaysOn: false,
        origins: [],
        status: "active",
        isSelf: false,
        admittedBy: [selfMemberId],
        connected: false,
        transport: "offline",
        lastSyncedAt: "2026-12-01T09:00:00.000Z",
      },
    ];

    await using screen = await render(<SyncedMachinesSettings />);

    // Coverage summary + Review and link action.
    await expect
      .element(
        screen.getByText(
          /12 of 84 repositories linked · .*settings synced · 10 of 485 notes synced/,
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Review and link" })).toBeVisible();

    // Disconnected-peers banner with Set up relay + Sync now actions.
    await expect.element(screen.getByText("Other machines aren't reachable")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Set up relay" })).toBeVisible();

    // Policy denying relay hides Set up relay while keeping Sync now.
    mockState.managedPolicy = {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { sync: { enabled: true, allowRelay: false } },
    };
    await screen.rerender(<SyncedMachinesSettings />);
    await expect.element(screen.getByText("Other machines aren't reachable")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Set up relay" }))
      .not.toBeInTheDocument();

    // Separate relay-configured-but-unusable banner when S3 is enabled but missing credentials.
    mockState.managedPolicy = undefined;
    mockState.status = makeStatus({
      memberCount: 2,
      connectedPeerCount: 0,
      relay: {
        kind: "s3",
        enabled: true,
        lastSyncedAt: null,
        endpoint: "https://s3.example.com",
        bucket: "bucket",
        region: "auto",
      },
      relayUsable: false,
      relayUnusableReason: "missing_credentials",
    });
    await screen.rerender(<SyncedMachinesSettings />);
    await expect
      .element(screen.getByText("Relay configured but unusable on this machine"))
      .toBeVisible();
    await expect
      .element(screen.getByText(/Add S3 relay credentials on this machine/))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Set up relay" })).toBeVisible();
  });

  it("toggles Always-on hub for connected machines, avoids snap-back while lagging, and disables disconnected peers", async () => {
    setup({ permitted: true });
    const peerReconcile = Promise.withResolvers<{
      readonly _tag: "Failure";
      readonly cause: string;
    }>();
    mockState.reconcile.mockImplementation(() => peerReconcile.promise);
    mockState.members = [
      {
        ...makeMembers()[0]!,
        alwaysOn: true,
      },
      {
        ...makeMembers()[1]!,
        environmentId: newEnvId,
        label: "Connected Laptop",
        alwaysOn: true,
      },
      {
        ...makeMembers()[2]!,
        label: "Offline Laptop",
        alwaysOn: true,
      },
    ];

    await using screen = await render(<SyncedMachinesSettings />);

    // Self machine toggle calls setAlwaysOn on its own environmentId without forcing peer reconcile.
    const selfSwitch = screen.getByRole("switch", { name: "Always-on hub for Workstation" });
    await expect.element(selfSwitch).toBeEnabled();
    await expect.element(selfSwitch).toBeChecked();
    await userEvent.click(selfSwitch);
    expect(mockState.setAlwaysOn).toHaveBeenCalledWith({
      environmentId: laptopEnvId,
      input: {
        alwaysOn: false,
        expectedProfileId: profileId,
        expectedMemberId: selfMemberId,
      },
    });
    expect(mockState.reconcile).not.toHaveBeenCalled();
    await expect.element(selfSwitch).not.toBeChecked();

    // Connected peer toggle calls setAlwaysOn on the peer's environmentId, holds optimistic state
    // even if targeted reconcile fails before the viewing host's roster refreshes (no snap-back),
    // clears on convergence so a subsequent remote flip never resurrects the old override,
    // and then follows authoritative peer self state once refreshed.
    const peerSwitch = screen.getByRole("switch", { name: "Always-on hub for Connected Laptop" });
    await expect.element(peerSwitch).toBeEnabled();
    await expect.element(peerSwitch).toBeChecked();
    await userEvent.click(peerSwitch);
    expect(mockState.setAlwaysOn).toHaveBeenCalledWith({
      environmentId: newEnvId,
      input: {
        alwaysOn: false,
        expectedProfileId: profileId,
        expectedMemberId: stolenMemberId,
      },
    });
    await expect.element(peerSwitch).not.toBeChecked();
    expect(mockState.reconcile).toHaveBeenCalledWith({
      environmentId: laptopEnvId,
      input: { memberId: stolenMemberId, force: false },
    });

    // Even when targeted reconcile fails and mockState.members is still stale (alwaysOn: true),
    // the switch must NOT snap back to checked.
    peerReconcile.resolve({ _tag: "Failure", cause: "peer unreachable directly" });
    await screen.rerender(<SyncedMachinesSettings />);
    await expect.element(peerSwitch).not.toBeChecked();

    // Once mockState.members converges to false, the optimistic entry is cleared.
    mockState.members = mockState.members.map((member) =>
      member.memberId === stolenMemberId ? { ...member, alwaysOn: false } : member,
    );
    await screen.rerender(<SyncedMachinesSettings />);
    await expect.element(peerSwitch).not.toBeChecked();

    // A subsequent remote flip back to true within 30s must reflect immediately (no stale override resurrection).
    mockState.members = mockState.members.map((member) =>
      member.memberId === stolenMemberId ? { ...member, alwaysOn: true } : member,
    );
    await screen.rerender(<SyncedMachinesSettings />);
    await expect.element(peerSwitch).toBeChecked();

    // Disconnected peer switch stays disabled because only the peer can sign its own member/self record.
    const offlineSwitch = screen.getByRole("switch", { name: "Always-on hub for Offline Laptop" });
    await expect.element(offlineSwitch).toBeDisabled();
  });

  it("prefers connected peer's authoritative self record only when peer status confirms profile and member", async () => {
    setup({ permitted: true });
    mockState.members = [
      { ...makeMembers()[0]!, alwaysOn: true },
      { ...makeMembers()[1]!, environmentId: newEnvId, label: "Connected Laptop", alwaysOn: true },
    ];
    mockState.peerStatuses = new Map([[newEnvId, makeStatus({ memberId: stolenMemberId })]]);
    mockState.peerSelfAlwaysOn = new Map([
      [newEnvId, { memberId: stolenMemberId, alwaysOn: false }],
    ]);

    await using screen = await render(<SyncedMachinesSettings />);
    const peerSwitch = screen.getByRole("switch", { name: "Always-on hub for Connected Laptop" });
    await expect.element(peerSwitch).toBeEnabled();
    await expect.element(peerSwitch).not.toBeChecked();
  });

  it("enforces permissions, policy denial, membership identity checks, and error handling on Always-on toggles", async () => {
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      // Permission denied disables both self and connected peer switches and explains why on hover.
      {
        setup({ permitted: false });
        mockState.members = [
          { ...makeMembers()[0]!, alwaysOn: true },
          {
            ...makeMembers()[1]!,
            environmentId: newEnvId,
            label: "Connected Laptop",
            alwaysOn: true,
          },
        ];
        await using screen = await render(<SyncedMachinesSettings />);
        await expect
          .element(screen.getByRole("switch", { name: "Always-on hub for Workstation" }))
          .toBeDisabled();
        const deniedPeerSwitch = screen.getByRole("switch", {
          name: "Always-on hub for Connected Laptop",
        });
        await expect.element(deniedPeerSwitch).toBeDisabled();
        await userEvent.hover(deniedPeerSwitch);
        await expect
          .element(
            page.getByText(
              "Your session on Connected Laptop does not have permission to update settings.",
            ),
          )
          .toBeVisible();
      }

      // Policy denial on a connected peer disables only that peer's switch.
      {
        setup({ permitted: true });
        mockState.peerManagedPolicy = {
          organization: "Acme Corp",
          lockedSettings: [],
          limits: { sync: { enabled: false } },
        };
        mockState.members = [
          { ...makeMembers()[0]!, alwaysOn: true },
          {
            ...makeMembers()[1]!,
            environmentId: newEnvId,
            label: "Connected Laptop",
            alwaysOn: true,
          },
        ];
        await using screen = await render(<SyncedMachinesSettings />);
        await expect
          .element(screen.getByRole("switch", { name: "Always-on hub for Workstation" }))
          .toBeEnabled();
        await expect
          .element(screen.getByRole("switch", { name: "Always-on hub for Connected Laptop" }))
          .toBeDisabled();
      }

      // Mismatched memberId reported by the connected peer's status disables the peer switch.
      {
        setup({ permitted: true });
        mockState.peerStatuses = new Map([
          [newEnvId, makeStatus({ memberId: ProfileMemberId.make("mem-rejoined-other") })],
        ]);
        mockState.members = [
          { ...makeMembers()[0]!, alwaysOn: true },
          {
            ...makeMembers()[1]!,
            environmentId: newEnvId,
            label: "Connected Laptop",
            alwaysOn: true,
          },
        ];
        await using screen = await render(<SyncedMachinesSettings />);
        const mismatchedPeerSwitch = screen.getByRole("switch", {
          name: "Always-on hub for Connected Laptop",
        });
        await expect.element(mismatchedPeerSwitch).toBeDisabled();
        await userEvent.hover(mismatchedPeerSwitch);
        await expect
          .element(page.getByText("This machine's sync membership changed. Refresh and try again."))
          .toBeVisible();
      }

      // Mismatched memberId/profileId returned by setAlwaysOn and RPC failure both show error toast without flipping.
      {
        setup({ permitted: true });
        mockState.peerStatuses = new Map([[newEnvId, makeStatus({ memberId: stolenMemberId })]]);
        mockState.members = [
          { ...makeMembers()[0]!, alwaysOn: true },
          {
            ...makeMembers()[1]!,
            environmentId: newEnvId,
            label: "Connected Laptop",
            alwaysOn: true,
          },
        ];
        mockState.setAlwaysOn.mockResolvedValueOnce({
          _tag: "Success",
          value: {
            profileId,
            memberId: ProfileMemberId.make("mem-wrong"),
            alwaysOn: false,
          },
        });
        await using screen = await render(<SyncedMachinesSettings />);
        const peerSwitch = screen.getByRole("switch", {
          name: "Always-on hub for Connected Laptop",
        });
        await expect.element(peerSwitch).toBeEnabled();
        await userEvent.click(peerSwitch);
        await expect.element(peerSwitch).toBeChecked();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            title: "Could not update always-on hub setting",
          }),
        );

        toastSpy.mockClear();
        mockState.setAlwaysOn.mockResolvedValueOnce({
          _tag: "Failure",
          cause: new Error("storage_error"),
        });
        await userEvent.click(peerSwitch);
        await expect.element(peerSwitch).toBeChecked();
        expect(mockState.reconcile).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            title: "Could not update always-on hub setting",
          }),
        );
      }
    } finally {
      toastSpy.mockRestore();
    }
  });
});
