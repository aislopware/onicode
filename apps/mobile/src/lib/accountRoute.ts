import {
  accountRoutingForPick,
  resolveNextTurnMember,
  resolveThreadAccountRoute,
  type ThreadAccountRoute,
} from "@onicode/client-runtime/state/provider-pool-ui";
import type { ProjectId } from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";

import * as Equal from "effect/Equal";

import { modelSelectionsEqual } from "../state/thread-outbox-model";
import { isDisabledForProject, isModelSelectionUnavailable } from "./modelOptions";

type ServerConfig = Parameters<typeof isModelSelectionUnavailable>[0];

interface AccountRouteInput {
  readonly config: ServerConfig;
  readonly projectId: ProjectId | null;
  readonly instanceId: ProviderInstanceId;
  readonly accountRouting: ThreadAccountRouting | null | undefined;
}

const configPools = (
  config: ServerConfig,
  projectId: ProjectId | null,
  keptFor?: ThreadAccountRouting | null,
) =>
  config
    ? resolveEffectiveProviderPools({
        settings: config.settings,
        providers: config.providers,
        projectId,
        keptFor,
      })
    : [];

/** How the server routes a thread on `instanceId`, by the project's pools. */
export function accountRouteFor(input: AccountRouteInput): ThreadAccountRoute {
  return resolveThreadAccountRoute({
    pools: configPools(input.config, input.projectId, input.accountRouting),
    providers: input.config?.providers ?? [],
    instanceId: input.instanceId,
    accountRouting: input.accountRouting,
  });
}

/** The routing to store with a model picked on `pickedInstanceId`. */
export function accountRoutingForModelPick(
  current: AccountRouteInput,
  pickedInstanceId: ProviderInstanceId,
): ThreadAccountRouting | null {
  return accountRoutingForPick(
    accountRouteFor(current),
    configPools(current.config, current.projectId),
    pickedInstanceId,
  );
}

/** The account an Auto thread's next message runs on, when that is not its own. */
export function nextTurnMemberFor(
  config: NonNullable<ServerConfig>,
  projectId: ProjectId | null,
  input: Omit<Parameters<typeof resolveNextTurnMember>[0], "providers" | "isAllowed">,
) {
  const { instanceId } = input.selection;
  const provider = config.providers.find((entry) => entry.instanceId === instanceId);
  return resolveNextTurnMember({
    ...input,
    providers: config.providers,
    isAllowed: !isDisabledForProject(config, provider, instanceId, projectId),
  });
}

/** Whether a message has nothing to run on: an Auto thread also has its pool's other accounts. */
export function isSendModelUnavailable(
  config: ServerConfig,
  selection: ModelSelection | null | undefined,
  projectId: ProjectId | null,
  accountRouting: ThreadAccountRouting | null | undefined,
): boolean {
  if (!config || !selection || !isModelSelectionUnavailable(config, selection, projectId)) {
    return false;
  }
  const next = nextTurnMemberFor(config, projectId, {
    route: accountRouteFor({
      config,
      projectId,
      instanceId: selection.instanceId,
      accountRouting,
    }),
    selection,
    nowMs: Date.now(),
  });
  return (
    next === null ||
    isModelSelectionUnavailable(config, { ...selection, instanceId: next.instanceId }, projectId)
  );
}

interface ThreadModel {
  readonly modelSelection: ModelSelection;
  readonly accountRouting?: ThreadAccountRouting | null | undefined;
}

/** What a pick on an existing thread keeps in the draft, and what it saves on the thread now. */
export function planThreadModelPick(input: {
  readonly thread: ThreadModel | null;
  readonly hasDraftPick: boolean;
  readonly modelSelection: ModelSelection;
  readonly accountRouting: ThreadAccountRouting | null | undefined;
}): {
  readonly keepInDraft: boolean;
  readonly save: {
    readonly modelSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null;
    readonly keepModelSelection?: boolean;
  } | null;
} {
  const { thread, modelSelection, accountRouting } = input;
  const pick = { modelSelection, ...(accountRouting === undefined ? {} : { accountRouting }) };
  if (
    thread !== null &&
    !input.hasDraftPick &&
    accountRouting?.mode === "auto" &&
    modelSelectionsEqual(thread.modelSelection, modelSelection)
  ) {
    // Auto must not bring back the account this phone last saw, so it saves only the routing. The
    // shell shows it at once and reverts a failure.
    return {
      keepInDraft: false,
      save: Equal.equals(thread.accountRouting ?? null, accountRouting)
        ? null
        : { ...pick, keepModelSelection: true },
    };
  }
  // Another instance replaces the live session, which may hold an open question; that pick
  // still waits for a sent message.
  return {
    keepInDraft: true,
    save: thread?.modelSelection.instanceId === modelSelection.instanceId ? pick : null,
  };
}
