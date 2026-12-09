import {
  EnvironmentId,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  type ProfileSyncMemberSummary,
  type ProfileSyncStatus,
} from "@onicode/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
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
  members: [] as ReadonlyArray<ProfileSyncMemberSummary>,
  removeMember: vi.fn(),
  reconcile: vi.fn(),
  configureRelay: vi.fn(),
  exportBackup: vi.fn(),
  importBackup: vi.fn(),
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
  mockState.members = makeMembers();
  mockState.profileIds = new Map([
    [laptopEnvId, profileId],
    [newEnvId, null],
  ]);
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
        environment: { capabilities: { profileSync: true } },
      },
    },
    {
      environmentId: newEnvId,
      label: "New Mac Mini",
      connection: { phase: "connected" },
      serverConfig: {
        profileId: null,
        environment: { capabilities: { profileSync: true } },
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
    offersProfileSync: () => true,
    useProfileSyncAttentionSummary: () => ({
      buckets: [],
      joinedEnvironments: [],
      totalCount: 0,
      pendingApprovalCount: 0,
      hasCritical: false,
    }),
    profileSyncEnvironment: {
      status: () => ({ kind: "status" }),
      members: () => ({ kind: "members" }),
      attention: () => ({ kind: "attention" }),
      repoBindings: () => ({ kind: "repoBindings" }),
      history: Object.assign(() => ({ kind: "history" }), {
        permissionAtom: () => (mockState.permitted ? permittedAtom : deniedAtom),
      }),
      environmentProfileIdMapAtom: () => Atom.make(mockState.profileIds),
      reconcile: makeCmd("reconcile"),
      create: makeCmd("create"),
      prepareJoin: makeCmd("prepareJoin"),
      admit: makeCmd("admit"),
      completeJoin: makeCmd("completeJoin"),
      removeMember: makeCmd("removeMember"),
      leave: makeCmd("leave"),
      startCleanEpoch: makeCmd("startCleanEpoch"),
      configureRelay: makeCmd("configureRelay"),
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
    await expect.element(screen.getByText("SSH tunnel")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Add machine/ }));
    await expect.element(page.getByText("Add machine to sync profile")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Admit & join" })).toBeEnabled();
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

    await expect.element(screen.getByText("Blind pipe")).toBeVisible();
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
});
