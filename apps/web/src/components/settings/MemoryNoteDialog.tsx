import { formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeProjectRef, scopeThreadRef } from "@onicode/client-runtime/environment";
import {
  buildAskOnicodeMemoryPrompt,
  memoryConsolidationProjectId,
  memoryNoteTypeLabel,
  memoryScopeLabel,
  memoryWriterLabel,
} from "@onicode/client-runtime/state/memory";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MemoryNote,
  type MemoryScopeSummary,
  type ProjectId,
  type ThreadId,
} from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { MessagesSquareIcon } from "~/icons";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { memoryEnvironment } from "../../state/memory";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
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
import { Skeleton } from "../ui/skeleton";

const textEncoder = new TextEncoder();

function noteTextBytes(note: Pick<MemoryNote, "title" | "description" | "body" | "sizeBytes">) {
  if (typeof note.sizeBytes === "number" && Number.isFinite(note.sizeBytes)) return note.sizeBytes;
  return (
    textEncoder.encode(note.title).byteLength +
    textEncoder.encode(note.description).byteLength +
    textEncoder.encode(note.body).byteLength
  );
}

/** Read-only memory note reader with one-click handoff to prompt Onicode in a draft thread. */
export function MemoryNoteDialog({
  environmentId,
  scope,
  name,
  selectedProjectIds,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly name: string;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const query = useEnvironmentQuery(
    memoryEnvironment.note({ environmentId, input: { scope: scope.scope, name } }),
    messages,
  );
  const loaded = query.data;
  const note = loaded?.note ?? null;
  const live = loaded?.live !== false;
  const scopeLabel = scope.scope === "global" ? gt`Everywhere` : memoryScopeLabel(scope, messages);
  const sizeLabel = note !== null ? formatCapacity(noteTextBytes(note), locale, messages) : null;
  const updatedLabel =
    note?.updatedAt === undefined
      ? null
      : formatRelativeTimeLabel(note.updatedAt, undefined, messages);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pe-8 text-xs text-muted-foreground">
            <span>{scopeLabel}</span>
            {note !== null ? (
              <>
                <span aria-hidden>·</span>
                <span>{memoryNoteTypeLabel(note.type, messages)}</span>
              </>
            ) : null}
            {sizeLabel !== null ? (
              <>
                <span aria-hidden>·</span>
                <span className="tabular-nums">{sizeLabel}</span>
              </>
            ) : null}
            {updatedLabel !== null ? (
              <>
                <span aria-hidden>·</span>
                <span>{updatedLabel}</span>
              </>
            ) : null}
            {!live ? (
              <>
                <span aria-hidden>·</span>
                <span>
                  <T>Deleted</T>
                </span>
              </>
            ) : null}
          </div>
          <div className="pe-8">
            <DialogTitle>{note?.title ?? name}</DialogTitle>
          </div>
          {note !== null && note.description.trim().length > 0 ? (
            <DialogDescription>{note.description}</DialogDescription>
          ) : null}
        </DialogHeader>
        {loaded !== null && note !== null ? (
          <NoteReadContent
            environmentId={environmentId}
            scope={scope}
            note={note}
            live={live}
            selectedProjectIds={selectedProjectIds}
          />
        ) : (
          <DialogPanel>
            {query.error !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {query.error}
              </p>
            ) : (
              <div className="grid gap-3 border-t border-border pt-4">
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-28 w-full" />
              </div>
            )}
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function NoteReadContent({
  environmentId,
  scope,
  note,
  live,
  selectedProjectIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly note: MemoryNote;
  readonly live: boolean;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const projects = useProjects();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  const [openingThread, setOpeningThread] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- track mount state so closing the reader cancels pending async draft navigation
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const targetProjectId = memoryConsolidationProjectId(scope, selectedProjectIds);
  const scopeProject =
    targetProjectId === undefined
      ? undefined
      : projects.find(
          (project) => project.environmentId === environmentId && project.id === targetProjectId,
        );
  const canAskOnicode =
    live && canOperate && (scope.scope === "global" || targetProjectId !== undefined);
  const detachedProjectNote = live && scope.scope !== "global" && targetProjectId === undefined;

  const askOnicode = async () => {
    if (!canAskOnicode || openingThread) return;
    setOpeningThread(true);
    setFailure(null);
    let destinationProjectId = targetProjectId;
    if (destinationProjectId === undefined && scope.scope === "global") {
      destinationProjectId = selectedProjectIds?.[0];
      if (destinationProjectId === undefined) {
        const scratch = await openScratchProject(
          environmentId,
          gt`Could not open a thread to update this note`,
        );
        if (!mountedRef.current) return;
        if (scratch === null) {
          setOpeningThread(false);
          return;
        }
        destinationProjectId = scratch.id;
      }
    }
    if (destinationProjectId === undefined) {
      setOpeningThread(false);
      setFailure(gt`Open a project on this environment first so Onicode can update this note.`);
      return;
    }
    const prompt = buildAskOnicodeMemoryPrompt({ scope, note });
    const created = await handleNewThread(scopeProjectRef(environmentId, destinationProjectId), {
      prompt,
    }).catch(() => null);
    if (!mountedRef.current) return;
    setOpeningThread(false);
    if (created === null) {
      setFailure(gt`Could not open a new thread.`);
    }
  };

  return (
    <>
      <DialogPanel>
        <div className="flex min-w-0 flex-col gap-3 border-t border-border pt-4">
          {note.body.trim().length > 0 ? (
            <div className="min-w-0 overflow-x-auto">
              <ChatMarkdown
                text={note.body}
                cwd={scopeProject?.workspaceRoot}
                environmentId={environmentId}
                headingLevelOffset={2}
              />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              <T>This note has no additional details beyond its summary.</T>
            </p>
          )}
          {failure !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {failure}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <div className="min-w-0 text-xs text-muted-foreground">
            {note.originThreadId !== undefined ? (
              <OriginThreadProvenance
                environmentId={environmentId}
                threadId={note.originThreadId}
              />
            ) : (
              <span>{memoryWriterLabel(note.writer, messages)}</span>
            )}
          </div>
          {canAskOnicode ? (
            <Button
              size="xs"
              variant="outline"
              disabled={openingThread}
              onClick={() => void askOnicode()}
            >
              <MessagesSquareIcon className="size-3.5" aria-hidden />
              {openingThread ? <T>Opening…</T> : <T>Ask Onicode</T>}
            </Button>
          ) : detachedProjectNote ? (
            <span className="text-xs text-muted-foreground">
              <T>Add this repository as a project to update it with Onicode.</T>
            </span>
          ) : null}
        </div>
      </DialogFooter>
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
      className="-ms-1 inline-flex max-w-72 items-center gap-1.5 rounded-sm px-1 py-0.5 text-muted-foreground underline-offset-2 transition-colors duration-100 hover:bg-accent/60 hover:text-foreground hover:underline focus-visible:outline-ring-inset"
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
