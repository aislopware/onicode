import type {
  CodeModeLiveProgress,
  CodeModeScriptAction,
  CodeModeScriptSummary,
  OrchestrationV2TurnItem,
} from "@onicode/contracts";
import {
  resolveOniMcpToolDefinition,
  type OniMcpToolDefinition,
  type OniMcpToolSummaryAction,
} from "@onicode/shared/oniMcpToolPresentation";
import { graphemeFloor } from "@onicode/shared/String";
import { mFallback, msg, part, select, type M } from "gt-i18n";

import { sourceControlClients } from "@onicode/client-runtime/source-control-clients";
import { oniToolSentence } from "./oniToolSentences.ts";

export type CodeModePresentationIcon = OniMcpToolDefinition["icon"] | "computer";

export type CodeModeStatusKey =
  | "inProgress"
  | "completed"
  | "failed"
  | "declined"
  | "stopped"
  | "other";

export interface CodeModePresentation {
  readonly displayName: string;
  readonly icon: CodeModePresentationIcon;
  readonly action?: "link-pr" | "unlink-pr" | "list-prs" | "watch-pr" | "unwatch-pr" | undefined;
  /** Optional MCP server source key (`mcp:<lowercase-name>`) for `useMcpServerIcon` lookup. */
  readonly mcpServerKey?: string | undefined;
}

function mcpSourceKey(server: string | undefined): string | undefined {
  const trimmed = server?.trim().toLowerCase();
  return trimmed ? `mcp:${trimmed}` : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function trimmedText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== "string") return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length <= maxLength
    ? collapsed
    : `${collapsed.slice(0, graphemeFloor(collapsed, maxLength - 1)).trimEnd()}…`;
}

function explicitInputTitle(input: unknown): string | undefined {
  const record = asRecord(input);
  if (!record) return undefined;
  const nested = asRecord(record.arguments) ?? asRecord(record.args);
  return (
    trimmedText(record.title) ??
    trimmedText(record.toolSummary) ??
    trimmedText(nested?.title) ??
    trimmedText(nested?.toolSummary)
  );
}

function statusKeyOf(status: string | undefined): CodeModeStatusKey {
  return status === "inProgress" ||
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped"
    ? status
    : "other";
}

function formatWithTitleStatus(title: string, status: CodeModeStatusKey, resolve: M): string {
  switch (status) {
    case "failed":
      return resolve(msg`Failed: ${{ title }}`);
    case "declined":
      return resolve(msg`Declined: ${{ title }}`);
    case "stopped":
      return resolve(msg`Stopped: ${{ title }}`);
    default:
      return title;
  }
}

function prActionKind(summaryAction: OniMcpToolSummaryAction): CodeModePresentation["action"] {
  return summaryAction === "link-pr" ||
    summaryAction === "unlink-pr" ||
    summaryAction === "list-prs" ||
    summaryAction === "watch-pr" ||
    summaryAction === "unwatch-pr"
    ? summaryAction
    : undefined;
}

function resolveOniActionDefinition(action: CodeModeScriptAction): OniMcpToolDefinition | null {
  if (action.op === "oni.mcpServers.remove") {
    return resolveOniMcpToolDefinition("oni_mcp_server_update", { server: null });
  }
  if (!action.tool) return null;
  return resolveOniMcpToolDefinition(
    action.tool,
    action.target !== undefined && action.op === "oni.pullRequests.list"
      ? { query: action.target }
      : undefined,
  );
}

function formatNumberedChangeRequest(
  summaryAction: OniMcpToolSummaryAction,
  status: CodeModeStatusKey,
  changeRequest: string,
  number: string,
  resolve: M,
): string | undefined {
  switch (summaryAction) {
    case "read-pr":
      return resolve(
        msg`${select(
          { status },
          {
            inProgress: part`Reading ${{ changeRequest }} #${{ number }}`,
            completed: part`Read ${{ changeRequest }} #${{ number }}`,
            failed: part`Failed to read ${{ changeRequest }} #${{ number }}`,
            declined: part`Declined to read ${{ changeRequest }} #${{ number }}`,
            stopped: part`Stopped reading ${{ changeRequest }} #${{ number }}`,
            other: part`Reading ${{ changeRequest }} #${{ number }}`,
          },
        )}`,
      );
    case "update-pr":
      return resolve(
        msg`${select(
          { status },
          {
            inProgress: part`Updating ${{ changeRequest }} #${{ number }}`,
            completed: part`Updated ${{ changeRequest }} #${{ number }}`,
            failed: part`Failed to update ${{ changeRequest }} #${{ number }}`,
            declined: part`Declined to update ${{ changeRequest }} #${{ number }}`,
            stopped: part`Stopped updating ${{ changeRequest }} #${{ number }}`,
            other: part`Updating ${{ changeRequest }} #${{ number }}`,
          },
        )}`,
      );
    case "review-pr":
      return resolve(
        msg`${select(
          { status },
          {
            inProgress: part`Reviewing ${{ changeRequest }} #${{ number }}`,
            completed: part`Reviewed ${{ changeRequest }} #${{ number }}`,
            failed: part`Failed to review ${{ changeRequest }} #${{ number }}`,
            declined: part`Declined to review ${{ changeRequest }} #${{ number }}`,
            stopped: part`Stopped reviewing ${{ changeRequest }} #${{ number }}`,
            other: part`Reviewing ${{ changeRequest }} #${{ number }}`,
          },
        )}`,
      );
    case "merge-pr":
      return resolve(
        msg`${select(
          { status },
          {
            inProgress: part`Merging ${{ changeRequest }} #${{ number }}`,
            completed: part`Merged ${{ changeRequest }} #${{ number }}`,
            failed: part`Failed to merge ${{ changeRequest }} #${{ number }}`,
            declined: part`Declined to merge ${{ changeRequest }} #${{ number }}`,
            stopped: part`Stopped merging ${{ changeRequest }} #${{ number }}`,
            other: part`Merging ${{ changeRequest }} #${{ number }}`,
          },
        )}`,
      );
    case "respond-pr":
      return resolve(
        msg`${select(
          { status },
          {
            inProgress: part`Responding on ${{ changeRequest }} #${{ number }}`,
            completed: part`Responded on ${{ changeRequest }} #${{ number }}`,
            failed: part`Failed to respond on ${{ changeRequest }} #${{ number }}`,
            declined: part`Declined to respond on ${{ changeRequest }} #${{ number }}`,
            stopped: part`Stopped responding on ${{ changeRequest }} #${{ number }}`,
            other: part`Responding on ${{ changeRequest }} #${{ number }}`,
          },
        )}`,
      );
    default:
      return undefined;
  }
}

function isAlreadyWaitingAction(action: CodeModeScriptAction): boolean {
  return (
    action.verb === "wait" ||
    action.op === "oni.threads.wait" ||
    action.op === "oni.exec.wait" ||
    action.op === "oni.preview.waitFor" ||
    action.op === "oni.tasks.backgroundWait"
  );
}

/** Ops whose native `summarizeOniToolCalls` inspects native input/output fields absent in `run_code`. */
const NON_DELEGABLE_SUMMARY_ACTIONS: ReadonlySet<OniMcpToolSummaryAction> = new Set([
  "attachment-send",
  "ci-rerun",
  "create-pr",
  "link-pr",
  "merge-pr",
  "plugin-install",
  "plugin-uninstall",
  "plugin-update",
  "skill-install",
  "skill-update",
  "thread-create",
  "unlink-pr",
  "write-pr-guides",
]);

function formatCodeModeAction(
  action: CodeModeScriptAction,
  status: CodeModeStatusKey,
  resolve: M = mFallback,
): CodeModePresentation | null {
  switch (action.kind) {
    case "oni_op": {
      const definition = resolveOniActionDefinition(action);
      if (definition !== null) {
        const sentence = oniToolSentence(definition.labels);
        const actionKind = prActionKind(definition.summaryAction);
        const prNumber = action.pullRequestNumber;
        const shortLabel =
          action.changeRequestKind ?? sourceControlClients.get(undefined).changeRequest.shortLabel;
        let displayName: string;
        if (sentence !== undefined) {
          if (prNumber !== undefined && sentence.changeRequest !== undefined) {
            displayName = resolve(
              sentence.changeRequest({
                status,
                changeRequest: shortLabel,
                number: String(prNumber),
              }),
            );
          } else if (prNumber !== undefined && definition.icon === "pull-request") {
            const numbered = formatNumberedChangeRequest(
              definition.summaryAction,
              status,
              shortLabel,
              String(prNumber),
              resolve,
            );
            displayName =
              numbered ?? `${resolve(sentence.detail({ status }))} · ${shortLabel} #${prNumber}`;
          } else {
            displayName = resolve(sentence.detail({ status }));
          }
        } else {
          const [verb, running, completed, detail] = definition.labels;
          const prefix =
            status === "completed"
              ? completed
              : status === "failed"
                ? `Failed to ${verb.toLowerCase()}`
                : status === "declined"
                  ? `Declined to ${verb.toLowerCase()}`
                  : status === "stopped"
                    ? `Stopped ${running.toLowerCase()}`
                    : running;
          displayName = `${prefix} ${prNumber !== undefined ? `${shortLabel} #${prNumber}` : detail}`;
        }
        return {
          displayName,
          icon: definition.icon,
          ...(actionKind === undefined ? {} : { action: actionKind }),
        };
      }
      if (action.op === "oni.exec.wait") {
        return {
          displayName: resolve(
            msg`${select(
              { status },
              {
                inProgress: "Waiting for a script",
                completed: "Waited for a script",
                failed: "Failed waiting for a script",
                declined: "Declined waiting for a script",
                stopped: "Stopped waiting for a script",
                other: "Waiting for a script",
              },
            )}`,
          ),
          icon: "onicode",
        };
      }
      if (action.op === "oni.exec.stop") {
        return {
          displayName: resolve(
            msg`${select(
              { status },
              {
                inProgress: "Stopping a script",
                completed: "Stopped a script",
                failed: "Failed to stop a script",
                declined: "Declined to stop a script",
                stopped: "Stopped a script",
                other: "Stopping a script",
              },
            )}`,
          ),
          icon: "onicode",
        };
      }
      if (action.op.startsWith("oni.exec.")) {
        return {
          displayName: resolve(
            msg`${select(
              { status },
              {
                inProgress: "Checking script status",
                completed: "Checked script status",
                failed: "Failed to check script status",
                declined: "Declined to check script status",
                stopped: "Stopped checking script status",
                other: "Checking script status",
              },
            )}`,
          ),
          icon: "onicode",
        };
      }
      if (action.op === "oni.images.bytes") {
        return {
          displayName: resolve(
            msg`${select(
              { status },
              {
                inProgress: "Reading image",
                completed: "Read image",
                failed: "Failed to read image",
                declined: "Declined to read image",
                stopped: "Stopped reading image",
                other: "Reading image",
              },
            )}`,
          ),
          icon: "onicode",
        };
      }
      return null;
    }

    case "browser": {
      const target = action.target;
      let displayName: string;
      if (action.verb === "navigate" && target) {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: part`Opening ${{ target }}`,
              completed: part`Opened ${{ target }}`,
              failed: part`Failed to open ${{ target }}`,
              declined: part`Declined to open ${{ target }}`,
              stopped: part`Stopped opening ${{ target }}`,
              other: part`Opening ${{ target }}`,
            },
          )}`,
        );
      } else if (action.verb === "click" && target) {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: part`Clicking “${{ target }}”`,
              completed: part`Clicked “${{ target }}”`,
              failed: part`Failed to click “${{ target }}”`,
              declined: part`Declined to click “${{ target }}”`,
              stopped: part`Stopped clicking “${{ target }}”`,
              other: part`Clicking “${{ target }}”`,
            },
          )}`,
        );
      } else if (action.verb === "screenshot") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Taking browser screenshot",
              completed: "Took browser screenshot",
              failed: "Failed to take browser screenshot",
              declined: "Declined to take browser screenshot",
              stopped: "Stopped taking browser screenshot",
              other: "Taking browser screenshot",
            },
          )}`,
        );
      } else if (action.verb === "fill") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Typing in browser",
              completed: "Typed in browser",
              failed: "Failed typing in browser",
              declined: "Declined typing in browser",
              stopped: "Stopped typing in browser",
              other: "Typing in browser",
            },
          )}`,
        );
      } else if (action.verb === "wait") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Waiting for page",
              completed: "Waited for page",
              failed: "Failed waiting for page",
              declined: "Declined waiting for page",
              stopped: "Stopped waiting for page",
              other: "Waiting for page",
            },
          )}`,
        );
      } else if (action.verb === "inspect") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Inspecting page",
              completed: "Inspected page",
              failed: "Failed to inspect page",
              declined: "Declined to inspect page",
              stopped: "Stopped inspecting page",
              other: "Inspecting page",
            },
          )}`,
        );
      } else if (target) {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: part`Using browser · ${{ target }}`,
              completed: part`Used browser · ${{ target }}`,
              failed: part`Failed in browser · ${{ target }}`,
              declined: part`Declined browser · ${{ target }}`,
              stopped: part`Stopped browser · ${{ target }}`,
              other: part`Using browser · ${{ target }}`,
            },
          )}`,
        );
      } else {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Using browser",
              completed: "Used browser",
              failed: "Failed in browser",
              declined: "Declined browser",
              stopped: "Stopped browser",
              other: "Using browser",
            },
          )}`,
        );
      }
      return { displayName, icon: "browser" };
    }

    case "device": {
      const target = action.target;
      let displayName: string;
      if (action.verb === "launch" && target) {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: part`Launching ${{ target }}`,
              completed: part`Launched ${{ target }}`,
              failed: part`Failed to launch ${{ target }}`,
              declined: part`Declined to launch ${{ target }}`,
              stopped: part`Stopped launching ${{ target }}`,
              other: part`Launching ${{ target }}`,
            },
          )}`,
        );
      } else if (action.verb === "install") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Installing app on device",
              completed: "Installed app on device",
              failed: "Failed to install app on device",
              declined: "Declined to install app on device",
              stopped: "Stopped installing app on device",
              other: "Installing app on device",
            },
          )}`,
        );
      } else if (action.verb === "screenshot") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Capturing device screen",
              completed: "Captured device screen",
              failed: "Failed to capture device screen",
              declined: "Declined to capture device screen",
              stopped: "Stopped capturing device screen",
              other: "Capturing device screen",
            },
          )}`,
        );
      } else if (action.verb === "logs") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Reading device logs",
              completed: "Read device logs",
              failed: "Failed to read device logs",
              declined: "Declined to read device logs",
              stopped: "Stopped reading device logs",
              other: "Reading device logs",
            },
          )}`,
        );
      } else {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Using device",
              completed: "Used device",
              failed: "Failed on device",
              declined: "Declined device",
              stopped: "Stopped device",
              other: "Using device",
            },
          )}`,
        );
      }
      return { displayName, icon: "device" };
    }

    case "computer": {
      const target = action.target;
      let displayName: string;
      if (target) {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: part`Controlling ${{ target }}`,
              completed: part`Controlled ${{ target }}`,
              failed: part`Failed controlling ${{ target }}`,
              declined: part`Declined controlling ${{ target }}`,
              stopped: part`Stopped controlling ${{ target }}`,
              other: part`Controlling ${{ target }}`,
            },
          )}`,
        );
      } else if (action.verb === "screenshot") {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Capturing screen",
              completed: "Captured screen",
              failed: "Failed to capture screen",
              declined: "Declined to capture screen",
              stopped: "Stopped capturing screen",
              other: "Capturing screen",
            },
          )}`,
        );
      } else {
        displayName = resolve(
          msg`${select(
            { status },
            {
              inProgress: "Using computer",
              completed: "Used computer",
              failed: "Failed on computer",
              declined: "Declined computer",
              stopped: "Stopped computer",
              other: "Using computer",
            },
          )}`,
        );
      }
      return { displayName, icon: "computer" };
    }

    case "mcp": {
      const target =
        action.server && action.target
          ? `${action.server} · ${action.target}`
          : (action.server ?? action.target ?? action.op);
      const displayName = resolve(
        msg`${select(
          { status },
          {
            inProgress: part`Calling ${{ target }}`,
            completed: part`Called ${{ target }}`,
            failed: part`Failed ${{ target }}`,
            declined: part`Declined ${{ target }}`,
            stopped: part`Stopped ${{ target }}`,
            other: part`Calling ${{ target }}`,
          },
        )}`,
      );
      const mcpServerKey = mcpSourceKey(action.server);
      return {
        displayName,
        icon: "onicode",
        ...(mcpServerKey === undefined ? {} : { mcpServerKey }),
      };
    }

    case "shell": {
      const program = action.target;
      const displayName = program
        ? resolve(
            msg`${select(
              { status },
              {
                inProgress: part`Running ${{ program }}`,
                completed: part`Ran ${{ program }}`,
                failed: part`Failed ${{ program }}`,
                declined: part`Declined ${{ program }}`,
                stopped: part`Stopped ${{ program }}`,
                other: part`Running ${{ program }}`,
              },
            )}`,
          )
        : resolve(
            msg`${select(
              { status },
              {
                inProgress: "Running command",
                completed: "Ran command",
                failed: "Failed command",
                declined: "Declined command",
                stopped: "Stopped command",
                other: "Running command",
              },
            )}`,
          );
      return { displayName, icon: "onicode" };
    }

    case "fetch": {
      const host = action.target;
      const displayName = host
        ? resolve(
            msg`${select(
              { status },
              {
                inProgress: part`Fetching ${{ host }}`,
                completed: part`Fetched ${{ host }}`,
                failed: part`Failed fetching ${{ host }}`,
                declined: part`Declined fetching ${{ host }}`,
                stopped: part`Stopped fetching ${{ host }}`,
                other: part`Fetching ${{ host }}`,
              },
            )}`,
          )
        : resolve(
            msg`${select(
              { status },
              {
                inProgress: "Fetching URL",
                completed: "Fetched URL",
                failed: "Failed fetching URL",
                declined: "Declined fetching URL",
                stopped: "Stopped fetching URL",
                other: "Fetching URL",
              },
            )}`,
          );
      return { displayName, icon: "browser" };
    }

    case "fs": {
      const file = action.target;
      const isWrite = action.verb === "write";
      const displayName = file
        ? isWrite
          ? resolve(
              msg`${select(
                { status },
                {
                  inProgress: part`Writing ${{ file }}`,
                  completed: part`Wrote ${{ file }}`,
                  failed: part`Failed writing ${{ file }}`,
                  declined: part`Declined writing ${{ file }}`,
                  stopped: part`Stopped writing ${{ file }}`,
                  other: part`Writing ${{ file }}`,
                },
              )}`,
            )
          : resolve(
              msg`${select(
                { status },
                {
                  inProgress: part`Reading ${{ file }}`,
                  completed: part`Read ${{ file }}`,
                  failed: part`Failed reading ${{ file }}`,
                  declined: part`Declined reading ${{ file }}`,
                  stopped: part`Stopped reading ${{ file }}`,
                  other: part`Reading ${{ file }}`,
                },
              )}`,
            )
        : isWrite
          ? resolve(
              msg`${select(
                { status },
                {
                  inProgress: "Writing file",
                  completed: "Wrote file",
                  failed: "Failed writing file",
                  declined: "Declined writing file",
                  stopped: "Stopped writing file",
                  other: "Writing file",
                },
              )}`,
            )
          : resolve(
              msg`${select(
                { status },
                {
                  inProgress: "Reading file",
                  completed: "Read file",
                  failed: "Failed reading file",
                  declined: "Declined reading file",
                  stopped: "Stopped reading file",
                  other: "Reading file",
                },
              )}`,
            );
      return { displayName, icon: "onicode" };
    }

    case "image":
      return {
        displayName: resolve(
          msg`${select(
            { status },
            {
              inProgress: "Attaching image",
              completed: "Attached image",
              failed: "Failed attaching image",
              declined: "Declined attaching image",
              stopped: "Stopped attaching image",
              other: "Attaching image",
            },
          )}`,
        ),
        icon: "onicode",
      };

    default:
      return null;
  }
}

function primaryIconForSummary(summary: CodeModeScriptSummary | undefined): {
  readonly icon: CodeModePresentationIcon;
  readonly mcpServerKey?: string | undefined;
} {
  const first = summary?.actions[0];
  if (!first) return { icon: "onicode" };
  if (first.kind === "browser" || first.kind === "fetch") return { icon: "browser" };
  if (first.kind === "device") return { icon: "device" };
  if (first.kind === "computer") return { icon: "computer" };
  if (first.kind === "mcp") {
    const mcpServerKey = mcpSourceKey(first.server);
    return {
      icon: "onicode",
      ...(mcpServerKey === undefined ? {} : { mcpServerKey }),
    };
  }
  if (first.kind === "oni_op") {
    const def = resolveOniActionDefinition(first);
    if (def) return { icon: def.icon };
  }
  return { icon: "onicode" };
}

function summarizeStaticActions(
  summary: CodeModeScriptSummary,
  status: CodeModeStatusKey,
  resolve: M,
): CodeModePresentation | null {
  const { actions } = summary;
  if (actions.length === 0) return null;

  // Single distinct action: render it identically to its native tool presentation.
  if (actions.length === 1) {
    return formatCodeModeAction(actions[0]!, status, resolve);
  }

  // Multiple actions within one UI surface (browser / device / computer): pick the anchor action.
  const firstKind = actions[0]!.kind;
  if (
    (firstKind === "browser" || firstKind === "device" || firstKind === "computer") &&
    actions.every((action) => action.kind === firstKind)
  ) {
    const anchor =
      actions.find((action) => action.verb === "navigate" && action.target) ??
      actions.find((action) => action.target) ??
      actions[0]!;
    const formatted = formatCodeModeAction(anchor, status, resolve);
    if (formatted !== null) return formatted;
  }

  // Deduplicate all formatted labels first so `(+N)` reflects distinct remaining steps accurately.
  const distinct: CodeModePresentation[] = [];
  for (const action of actions) {
    const item = formatCodeModeAction(action, status, resolve);
    if (item !== null && !distinct.some((seen) => seen.displayName === item.displayName)) {
      distinct.push(item);
    }
  }
  if (distinct.length === 0) return null;
  if (distinct.length === 1) return distinct[0]!;
  const extra = Math.max(0, distinct.length - 2);
  const first = distinct[0]!;
  const second = distinct[1]!;
  const displayName =
    extra > 0
      ? `${first.displayName} · ${second.displayName} (+${extra})`
      : `${first.displayName} · ${second.displayName}`;
  return {
    displayName,
    icon: first.icon,
    ...(first.mcpServerKey === undefined ? {} : { mcpServerKey: first.mcpServerKey }),
  };
}

/**
 * Layers live runtime progress, explicit title, server-parsed AST actions, and leading comment
 * fallback for a `run_code` turn item. Returns `null` when nothing overrides "Running a script".
 */
export function resolveCodeModeWorkPresentation(
  item: OrchestrationV2TurnItem | undefined,
  input: unknown,
  status: string | undefined,
  resolve: M = mFallback,
): CodeModePresentation | null {
  const statusKey = statusKeyOf(status);
  const dynamicItem = item?.type === "dynamic_tool" ? item : undefined;
  const summary = dynamicItem?.codeModeSummary;
  const progress: CodeModeLiveProgress | undefined =
    statusKey === "inProgress" && dynamicItem?.codeModeProgress?.phase === "running"
      ? dynamicItem.codeModeProgress
      : undefined;
  const explicitTitle =
    summary?.explicitTitle === true && summary.title ? summary.title : explicitInputTitle(input);

  // Layer 1: Live runtime gate op while actively running (yields to title/AST when phase === "idle").
  if (progress !== undefined) {
    const live = formatCodeModeAction(progress.action, "inProgress", resolve);
    if (live !== null) {
      const liveText =
        progress.waiting === true && !isAlreadyWaitingAction(progress.action)
          ? resolve(msg`Waiting · ${{ step: live.displayName }}`)
          : live.displayName;
      const multiStep = progress.seq > 1 || (summary?.totalActions ?? 0) > 1;
      const displayName =
        explicitTitle && multiStep && explicitTitle !== liveText
          ? `${explicitTitle} · ${liveText}`
          : liveText;
      return {
        ...live,
        displayName,
      };
    }
  }

  // Layer 2: Explicit author title (`input.title` / Antigravity `toolSummary`).
  // Exception: if the script is a single known `oni_op`, prefer the native localized op label when
  // there is no custom title; if an explicit title IS given, honor the author's intent with the domain icon.
  if (explicitTitle !== undefined) {
    const primary = primaryIconForSummary(summary);
    return {
      displayName: formatWithTitleStatus(explicitTitle, statusKey, resolve),
      icon: primary.icon,
      ...(primary.mcpServerKey === undefined ? {} : { mcpServerKey: primary.mcpServerKey }),
    };
  }

  // Layer 3: Static AST actions.
  if (summary !== undefined) {
    const astPresentation = summarizeStaticActions(summary, statusKey, resolve);
    if (astPresentation !== null) return astPresentation;

    // Layer 4: Leading comment fallback.
    if (summary.title) {
      return {
        displayName: formatWithTitleStatus(summary.title, statusKey, resolve),
        icon: "onicode",
      };
    }
  }

  return null;
}

/**
 * If a `run_code` entry performs a single known Onicode MCP op (e.g. `oni.pullRequests.read`),
 * returns that op's summary action so collapsed tool groups summarize it natively ("Read 1 PR")
 * instead of generically ("Ran 1 script").
 */
export function resolveCodeModeDelegateSummaryAction(
  item: OrchestrationV2TurnItem | undefined,
): OniMcpToolSummaryAction | null {
  if (item?.type !== "dynamic_tool") return null;
  const summary = item.codeModeSummary;
  if (
    !summary ||
    summary.explicitTitle === true ||
    summary.totalActions !== 1 ||
    summary.actions.length !== 1
  ) {
    return null;
  }
  const only = summary.actions[0]!;
  if (only.kind !== "oni_op") return null;
  const summaryAction = resolveOniActionDefinition(only)?.summaryAction ?? null;
  if (summaryAction === null || NON_DELEGABLE_SUMMARY_ACTIONS.has(summaryAction)) return null;
  return summaryAction;
}
