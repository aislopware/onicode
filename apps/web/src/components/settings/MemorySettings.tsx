import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  memoryConsolidationProjectId,
  memoryNoteTypeLabel,
  memoryScopeLabel,
  memoryWriterLabel,
} from "@onicode/client-runtime/state/memory";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MemoryNote,
  MemoryNoteSummary,
  MemoryNoteType,
  MemoryRevision,
  MemoryScopeSummary,
  ProjectId,
} from "@onicode/contracts";
import { MEMORY_DESCRIPTION_MAX_LENGTH, MEMORY_TITLE_MAX_LENGTH } from "@onicode/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { PlusIcon } from "~/icons";
import { useProjects } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { memoryEnvironment, memoryOfferedAtom } from "../../state/memory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const NOTE_TYPES: ReadonlyArray<MemoryNoteType> = ["user", "feedback", "project", "reference"];

const REVISION_LABELS = {
  save: msg("Before an agent saved over it"),
  update: msg("Before an edit"),
  delete: msg("Before it was deleted"),
  restore: msg("Before a restore"),
  import: msg("Before an import"),
  confirm: msg("Before it was confirmed"),
} as const;

type OpenNote = { readonly scope: MemoryScopeSummary; readonly name: string | null };

export function MemorySettingsPanel() {
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const projectIds =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
          .filter((member) => member.environmentId === environment?.environmentId)
          .map((member) => member.id)
      : null;
  return (
    <SettingsPageContainer>
      {environment ? (
        <EnvironmentMemory
          key={environment.environmentId}
          environment={environment}
          projectIds={projectIds}
        />
      ) : (
        <SettingsSection {...setting("memory")}>
          <SettingsRow
            title={<T>No environment connected</T>}
            description={<T>Connect an environment to see the notes its agents saved.</T>}
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentMemory({
  environment,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  /** The selected project's checkouts here; null shows every repository. */
  readonly projectIds: ReadonlyArray<ProjectId> | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const offered = useAtomValue(memoryOfferedAtom(environmentId));
  const query = useEnvironmentQuery(
    offered ? memoryEnvironment.list({ environmentId, input: {} }) : null,
    useMessages(),
  );
  const canEdit = useAtomValue(memoryEnvironment.write.permissionAtom(environmentId));
  const [open, setOpen] = useState<OpenNote | null>(null);
  const intro = setting("memory");

  if (!offered) {
    return (
      <SettingsSection {...intro}>
        <SettingsRow
          title={<T>Memory needs a newer server</T>}
          description={
            <T>This environment's server does not keep memory. Update Onicode on it to use it.</T>
          }
        />
      </SettingsSection>
    );
  }

  if (query.data === null) {
    return (
      <SettingsSection {...intro}>
        {query.error !== null ? (
          <SettingsRow
            title={gt`Could not load memory`}
            description={query.error}
            control={
              <Button size="xs" variant="outline" onClick={query.refresh}>
                <T>Retry</T>
              </Button>
            }
          />
        ) : (
          <div className="grid gap-3 px-4 py-3">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-8 w-full" />
          </div>
        )}
      </SettingsSection>
    );
  }

  const list = query.data;
  const scopes = list.scopes.filter(
    (scope) =>
      projectIds === null ||
      scope.scope === "global" ||
      (scope.projectIds ?? []).some((id) => projectIds.includes(id)),
  );
  return (
    <>
      <SettingsSection
        {...intro}
        description={
          <T>
            Agents save notes here that later threads see, in every provider. Notes from Claude Code
            and Codex memory are copied in, and their own memory stays off in Onicode threads.
          </T>
        }
      >
        <SettingsRow
          title={<T>Stored in</T>}
          description={<span className="font-mono wrap-anywhere">{list.directory}</span>}
        />
      </SettingsSection>
      {scopes.map((scope) => (
        <MemoryScopeSection
          key={scope.scope}
          environmentId={environmentId}
          scope={scope}
          selectedProjectIds={projectIds}
          canEdit={canEdit}
          onOpen={(name) => setOpen({ scope, name })}
        />
      ))}
      {open !== null ? (
        <MemoryNoteDialog
          key={`${open.scope.scope}/${open.name ?? ""}`}
          environmentId={environmentId}
          scope={open.scope}
          name={open.name}
          canEdit={canEdit}
          promoteAvailable={list.promoteAvailable}
          selectedProjectIds={projectIds}
          onOpen={(name) => setOpen({ scope: open.scope, name })}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </>
  );
}

function MemoryScopeSection({
  environmentId,
  scope,
  selectedProjectIds,
  canEdit,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly canEdit: boolean;
  readonly onOpen: (name: string | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const projectId = memoryConsolidationProjectId(scope, selectedProjectIds);
  return (
    <SettingsSection
      title={memoryScopeLabel(scope, messages)}
      headerAction={
        canEdit ? (
          <Button size="xs" variant="outline" onClick={() => onOpen(null)}>
            <PlusIcon className="size-3" aria-hidden />
            <T>New note</T>
          </Button>
        ) : null
      }
    >
      {scope.notes.length === 0 ? (
        <SettingsRow
          title={<T>No notes yet</T>}
          description={<T>Agents add notes as they learn your preferences and this code.</T>}
        />
      ) : (
        scope.notes.map((note) => (
          <NoteRow key={note.name} note={note} onOpen={() => onOpen(note.name)} />
        ))
      )}
      {projectId !== undefined ? (
        <ConsolidationRow
          environmentId={environmentId}
          projectId={projectId}
          enabled={scope.consolidationTaskId !== undefined}
        />
      ) : null}
      {scope.deleted.map((note) => (
        <SettingsRow
          key={`deleted-${note.name}`}
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 wrap-anywhere text-muted-foreground">{note.title}</span>
              <Badge size="sm" variant="outline">
                <T>Deleted</T>
              </Badge>
            </span>
          }
          description={note.description}
          control={
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Open deleted note ${{ title: note.title }}`}
              onClick={() => onOpen(note.name)}
            >
              <T>Open</T>
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}

function NoteRow({
  note,
  onOpen,
}: {
  readonly note: MemoryNoteSummary;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 wrap-anywhere">{note.title}</span>
          {note.confirmed === true ? (
            <Badge size="sm" variant="success">
              <T>Confirmed</T>
            </Badge>
          ) : null}
        </span>
      }
      description={
        <span className="grid gap-0.5">
          <span>{note.description}</span>
          <span className="text-muted-foreground/80">
            {memoryNoteTypeLabel(note.type, messages)} · {memoryWriterLabel(note.writer, messages)}
            {note.updatedAt === undefined
              ? null
              : ` · ${formatRelativeTimeLabel(note.updatedAt, undefined, messages)}`}
          </span>
        </span>
      }
      control={
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Open note ${{ title: note.title }}`}
          onClick={onOpen}
        >
          <T>Open</T>
        </Button>
      }
    />
  );
}

function ConsolidationRow({
  environmentId,
  projectId,
  enabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly enabled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canSchedule = useAtomValue(
    memoryEnvironment.setConsolidation.permissionAtom(environmentId),
  );
  const setConsolidation = useAtomCommand(memoryEnvironment.setConsolidation, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const toggle = async (next: boolean) => {
    setBusy(true);
    setFailure(null);
    const result = await setConsolidation({
      environmentId,
      input: { projectId, enabled: next },
    });
    setBusy(false);
    if (result._tag === "Failure")
      setFailure(failureText(result, messages, gt`The request failed.`));
  };
  return (
    <SettingsRow
      title={<T>Tidy memory nightly</T>}
      description={
        failure ?? (
          <T>
            A scheduled task at 4:00 merges duplicate notes and fixes or drops stale ones, on the
            project&apos;s default model.
          </T>
        )
      }
      control={
        <Switch
          aria-label={gt`Tidy memory nightly`}
          checked={enabled}
          disabled={!canSchedule || busy}
          onCheckedChange={(next) => void toggle(next)}
        />
      }
    />
  );
}

function failureText(
  result: AtomCommandResult<unknown, unknown>,
  messages: Parameters<typeof errorDisplayMessage>[1],
  fallback: string,
) {
  return result._tag === "Failure"
    ? (errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? fallback)
    : fallback;
}

/** Mounted per open note, so each open starts from that note's saved text. */
function MemoryNoteDialog({
  environmentId,
  scope,
  name,
  canEdit,
  promoteAvailable,
  selectedProjectIds,
  onOpen,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly name: string | null;
  readonly canEdit: boolean;
  readonly promoteAvailable: boolean;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly onOpen: (name: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    name === null
      ? null
      : memoryEnvironment.note({ environmentId, input: { scope: scope.scope, name } }),
    messages,
  );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {name === null ? gt`New note` : (query.data?.note.title ?? name)}
          </DialogTitle>
          <DialogDescription>{memoryScopeLabel(scope, messages)}</DialogDescription>
        </DialogHeader>
        {name === null ? (
          <NoteForm
            environmentId={environmentId}
            scope={scope}
            note={null}
            live
            revisions={[]}
            canEdit={canEdit}
            promoteAvailable={promoteAvailable}
            selectedProjectIds={selectedProjectIds}
            onSaved={onOpen}
            onClose={onClose}
          />
        ) : query.data !== null ? (
          <NoteForm
            key={query.data.note.updatedAt ?? ""}
            environmentId={environmentId}
            scope={scope}
            note={query.data.note}
            live={query.data.live}
            revisions={query.data.revisions}
            canEdit={canEdit}
            promoteAvailable={promoteAvailable}
            selectedProjectIds={selectedProjectIds}
            onSaved={onOpen}
            onClose={onClose}
          />
        ) : (
          <DialogPanel>
            {query.error !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {query.error}
              </p>
            ) : (
              <div className="grid gap-3">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-32 w-full" />
              </div>
            )}
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function NoteForm({
  environmentId,
  scope,
  note,
  live,
  revisions,
  canEdit,
  promoteAvailable,
  selectedProjectIds,
  onSaved,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly note: MemoryNote | null;
  readonly live: boolean;
  readonly revisions: ReadonlyArray<MemoryRevision>;
  readonly canEdit: boolean;
  readonly promoteAvailable: boolean;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly onSaved: (name: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const commandOptions = { reportFailure: false };
  const write = useAtomCommand(memoryEnvironment.write, commandOptions);
  const remove = useAtomCommand(memoryEnvironment.remove, commandOptions);
  const restore = useAtomCommand(memoryEnvironment.restore, commandOptions);
  const purge = useAtomCommand(memoryEnvironment.purge, commandOptions);
  const confirm = useAtomCommand(memoryEnvironment.confirm, commandOptions);
  const promote = useAtomCommand(memoryEnvironment.promote, commandOptions);
  const [draft, setDraft] = useState({
    type: note?.type ?? ("project" as MemoryNoteType),
    title: note?.title ?? "",
    description: note?.description ?? "",
    body: note?.body ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const editable = canEdit && live;
  const ref = note === null ? null : { scope: scope.scope, name: note.name };

  const run = async <A, E>(
    action: () => Promise<AtomCommandResult<A, E>>,
    after?: (value: A) => void,
  ) => {
    setBusy(true);
    setFailure(null);
    const result = await action();
    setBusy(false);
    if (result._tag === "Success") after?.(result.value);
    else setFailure(failureText(result, messages, gt`The request failed.`));
  };

  const save = () =>
    run(
      () =>
        write({
          environmentId,
          input: {
            scope: scope.scope,
            ...(note === null ? {} : { name: note.name }),
            type: draft.type,
            title: draft.title.trim(),
            description: draft.description.trim(),
            body: draft.body,
          },
        }),
      (saved) => onSaved(saved.name),
    );

  // A repository's note moves into one of its projects, the selected ones when Settings has one.
  const promoteTargets =
    scope.scope === "global"
      ? []
      : (scope.projectIds ?? []).filter(
          (id) => selectedProjectIds === null || selectedProjectIds.includes(id),
        );
  const canPromote = promoteAvailable && (scope.scope === "global" || promoteTargets.length > 0);
  return (
    <>
      <DialogPanel>
        <form
          id="memory-note-form"
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
            <div className="grid gap-1.5">
              <Label htmlFor="memory-note-title">
                <T>Title</T>
              </Label>
              <Input
                id="memory-note-title"
                value={draft.title}
                maxLength={MEMORY_TITLE_MAX_LENGTH}
                readOnly={!editable}
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                autoFocus={note === null}
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="memory-note-type">
                <T>Kind</T>
              </Label>
              <Select
                value={draft.type}
                disabled={!editable}
                onValueChange={(value) => {
                  if (value !== null) setDraft({ ...draft, type: value as MemoryNoteType });
                }}
              >
                <SelectTrigger id="memory-note-type" className="w-40">
                  <SelectValue>{memoryNoteTypeLabel(draft.type, messages)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {NOTE_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {memoryNoteTypeLabel(type, messages)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="memory-note-description">
              <T>Description</T>
            </Label>
            <Input
              id="memory-note-description"
              value={draft.description}
              maxLength={MEMORY_DESCRIPTION_MAX_LENGTH}
              readOnly={!editable}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              required
            />
            <p className="text-xs text-muted-foreground">
              <T>The one line every thread sees in its memory index.</T>
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="memory-note-body">
              <T>Note</T>
            </Label>
            <Textarea
              id="memory-note-body"
              rows={8}
              value={draft.body}
              readOnly={!editable}
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
            />
          </div>
          {note !== null ? (
            <p className="text-xs text-muted-foreground">
              {memoryWriterLabel(note.writer, messages)}
              {note.updatedAt === undefined
                ? null
                : ` · ${formatRelativeTimeLabel(note.updatedAt, undefined, messages)}`}
            </p>
          ) : null}
          {revisions.length > 0 ? (
            <div className="grid gap-1.5">
              <h3 className="text-xs font-medium text-muted-foreground">
                <T>History</T>
              </h3>
              <ul className="grid gap-1">
                {revisions.map((revision) => (
                  <li
                    key={revision.id}
                    className="flex items-center justify-between gap-3 rounded-md px-2 py-1 text-xs hover:bg-accent/60"
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{revision.title}</span>
                      <span className="text-muted-foreground">
                        {messages(REVISION_LABELS[revision.op])} ·{" "}
                        {formatRelativeTimeLabel(revision.at, undefined, messages)}
                      </span>
                    </span>
                    {canEdit && ref !== null ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          void run(() =>
                            restore({
                              environmentId,
                              input: { ...ref, revisionId: revision.id },
                            }),
                          )
                        }
                      >
                        <T>Restore</T>
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {failure !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {failure}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        {canEdit && ref !== null ? (
          <div className="mr-auto flex flex-wrap items-center gap-2">
            {live ? (
              <>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run(() => remove({ environmentId, input: ref }), onClose)}
                >
                  <T>Delete</T>
                </Button>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      confirm({
                        environmentId,
                        input: { ...ref, confirmed: note?.confirmed !== true },
                      }),
                    )
                  }
                >
                  {note?.confirmed === true ? <T>Unconfirm</T> : <T>Confirm</T>}
                </Button>
                {canPromote ? (
                  <PromoteButton
                    environmentId={environmentId}
                    targets={promoteTargets}
                    disabled={busy}
                    onConfirm={(projectId) =>
                      void run(
                        () =>
                          promote({
                            environmentId,
                            input: { ...ref, ...(projectId === undefined ? {} : { projectId }) },
                          }),
                        onClose,
                      )
                    }
                  />
                ) : null}
              </>
            ) : (
              <PurgeButton
                disabled={busy}
                title={note?.title ?? ""}
                onConfirm={() => void run(() => purge({ environmentId, input: ref }), onClose)}
              />
            )}
          </div>
        ) : null}
        <Button variant="outline" onClick={onClose}>
          {editable ? <T>Cancel</T> : <T>Close</T>}
        </Button>
        {editable ? (
          <Button type="submit" form="memory-note-form" disabled={busy}>
            {note === null ? <T>Add note</T> : <T>Save changes</T>}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

/** Names where the note lands before it moves; a repository with several projects picks one. */
function PromoteButton({
  environmentId,
  targets,
  disabled,
  onConfirm,
}: {
  readonly environmentId: EnvironmentId;
  /** The projects that can take the note; empty for a global note, which goes to this environment. */
  readonly targets: ReadonlyArray<ProjectId>;
  readonly disabled: boolean;
  readonly onConfirm: (projectId: ProjectId | undefined) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const target = picked ?? targets[0];
  const titleOf = (id: ProjectId) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)
      ?.title ?? id;
  return (
    <>
      <Button variant="outline" disabled={disabled} onClick={() => setOpen(true)}>
        <T>Move to instructions</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Move to instructions?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {target === undefined ? (
                <T>
                  It joins this environment&apos;s instructions, which every thread in every project
                  follows, and leaves memory.
                </T>
              ) : (
                gt`It joins the instructions of ${{ project: titleOf(target) }}, which every thread there follows, and leaves memory.`
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {targets.length > 1 && target !== undefined ? (
            <div className="grid gap-1.5 px-5 pb-4">
              <Label htmlFor="memory-promote-project">
                <T>Project</T>
              </Label>
              <Select
                value={target}
                onValueChange={(value) => {
                  if (value !== null) setPicked(value as ProjectId);
                }}
              >
                <SelectTrigger id="memory-promote-project">
                  <SelectValue>{titleOf(target)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {targets.map((id) => (
                    <SelectItem key={id} value={id}>
                      {titleOf(id)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              onClick={() => {
                setOpen(false);
                onConfirm(target);
              }}
            >
              <T>Move to instructions</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function PurgeButton({
  disabled,
  title,
  onConfirm,
}: {
  readonly disabled: boolean;
  readonly title: string;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="destructive-outline" disabled={disabled} onClick={() => setOpen(true)}>
        <T>Delete forever</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete ${{ title }} forever?`}</AlertDialogTitle>
            <AlertDialogDescription>
              <T>The note and every earlier version of it are removed. This cannot be undone.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Delete forever</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
