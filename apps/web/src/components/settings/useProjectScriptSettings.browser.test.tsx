import { act, render } from "../../../test/render";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { NewProjectScriptInput } from "../projectScriptEditor";

const session = vi.hoisted(() => ({ scopes: new Set<string>() }));
const commands = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (_environmentId, scope) => session.scopes.has(scope),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: "updateSettings",
      upsertKeybinding: "upsertKeybinding",
      removeKeybinding: "removeKeybinding",
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: keyof typeof commands) => commands[command]) as never,
}));

import { useProjectScriptSettings } from "./useProjectScriptSettings";

const environmentId = EnvironmentId.make("remote");
const lint: ProjectScript = {
  id: "lint",
  name: "Lint",
  command: "vp lint",
  icon: "lint",
  runOnWorktreeCreate: false,
};
const lintBinding: ResolvedKeybindingsConfig = [
  {
    command: "script.lint.run",
    shortcut: {
      key: "k",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    },
  },
];
const input: NewProjectScriptInput = {
  name: lint.name,
  command: lint.command,
  icon: lint.icon,
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  previewUrl: null,
  autoOpenPreview: false,
};

type ProjectScriptSettings = ReturnType<typeof useProjectScriptSettings>;

function Probe(props: {
  targets: Parameters<typeof useProjectScriptSettings>[0];
  onResult: (settings: ProjectScriptSettings) => void;
}) {
  props.onResult(useProjectScriptSettings(props.targets));
  return null;
}

async function renderSettings(
  keybindings: ResolvedKeybindingsConfig,
  scope: "project" | "environment" = "project",
  scripts: readonly ProjectScript[] = [lint],
) {
  let settings: ProjectScriptSettings | undefined;
  const screen = await render(
    <Probe
      targets={[
        {
          environmentId,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultProjectScripts: scope === "environment" ? scripts : [],
          },
          keybindings,
          ...(scope === "project" ? { project: { id: ProjectId.make("project"), scripts } } : {}),
        },
      ]}
      onResult={(next) => (settings = next)}
    />,
  );
  return {
    ...screen,
    get settings() {
      return settings!;
    },
  };
}

async function submitInAct(
  submit: ProjectScriptSettings["submit"],
  changes: Partial<NewProjectScriptInput>,
) {
  let result: Awaited<ReturnType<typeof submit>> | undefined;
  await act(async () => {
    result = await submit(lint.id, { ...input, ...changes });
  });
  return result!;
}
function setup(
  scopes: readonly AuthEnvironmentScope[] = [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
) {
  vi.clearAllMocks();
  session.scopes = new Set(scopes);
  for (const command of Object.values(commands))
    command.mockResolvedValue(AsyncResult.success(undefined));
  commands.updateSettings.mockResolvedValue(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
}

describe("useProjectScriptSettings", () => {
  it.each(["project", "environment"] as const)(
    "preserves the shortcut for %s action name and command edits",
    async (scope) => {
      setup();
      await using screen = await renderSettings(lintBinding, scope);
      const { submit } = screen.settings;
      const changes = { name: "Lint and fix", command: "vp lint --fix" };

      const result = await submitInAct(submit, changes);

      expect(result._tag).toBe("Success");
      const scripts = [expect.objectContaining({ id: lint.id, ...changes })];
      expect(commands.updateSettings).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          patch:
            scope === "project"
              ? {
                  projectSettingsOverrideKeys: {
                    project: {
                      set: { defaultProjectScripts: scripts },
                      unset: [],
                    },
                  },
                }
              : { defaultProjectScripts: scripts },
        },
      });
      expect(commands.removeKeybinding).not.toHaveBeenCalled();
      expect(commands.upsertKeybinding).not.toHaveBeenCalled();
    },
  );

  it("lets a settings-only connection reset a project's actions but not save them", async () => {
    setup([AuthSettingsWriteScope]);
    await using screen = await renderSettings(lintBinding);

    expect((await submitInAct(screen.settings.submit, { name: "Fix" }))._tag).toBe("Failure");
    expect(commands.updateSettings).not.toHaveBeenCalled();

    await act(async () => {
      await screen.settings.persist(() => null);
    });
    expect(commands.updateSettings).toHaveBeenCalledOnce();
  });

  it.each(["delete", "reset"] as const)(
    "removes the shortcut once when %s clears the action from every checkout",
    async (change) => {
      setup();
      const checkouts = [ProjectId.make("checkout-a"), ProjectId.make("checkout-b")];
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: Object.fromEntries(
          checkouts.map((id) => [id, { defaultProjectScripts: [lint] }]),
        ),
      };
      let saved: ServerSettings = settings;
      commands.updateSettings.mockImplementation(
        async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
          AsyncResult.success((saved = applyServerSettingsPatch(saved, input.patch))),
      );
      let hook: ProjectScriptSettings | undefined;
      await using _screen = await render(
        <Probe
          targets={checkouts.map((id) => ({
            environmentId,
            settings,
            keybindings: lintBinding,
            project: { id, scripts: [] },
          }))}
          onResult={(next) => (hook = next)}
        />,
      );

      await act(async () => {
        await (change === "delete"
          ? hook!.persist((current) => current.filter(({ id }) => id !== lint.id), lint.id, null)
          : hook!.persist(() => null));
      });

      expect(commands.updateSettings).toHaveBeenCalledTimes(2);
      expect(commands.removeKeybinding).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: expect.objectContaining({ command: "script.lint.run" }),
      });
    },
  );
});
