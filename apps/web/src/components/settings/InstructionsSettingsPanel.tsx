import type { EnvironmentId } from "@onicode/contracts";
import { T, useGT } from "gt-react";

import {
  InstructionsAvailabilityNotice,
  InstructionsEditor,
  useInstructionsAvailability,
} from "../InstructionsEditor";
import { Button } from "../ui/button";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeCheckoutLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

export function InstructionsSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope } = useSettingsScope();
  // The page picks one environment, so every scope it reaches here names one.
  const environmentId =
    scope.kind === "environment" || scope.kind === "project" || scope.kind === "checkout"
      ? scope.environmentId
      : null;
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("instructions")}
        description={gt`Every agent reads these at the start of each conversation. A project's instructions apply to its threads only.`}
      >
        {environmentId === null ? (
          <div className="p-4">
            <p role="status" className="text-sm text-muted-foreground">
              <T>Connect an environment to edit its instructions.</T>
            </p>
          </div>
        ) : (
          <InstructionsScopes environmentId={environmentId} />
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function InstructionsScopes({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { scope, selectScope } = useSettingsScope();
  const availability = useInstructionsAvailability(environmentId);
  if (availability !== "available") {
    return (
      <div className="p-4">
        <InstructionsAvailabilityNotice availability={availability} />
      </div>
    );
  }
  if (scope.kind !== "project" && scope.kind !== "checkout") {
    return (
      <div className="p-4">
        <InstructionsEditor
          environmentId={environmentId}
          projectId={null}
          title={gt`All projects`}
          description={gt`Every agent on this environment gets these. To add some for one project, choose it above.`}
        />
      </div>
    );
  }
  const members = scope.members.filter((member) => member.environmentId === environmentId);
  return (
    <>
      {members.map((member) => (
        <div key={member.id} className="p-4">
          <InstructionsEditor
            environmentId={environmentId}
            projectId={member.id}
            title={
              members.length > 1
                ? `${scope.group.displayName} · ${settingsScopeCheckoutLabel(member, members)}`
                : scope.group.displayName
            }
            description={gt`Only this project's threads get these, after the instructions for all projects.`}
          />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2 p-4">
        <p className="me-auto text-ui text-muted-foreground">
          <T>Instructions for all projects on this environment apply here too.</T>
        </p>
        <Button size="sm" variant="outline" onClick={() => selectScope({ machine: environmentId })}>
          <T>Edit instructions for all projects</T>
        </Button>
      </div>
    </>
  );
}
