import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type { AgentInstructionsEntry, EnvironmentId, ProjectId } from "@onicode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useFormattingLocale } from "../i18n/I18nProvider";
import { cn } from "../lib/utils";
import {
  instructionsAvailabilityAtom,
  instructionsEnvironment,
  type InstructionsAvailability,
} from "../state/instructions";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import {
  initialInstructionsEditorState,
  instructionsDraftStatus,
  instructionsSaveFailure,
  observeInstructionsEntry,
  savedInstructionsEditorState,
  type InstructionsSaveFailure,
} from "./InstructionsEditor.logic";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export function useInstructionsAvailability(environmentId: EnvironmentId) {
  return useAtomValue(instructionsAvailabilityAtom(environmentId));
}

/** Why this client cannot edit an environment's instructions; nothing when it can. */
export function InstructionsAvailabilityNotice({
  availability,
}: {
  readonly availability: InstructionsAvailability;
}) {
  if (availability === "available") return null;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {availability === "connecting" ? (
        <T>Connect to this environment to see its instructions.</T>
      ) : availability === "unsupported" ? (
        <T>
          This environment's server does not keep instructions. Update Onicode on it to use them.
        </T>
      ) : (
        <T>
          This connection lacks permission to manage providers on this environment, which
          instructions need.
        </T>
      )}
    </p>
  );
}

/**
 * One scope's instructions: the environment's when `projectId` is null, else that project's.
 * Render only where `useInstructionsAvailability` is "available".
 */
export function InstructionsEditor({
  environmentId,
  projectId,
  title,
  description,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly title: string;
  readonly description: string;
}) {
  const m = useMessages();
  const headingId = useId();
  const query = useEnvironmentQuery(
    instructionsEnvironment.read({
      environmentId,
      input: projectId === null ? {} : { projectId },
    }),
    m,
  );
  const entry = projectId === null ? query.data?.environment : query.data?.project;
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-3">
      <div className="space-y-0.5">
        <h3 id={headingId} className="text-ui font-medium text-foreground">
          {title}
        </h3>
        <p className="text-ui leading-5 text-pretty text-muted-foreground">{description}</p>
      </div>
      {entry && query.data ? (
        <InstructionsDraft
          key={`${environmentId}:${projectId}`}
          environmentId={environmentId}
          entry={entry}
          warnBytes={query.data.warnBytes}
          labelId={headingId}
          onReload={query.refresh}
        />
      ) : query.error !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="me-auto text-xs text-destructive">
            {query.error}
          </p>
          <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
            <T>Try again</T>
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Loading…</T>
        </p>
      )}
    </section>
  );
}

function InstructionsDraft({
  environmentId,
  entry,
  warnBytes,
  labelId,
  onReload,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: AgentInstructionsEntry;
  readonly warnBytes: number;
  readonly labelId: string;
  readonly onReload: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const write = useAtomCommand(instructionsEnvironment.write, { reportFailure: false });
  const [state, setState] = useState(() => initialInstructionsEditorState(entry));
  const current = observeInstructionsEntry(state, entry);
  if (current !== state) setState(current);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<InstructionsSaveFailure | null>(null);
  const status = instructionsDraftStatus(current.draft, current.base.text, warnBytes);
  const changedElsewhere = current.changedElsewhere || failure?.kind === "conflict";
  const size = formatBytes(status.bytes, locale, m);
  const limit = formatBytes(warnBytes, locale, m);

  const save = async (overwrite: boolean) => {
    const sent = current.draft;
    setSaving(true);
    setFailure(null);
    const result = await write({
      environmentId,
      input: {
        scope: entry.scope,
        text: sent,
        ...(overwrite ? {} : { expectedUpdatedAt: current.base.updatedAt }),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setState((latest) => savedInstructionsEditorState(latest, sent, result.value.entry));
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setFailure(instructionsSaveFailure(squashAtomCommandFailure(result)));
    }
  };
  const revert = () => {
    setState((latest) => ({ ...latest, draft: latest.base.text }));
    setFailure(null);
  };
  const reload = () => {
    setState(initialInstructionsEditorState(entry));
    setFailure(null);
    onReload();
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Textarea
        aria-labelledby={labelId}
        rows={10}
        value={current.draft}
        placeholder={gt`For example: Reply in British English. Run the tests before calling a change done.`}
        onChange={(event) => {
          const draft = event.target.value;
          setState((latest) => ({ ...latest, draft }));
        }}
      />
      {status.oversized ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            {gt`These are over ${{ limit }}. Every conversation starts with them, so long instructions leave agents less room. They still save.`}
          </AlertDescription>
        </Alert>
      ) : null}
      {changedElsewhere ? (
        <Alert variant="warning" size="compact">
          <AlertTitle>
            <T>Changed somewhere else</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              These instructions were saved from another window or by an agent after you opened
              them.
            </T>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" disabled={saving} onClick={reload}>
              <T>Load saved version</T>
            </Button>
            <Button size="xs" variant="outline" disabled={saving} onClick={() => void save(true)}>
              <T>Keep mine</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : failure ? (
        <Alert variant="error" size="compact">
          <AlertDescription>
            {failure.kind === "project-missing"
              ? gt`This project no longer exists on this environment.`
              : failure.message === null
                ? gt`Could not save the instructions.`
                : gt`Could not save the instructions: ${{ reason: failure.message }}`}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "me-auto text-xs tabular-nums",
            status.oversized ? "text-warning" : "text-muted-foreground",
          )}
        >
          {status.removes
            ? gt`Saving empty text removes these instructions.`
            : gt`${{ size }} of ${{ limit }}`}
        </span>
        <Button size="sm" variant="ghost" disabled={!status.dirty || saving} onClick={revert}>
          <T>Revert</T>
        </Button>
        <Button size="sm" disabled={!status.dirty || saving} onClick={() => void save(false)}>
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}
