import { scopeProjectRef } from "@onicode/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { create } from "zustand";

import { useProject } from "../state/entities";
import {
  InstructionsAvailabilityNotice,
  InstructionsEditor,
  useInstructionsAvailability,
} from "./InstructionsEditor";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

interface InstructionsDialogTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}

const useInstructionsDialog = create<{ target: InstructionsDialogTarget | null }>(() => ({
  target: null,
}));

/** Opens the instructions of `projectId`, when given, and of its whole environment. */
export function openInstructionsDialog(target: InstructionsDialogTarget) {
  useInstructionsDialog.setState({ target });
}

const closeInstructionsDialog = () => useInstructionsDialog.setState({ target: null });

export function InstructionsDialogHost() {
  const target = useInstructionsDialog((state) => state.target);
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) closeInstructionsDialog();
      }}
    >
      <DialogPopup className="sm:max-w-2xl">
        {target !== null ? (
          <InstructionsDialogContent
            key={`${target.environmentId}:${target.projectId}`}
            target={target}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function InstructionsDialogContent({ target }: { readonly target: InstructionsDialogTarget }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, projectId } = target;
  const availability = useInstructionsAvailability(environmentId);
  const project = useProject(projectId === null ? null : scopeProjectRef(environmentId, projectId));
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Instructions</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Every agent reads these at the start of each conversation. A project's instructions
            apply to its threads only.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {availability !== "available" ? (
          <InstructionsAvailabilityNotice availability={availability} />
        ) : (
          <div className="flex flex-col gap-8">
            {projectId !== null ? (
              <InstructionsEditor
                environmentId={environmentId}
                projectId={projectId}
                title={project?.title ?? gt`This project`}
                description={gt`Only this project's threads get these, after the instructions for all projects.`}
              />
            ) : null}
            <InstructionsEditor
              environmentId={environmentId}
              projectId={null}
              title={gt`All projects`}
              description={gt`Every agent on this environment gets these.`}
            />
          </div>
        )}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            closeInstructionsDialog();
            void navigate({ to: "/settings/instructions", search: { machine: environmentId } });
          }}
        >
          <T>Open in Settings</T>
        </Button>
      </DialogFooter>
    </>
  );
}
