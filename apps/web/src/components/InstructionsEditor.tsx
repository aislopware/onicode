import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  instructionsByteLength,
  type AgentInstructionsEntry,
  type EnvironmentId,
  type ProfileSyncMachineInstructionEntry,
  type ProjectId,
  type SyncedInstructionsEntry,
} from "@onicode/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ServerIcon,
  SquareSplitVerticalIcon,
  UploadIcon,
} from "~/icons";
import { useId, useState, type ReactNode } from "react";

import { useFormattingLocale } from "../i18n/I18nProvider";
import { cn } from "../lib/utils";
import {
  instructionsAvailabilityAtom,
  instructionsEnvironment,
  type InstructionsAvailability,
} from "../state/instructions";
import { environmentPresentations } from "../state/presentation";
import { profileSyncEnvironment } from "../state/profileSync";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import {
  diffNewInstructionLines,
  initialInstructionsEditorState,
  instructionsDraftStatus,
  instructionsSaveFailure,
  observeInstructionsEntry,
  savedInstructionsEditorState,
  type InstructionsSaveFailure,
} from "./InstructionsEditor.logic";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { ShareSectionsDialog } from "./ShareSectionsDialog";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { toastManager } from "./ui/toast";

/** Antigravity drops instruction content beyond 24,000 bytes (AGENTS.md:3). */
const ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES = 24_000;

const EMPTY_SHARED_INSTRUCTIONS_ENTRY: SyncedInstructionsEntry = {
  scope: { type: "shared" },
  text: "",
  updatedAt: null,
  bytes: 0,
};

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
 * 2-tier instructions view (never 4 boxes on one screen):
 * - Environment mode (`projectId === null`): "All my machines" (shared) + "This machine" (local)
 *   plus the `Share sections…` split wizard.
 * - Project mode (`projectId !== null`): "This repo, all machines" (repo) + "This checkout" (local).
 */
export function TieredInstructionsEditors({
  environmentId,
  projectId,
  checkoutLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly checkoutLabel?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const sharedHeadingId = useId();
  const localHeadingId = useId();
  const [shareOpen, setShareOpen] = useState(false);
  const [machineContextOpen, setMachineContextOpen] = useState(false);
  const [machineEntriesState, setMachineEntriesState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly entries: ReadonlyArray<ProfileSyncMachineInstructionEntry> | null;
    readonly error: string | null;
  } | null>(null);
  const [loadingMachineEntries, setLoadingMachineEntries] = useState(false);
  const [promotingMemberId, setPromotingMemberId] = useState<string | null>(null);
  const listMachineInstructions = useAtomCommand(profileSyncEnvironment.listMachineInstructions, {
    reportFailure: false,
  });
  const machineEntries =
    machineEntriesState !== null && machineEntriesState.environmentId === environmentId
      ? machineEntriesState.entries
      : null;
  const machineEntriesError =
    machineEntriesState !== null && machineEntriesState.environmentId === environmentId
      ? machineEntriesState.error
      : null;

  const query = useEnvironmentQuery(
    instructionsEnvironment.read({
      environmentId,
      input: projectId === null ? {} : { projectId },
    }),
    m,
  );
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const supportsProfileSync = presentation?.serverConfig != null;
  const profileSyncStatusQuery = useEnvironmentQuery(
    supportsProfileSync ? profileSyncEnvironment.status({ environmentId, input: {} }) : null,
    m,
  );
  const isJoinedToProfile =
    supportsProfileSync &&
    (profileSyncStatusQuery.data !== null
      ? profileSyncStatusQuery.data.profileId !== null
      : (presentation?.serverConfig?.profileId ?? null) !== null);
  const canWriteShared = useAtomValue(
    instructionsEnvironment.writeShared.permissionAtom(environmentId),
  );
  const writeShared = useAtomCommand(instructionsEnvironment.writeShared, {
    reportFailure: false,
  });
  const writeLocal = useAtomCommand(instructionsEnvironment.write, {
    reportFailure: false,
  });

  if (query.error !== null && !query.data) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="me-auto text-xs text-destructive">
          {query.error}
        </p>
        <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
          <T>Try again</T>
        </Button>
      </div>
    );
  }
  if (!query.data) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>Loading…</T>
      </p>
    );
  }

  const data = query.data;
  const localEntry = projectId === null ? data.environment : data.project;
  const syncedEntry: SyncedInstructionsEntry | undefined =
    projectId === null
      ? (data.shared ?? (isJoinedToProfile ? EMPTY_SHARED_INSTRUCTIONS_ENTRY : undefined))
      : (data.repo ??
        (isJoinedToProfile && data.repoScopeKey !== undefined
          ? { scope: { type: "repo", projectId }, text: "", updatedAt: null, bytes: 0 }
          : undefined));

  // Combined bytes across all active tiers that an agent receives on this scope.
  const combinedBytes =
    instructionsByteLength(data.shared?.text ?? "") +
    instructionsByteLength(data.environment.text) +
    instructionsByteLength(data.repo?.text ?? "") +
    instructionsByteLength(data.project?.text ?? "");
  const combinedSize = formatBytes(combinedBytes, locale, m);
  const generalLimit = formatBytes(data.warnBytes, locale, m);
  const antigravityLimit = formatBytes(ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES, locale, m);

  const handleApplyShareSplit = async ({
    nextSharedText,
    nextLocalText,
  }: {
    readonly nextSharedText: string;
    readonly nextLocalText: string;
  }) => {
    const sharedResult = await writeShared({
      environmentId,
      input: {
        scope: { type: "shared" },
        text: nextSharedText,
        ...(data.shared?.updatedAt !== undefined
          ? { expectedUpdatedAt: data.shared.updatedAt }
          : {}),
      },
    });
    if (sharedResult._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not save shared instructions`,
      });
      return false;
    }
    const localResult = await writeLocal({
      environmentId,
      input: {
        scope: { type: "environment" },
        text: nextLocalText,
        expectedUpdatedAt: data.environment.updatedAt,
      },
    });
    if (localResult._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Moved sections to All my machines, but could not trim This machine`,
      });
      query.refresh();
      return false;
    }
    toastManager.add({
      type: "success",
      title: gt`Moved selected sections to All my machines`,
    });
    query.refresh();
    return true;
  };

  const loadMachineEntries = () => {
    if (loadingMachineEntries) return;
    const requestedEnvId = environmentId;
    setLoadingMachineEntries(true);
    void listMachineInstructions({ environmentId: requestedEnvId, input: {} }).then((res) => {
      setLoadingMachineEntries(false);
      if (res._tag === "Success") {
        setMachineEntriesState({
          environmentId: requestedEnvId,
          entries: res.value.entries,
          error: null,
        });
      } else {
        setMachineEntriesState({
          environmentId: requestedEnvId,
          entries: null,
          error: gt`Could not load other machines' local instructions.`,
        });
      }
    });
  };

  const handleToggleMachineContext = () => {
    const nextOpen = !machineContextOpen;
    setMachineContextOpen(nextOpen);
    if (nextOpen && machineEntries === null && !loadingMachineEntries) {
      loadMachineEntries();
    }
  };

  const handlePromotePeerLines = async (entry: ProfileSyncMachineInstructionEntry) => {
    if (!syncedEntry) return;
    const diff = diffNewInstructionLines(entry.text, syncedEntry.text);
    if (diff.newLines.length === 0) {
      toastManager.add({
        type: "info",
        title: gt`All lines from ${{ machine: entry.label }} are already in All my machines`,
      });
      return;
    }
    setPromotingMemberId(entry.memberId);
    const sharedResult = await writeShared({
      environmentId,
      input: {
        scope: { type: "shared" },
        text: diff.mergedSharedText,
        expectedUpdatedAt: syncedEntry.updatedAt,
      },
    });
    setPromotingMemberId(null);
    if (sharedResult._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Promoted ${{ count: diff.newLines.length }} line(s) from ${{ machine: entry.label }}`,
      });
      query.refresh();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not save shared instructions`,
      });
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs">
        <span className="text-muted-foreground">
          <T>Combined instruction size</T>
        </span>
        <span
          className={cn(
            "font-medium tabular-nums",
            combinedBytes > data.warnBytes
              ? "text-destructive"
              : combinedBytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES
                ? "text-warning-foreground"
                : "text-foreground",
          )}
        >
          {gt`${{ size: combinedSize }} / ${{ limit: generalLimit }}`}
        </span>
      </div>

      {combinedBytes > data.warnBytes ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            {gt`Combined instructions are over ${{ limit: generalLimit }}. Long instructions crowd agent context and increase prompt cost.`}
          </AlertDescription>
        </Alert>
      ) : combinedBytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            {gt`Combined instructions are over ${{ limit: antigravityLimit }} (Antigravity truncates instructions past 24 KB).`}
          </AlertDescription>
        </Alert>
      ) : null}

      {syncedEntry !== undefined ? (
        <section aria-labelledby={sharedHeadingId} className="flex min-w-0 flex-col gap-3">
          <div className="space-y-0.5">
            <h3 id={sharedHeadingId} className="text-ui font-medium text-foreground">
              {projectId === null ? <T>All my machines</T> : <T>This repo, all machines</T>}
            </h3>
            <p className="text-ui leading-5 text-pretty text-muted-foreground">
              {projectId === null ? (
                <T>
                  Synced across every machine in your Sync Profile. Keep preferences, coding style,
                  and non-machine-specific guidance here.
                </T>
              ) : data.repoScopeKey ? (
                <T>
                  Synced for every bound checkout of <Var>{data.repoScopeKey}</Var> across your
                  machines.
                </T>
              ) : (
                <T>Synced for every bound checkout of this repository across your machines.</T>
              )}
            </p>
          </div>
          <SyncedInstructionsDraft
            key={`${environmentId}:synced:${projectId ?? "global"}`}
            environmentId={environmentId}
            entry={syncedEntry}
            warnBytes={data.warnBytes}
            labelId={sharedHeadingId}
            disabled={!canWriteShared}
            onReload={query.refresh}
          />
        </section>
      ) : null}

      {localEntry !== undefined ? (
        <section aria-labelledby={localHeadingId} className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-0.5">
              <h3 id={localHeadingId} className="text-ui font-medium text-foreground">
                {projectId === null ? (
                  <T>This machine</T>
                ) : checkoutLabel ? (
                  gt`This checkout · ${{ checkout: checkoutLabel }}`
                ) : (
                  <T>This checkout</T>
                )}
              </h3>
              <p className="text-ui leading-5 text-pretty text-muted-foreground">
                {projectId === null ? (
                  <T>
                    Stays local to this machine. Good for machine-specific tools, paths, or host
                    notes.
                  </T>
                ) : (
                  <T>
                    Applies only to this local checkout, after shared repository and machine
                    instructions.
                  </T>
                )}
              </p>
            </div>
            {projectId === null &&
            syncedEntry !== undefined &&
            canWriteShared &&
            localEntry.text.trim().length > 0 ? (
              <Button size="xs" variant="outline" onClick={() => setShareOpen(true)}>
                <SquareSplitVerticalIcon className="size-3.5" />
                <T>Share sections…</T>
              </Button>
            ) : null}
          </div>
          <LocalInstructionsDraft
            key={`${environmentId}:local:${projectId ?? "global"}`}
            environmentId={environmentId}
            entry={localEntry}
            warnBytes={data.warnBytes}
            labelId={localHeadingId}
            onReload={query.refresh}
          />
        </section>
      ) : null}

      {projectId === null && syncedEntry !== undefined && localEntry !== undefined ? (
        <ShareSectionsDialog
          open={shareOpen}
          localText={localEntry.text}
          sharedText={syncedEntry.text}
          onClose={() => setShareOpen(false)}
          onApply={handleApplyShareSplit}
        />
      ) : null}

      {projectId === null && isJoinedToProfile ? (
        <section className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-muted/15 p-3">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-foreground"
            onClick={handleToggleMachineContext}
          >
            <span className="flex items-center gap-1.5">
              {machineContextOpen ? (
                <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
              )}
              <ServerIcon aria-hidden className="size-3.5 text-muted-foreground" />
              <T>Other machines' local instructions</T>
            </span>
            <span className="text-2xs text-muted-foreground">
              <T>Read-only context</T>
            </span>
          </button>
          {machineContextOpen ? (
            loadingMachineEntries ? (
              <p className="text-xs text-muted-foreground">
                <T>Loading machine instructions…</T>
              </p>
            ) : machineEntriesError !== null ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p role="alert" className="text-xs text-destructive">
                  {machineEntriesError}
                </p>
                <Button size="xs" variant="outline" onClick={loadMachineEntries}>
                  <T>Try again</T>
                </Button>
              </div>
            ) : machineEntries === null ? (
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  <T>Load local machine instructions for this environment.</T>
                </p>
                <Button size="xs" variant="outline" onClick={loadMachineEntries}>
                  <T>Load</T>
                </Button>
              </div>
            ) : machineEntries.filter((entry) => !entry.isSelf).length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No other machines have published local machine instructions yet.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                {machineEntries
                  .filter((entry) => !entry.isSelf)
                  .map((entry) => {
                    const diff = syncedEntry
                      ? diffNewInstructionLines(entry.text, syncedEntry.text)
                      : { newLines: [], mergedSharedText: "" };
                    return (
                      <div
                        key={entry.memberId}
                        className="flex flex-col gap-2 rounded-md border border-border bg-background/70 p-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs">
                            <span className="font-medium text-foreground">{entry.label}</span>
                            <span className="text-2xs text-muted-foreground tabular-nums">
                              {formatRelativeTimeLabel(entry.updatedAt, undefined, m)}
                            </span>
                          </div>
                          {canWriteShared &&
                          syncedEntry !== undefined &&
                          diff.newLines.length > 0 ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={promotingMemberId !== null}
                              onClick={() => void handlePromotePeerLines(entry)}
                            >
                              <UploadIcon aria-hidden className="size-3" />
                              {gt`Promote ${{ count: diff.newLines.length }} line(s) to All my machines`}
                            </Button>
                          ) : null}
                        </div>
                        {entry.text.trim().length > 0 ? (
                          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted/30 p-2 font-mono text-xs text-muted-foreground">
                            {entry.text}
                          </pre>
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            <T>No local instructions set on this machine.</T>
                          </p>
                        )}
                      </div>
                    );
                  })}
              </div>
            )
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function LocalInstructionsDraft({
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
  const write = useAtomCommand(instructionsEnvironment.write, { reportFailure: false });
  return (
    <InstructionsDraftEditor
      entry={entry}
      warnBytes={warnBytes}
      labelId={labelId}
      onReload={onReload}
      onSave={async (text, expectedUpdatedAt) => {
        const result = await write({
          environmentId,
          input: {
            scope: entry.scope,
            text,
            ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
          },
        });
        if (result._tag === "Success") {
          return { ok: true as const, saved: result.value.entry };
        }
        return {
          ok: false as const,
          interrupted: isAtomCommandInterrupted(result),
          failure: instructionsSaveFailure(squashAtomCommandFailure(result)),
        };
      }}
    />
  );
}

function SyncedInstructionsDraft({
  environmentId,
  entry,
  warnBytes,
  labelId,
  disabled,
  onReload,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: SyncedInstructionsEntry;
  readonly warnBytes: number;
  readonly labelId: string;
  readonly disabled: boolean;
  readonly onReload: () => void;
}) {
  const writeShared = useAtomCommand(instructionsEnvironment.writeShared, {
    reportFailure: false,
  });
  return (
    <InstructionsDraftEditor
      entry={entry}
      warnBytes={warnBytes}
      labelId={labelId}
      disabled={disabled}
      onReload={onReload}
      onSave={async (text, expectedUpdatedAt) => {
        const result = await writeShared({
          environmentId,
          input: {
            scope: entry.scope,
            text,
            ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
          },
        });
        if (result._tag === "Success") {
          return { ok: true as const, saved: result.value.entry };
        }
        return {
          ok: false as const,
          interrupted: isAtomCommandInterrupted(result),
          failure: instructionsSaveFailure(squashAtomCommandFailure(result)),
        };
      }}
    />
  );
}

function InstructionsDraftEditor({
  entry,
  warnBytes,
  labelId,
  disabled = false,
  footerPrefix,
  onReload,
  onSave,
}: {
  readonly entry: { readonly text: string; readonly updatedAt: string | null };
  readonly warnBytes: number;
  readonly labelId: string;
  readonly disabled?: boolean;
  readonly footerPrefix?: ReactNode;
  readonly onReload: () => void;
  readonly onSave: (
    text: string,
    expectedUpdatedAt: string | null | undefined,
  ) => Promise<
    | {
        readonly ok: true;
        readonly saved: { readonly text: string; readonly updatedAt: string | null };
      }
    | {
        readonly ok: false;
        readonly interrupted: boolean;
        readonly failure: InstructionsSaveFailure;
      }
  >;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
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
    const result = await onSave(sent, overwrite ? undefined : current.base.updatedAt);
    setSaving(false);
    if (result.ok) {
      setState((latest) => savedInstructionsEditorState(latest, sent, result.saved));
      return;
    }
    if (!result.interrupted) {
      setFailure(result.failure);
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
        rows={8}
        disabled={disabled}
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
        {footerPrefix}
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled || !status.dirty || saving}
          onClick={revert}
        >
          <T>Revert</T>
        </Button>
        <Button
          size="sm"
          disabled={disabled || !status.dirty || saving}
          onClick={() => void save(false)}
        >
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}
