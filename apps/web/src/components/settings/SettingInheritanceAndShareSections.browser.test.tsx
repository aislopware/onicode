import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProfileId,
  ProjectId,
  ProviderInstanceId,
  type InstructionsReadResult,
  type ServerProvider,
  type ServerSettings,
} from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TieredInstructionsEditors } from "../InstructionsEditor";
import { ShareSectionsDialog } from "../ShareSectionsDialog";
import { resolveMachineOverrideTarget, SettingInheritance } from "./SettingInheritance";
import { SettingsRow } from "./settingsLayout";
import type { ScopedSettingsTarget } from "./scopedSettings";

const laptopEnvId = EnvironmentId.make("env-laptop");
const desktopEnvId = EnvironmentId.make("env-desktop");
const profileId = ProfileId.make("prof-sync");
const trueAtom = Atom.make(true);
const presentationAtom = Atom.make({
  serverConfig: {
    profileId: null as ProfileId | null,
    environment: { capabilities: { profileSync: true } },
  },
});

const mockProviders = vi.hoisted(() => ({
  byEnvironment: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  primaryManagedPolicy: undefined as
    | { readonly organization: string; readonly lockedSettings: readonly string[] }
    | undefined,
}));

const mockInstructions = vi.hoisted(() => ({
  readData: null as InstructionsReadResult | null,
  profileId: null as ProfileId | null,
  offersSync: true,
  writeShared: vi.fn(),
  writeLocal: vi.fn(),
  repoBindings: [] as ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly repoScopeKey: string | null;
    readonly boundVia: string;
  }>,
  machineOverrides: [] as ReadonlyArray<{
    readonly ns: string;
    readonly key: string;
  }>,
}));

vi.mock("../../state/environments", () => ({
  useEnvironmentProviders: () => mockProviders.byEnvironment,
  usePrimaryEnvironmentId: () => laptopEnvId,
  usePrimaryEnvironment: () => ({ environmentId: laptopEnvId, label: "MacBook Pro" }),
}));

vi.mock("../../state/session", () => ({
  environmentSession: {
    initialConfigValueAtom: () => Atom.make(null),
  },
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (
    environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  ) => new Set(environments.map((environment) => environment.environmentId)),
}));

vi.mock("../../state/managedPolicy", () => ({
  useManagedPolicy: () => mockProviders.primaryManagedPolicy,
}));

vi.mock("./useScopedSettings", () => ({
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: () => presentationAtom,
  },
}));

vi.mock("../../state/instructions", () => ({
  instructionsAvailabilityAtom: () => Atom.make("available"),
  instructionsEnvironment: {
    read: () => ({ kind: "instructionsRead" }),
    write: { tag: "writeLocal", permissionAtom: () => trueAtom },
    writeShared: { tag: "writeShared", permissionAtom: () => trueAtom },
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (request: { readonly kind?: string } | null) => {
    if (request?.kind === "instructionsRead") {
      return {
        data: mockInstructions.readData,
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    if (request?.kind === "profileSyncStatus") {
      return {
        data: { profileId: mockInstructions.profileId },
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
    if (cmd?.tag === "writeShared") return mockInstructions.writeShared;
    if (cmd?.tag === "writeLocal") return mockInstructions.writeLocal;
    return vi.fn().mockResolvedValue({ _tag: "Success", value: {} });
  },
}));

vi.mock("../../state/profileSync", () => ({
  offersProfileSync: () => mockInstructions.offersSync,
  profileSyncMachineOverridesListAtom: () =>
    Atom.make([AsyncResult.success({ overrides: mockInstructions.machineOverrides })]),
  repoBindingsListAtom: () =>
    Atom.make([AsyncResult.success({ bindings: mockInstructions.repoBindings })]),
  profileSyncEnvironment: {
    status: () => ({ kind: "profileSyncStatus" }),
    environmentProfileIdMapAtom: () =>
      Atom.make(
        new Map([
          [laptopEnvId, profileId],
          [desktopEnvId, profileId],
        ]),
      ),
    setMachineOverride: { permissionAtom: () => trueAtom },
    resetToShared: { permissionAtom: () => trueAtom },
  },
}));

function makeEnvironment(
  settings: ServerSettings,
  managedPolicy?: { readonly organization: string; readonly lockedSettings: readonly string[] },
  options?: { readonly environmentId?: EnvironmentId; readonly label?: string },
) {
  return {
    environmentId: options?.environmentId ?? laptopEnvId,
    label: options?.label ?? "MacBook Pro",
    displayUrl: "http://127.0.0.1:3773",
    serverConfig: {
      profileId,
      settings,
      ...(managedPolicy ? { managedPolicy } : {}),
      environment: {
        platform: "darwin" as const,
        capabilities: { profileSync: true },
      },
    } as never,
  };
}

function makeTarget(
  settings: ServerSettings,
  options?: { readonly environmentId?: EnvironmentId; readonly label?: string },
): ScopedSettingsTarget {
  return {
    environmentId: options?.environmentId ?? laptopEnvId,
    projectId: null,
    label: options?.label ?? "MacBook Pro",
    settings,
    sources: {
      defaultModelSelection: "environment",
    } as never,
  };
}

describe("SettingInheritance with Profile Sync", () => {
  it("shows active precedence tiers, unavailable-model fallback notice, and per-row override toggles", async () => {
    const modelSelection = {
      instanceId: ProviderInstanceId.make("anthropic-work"),
      model: "claude-opus-4-6",
    };
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: modelSelection,
      providerInstances: {
        [ProviderInstanceId.make("anthropic-work")]: {
          driver: "claudeAgent",
          displayName: "Anthropic Work",
          enabled: false,
        } as never,
      },
    };
    mockProviders.byEnvironment = new Map([[laptopEnvId, []]]);

    const onSetMachineOverride = vi.fn();
    const onResetToShared = vi.fn();

    await using screen = await render(
      <SettingInheritance
        state="inherited"
        summary="Inherited from shared profile"
        targets={[makeTarget(settings)]}
        environments={[makeEnvironment(settings)]}
        keys={["defaultModelSelection"]}
        onSetMachineOverride={onSetMachineOverride}
        onResetToShared={onResetToShared}
      />,
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: /Inherited from shared profile\. Show where this value comes from/,
      }),
    );

    await expect
      .element(page.getByRole("listitem").filter({ hasText: "Shared profile" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("listitem").filter({ hasText: "This machine" }))
      .toBeVisible();
    await expect
      .element(
        page.getByText(
          "Shared profile: claude-opus-4-6 (unavailable here: Anthropic Work not set up)",
        ),
      )
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "This machine" }));
    expect(onSetMachineOverride).toHaveBeenCalledExactlyOnceWith(
      laptopEnvId,
      "defaultModelSelection",
      { ns: "settings", key: "defaultModelSelection", scope: "machine" },
    );

    await screen.rerender(
      <SettingInheritance
        state="overridden"
        summary="Overridden on this machine"
        targets={[makeTarget(settings)]}
        environments={[makeEnvironment(settings)]}
        keys={["defaultModelSelection"]}
        machineOverrideKeysByEnvironment={
          new Map([[laptopEnvId, new Set(["defaultModelSelection"])]])
        }
        onSetMachineOverride={onSetMachineOverride}
        onResetToShared={onResetToShared}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Reset to shared" }));
    expect(onResetToShared).toHaveBeenCalledExactlyOnceWith(laptopEnvId, "defaultModelSelection", {
      ns: "settings",
      key: "defaultModelSelection",
      scope: "machine",
    });
  });

  it("scopes managed-policy provenance to the row field while keeping whole-key override locks", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits",
        followChangeRequestTemplates: false,
      },
    };
    const siblingLockedEnv = makeEnvironment(settings, {
      organization: "Acme",
      lockedSettings: ["sourceControlWritingStyle.mode"],
    });
    await using screen = await render(
      <SettingInheritance
        state="environment"
        summary="Set on the environment"
        targets={[makeTarget(settings)]}
        environments={[siblingLockedEnv]}
        keys={["sourceControlWritingStyle"]}
        field="followChangeRequestTemplates"
      />,
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: /Set on the environment\. Show where this value comes from/,
      }),
    );

    await expect.element(page.getByText(/Managed policy \(Acme\)/)).not.toBeInTheDocument();
    // Profile Sync overrides apply to the whole setting key, so a sibling lock still blocks them.
    await expect
      .element(page.getByRole("button", { name: "This machine" }))
      .not.toBeInTheDocument();

    const fieldLockedEnv = makeEnvironment(settings, {
      organization: "Acme",
      lockedSettings: ["sourceControlWritingStyle.followChangeRequestTemplates"],
    });
    await screen.rerender(
      <SettingInheritance
        state="environment"
        summary="Set on the environment"
        targets={[makeTarget(settings)]}
        environments={[fieldLockedEnv]}
        keys={["sourceControlWritingStyle"]}
        field="followChangeRequestTemplates"
      />,
    );

    await expect.element(page.getByText("Managed policy (Acme)")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "This machine" }))
      .not.toBeInTheDocument();

    await screen.rerender(
      <SettingInheritance
        state="environment"
        summary="Set on the environment"
        targets={[makeTarget(settings)]}
        environments={[siblingLockedEnv]}
        keys={["sourceControlWritingStyle"]}
        field={["mode", "customInstructions"]}
      />,
    );

    await expect.element(page.getByText("Managed policy (Acme)")).toBeVisible();

    const unlockedEnv = makeEnvironment(settings, {
      organization: "Acme",
      lockedSettings: [],
    });
    await screen.rerender(
      <SettingInheritance
        state="environment"
        summary="Set on the environment"
        targets={[makeTarget(settings)]}
        environments={[unlockedEnv]}
        keys={["sourceControlWritingStyle"]}
        field="followChangeRequestTemplates"
      />,
    );

    await expect.element(page.getByRole("button", { name: "This machine" })).toBeVisible();
    await expect.element(page.getByText(/Managed policy \(Acme\)/)).not.toBeInTheDocument();
  });

  it("groups multi-environment SettingInheritance by the selected setting field rather than sibling fields", async () => {
    const laptopSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "repo_conventions",
        customInstructions: "",
        followChangeRequestTemplates: true,
      },
    };
    const desktopSameField: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits",
        customInstructions: "Keep commits short.",
        followChangeRequestTemplates: true,
      },
    };
    const desktopDifferentField: ServerSettings = {
      ...desktopSameField,
      sourceControlWritingStyle: {
        ...desktopSameField.sourceControlWritingStyle,
        followChangeRequestTemplates: false,
      },
    };

    const onSetMachineOverride = vi.fn();
    const laptopEnv = makeEnvironment(
      laptopSettings,
      {
        organization: "Acme",
        lockedSettings: ["sourceControlWritingStyle.mode"],
      },
      {
        environmentId: laptopEnvId,
        label: "MacBook Pro",
      },
    );
    const desktopSameEnv = makeEnvironment(desktopSameField, undefined, {
      environmentId: desktopEnvId,
      label: "Mac Studio",
    });
    await using screen = await render(
      <SettingInheritance
        state="default"
        summary="Built-in default"
        targets={[
          makeTarget(laptopSettings, { environmentId: laptopEnvId, label: "MacBook Pro" }),
          makeTarget(desktopSameField, { environmentId: desktopEnvId, label: "Mac Studio" }),
        ]}
        environments={[laptopEnv, desktopSameEnv]}
        keys={["sourceControlWritingStyle"]}
        field="followChangeRequestTemplates"
        onSetMachineOverride={onSetMachineOverride}
      />,
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: /Built-in default\. Show where this value comes from/,
      }),
    );

    await expect.element(page.getByText("Same on all machines")).toBeVisible();
    // Even though the group's first member is blocked by a sibling managed lock, the unlocked
    // member still keeps its own machine-override action bound to its environmentId.
    await expect.element(page.getByText("Mac Studio")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "This machine" }));
    expect(onSetMachineOverride).toHaveBeenCalledExactlyOnceWith(
      desktopEnvId,
      "sourceControlWritingStyle",
      { ns: "settings", key: "sourceControlWritingStyle", scope: "machine" },
    );

    const desktopDiffEnv = makeEnvironment(desktopDifferentField, undefined, {
      environmentId: desktopEnvId,
      label: "Mac Studio",
    });
    await screen.rerender(
      <SettingInheritance
        state="mixed"
        summary="Mixed across selected environments"
        targets={[
          makeTarget(laptopSettings, { environmentId: laptopEnvId, label: "MacBook Pro" }),
          makeTarget(desktopDifferentField, { environmentId: desktopEnvId, label: "Mac Studio" }),
        ]}
        environments={[laptopEnv, desktopDiffEnv]}
        keys={["sourceControlWritingStyle"]}
        field="followChangeRequestTemplates"
      />,
    );

    await expect.element(page.getByText("Same on all machines")).not.toBeInTheDocument();
    await expect.element(page.getByText("MacBook Pro")).toBeVisible();
    await expect.element(page.getByText("Mac Studio")).toBeVisible();
  });

  it("scopes SettingsRow managed-policy lock checks to settingField without blocking sibling subfields", async () => {
    using _resetPolicy = {
      [Symbol.dispose]() {
        mockProviders.primaryManagedPolicy = undefined;
      },
    };
    const onToggle = vi.fn();
    mockProviders.primaryManagedPolicy = {
      organization: "Acme",
      lockedSettings: ["sourceControlWritingStyle.mode"],
    };
    await using screen = await render(
      <SettingsRow
        serverScoped
        title="Follow pull request templates"
        settingKeys={["sourceControlWritingStyle"]}
        settingField="followChangeRequestTemplates"
        control={
          <button type="button" onClick={onToggle}>
            Toggle templates
          </button>
        }
      />,
    );

    const toggleButton = screen.getByRole("button", { name: "Toggle templates" });
    expect(toggleButton.element().closest("[inert]")).toBeNull();
    await userEvent.click(toggleButton);
    expect(onToggle).toHaveBeenCalledTimes(1);

    mockProviders.primaryManagedPolicy = {
      organization: "Acme",
      lockedSettings: ["sourceControlWritingStyle.followChangeRequestTemplates"],
    };
    await screen.rerender(
      <SettingsRow
        serverScoped
        title="Follow pull request templates"
        settingKeys={["sourceControlWritingStyle"]}
        settingField="followChangeRequestTemplates"
        control={
          <button type="button" onClick={onToggle}>
            Toggle templates
          </button>
        }
      />,
    );

    expect(screen.container.querySelector("[inert] button")?.textContent).toBe("Toggle templates");

    mockProviders.primaryManagedPolicy = {
      organization: "Acme",
      lockedSettings: ["sourceControlWritingStyle"],
    };
    await screen.rerender(
      <SettingsRow
        serverScoped
        title="Follow pull request templates"
        settingKeys={["sourceControlWritingStyle"]}
        settingField="followChangeRequestTemplates"
        control={
          <button type="button" onClick={onToggle}>
            Toggle templates
          </button>
        }
      />,
    );

    expect(screen.container.querySelector("[inert] button")?.textContent).toBe("Toggle templates");
  });
});

describe("ShareSectionsDialog", () => {
  it("auto-unticks machine-specific headings and moves only checked sections to All my machines", async () => {
    const localText = [
      "## Coding style",
      "Prefer concise TypeScript and strict types.",
      "",
      "## Local SSH access",
      "Connect with ssh dev@10.0.1.42 using ~/keys/laptop.pem.",
      "",
      "## Local workspace paths",
      "Scratch checkouts live under /Users/alex/scratch.",
    ].join("\n");

    const onApply = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();

    await using _screen = await render(
      <ShareSectionsDialog
        open
        localText={localText}
        sharedText="## Existing shared rule\nAlways write tests."
        onClose={onClose}
        onApply={onApply}
      />,
    );

    const codingStyleCheckbox = page.getByRole("checkbox", { name: /Coding style/ });
    const sshCheckbox = page.getByRole("checkbox", { name: /Local SSH access/ });
    const pathsCheckbox = page.getByRole("checkbox", { name: /Local workspace paths/ });

    await expect.element(codingStyleCheckbox).toBeChecked();
    await expect.element(sshCheckbox).not.toBeChecked();
    await expect.element(pathsCheckbox).not.toBeChecked();
    await expect
      .element(page.getByText("Machine-specific: IP address, ssh, local path"))
      .toBeVisible();
    await expect.element(page.getByText("Machine-specific: local path")).toBeVisible();

    await userEvent.click(
      page.getByRole("button", { name: /Move 1 section\(s\) to All my machines/ }),
    );

    expect(onApply).toHaveBeenCalledTimes(1);
    const applied = onApply.mock.calls[0]?.[0] as {
      readonly nextSharedText: string;
      readonly nextLocalText: string;
    };
    expect(applied.nextSharedText).toContain("## Existing shared rule");
    expect(applied.nextSharedText).toContain("## Coding style");
    expect(applied.nextSharedText).not.toContain("10.0.1.42");
    expect(applied.nextLocalText).toContain("## Local SSH access");
    expect(applied.nextLocalText).toContain("## Local workspace paths");
    expect(applied.nextLocalText).not.toContain("## Coding style");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("TieredInstructionsEditors", () => {
  it("renders empty All my machines editor and Share sections button on a joined profile even when data.shared is undefined", async () => {
    mockInstructions.offersSync = true;
    mockInstructions.profileId = profileId;
    mockInstructions.readData = {
      environment: {
        scope: { type: "environment" },
        text: "## Style\nUse pnpm.",
        updatedAt: "2026-12-09T09:00:00.000Z",
        bytes: 18,
      },
      warnBytes: 32_768,
    };
    mockInstructions.writeShared.mockReset().mockResolvedValue({
      _tag: "Success",
      value: {
        entry: {
          scope: { type: "shared" },
          text: "Prefer concise replies.",
          updatedAt: "2026-12-09T10:00:00.000Z",
          bytes: 23,
        },
        oversized: false,
      },
    });

    await using screen = await render(
      <TieredInstructionsEditors environmentId={laptopEnvId} projectId={null} />,
    );

    await expect.element(screen.getByRole("heading", { name: "All my machines" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Share sections/ })).toBeVisible();

    await userEvent.fill(
      screen.getByRole("textbox", { name: "All my machines" }),
      "Prefer concise replies.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }).first());

    expect(mockInstructions.writeShared).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopEnvId,
      input: {
        scope: { type: "shared" },
        text: "Prefer concise replies.",
        expectedUpdatedAt: null,
      },
    });
  });

  it("resolves override targets for Class A shared, Class B settings-exec, and bound-repo shared/exec settings", () => {
    const repoProjectId = ProjectId.make("proj-bound");
    const repoKey = "github.com/aislopware/onicode";

    expect(resolveMachineOverrideTarget("defaultModelSelection", null, null)).toEqual({
      ns: "settings",
      key: "defaultModelSelection",
      scope: "machine",
    });
    expect(resolveMachineOverrideTarget("defaultProjectScripts", null, null)).toEqual({
      ns: "settings-exec",
      key: "defaultProjectScripts",
      scope: "machine",
    });
    expect(resolveMachineOverrideTarget("worktreeCleanup", null, null)).toBeNull();
    expect(resolveMachineOverrideTarget("defaultModelSelection", repoProjectId, repoKey)).toEqual({
      ns: "repo-settings",
      key: repoKey,
      scope: "checkout",
    });
    expect(resolveMachineOverrideTarget("defaultProjectScripts", repoProjectId, repoKey)).toEqual({
      ns: "repo-exec",
      key: `${repoKey}/defaultProjectScripts`,
      scope: "checkout",
    });
    expect(resolveMachineOverrideTarget("defaultModelSelection", repoProjectId, null)).toBeNull();
  });

  it("exposes local override controls for Class B settings-exec rows", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultProjectScripts: [
        { id: "dev", name: "Dev", command: "vp run dev", icon: "play", runOnWorktreeCreate: false },
      ],
    };
    const onSetMachineOverride = vi.fn();

    await using screen = await render(
      <SettingInheritance
        state="inherited"
        summary="Inherited from shared profile"
        targets={[makeTarget(settings)]}
        environments={[makeEnvironment(settings)]}
        keys={["defaultProjectScripts"]}
        onSetMachineOverride={onSetMachineOverride}
      />,
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: /Inherited from shared profile\. Show where this value comes from/,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "This machine" }));

    expect(onSetMachineOverride).toHaveBeenCalledExactlyOnceWith(
      laptopEnvId,
      "defaultProjectScripts",
      { ns: "settings-exec", key: "defaultProjectScripts", scope: "machine" },
    );
  });

  it("does not cross-contaminate repo-exec checkout overrides with repo-settings overrides", async () => {
    const repoProjectId = ProjectId.make("proj-repo");
    const repoKey = "github.com/aislopware/onicode";
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultProjectScripts: [
        { id: "dev", name: "Dev", command: "vp run dev", icon: "play", runOnWorktreeCreate: false },
      ],
    };
    const onSetMachineOverride = vi.fn();
    mockInstructions.repoBindings = [
      { projectId: repoProjectId, repoScopeKey: repoKey, boundVia: "auto" },
    ];
    mockInstructions.machineOverrides = [{ ns: "repo-settings", key: repoKey }];

    try {
      await using screen = await render(
        <SettingInheritance
          state="inherited"
          summary="Inherited from shared repo"
          targets={[
            {
              ...makeTarget(settings),
              projectId: repoProjectId,
              label: "onicode",
            },
          ]}
          environments={[makeEnvironment(settings)]}
          keys={["defaultProjectScripts"]}
          onSetMachineOverride={onSetMachineOverride}
        />,
      );

      await userEvent.click(
        screen.getByRole("button", {
          name: /Inherited from shared repo\. Show where this value comes from/,
        }),
      );
      // Because repo-settings/<repo> does not override repo-exec/<repo>/defaultProjectScripts,
      // the checkout button must stay "This checkout" rather than falsely showing "Reset to shared".
      await userEvent.click(screen.getByRole("button", { name: "This checkout" }));
      expect(onSetMachineOverride).toHaveBeenCalledExactlyOnceWith(
        laptopEnvId,
        "defaultProjectScripts",
        { ns: "repo-exec", key: `${repoKey}/defaultProjectScripts`, scope: "checkout" },
      );
    } finally {
      mockInstructions.repoBindings = [];
      mockInstructions.machineOverrides = [];
    }
  });

  it("renders empty This repo, all machines editor for bound checkouts on a joined profile and hides synced editors when unjoined", async () => {
    const repoProjectId = ProjectId.make("proj-repo");
    mockInstructions.offersSync = true;
    mockInstructions.profileId = profileId;
    mockInstructions.readData = {
      environment: {
        scope: { type: "environment" },
        text: "",
        updatedAt: null,
        bytes: 0,
      },
      project: {
        scope: { type: "project", projectId: repoProjectId },
        text: "",
        updatedAt: null,
        bytes: 0,
      },
      repoScopeKey: "github.com/aislopware/onicode",
      warnBytes: 32_768,
    };

    await using screen = await render(
      <TieredInstructionsEditors environmentId={laptopEnvId} projectId={repoProjectId} />,
    );

    await expect
      .element(screen.getByRole("heading", { name: "This repo, all machines" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("textbox", { name: "This repo, all machines" }))
      .toBeVisible();

    mockInstructions.profileId = null;
    mockInstructions.readData = {
      environment: {
        scope: { type: "environment" },
        text: "Local rule.",
        updatedAt: "2026-12-09T09:00:00.000Z",
        bytes: 11,
      },
      warnBytes: 32_768,
    };
    await screen.rerender(
      <TieredInstructionsEditors environmentId={laptopEnvId} projectId={null} />,
    );

    await expect
      .element(screen.getByRole("heading", { name: "All my machines" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Share sections/ }))
      .not.toBeInTheDocument();
  });
});
