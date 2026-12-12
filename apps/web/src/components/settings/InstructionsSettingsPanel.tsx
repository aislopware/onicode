import type { EnvironmentId } from "@onicode/contracts";
import { T, useGT } from "gt-react";

import {
  InstructionsAvailabilityNotice,
  TieredInstructionsEditors,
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
  const { scope, environment } = useSettingsScope();
  const environmentId =
    scope.kind === "environment" || scope.kind === "project" || scope.kind === "checkout"
      ? (scope.environmentId ?? environment?.environmentId ?? null)
      : (environment?.environmentId ?? null);
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("instructions")}
        description={gt`Every agent reads these at the start of each conversation. Shared instructions sync across your profile; machine and checkout instructions stay local.`}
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
        <TieredInstructionsEditors environmentId={environmentId} projectId={null} />
      </div>
    );
  }
  const members = scope.members.filter((member) => member.environmentId === environmentId);
  return (
    <>
      {members.map((member) => (
        <div key={member.id} className="p-4">
          <TieredInstructionsEditors
            environmentId={environmentId}
            projectId={member.id}
            checkoutLabel={
              members.length > 1
                ? `${scope.group.displayName} · ${settingsScopeCheckoutLabel(member, members)}`
                : scope.group.displayName
            }
          />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2 p-4">
        <p className="me-auto text-ui text-muted-foreground">
          <T>Instructions for all projects apply before repository and checkout instructions.</T>
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            selectScope(
              scope.kind === "checkout" ||
                (scope.kind === "project" && scope.environmentId !== null)
                ? { machine: environmentId }
                : {},
            )
          }
        >
          <T>Edit instructions for all projects</T>
        </Button>
      </div>
    </>
  );
}
