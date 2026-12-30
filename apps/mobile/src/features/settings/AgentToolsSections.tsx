import type {
  AgentBrowserUseTarget,
  AgentComputerPermissionMode,
  ServerSettings,
  ServerSettingsPatch,
} from "@onicode/contracts/settings";
import { msg, type Msg, useGT, useMessages } from "gt-react-native";

import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { ComputerProviderRows } from "./components/ComputerProviderRows";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { type ScopedMobileSettingsTarget, uniformMobileSetting } from "./settings-scoped-server";

const BROWSER_USE_TARGET_CHOICES: ReadonlyArray<{
  readonly target: AgentBrowserUseTarget;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    target: "panel",
    label: msg("Browser panel"),
    description: msg(
      "Agents drive their tab in the Browser panel, where you watch and can take over. It needs agent browser access.",
    ),
  },
  {
    target: "isolated",
    label: msg("Its own Chrome"),
    description: msg(
      "Agents get a separate Chrome with its own logins, beside the Browser panel. It needs Chrome or another Chromium browser on the machine that runs the server.",
    ),
  },
  {
    target: "personal",
    label: msg("Your browser"),
    description: msg(
      "Agents work in your own browser, signed in as you, in a window of their own. obu attaches to a browser that allows remote debugging, and otherwise runs your browser on a copy of your profile.",
    ),
  },
];

const COMPUTER_PERMISSION_CHOICES: ReadonlyArray<{
  readonly mode: AgentComputerPermissionMode;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    mode: "standard",
    label: msg("Standard driver approvals"),
    description: msg(
      "The driver refuses to act on system security prompts and asks before it attaches to a signed-in browser profile.",
    ),
  },
  {
    mode: "unrestricted",
    label: msg("Unrestricted"),
    description: msg(
      "The driver runs every action without its own checks, including its guard against instructions hidden in what an app shows.",
    ),
  },
];

/** What agents may drive besides their own tools: a browser through obu, and desktop apps. */
export function AgentToolsSections({
  targets,
  projectSelected,
  disabledFor,
  managedSubtitle,
  write,
}: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly projectSelected: boolean;
  readonly disabledFor: (key: string) => boolean;
  /** Adds who manages a locked setting to its explanation. */
  readonly managedSubtitle: (key: string, subtitle: string) => string;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const reference = targets[0] ?? null;
  const uniform = <K extends keyof ServerSettings>(key: K) => uniformMobileSetting(targets, key);
  return (
    <>
      <SettingsSection title={gt`Browser`}>
        <SettingsSwitchRow
          icon="safari"
          label={gt`Agents browse with obu`}
          subtitle={managedSubtitle(
            "enableAgentBrowserUse",
            gt`Agents read and act on pages with obu, a browser driver built for agents. Applies when the agent session next starts.`,
          )}
          value={uniform("enableAgentBrowserUse")}
          disabled={disabledFor("enableAgentBrowserUse")}
          onValueChange={(value) => write({ enableAgentBrowserUse: value })}
        />
        {projectSelected || uniform("enableAgentBrowserUse") !== true
          ? null
          : BROWSER_USE_TARGET_CHOICES.map((choice) => (
              <SettingsChoiceRow
                key={choice.target}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={uniform("agentBrowserUseTarget") === choice.target}
                separated
                disabled={disabledFor("agentBrowserUseTarget")}
                onPress={() => write({ agentBrowserUseTarget: choice.target })}
              />
            ))}
      </SettingsSection>
      <SettingsSection title={gt`Computer`}>
        <SettingsSwitchRow
          icon="desktopcomputer"
          label={gt`Agent computer access`}
          subtitle={managedSubtitle(
            "enableAgentComputerAccess",
            gt`Allow agents to see and control desktop apps on the machine that runs them.`,
          )}
          value={uniform("enableAgentComputerAccess")}
          disabled={disabledFor("enableAgentComputerAccess")}
          onValueChange={(value) => write({ enableAgentComputerAccess: value })}
        />
        {projectSelected || uniform("enableAgentComputerAccess") !== true
          ? null
          : COMPUTER_PERMISSION_CHOICES.map((choice) => (
              <SettingsChoiceRow
                key={choice.mode}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={uniform("agentComputerPermissionMode") === choice.mode}
                separated
                disabled={disabledFor("agentComputerPermissionMode")}
                onPress={() => write({ agentComputerPermissionMode: choice.mode })}
              />
            ))}
        {/* Instance ids repeat across environments, so the rows need a single one. */}
        {projectSelected ||
        uniform("enableAgentComputerAccess") !== true ||
        targets.length !== 1 ||
        reference === null ? null : (
          <ComputerProviderRows
            environmentId={reference.environment.environmentId}
            access={reference.settings.agentComputerAccessProviders}
            disabled={disabledFor("agentComputerAccessProviders")}
            onChange={(instanceId, value) =>
              write({ agentComputerAccessProviders: { [instanceId]: value } })
            }
          />
        )}
      </SettingsSection>
    </>
  );
}
