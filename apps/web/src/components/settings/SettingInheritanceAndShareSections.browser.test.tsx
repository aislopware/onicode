import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProfileId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@onicode/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ShareSectionsDialog } from "../ShareSectionsDialog";
import { SettingInheritance } from "./SettingInheritance";
import type { ScopedSettingsTarget } from "./scopedSettings";

const laptopEnvId = EnvironmentId.make("env-laptop");
const profileId = ProfileId.make("prof-sync");
const trueAtom = Atom.make(true);

const mockProviders = vi.hoisted(() => ({
  byEnvironment: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
}));

vi.mock("../../state/environments", () => ({
  useEnvironmentProviders: () => mockProviders.byEnvironment,
}));

vi.mock("../../state/profileSync", () => ({
  offersProfileSync: () => true,
  profileSyncMachineOverridesListAtom: () => Atom.make([]),
  repoBindingsListAtom: () => Atom.make([]),
  profileSyncEnvironment: {
    environmentProfileIdMapAtom: () => Atom.make(new Map([[laptopEnvId, profileId]])),
    setMachineOverride: { permissionAtom: () => trueAtom },
    resetToShared: { permissionAtom: () => trueAtom },
  },
}));

function makeEnvironment(settings: ServerSettings) {
  return {
    environmentId: laptopEnvId,
    label: "MacBook Pro",
    displayUrl: "http://127.0.0.1:3773",
    serverConfig: {
      profileId,
      settings,
      environment: {
        platform: "darwin" as const,
        capabilities: { profileSync: true },
      },
    } as never,
  };
}

function makeTarget(settings: ServerSettings): ScopedSettingsTarget {
  return {
    environmentId: laptopEnvId,
    projectId: null,
    label: "MacBook Pro",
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
    expect(onResetToShared).toHaveBeenCalledExactlyOnceWith(laptopEnvId, "defaultModelSelection");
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
