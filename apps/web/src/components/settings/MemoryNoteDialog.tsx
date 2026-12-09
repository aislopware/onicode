import { formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeProjectRef, scopeThreadRef } from "@onicode/client-runtime/environment";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  buildAskOnicodeMemoryPrompt,
  isPreferenceMemoryType,
  memoryConsolidationProjectId,
  memoryNoteTypeLabel,
  memoryScopeLabel,
  memoryWriterLabel,
} from "@onicode/client-runtime/state/memory";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type MemoryNote,
  type MemoryNoteRef,
  type MemoryNoteType,
  type MemoryRevision,
  type MemoryScopeSummary,
  type ProjectId,
  type ThreadId,
} from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  EllipsisIcon,
  HistoryIcon,
  MessagesSquareIcon,
  PencilIcon,
  RotateCcwIcon,
  SendIcon,
  Trash2Icon,
} from "~/icons";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { memoryEnvironment } from "../../state/memory";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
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
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Textarea } from "../ui/textarea";

const NOTE_TYPES: ReadonlyArray<MemoryNoteType> = ["user", "feedback", "project", "reference"];

const REVISION_LABELS = {
  save: msg("Before an agent saved over it"),
  update: msg("Before an edit"),
  delete: msg("Before it was deleted"),
  restore: msg("Before a restore"),
  import: msg("Before an import"),
  confirm: msg("Before it was confirmed"),
} as const;

type DialogMode = "read" | "edit" | "history";

const textEncoder = new TextEncoder();

function noteTextBytes(note: Pick<MemoryNote, "title" | "description" | "body" | "sizeBytes">) {
  if (typeof note.sizeBytes === "number" && Number.isFinite(note.sizeBytes)) return note.sizeBytes;
  return (
    textEncoder.encode(note.title).byteLength +
    textEncoder.encode(note.description).byteLength +
    textEncoder.encode(note.body).byteLength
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

/** Read-first memory inspector with agent-led editing and secondary manual edit / history views. */
export function MemoryNoteDialog({
  environmentId,
  scope,
  name,
  canEdit,
  promoteAvailable,
  selectedProjectIds,
  onOpen,
  onDeleted,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly name: string | null;
  readonly canEdit: boolean;
  readonly promoteAvailable: boolean;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly onOpen: (name: string) => void;
  readonly onDeleted: (
    ref: MemoryNoteRef,
    title: string,
    revisionId?: string,
    stillOpen?: boolean,
  ) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [mode, setMode] = useState<DialogMode>(name === null ? "edit" : "read");
  const query = useEnvironmentQuery(
    name === null
      ? null
      : memoryEnvironment.note({ environmentId, input: { scope: scope.scope, name } }),
    messages,
  );
  const loaded = query.data;
  const note = loaded?.note ?? null;
  const live = name === null || loaded?.live === true;
  const isDeleted = name !== null && loaded?.live === false;
  const title =
    name === null
      ? gt`New note`
      : mode === "history"
        ? gt`History · ${{ title: note?.title ?? name }}`
        : (note?.title ?? name);
  const preference = note !== null && isPreferenceMemoryType(note.type);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pe-8">
            <DialogTitle>{title}</DialogTitle>
            {note !== null && mode === "read" ? (
              <Badge size="sm" variant={preference ? "success" : "secondary"}>
                {preference ? <T>Preference</T> : <T>Fact</T>}
              </Badge>
            ) : null}
            {isDeleted ? (
              <Badge size="sm" variant="outline">
                <T>Deleted</T>
              </Badge>
            ) : null}
          </div>
          <DialogDescription>
            {note !== null && mode === "read" && note.description.trim().length > 0
              ? note.description
              : memoryScopeLabel(scope, messages)}
          </DialogDescription>
        </DialogHeader>
        {name === null ? (
          <NoteEditView
            environmentId={environmentId}
            scope={scope}
            note={null}
            canEdit={canEdit}
            onSaved={(savedName) => {
              onOpen(savedName);
              setMode("read");
            }}
            onCancel={onClose}
          />
        ) : loaded !== null && note !== null ? (
          mode === "edit" && live && canEdit ? (
            <NoteEditView
              key={`${note.name}:edit:${note.updatedAt ?? ""}`}
              environmentId={environmentId}
              scope={scope}
              note={note}
              canEdit={canEdit}
              onSaved={(savedName) => {
                onOpen(savedName);
                setMode("read");
              }}
              onCancel={() => setMode("read")}
            />
          ) : mode === "history" ? (
            <NoteHistoryView
              environmentId={environmentId}
              scope={scope}
              noteName={note.name}
              live={live}
              revisions={loaded.revisions}
              canEdit={canEdit}
              onBack={() => setMode("read")}
              onRestored={() => setMode("read")}
            />
          ) : (
            <NoteReadView
              environmentId={environmentId}
              scope={scope}
              note={note}
              live={live}
              revisions={loaded.revisions}
              canEdit={canEdit}
              promoteAvailable={promoteAvailable}
              selectedProjectIds={selectedProjectIds}
              onEdit={() => setMode("edit")}
              onHistory={() => setMode("history")}
              onDeleted={onDeleted}
              onClose={onClose}
            />
          )
        ) : (
          <DialogPanel>
            {query.error !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {query.error}
              </p>
            ) : (
              <div className="grid gap-3">
                <Skeleton className="h-5 w-48" />
                <Skeleton className="h-28 w-full" />
              </div>
            )}
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function NoteReadView({
  environmentId,
  scope,
  note,
  live,
  revisions,
  canEdit,
  promoteAvailable,
  selectedProjectIds,
  onEdit,
  onHistory,
  onDeleted,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly note: MemoryNote;
  readonly live: boolean;
  readonly revisions: ReadonlyArray<MemoryRevision>;
  readonly canEdit: boolean;
  readonly promoteAvailable: boolean;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly onEdit: () => void;
  readonly onHistory: () => void;
  readonly onDeleted: (
    ref: MemoryNoteRef,
    title: string,
    revisionId?: string,
    stillOpen?: boolean,
  ) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const mountedRef = useRef(true);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- track whether this note reader instance is still mounted when async delete finishes
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const projects = useProjects();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  const commandOptions = { reportFailure: false };
  const remove = useAtomCommand(memoryEnvironment.remove, commandOptions);
  const restore = useAtomCommand(memoryEnvironment.restore, commandOptions);
  const purge = useAtomCommand(memoryEnvironment.purge, commandOptions);
  const confirm = useAtomCommand(memoryEnvironment.confirm, commandOptions);
  const promote = useAtomCommand(memoryEnvironment.promote, commandOptions);

  const [askText, setAskText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);

  const ref = { scope: scope.scope, name: note.name };
  const targetProjectId = memoryConsolidationProjectId(scope, selectedProjectIds);
  const scopeProject =
    targetProjectId === undefined
      ? undefined
      : projects.find(
          (project) => project.environmentId === environmentId && project.id === targetProjectId,
        );
  const canAskOnicode =
    live && canOperate && (scope.scope === "global" || targetProjectId !== undefined);
  const preference = isPreferenceMemoryType(note.type);
  const promoteTargets =
    scope.scope === "global"
      ? []
      : (scope.projectIds ?? []).filter(
          (id) => selectedProjectIds === null || selectedProjectIds.includes(id),
        );
  const canPromote =
    live && canEdit && promoteAvailable && (scope.scope === "global" || promoteTargets.length > 0);
  const sizeLabel = formatCapacity(noteTextBytes(note), locale, messages);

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

  const askOnicode = async () => {
    if (!canAskOnicode || busy) return;
    setBusy(true);
    setFailure(null);
    let destinationProjectId = targetProjectId;
    if (destinationProjectId === undefined && scope.scope === "global") {
      destinationProjectId = selectedProjectIds?.[0];
      if (destinationProjectId === undefined) {
        const scratch = await openScratchProject(
          environmentId,
          gt`Could not open a thread to update this note`,
        );
        destinationProjectId = scratch?.id;
      }
    }
    if (destinationProjectId === undefined) {
      setBusy(false);
      setFailure(gt`Open a project on this environment first so Onicode can edit this note.`);
      return;
    }
    const prompt = buildAskOnicodeMemoryPrompt({
      scope,
      note,
      instruction: askText,
    });
    const created = await handleNewThread(scopeProjectRef(environmentId, destinationProjectId), {
      prompt,
    }).catch(() => null);
    setBusy(false);
    if (created === null) {
      setFailure(gt`Could not open a new thread.`);
      return;
    }
    // handleNewThread already navigates away from /settings/memory; avoid racing it with onClose().
  };

  const deleteWithUndo = () =>
    run(
      () => remove({ environmentId, input: ref }),
      (removed) => {
        onDeleted(ref, note.title, removed.revisionId, mountedRef.current);
      },
    );

  return (
    <>
      <DialogPanel>
        <div className="flex min-w-0 flex-col gap-4">
          {note.body.trim().length > 0 ? (
            <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card px-4 py-3">
              <ChatMarkdown
                text={note.body}
                cwd={scopeProject?.workspaceRoot}
                environmentId={environmentId}
                headingLevelOffset={2}
              />
            </div>
          ) : (
            <p className="rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
              <T>This note has no body beyond its summary description.</T>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="tabular-nums">{sizeLabel}</span>
            <span aria-hidden>·</span>
            <span>{memoryNoteTypeLabel(note.type, messages)}</span>
            {note.updatedAt !== undefined ? (
              <>
                <span aria-hidden>·</span>
                <span>
                  {gt`Updated ${{ time: formatRelativeTimeLabel(note.updatedAt, undefined, messages) }}`}
                </span>
              </>
            ) : null}
            {note.originThreadId !== undefined ? (
              <>
                <span aria-hidden>·</span>
                <OriginThreadProvenance
                  environmentId={environmentId}
                  threadId={note.originThreadId}
                />
              </>
            ) : note.writer !== "agent" ? (
              <>
                <span aria-hidden>·</span>
                <span>{memoryWriterLabel(note.writer, messages)}</span>
              </>
            ) : null}
          </div>
          {failure !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {failure}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <div className="flex w-full min-w-0 flex-col gap-3">
          {canAskOnicode ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void askOnicode();
              }}
            >
              <div className="min-w-0 flex-1">
                <Input
                  aria-label={gt`Ask Onicode to update this note`}
                  placeholder={gt`Ask Onicode to update, verify, or forget this note…`}
                  value={askText}
                  disabled={busy}
                  onChange={(event) => setAskText(event.target.value)}
                />
              </div>
              <Button type="submit" disabled={busy}>
                <SendIcon className="size-3.5" aria-hidden />
                <T>Ask Onicode</T>
              </Button>
            </form>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {live ? (
                <>
                  {canEdit && preference ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          confirm({
                            environmentId,
                            input: { ...ref, confirmed: note.confirmed !== true },
                          }),
                        )
                      }
                    >
                      <CheckIcon className="size-3.5" aria-hidden />
                      {note.confirmed === true ? <T>Confirmed</T> : <T>Looks right</T>}
                    </Button>
                  ) : null}
                  {canEdit || revisions.length > 0 ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={gt`More note actions`}
                          />
                        }
                      >
                        <EllipsisIcon className="size-3.5" aria-hidden />
                        <T>More</T>
                      </MenuTrigger>
                      <MenuPopup align="start">
                        {canPromote ? (
                          <MenuItem onClick={() => setPromoteOpen(true)}>
                            <ArrowUpRightIcon className="size-3.5" aria-hidden />
                            <T>Move to instructions…</T>
                          </MenuItem>
                        ) : null}
                        {revisions.length > 0 ? (
                          <MenuItem onClick={onHistory}>
                            <HistoryIcon className="size-3.5" aria-hidden />
                            <span>
                              {gt`History`}{" "}
                              <span className="tabular-nums text-muted-foreground">
                                ({revisions.length})
                              </span>
                            </span>
                          </MenuItem>
                        ) : null}
                        {canEdit ? (
                          <MenuItem onClick={onEdit}>
                            <PencilIcon className="size-3.5" aria-hidden />
                            <T>Edit manually</T>
                          </MenuItem>
                        ) : null}
                        {canEdit ? (
                          <>
                            <MenuSeparator />
                            <MenuItem variant="destructive" onClick={() => void deleteWithUndo()}>
                              <Trash2Icon className="size-3.5" aria-hidden />
                              <T>Delete note</T>
                            </MenuItem>
                          </>
                        ) : null}
                      </MenuPopup>
                    </Menu>
                  ) : null}
                </>
              ) : (
                <>
                  {canEdit && revisions[0] !== undefined ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        const newest = revisions[0];
                        if (!newest) return;
                        void run(() =>
                          restore({
                            environmentId,
                            input: { ...ref, revisionId: newest.id, onlyIfDeleted: true },
                          }),
                        );
                      }}
                    >
                      <RotateCcwIcon className="size-3.5" aria-hidden />
                      <T>Restore</T>
                    </Button>
                  ) : null}
                  {revisions.length > 1 ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={onHistory}>
                      <HistoryIcon className="size-3.5" aria-hidden />
                      <T>History</T>
                    </Button>
                  ) : null}
                  {canEdit ? (
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={busy}
                      onClick={() => setPurgeOpen(true)}
                    >
                      <T>Delete forever</T>
                    </Button>
                  ) : null}
                </>
              )}
            </div>
            <Button size="sm" variant="outline" onClick={onClose}>
              <T>Close</T>
            </Button>
          </div>
        </div>
      </DialogFooter>

      {promoteOpen ? (
        <PromoteConfirmDialog
          environmentId={environmentId}
          targets={promoteTargets}
          open={promoteOpen}
          onOpenChange={setPromoteOpen}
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
      {purgeOpen ? (
        <PurgeConfirmDialog
          open={purgeOpen}
          onOpenChange={setPurgeOpen}
          title={note.title}
          onConfirm={() => void run(() => purge({ environmentId, input: ref }), onClose)}
        />
      ) : null}
    </>
  );
}

function OriginThreadProvenance({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const shell = useQuietThreadShell({ environmentId, threadId });
  const lookup = useEnvironmentQuery(
    shell === null
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const title = shell?.title?.trim() || metadata?.title?.trim() || null;
  const archived = (shell !== null && shell.archivedAt !== null) || metadata?.archived === true;
  if (title === null) {
    return <span>{gt`Saved by an agent`}</span>;
  }
  return (
    <button
      type="button"
      className="inline-flex max-w-64 items-center gap-1 rounded px-1 py-0.5 text-foreground/80 underline-offset-2 hover:bg-accent/60 hover:text-foreground hover:underline focus-visible:outline-ring-inset"
      onClick={() => {
        if (archived && shell === null) {
          void navigate({ to: "/settings/archived" });
          return;
        }
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
        });
      }}
    >
      <MessagesSquareIcon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{archived ? gt`${{ title }} (archived)` : title}</span>
    </button>
  );
}

function NoteHistoryView({
  environmentId,
  scope,
  noteName,
  live,
  revisions,
  canEdit,
  onBack,
  onRestored,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly noteName: string;
  readonly live: boolean;
  readonly revisions: ReadonlyArray<MemoryRevision>;
  readonly canEdit: boolean;
  readonly onBack: () => void;
  readonly onRestored: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const restore = useAtomCommand(memoryEnvironment.restore, { reportFailure: false });
  const [selectedId, setSelectedId] = useState<string | null>(revisions[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const preview = useEnvironmentQuery(
    selectedId === null
      ? null
      : memoryEnvironment.note({
          environmentId,
          input: { scope: scope.scope, name: noteName, revisionId: selectedId },
        }),
    messages,
  );

  const restoreSelected = async (revisionId: string) => {
    setBusy(true);
    setFailure(null);
    const result = await restore({
      environmentId,
      input: {
        scope: scope.scope,
        name: noteName,
        revisionId,
        ...(!live ? { onlyIfDeleted: true } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") onRestored();
    else setFailure(failureText(result, messages, gt`Could not restore revision.`));
  };

  return (
    <>
      <DialogPanel>
        <div className="flex min-w-0 flex-col gap-4">
          <ul className="flex min-w-0 flex-col gap-1">
            {revisions.map((revision) => {
              const selected = revision.id === selectedId;
              return (
                <li key={revision.id}>
                  <button
                    type="button"
                    className={`flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-2 text-left text-xs transition-colors duration-100 focus-visible:outline-ring-inset ${
                      selected ? "bg-accent text-foreground" : "hover:bg-accent/60"
                    }`}
                    onClick={() => setSelectedId(revision.id)}
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-foreground">
                        {revision.title}
                      </span>
                      <span className="text-muted-foreground">
                        {messages(REVISION_LABELS[revision.op])} ·{" "}
                        {formatRelativeTimeLabel(revision.at, undefined, messages)}
                      </span>
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {selected ? <T>Viewing</T> : <T>Inspect</T>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {selectedId !== null ? (
            <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card px-4 py-3">
              {preview.data !== null ? (
                <div className="flex min-w-0 flex-col gap-2">
                  <p className="text-xs text-muted-foreground">{preview.data.note.description}</p>
                  <ChatMarkdown
                    text={preview.data.note.body}
                    cwd={undefined}
                    environmentId={environmentId}
                    headingLevelOffset={2}
                  />
                </div>
              ) : preview.error !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {preview.error}
                </p>
              ) : (
                <Skeleton className="h-20 w-full" />
              )}
            </div>
          ) : null}
          {failure !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {failure}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <div className="me-auto">
          <Button size="sm" variant="outline" onClick={onBack}>
            <ArrowLeftIcon className="size-3.5" aria-hidden />
            <T>Back to note</T>
          </Button>
        </div>
        {canEdit && selectedId !== null ? (
          <Button size="sm" disabled={busy} onClick={() => void restoreSelected(selectedId)}>
            <RotateCcwIcon className="size-3.5" aria-hidden />
            <T>Restore this version</T>
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

function NoteEditView({
  environmentId,
  scope,
  note,
  canEdit,
  onSaved,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly note: MemoryNote | null;
  readonly canEdit: boolean;
  readonly onSaved: (name: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const write = useAtomCommand(memoryEnvironment.write, { reportFailure: false });
  const [draft, setDraft] = useState({
    type: note?.type ?? ("feedback" as MemoryNoteType),
    title: note?.title ?? "",
    description: note?.description ?? "",
    body: note?.body ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setFailure(null);
    const result = await write({
      environmentId,
      input: {
        scope: scope.scope,
        ...(note === null ? {} : { name: note.name }),
        type: draft.type,
        title: draft.title.trim(),
        description: draft.description.trim(),
        body: draft.body,
      },
    });
    setBusy(false);
    if (result._tag === "Success") onSaved(result.value.name);
    else setFailure(failureText(result, messages, gt`The request failed.`));
  };

  return (
    <>
      <DialogPanel>
        <form
          id="memory-note-form"
          className="flex min-w-0 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="memory-note-title">
                <T>Title</T>
              </Label>
              <Input
                id="memory-note-title"
                value={draft.title}
                maxLength={MEMORY_TITLE_MAX_LENGTH}
                readOnly={!canEdit}
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                autoFocus
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="memory-note-type">
                <T>Kind</T>
              </Label>
              <Select
                value={draft.type}
                disabled={!canEdit}
                onValueChange={(value) => {
                  if (value !== null) setDraft({ ...draft, type: value as MemoryNoteType });
                }}
              >
                <div className="w-40">
                  <SelectTrigger id="memory-note-type">
                    <SelectValue>{memoryNoteTypeLabel(draft.type, messages)}</SelectValue>
                  </SelectTrigger>
                </div>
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
              readOnly={!canEdit}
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
              readOnly={!canEdit}
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
            />
          </div>
          {failure !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {failure}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        {canEdit ? (
          <Button type="submit" form="memory-note-form" disabled={busy}>
            {note === null ? <T>Add note</T> : <T>Save changes</T>}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

function PromoteConfirmDialog({
  environmentId,
  targets,
  open,
  onOpenChange,
  onConfirm,
}: {
  readonly environmentId: EnvironmentId;
  readonly targets: ReadonlyArray<ProjectId>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: (projectId: ProjectId | undefined) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const target = picked ?? targets[0];
  const titleOf = (id: ProjectId) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)
      ?.title ?? id;
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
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
              onOpenChange(false);
              onConfirm(target);
            }}
          >
            <T>Move to instructions</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function PurgeConfirmDialog({
  open,
  onOpenChange,
  title,
  onConfirm,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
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
              onOpenChange(false);
              onConfirm();
            }}
          >
            <T>Delete forever</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
