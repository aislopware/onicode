import { isProviderPickerReady } from "@onicode/client-runtime/providerPickerReadiness";
import { threadPullRequestKeyOf } from "@onicode/client-runtime/thread-pull-requests";
import * as Dialog from "../../components/ui/Dialog";
import type {
  EnvironmentId,
  ProjectId,
  ServerProvider,
  ServerSettings,
  ThreadId,
  ThreadPullRequestLink,
  ThreadToolOverrides,
} from "@onicode/contracts";
import {
  type ComposerEnvironmentCandidate,
  type ComposerProjectCandidate,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@onicode/client-runtime/composerThreadItems";
import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/models";

const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_ENVIRONMENTS: ReadonlyArray<ComposerEnvironmentCandidate> = [];
const EMPTY_PROJECTS: ReadonlyArray<ComposerProjectCandidate> = [];
const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();
import { COMPOSER_CONTEXT_MAX_RECORDS } from "@onicode/contracts";
import {
  formatComposerContextReference,
  isInsideMarkdownCode,
  threadContextRecord,
} from "@onicode/shared/composerContextReferences";
import {
  assistantCitationDraftWithinLimit,
  environmentComposerContext,
  pullRequestComposerContext,
} from "../../lib/composerContext";
import { uuidv4 } from "../../lib/uuid";
import {
  type ComposerDraftInsertion,
  getComposerDraftSnapshot,
  composerContextImportsAtom,
  setComposerContextImporting,
  setComposerDraftContext,
  useComposerDraftSelection,
} from "../../state/use-composer-drafts";
import { USAGE_LIMITS_COMMAND } from "@onicode/shared/usageLimits";
import {
  PROVIDER_SESSION_VIEW_COMMANDS,
  type ProviderSessionView,
} from "@onicode/client-runtime/provider-session-views";
import {
  detectComposerTrigger,
  isTriggerAtPromptStart,
  replaceTextRange,
  serializeComposerFileLink,
  type ComposerTrigger,
} from "@onicode/shared/composerTrigger";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@onicode/shared/searchRanking";
import {
  providerSkillInstructions,
  providerSkillInstructionsPath,
  dedupeProviderSkillsByName,
  dedupeSlashMenuItems,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  providerSkillSearchText,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
  withoutDisabledSkills,
} from "@onicode/client-runtime/providerSkills";
import {
  formatComposerModelMention,
  rankComposerModelMentions,
} from "@onicode/client-runtime/composer-model-mentions";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { mSource, msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { serverEnvironment } from "../../state/server";
import {
  useComposerFolderSearch,
  useComposerPathSearch,
  useComposerPullRequestSearch,
  useThreadSearch,
} from "../../state/queries";
import { composerFolderParentPath } from "@onicode/client-runtime/composer-folder-mentions";
import type { ModelOption } from "../../lib/modelOptions";
import type { MessageResolver } from "../../i18n/messages";
import type { ComposerCommandItem } from "./ComposerCommandPopover";
import { scoreSlashSkillQuery } from "./composerSlashSkillSearch";
import { awaitAtomResult, settleAsyncResult } from "@onicode/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { useStableCallback } from "../../lib/useStableCallback";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";

const idleWorkspaceSnapshotRefreshAtom: Atom.Atom<unknown> = Atom.make<void>(undefined).pipe(
  Atom.withLabel("mobile:provider-workspace-snapshot-refresh:idle"),
);

function composerSelectionAtEnd(draftMessage: string): ComposerEditorSelection {
  return { start: draftMessage.length, end: draftMessage.length };
}

const NO_PROVIDER_SESSION_VIEWS: ReadonlyArray<ProviderSessionView> = [];

export function detectComposerMenuTrigger(text: string, cursor: number) {
  const trigger = detectComposerTrigger(text, cursor);
  return trigger && !isInsideMarkdownCode(text, cursor) ? trigger : null;
}

/**
 * A caret placed by an insertion (chips, pasted context) wins while the draft
 * still has the text it was placed in. Otherwise the composer's own caret is
 * clamped to the draft, and a caret from another owner starts at the end.
 */
export function resolveComposerMenuSelection(input: {
  readonly draftMessage: string;
  readonly ownerKey: string | null;
  readonly inserted: ComposerEditorSelection | null;
  readonly local: {
    readonly ownerKey: string | null;
    readonly start: number;
    readonly end: number;
  };
}): ComposerEditorSelection {
  if (input.inserted) return input.inserted;
  if (input.local.ownerKey !== input.ownerKey) return composerSelectionAtEnd(input.draftMessage);
  const length = input.draftMessage.length;
  return { start: Math.min(input.local.start, length), end: Math.min(input.local.end, length) };
}

interface ComposerMenuTriggerState {
  readonly ownerKey: string | null;
  readonly draftMessage: string;
  readonly trigger: ComposerTrigger | null;
}

const isSameTrigger = (a: ComposerTrigger | null, b: ComposerTrigger | null) =>
  a !== null && b !== null && a.kind === b.kind && a.rangeStart === b.rangeStart;

/** An edit or a new draft owner opens the trigger at the caret; a caret move alone only keeps it or closes it. */
export function resolveComposerMenuTrigger(input: {
  readonly previous: ComposerMenuTriggerState;
  readonly ownerKey: string | null;
  readonly draftMessage: string;
  readonly candidate: ComposerTrigger | null;
}): ComposerTrigger | null {
  const edited =
    input.previous.ownerKey !== input.ownerKey ||
    input.previous.draftMessage !== input.draftMessage;
  return edited || isSameTrigger(input.previous.trigger, input.candidate) ? input.candidate : null;
}

const PULL_REQUEST_STATE_LABELS = {
  open: msg({ context: "pull request state" })`open`,
  closed: msg({ context: "pull request state" })`closed`,
  merged: msg({ context: "pull request state" })`merged`,
} as const;

export function buildComposerSlashCommandItems(
  input: {
    readonly query: string;
    readonly atMessageStart: boolean;
    readonly hasThread: boolean;
    readonly hasCompactableConversation?: boolean;
    readonly offersUsageLimits?: boolean;
    /** Onicode's `/clear` replaces the provider's, which would clear a session Onicode still treats as live. */
    readonly offersFreshSession?: boolean;
    /** The server starts fresh sessions here, so the provider's `/clear` stays hidden even without Onicode's. */
    readonly freshSessionSupported?: boolean;
    readonly offersSideChat?: boolean;
    /** `/instructions` opens the instructions page for the thread's project. */
    readonly offersInstructions?: boolean;
    /** Onicode's `/context` and `/mcp` views replace the provider's text output. */
    readonly providerSessionViews?: ReadonlyArray<ProviderSessionView>;
    readonly selectedProviderStatus: Pick<ServerProvider, "driver" | "slashCommands"> | null;
  },
  resolve: MessageResolver = mSource,
): ComposerCommandItem[] {
  const query = input.query.toLowerCase();
  const items: ComposerCommandItem[] = "model".includes(query)
    ? [
        {
          id: "cmd:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: resolve(msg("Switch model")),
        },
      ]
    : [];

  // Providers expand commands only at the start of a message. Onicode commands
  // change local state and do not have this restriction, except `/clear`.
  if (!input.atMessageStart) return items;
  if (input.offersSideChat) {
    for (const [command, description] of [
      ["side", resolve(msg("Ask a side question in a new side chat"))],
      ["btw", resolve(msg("Same as /side"))],
    ] as const) {
      if (!command.includes(query)) continue;
      items.push({
        id: `cmd:${command}`,
        type: "slash-command",
        command,
        label: `/${command}`,
        description,
      });
    }
  }
  if (input.offersFreshSession && "clear".includes(query)) {
    items.push({
      id: "cmd:clear",
      type: "slash-command",
      command: "clear",
      label: "/clear",
      description: resolve(msg("Start a fresh session")),
    });
  }
  if (input.offersInstructions && "instructions".includes(query)) {
    items.push({
      id: "cmd:instructions",
      type: "slash-command",
      command: "instructions",
      label: "/instructions",
      description: resolve(msg("Edit the instructions agents get")),
    });
  }
  const sessionViews = input.providerSessionViews ?? [];
  for (const view of sessionViews) {
    if (!view.includes(query)) continue;
    items.push({
      id: `cmd:${view}`,
      type: "slash-command",
      command: view,
      label: `/${view}`,
      description: PROVIDER_SESSION_VIEW_COMMANDS[view].description,
    });
  }
  for (const command of input.selectedProviderStatus?.slashCommands ?? []) {
    if (!command.name.toLowerCase().includes(query)) continue;
    if (command.name === "clear" && (input.offersFreshSession || input.freshSessionSupported)) {
      continue;
    }
    if (sessionViews.some((view) => view === command.name)) continue;
    if (command.name === "compact" && !input.hasCompactableConversation) continue;
    if (command.name === USAGE_LIMITS_COMMAND.name && input.offersUsageLimits && !input.hasThread) {
      continue;
    }
    if (
      !input.hasThread &&
      input.selectedProviderStatus?.driver === "codex" &&
      command.name === "feedback"
    ) {
      continue;
    }
    items.push({
      id: `pcmd:${command.name}`,
      type: "provider-slash-command",
      command,
      label: `/${command.name}`,
      description: command.description ?? "",
    });
  }
  return items;
}

export function buildComposerModelItems(
  modelOptions: ReadonlyArray<ModelOption>,
  query: string,
  providers: ReadonlyArray<ServerProvider>,
): ComposerCommandItem[] {
  // The picker retains saved selections even when their provider is no longer usable.
  const readyProviderIds = new Set(
    providers.filter(isProviderPickerReady).map((provider) => provider.instanceId),
  );
  return rankComposerModelMentions(
    modelOptions.filter(
      (option) =>
        readyProviderIds.has(option.selection.instanceId) &&
        !option.isUnavailable &&
        !option.isHidden &&
        !option.isLegacy,
    ),
    query,
    (option) => ({
      name: option.label,
      slug: option.slug,
      ...(option.subtitle ? { subProvider: option.subtitle } : {}),
      driverKind: option.providerDriver,
      providerDisplayName: option.providerLabel,
    }),
  ).map((option) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.subtitle
      ? `${option.providerLabel} · ${option.subtitle}`
      : option.providerLabel,
  }));
}

export function resolveComposerCommandSelection(input: {
  readonly draftMessage: string;
  readonly trigger: Pick<ComposerTrigger, "rangeStart" | "rangeEnd">;
  readonly item: ComposerCommandItem;
}): { readonly text: string; readonly cursor: number } {
  const { draftMessage, trigger, item } = input;
  let replacement = "";
  if (item.type === "path") {
    replacement = `${serializeComposerFileLink(item.path)} `;
  } else if (item.type === "skill") {
    replacement = `$${item.skill.name} `;
  } else if (item.type === "slash-command") {
    replacement = `/${item.command} `;
  } else if (item.type === "provider-slash-command") {
    replacement = `/${item.command.name} `;
  } else if (item.type === "model") {
    replacement = `${formatComposerModelMention(item.option.selection.instanceId, item.option.selection.model)} `;
  }
  return replaceTextRange(draftMessage, trigger.rangeStart, trigger.rangeEnd, replacement);
}

export function useComposerCommandMenu({
  draftMessage,
  ownerKey,
  environmentId,
  threadShells = EMPTY_THREAD_SHELLS,
  projects = EMPTY_PROJECTS,
  environments = EMPTY_ENVIRONMENTS,
  linkedEnvironments = NO_LINKED_ENVIRONMENTS,
  currentThreadId = null,
  projectCwd,
  pullRequestProjectId = null,
  pullRequestRepository = null,
  threadPullRequests,
  selectedProviderStatus,
  hasThread,
  hasCompactableConversation,
  offersUsageLimits = false,
  enabled = true,
  onChangeDraftMessage,
  onUsageLimits,
  onOpenModelPicker,
  modelOptions,
  modelProviders,
  onFreshSession,
  freshSessionSupported = false,
  offersSideChat = false,
  providerSessionViews = NO_PROVIDER_SESSION_VIEWS,
  onProviderSessionView,
  onOpenInstructions,
  skillSwitches,
}: {
  readonly draftMessage: string;
  readonly ownerKey: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly threadShells?: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects?: ReadonlyArray<ComposerProjectCandidate>;
  readonly environments?: ReadonlyArray<ComposerEnvironmentCandidate>;
  /** The machines `environmentId` links to, by name, whose threads the picker also offers. */
  readonly linkedEnvironments?: ReadonlyMap<EnvironmentId, string>;
  readonly currentThreadId?: ThreadId | null;
  readonly projectCwd: string | null;
  readonly pullRequestProjectId?: ProjectId | null;
  readonly pullRequestRepository?: string | null;
  readonly threadPullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly selectedProviderStatus: ServerProvider | null;
  readonly hasThread: boolean;
  readonly hasCompactableConversation: boolean;
  readonly offersUsageLimits?: boolean;
  readonly enabled?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onUsageLimits?: () => void;
  /** `/model` opens this picker instead of inserting text. */
  readonly onOpenModelPicker: () => void;
  readonly modelOptions?: ReadonlyArray<ModelOption>;
  readonly modelProviders?: ReadonlyArray<ServerProvider>;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  readonly freshSessionSupported?: boolean;
  readonly offersSideChat?: boolean;
  readonly providerSessionViews?: ReadonlyArray<ProviderSessionView>;
  readonly onProviderSessionView?: (view: ProviderSessionView) => void;
  /** `/instructions` opens them; absent where this app cannot edit them. */
  readonly onOpenInstructions?: () => void;
  /** The skill switches where the thread runs; a switched-off skill is not offered. */
  readonly skillSwitches?: {
    readonly settings: Pick<ServerSettings, "disabledSkills" | "projectSettingsOverrides">;
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
  };
}) {
  const gt = useGT();
  const messages = useMessages();
  const [localSelection, setLocalSelection] = useState(() => ({
    ownerKey,
    ...composerSelectionAtEnd(draftMessage),
  }));
  // Thread mentions rank by recency as of when the composer mounted.
  const [now] = useState(() => Date.now());
  const insertedSelection = useComposerDraftSelection(ownerKey, draftMessage);
  const selection = resolveComposerMenuSelection({
    draftMessage,
    ownerKey,
    inserted: insertedSelection,
    local: localSelection,
  });
  const setSelection = (next: ComposerEditorSelection) =>
    setLocalSelection({ ownerKey, start: next.start, end: next.end });

  const providerSkills = selectedProviderStatus
    ? resolveProviderSkillsForCwd(selectedProviderStatus, projectCwd)
    : [];
  const skills =
    skillSwitches === undefined
      ? providerSkills
      : withoutDisabledSkills(providerSkills, skillSwitches.settings, skillSwitches);
  const selectedProviderInstanceId = selectedProviderStatus?.instanceId;
  const refreshWorkspaceSnapshot = useAtomRefresh(
    environmentId && projectCwd && selectedProviderInstanceId
      ? providerWorkspaceSnapshotRefresh({
          environmentId,
          instanceId: selectedProviderInstanceId,
          cwd: projectCwd,
        })
      : idleWorkspaceSnapshotRefreshAtom,
  );
  // Every draft change rechecks a stale snapshot, including drafts written by
  // another surface (a prompt link) that never move the editor selection.
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- refreshes the provider workspace snapshot atom whenever the draft text changes from any surface
  useEffect(() => {
    refreshWorkspaceSnapshot();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Draft changes are the recheck signal.
    draftMessage,
    refreshWorkspaceSnapshot,
  ]);
  const onSelectionChange = (nextSelection: ComposerEditorSelection) => {
    setSelection(nextSelection);
  };

  const caretTrigger =
    enabled && selection.start === selection.end
      ? detectComposerMenuTrigger(draftMessage, selection.end)
      : null;
  // The native editors report an edit's text and caret in one batch, so an unchanged draft means only the caret moved.
  const [shownTrigger, setShownTrigger] = useState<ComposerMenuTriggerState>(() => ({
    ownerKey,
    draftMessage,
    trigger: caretTrigger,
  }));
  const trigger = resolveComposerMenuTrigger({
    previous: shownTrigger,
    ownerKey,
    draftMessage,
    candidate: caretTrigger,
  });
  if (
    shownTrigger.ownerKey !== ownerKey ||
    shownTrigger.draftMessage !== draftMessage ||
    (shownTrigger.trigger === null) !== (trigger === null)
  ) {
    setShownTrigger({ ownerKey, draftMessage, trigger });
  }
  const pathSearch = useComposerPathSearch({
    environmentId,
    cwd: trigger?.kind === "path" ? projectCwd : null,
    query: trigger?.kind === "path" ? trigger.query : null,
  });
  const findsFolders = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.findDirectories === true,
  );
  const folderSearch = useComposerFolderSearch(
    {
      environmentId,
      cwd: trigger?.kind === "path" ? projectCwd : null,
      query: trigger?.kind === "path" ? trigger.query : null,
    },
    trigger?.kind === "path" && findsFolders,
  );
  // Mounts older settled threads matching the mention, here and on linked machines, which shells
  // may leave out.
  useThreadSearch(
    trigger?.kind === "path" && environmentId ? [environmentId, ...linkedEnvironments.keys()] : [],
    trigger?.kind === "path" ? trigger.query : "",
    { titlesOnly: true },
  );
  const pullRequestSearch = useComposerPullRequestSearch({
    environmentId,
    projectId: pullRequestProjectId,
    repository: pullRequestRepository,
    threadPullRequests,
    query: trigger?.kind === "pull-request" ? trigger.query : null,
  });

  const items = ((): ComposerCommandItem[] => {
    if (!trigger) return [];

    if (trigger.kind === "pull-request") {
      return pullRequestSearch.entries.map((entry) => ({
        id: `pr:${entry.projectId}:${threadPullRequestKeyOf(entry)}`,
        type: "pull-request",
        pullRequest: {
          number: entry.number,
          title: entry.title,
          url: entry.url,
          headBranch: entry.headBranch,
          baseBranch: entry.baseBranch,
          state: entry.state,
          isDraft: entry.isDraft,
        },
        label: `#${entry.number}`,
        description: `${entry.isDraft ? gt({ context: "pull request state" })`Draft` : messages(PULL_REQUEST_STATE_LABELS[entry.state])} · ${
          entry.repository.toLowerCase() === pullRequestRepository?.toLowerCase()
            ? ""
            : `${entry.repository} · `
        }${entry.title}`,
      }));
    }

    if (trigger.kind === "slash-command") {
      const q = trigger.query.toLowerCase();
      const visibleSkills = getProviderSkillsForSlashMenu(skills, true);
      const commandItems = buildComposerSlashCommandItems(
        {
          query: q,
          atMessageStart: isTriggerAtPromptStart(draftMessage, trigger),
          hasThread,
          hasCompactableConversation,
          offersUsageLimits,
          offersFreshSession: onFreshSession !== undefined,
          freshSessionSupported,
          offersSideChat,
          offersInstructions: onOpenInstructions !== undefined,
          providerSessionViews: onProviderSessionView ? providerSessionViews : undefined,
          selectedProviderStatus: selectedProviderStatus
            ? {
                ...selectedProviderStatus,
                slashCommands: getProviderSlashCommandsForSlashMenu(
                  resolveProviderSlashCommandsForCwd(selectedProviderStatus, projectCwd),
                  visibleSkills,
                  selectedProviderStatus.driver,
                ),
              }
            : null,
        },
        messages,
      );

      const skillItems = visibleSkills
        .flatMap((skill) => {
          const score = scoreSlashSkillQuery(skill, q);
          return score === null ? [] : [{ skill, score }];
        })
        .sort((left, right) => left.score - right.score)
        .map(({ skill }) => ({
          id: `skill:${skill.name}`,
          type: "skill" as const,
          skill,
          label: `skill:${skill.name}`,
          description: skill.shortDescription ?? skill.description ?? "",
        }));

      return dedupeSlashMenuItems([...commandItems, ...skillItems]);
    }

    if (trigger.kind === "skill") {
      const enabledSkills = dedupeProviderSkillsByName(
        skills.filter(isProviderSkillUserInvocable),
      ).filter(
        (skill) =>
          draftMessage[trigger.rangeStart] !== ":" ||
          (Boolean(projectCwd) && providerSkillInstructionsPath(skill) !== undefined),
      );
      const normalizedQuery = providerSkillSearchText(
        normalizeSearchQuery(trigger.query, { trimLeadingPattern: /^\p{Sc}+/u }),
      );

      if (!normalizedQuery) {
        return enabledSkills.slice(0, 20).map((skill) => ({
          id: `skill:${skill.name}`,
          type: "skill" as const,
          skill,
          label: skill.displayName ?? skill.name,
          description: skill.shortDescription ?? skill.description ?? "",
        }));
      }

      const ranked: Array<{
        item: (typeof enabledSkills)[number];
        score: number;
        tieBreaker: string;
      }> = [];
      for (const skill of enabledSkills) {
        const displayLabel = providerSkillSearchText(skill.displayName ?? skill.name);
        const scores = [
          scoreQueryMatch({
            value: providerSkillSearchText(skill.name),
            query: normalizedQuery,
            exactBase: 0,
            prefixBase: 2,
            boundaryBase: 4,
            includesBase: 6,
            fuzzyBase: 100,
            boundaryMarkers: ["-", "_", "/"],
          }),
          scoreQueryMatch({
            value: displayLabel,
            query: normalizedQuery,
            exactBase: 1,
            prefixBase: 3,
            boundaryBase: 5,
            includesBase: 7,
            fuzzyBase: 110,
          }),
          scoreQueryMatch({
            value: providerSkillSearchText(skill.shortDescription),
            query: normalizedQuery,
            exactBase: 20,
            prefixBase: 22,
            boundaryBase: 24,
            includesBase: 26,
          }),
          scoreQueryMatch({
            value: providerSkillSearchText(skill.description),
            query: normalizedQuery,
            exactBase: 30,
            prefixBase: 32,
            boundaryBase: 34,
            includesBase: 36,
          }),
        ].filter((score): score is number => score !== null);

        if (scores.length > 0) {
          insertRankedSearchResult(
            ranked,
            {
              item: skill,
              score: Math.min(...scores),
              tieBreaker: `${displayLabel}\u0000${skill.name}`,
            },
            20,
          );
        }
      }

      return ranked.map(({ item: skill }) => ({
        id: `skill:${skill.name}`,
        type: "skill" as const,
        skill,
        label: skill.displayName ?? skill.name,
        description: skill.shortDescription ?? skill.description ?? "",
      }));
    }

    if (trigger.kind === "path") {
      const threadItems = environmentId
        ? matchComposerThreadItems(
            {
              shells: threadShells,
              environmentId,
              linkedEnvironments,
              excludeThreadId: currentThreadId,
              query: trigger.query,
              now,
            },
            messages,
          )
        : [];
      const environmentItems = environmentId
        ? matchComposerEnvironmentItems(
            { environments, linkedEnvironments, environmentId, query: trigger.query },
            messages,
          )
        : [];
      const modelItems =
        modelOptions && modelProviders
          ? buildComposerModelItems(modelOptions, trigger.query, modelProviders)
          : [];
      return [
        ...threadItems,
        ...environmentItems,
        ...modelItems,
        ...(environmentId
          ? matchComposerProjectItems({ projects, environmentId, query: trigger.query }).map(
              (item) => ({ ...item, kind: "directory" as const }),
            )
          : []),
        ...pathSearch.entries.map((entry) => {
          const parts = entry.path.normalize("NFC").split("/");
          return {
            id: `path:${entry.path}`,
            type: "path" as const,
            path: entry.path,
            kind: entry.kind,
            label: parts[parts.length - 1] ?? entry.path,
            description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
          };
        }),
        ...folderSearch.entries.map((entry) => ({
          id: `folder:${entry.fullPath}`,
          type: "path" as const,
          path: entry.fullPath,
          kind: "directory" as const,
          label: entry.name,
          description: composerFolderParentPath(entry.fullPath),
        })),
      ];
    }

    return [];
  })();

  const insertSkillText = useStableCallback(
    (input: {
      ownerKey: string;
      workspaceKey: string;
      prompt: string;
      trigger: ComposerTrigger;
      instructions: string | null;
    }) => {
      if (
        ownerKey !== input.ownerKey ||
        input.workspaceKey !== `${environmentId}:${projectCwd}` ||
        draftMessage !== input.prompt ||
        getComposerDraftSnapshot(input.ownerKey).text !== input.prompt ||
        selection.start !== input.trigger.rangeEnd ||
        selection.end !== input.trigger.rangeEnd
      )
        return;
      if (input.instructions === null) {
        Dialog.alert(
          gt`Couldn't insert skill instructions. Choose a complete, readable local skill file.`,
        );
        return;
      }
      const next = replaceTextRange(
        input.prompt,
        input.trigger.rangeStart,
        input.trigger.rangeEnd,
        `${input.instructions}\n`,
      );
      if (!assistantCitationDraftWithinLimit(next.text)) {
        Dialog.alert(
          gt`These skill instructions would make the message too long to send. Shorten the draft or choose a shorter skill.`,
        );
        return;
      }
      setSelection({ start: next.cursor, end: next.cursor });
      onChangeDraftMessage(next.text);
    },
  );
  const onSelect = (item: ComposerCommandItem, live?: ComposerDraftInsertion) => {
    if (!trigger) return;
    const text = live?.text ?? draftMessage;
    let active = trigger;
    if (live && text !== draftMessage) {
      // A native flush can move the caret to another command. Follow the original token only.
      const { rangeStart, rangeEnd } = trigger;
      const prefix = text.startsWith(draftMessage.slice(0, rangeEnd));
      const suffix = text.endsWith(draftMessage.slice(rangeStart));
      // Repeated text can leave two plausible copies. Don't run a command on a guess.
      if (prefix === suffix) return;
      const offset = prefix ? 0 : text.length - draftMessage.length;
      const end = rangeEnd + offset;
      const extended = /\S/u.test(text[end] ?? "") && text[end] !== draftMessage[rangeEnd];
      if (extended && live.end <= end) return;
      const mapped = detectComposerMenuTrigger(text, extended ? live.end : end);
      if (!mapped || mapped.kind !== trigger.kind || mapped.rangeStart !== rangeStart + offset)
        return;
      active = mapped;
      if (
        (item.type === "provider-slash-command" ||
          (item.type === "slash-command" && item.command !== "model")) &&
        !isTriggerAtPromptStart(text, active)
      )
        return;
    }
    if (item.type === "skill" && text[active.rangeStart] === ":") {
      if (!environmentId || !projectCwd || !ownerKey) return;
      if (appAtomRegistry.get(composerContextImportsAtom)[ownerKey]) return;
      const operation = startComposerDraftOperation(ownerKey);
      const skillTrigger = active;
      setComposerContextImporting(ownerKey, true);
      void settleAsyncResult(() =>
        Effect.runPromiseExit(
          awaitAtomResult(
            appAtomRegistry,
            projectEnvironment.readFile({
              environmentId,
              input: { cwd: projectCwd, relativePath: item.skill.path },
            }),
            { refresh: true },
          ).pipe(Effect.timeout("15 seconds")),
          { signal: operation.signal },
        ),
      )
        .then((result) => {
          if (operation.signal.aborted) return;
          insertSkillText({
            ownerKey,
            workspaceKey: `${environmentId}:${projectCwd}`,
            prompt: text,
            trigger: skillTrigger,
            instructions:
              result._tag === "Success" ? providerSkillInstructions(result.value) : null,
          });
        })
        .finally(() => {
          operation.finish();
          setComposerContextImporting(ownerKey, false);
        });
      return;
    }
    if (item.type === "environment") {
      if (!ownerKey || active.kind !== "path") return;
      const record = environmentComposerContext(item.environmentId, item.label);
      const existing = getComposerDraftSnapshot(ownerKey).context?.records ?? [];
      const alreadyAttached = existing.some((entry) => entry.contextId === record.contextId);
      if (!alreadyAttached && existing.length >= COMPOSER_CONTEXT_MAX_RECORDS) {
        Dialog.alert(
          gt`Too many context items`,
          gt`Remove some context from the draft and try again.`,
        );
        return;
      }
      const result = replaceTextRange(
        text,
        active.rangeStart,
        active.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      if (!alreadyAttached) {
        const draft = getComposerDraftSnapshot(ownerKey);
        setComposerDraftContext(ownerKey, {
          version: 1,
          records: [...(draft.context?.records ?? []), record],
        });
      }
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "thread") {
      if (!ownerKey || active.kind !== "path") return;
      const shell = threadShells.find(
        (candidate) =>
          candidate.environmentId === item.thread.environmentId &&
          candidate.id === item.thread.threadId,
      );
      if (!shell) return;
      const record = threadContextRecord(item.thread, shell.title);
      const existing = getComposerDraftSnapshot(ownerKey).context?.records ?? [];
      const alreadyAttached = existing.some((entry) => entry.contextId === record.contextId);
      if (!alreadyAttached && existing.length >= COMPOSER_CONTEXT_MAX_RECORDS) {
        Dialog.alert(
          gt`Too many context items`,
          gt`Remove some context from the draft and try again.`,
        );
        return;
      }
      const result = replaceTextRange(
        text,
        active.rangeStart,
        active.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      if (!alreadyAttached) {
        const draft = getComposerDraftSnapshot(ownerKey);
        setComposerDraftContext(ownerKey, {
          version: 1,
          records: [...(draft.context?.records ?? []), record],
        });
      }
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }
    if (item.type === "pull-request") {
      if (
        !ownerKey ||
        active.kind !== "pull-request" ||
        !items.some((candidate) => candidate.id === item.id)
      )
        return;
      const record = pullRequestComposerContext(item.pullRequest, uuidv4());
      if (
        (getComposerDraftSnapshot(ownerKey).context?.records.length ?? 0) >=
        COMPOSER_CONTEXT_MAX_RECORDS
      ) {
        Dialog.alert(
          gt`Too many context items`,
          gt`Remove some context from the draft and try again.`,
        );
        return;
      }
      const result = replaceTextRange(
        text,
        active.rangeStart,
        active.rangeEnd,
        `${formatComposerContextReference(record)} `,
      );
      onChangeDraftMessage(result.text);
      const draft = getComposerDraftSnapshot(ownerKey);
      setComposerDraftContext(ownerKey, {
        version: 1,
        records: [...(draft.context?.records ?? []), record],
      });
      setSelection({ start: result.cursor, end: result.cursor });
      return;
    }

    const clearTriggerThen = (action: () => void) => {
      const cleared = replaceTextRange(text, active.rangeStart, active.rangeEnd, "");
      setSelection({ start: cleared.cursor, end: cleared.cursor });
      onChangeDraftMessage(cleared.text);
      action();
    };
    const sessionView =
      item.type === "slash-command"
        ? providerSessionViews.find((view) => view === item.command)
        : undefined;
    if (sessionView !== undefined && onProviderSessionView) {
      clearTriggerThen(() => onProviderSessionView(sessionView));
      return;
    }
    if (item.type === "slash-command" && item.command === "model") {
      clearTriggerThen(onOpenModelPicker);
      return;
    }
    if (item.type === "slash-command" && item.command === "clear" && onFreshSession) {
      clearTriggerThen(onFreshSession);
      return;
    }
    if (item.type === "slash-command" && item.command === "instructions" && onOpenInstructions) {
      clearTriggerThen(onOpenInstructions);
      return;
    }
    if (
      item.type === "provider-slash-command" &&
      item.command.name === USAGE_LIMITS_COMMAND.name &&
      onUsageLimits
    ) {
      clearTriggerThen(onUsageLimits);
      return;
    }

    const result = resolveComposerCommandSelection({ draftMessage: text, trigger: active, item });
    setSelection({ start: result.cursor, end: result.cursor });
    onChangeDraftMessage(result.text);
  };

  return {
    selection,
    onSelectionChange,
    trigger,
    items,
    skills,
    isLoading:
      trigger?.kind === "pull-request"
        ? pullRequestSearch.isPending
        : pathSearch.isPending || folderSearch.isPending,
    error:
      trigger?.kind === "pull-request"
        ? pullRequestProjectId === null || pullRequestRepository === null
          ? gt`Pull requests are unavailable for this project.`
          : pullRequestSearch.error
        : null,
    onSelect,
  };
}
