import {
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  TerminalProcessChangedError,
  type ScopedThreadRef,
} from "@onicode/contracts";
import { scopeProjectRef } from "@onicode/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { abortTerminalPlainWrite } from "@onicode/client-runtime/state/terminal";
import * as Schema from "effect/Schema";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@onicode/shared/projectScripts";
import { nextTerminalId } from "@onicode/shared/terminalLabels";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import {
  selectThreadRightPanelState,
  terminalIdsClaimedByPanel,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProject, useThreadWorkspace } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { closingTerminalIds, holdTerminalIdWhileClosing } from "./closingTerminals";
import {
  terminalInputWriter,
  terminalInputWriterKey,
} from "@onicode/client-runtime/terminal-input-writer";

const isTerminalProcessChanged = Schema.is(TerminalProcessChangedError);

/** Where a new terminal starts. Omitted fields fall back to the thread's project and worktree. */
export interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath: string | null;
}

/** Allocate terminal ids and launch locations centrally so all surfaces share one view of sessions. */
export function useThreadTerminalActions(threadRef: ScopedThreadRef | null) {
  const openTerminalCommand = useAtomCommand(terminalEnvironment.open, "terminal open");
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminalCommand = useAtomCommand(terminalEnvironment.close, "terminal close");
  const serverWorkspace = useThreadWorkspace(threadRef);
  const draftThread = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) : null,
  );
  const projectRef =
    threadRef && serverWorkspace
      ? scopeProjectRef(threadRef.environmentId, serverWorkspace.projectId)
      : draftThread
        ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
        : null;
  const project = useProject(projectRef);
  const threadWorktreePath = serverWorkspace?.worktreePath ?? draftThread?.worktreePath ?? null;
  const knownSessions = useKnownTerminalSessions({
    environmentId: threadRef?.environmentId ?? null,
    threadId: threadRef?.threadId ?? null,
  });
  const drawerTerminalIds = useTerminalUiStateStore(
    (state) => selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalIds,
  );
  const panelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );

  const canWrite = () =>
    threadRef !== null && readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);

  // Server lists lag and colliding ids share a PTY; without read access, suffix ids to avoid unseen sessions.
  const allocateTerminalId = () => {
    const ids = new Set([
      ...(knownSessions ?? []).map((session) => session.target.terminalId),
      ...drawerTerminalIds,
      ...terminalIdsClaimedByPanel(panelSurfaces),
      ...(threadRef ? closingTerminalIds(threadRef) : []),
    ]);
    const canReuse =
      knownSessions !== null &&
      threadRef !== null &&
      readEnvironmentScope(threadRef.environmentId, AuthTerminalReadScope);
    return nextTerminalId([...ids], canReuse ? undefined : randomUUID());
  };

  const defaultLaunchLocation = (): TerminalLaunchLocation | null =>
    project
      ? {
          cwd: projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath: threadWorktreePath,
          }),
          worktreePath: threadWorktreePath,
        }
      : null;

  /** place mounts the destination before the server open resolves. */
  const launchTerminal = (input: {
    readonly place: (terminalId: string) => void;
    readonly terminalId?: string;
    readonly location?: TerminalLaunchLocation | null;
    readonly extraEnv?: Record<string, string>;
    readonly stopOnSettle?: boolean;
    readonly size?: { readonly cols: number; readonly rows: number };
  }) => {
    if (!threadRef || !canWrite() || !project) return null;
    const location = input.location ?? defaultLaunchLocation();
    if (!location) return null;
    const terminalId = input.terminalId ?? allocateTerminalId();
    input.place(terminalId);
    const result = openTerminalCommand({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        terminalId,
        cwd: location.cwd,
        ...(location.worktreePath !== null ? { worktreePath: location.worktreePath } : {}),
        projectId: project.id,
        env: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: location.worktreePath,
          ...(input.extraEnv ? { extraEnv: input.extraEnv } : {}),
        }),
        ...input.size,
        ...(input.stopOnSettle !== undefined ? { stopOnSettle: input.stopOnSettle } : {}),
      },
    });
    return { terminalId, result };
  };

  /** Ends a session and deletes its history. A failed close falls back to typing `exit`. */
  const closeTerminalSession = (terminalId: string, target = threadRef) => {
    if (!target || !readEnvironmentScope(target.environmentId, AuthTerminalOperateScope)) return;
    const environmentId = target.environmentId;
    const threadId = target.threadId;
    void holdTerminalIdWhileClosing(target, terminalId, async () => {
      const closeResult = await closeTerminalCommand({
        environmentId,
        input: { threadId, terminalId, deleteHistory: true },
      });
      if (
        closeResult._tag === "Failure" &&
        !isAtomCommandInterrupted(closeResult) &&
        readEnvironmentScope(environmentId, AuthTerminalOperateScope)
      ) {
        await writeTerminal({ environmentId, input: { threadId, terminalId, data: "exit\n" } });
      }
    });
  };

  /** Splits input longer than one `terminal.write`, queued behind input typed into the drawer. */
  const writeToTerminal = async (
    terminalId: string,
    data: string,
    options?: { readonly expectedPid?: number },
  ) => {
    if (!threadRef || !canWrite()) return null;
    const { environmentId, threadId } = threadRef;
    const pidGuard = options?.expectedPid === undefined ? {} : { expectedPid: options.expectedPid };
    const results: Array<Awaited<ReturnType<typeof writeTerminal>>> = [];
    let aborted = false;
    await terminalInputWriter(terminalInputWriterKey({ environmentId, threadId, terminalId }))(
      data,
      async (chunk, framing) => {
        const result = await writeTerminal({
          environmentId,
          input: { threadId, terminalId, data: chunk, ...framing, ...pidGuard },
        });
        if (result._tag === "Success") {
          results.push(result);
          return true;
        }
        if (isTerminalProcessChanged(squashAtomCommandFailure(result))) {
          aborted = true;
          return "not-dispatched";
        }
        results.push(result);
        return false;
      },
      {
        recover: async (bracketed) => {
          aborted = true;
          if (bracketed) {
            const result = await writeTerminal({
              environmentId,
              input: {
                threadId,
                terminalId,
                data: "\x1b[201~",
                bracketedPaste: "abort",
                ...pidGuard,
              },
            });
            return (
              result._tag === "Success" ||
              isTerminalProcessChanged(squashAtomCommandFailure(result))
            );
          }
          const result = await abortTerminalPlainWrite(appAtomRegistry, terminalEnvironment.write, {
            environmentId,
            input: { threadId, terminalId, ...pidGuard },
          });
          return (
            result._tag === "Success" || isTerminalProcessChanged(squashAtomCommandFailure(result))
          );
        },
      },
    );
    const failure = results.find((result) => result._tag === "Failure");
    if (failure) return failure;
    if (aborted) return null;
    return results.at(-1) ?? null;
  };

  return {
    canWrite: useStableCallback(canWrite),
    allocateTerminalId: useStableCallback(allocateTerminalId),
    launchTerminal: useStableCallback(launchTerminal),
    closeTerminalSession: useStableCallback(closeTerminalSession),
    writeToTerminal: useStableCallback(writeToTerminal),
  };
}
