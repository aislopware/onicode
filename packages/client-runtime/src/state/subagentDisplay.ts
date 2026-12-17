import type {
  ModelSelection,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2ThreadShell,
  OrchestrationProjectShell,
  ServerProvider,
} from "@onicode/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@onicode/shared/model";
import { fileDisplayName } from "@onicode/shared/path";
import { graphemeFloor, trimCutPrefix } from "@onicode/shared/String";
import { resolveModelShortName } from "../providerClients.ts";
import { isSettledSubagentStatus } from "./subagentRuntime.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function subagentGroupSummary(
  members: ReadonlyArray<{ readonly status: OrchestrationV2TurnItemStatus }>,
  resolve: M = mSource,
) {
  const active = members.some(
    ({ status }) => status === "pending" || status === "running" || status === "waiting",
  );
  return {
    label: active
      ? resolve(
          msg`${plural(
            { count: members.length },
            {
              one: part`Kicked off ${{ count: members.length }} subagent`,
              other: part`Kicked off ${{ count: members.length }} subagents`,
            },
          )}`,
        )
      : resolve(
          msg`${plural(
            { count: members.length },
            {
              one: part`Ran ${{ count: members.length }} subagent`,
              other: part`Ran ${{ count: members.length }} subagents`,
            },
          )}`,
        ),
    active,
    failed: members.some(({ status }) => status === "failed"),
  };
}

const SUBAGENT_STATUS_COUNTS = {
  working: ({ count }: { count: number }) => msg`${{ count }} working`,
  done: ({ count }: { count: number }) => msg`${{ count }} done`,
  failed: ({ count }: { count: number }) => msg`${{ count }} failed`,
  stopped: ({ count }: { count: number }) => msg`${{ count }} stopped`,
  idle: ({ count }: { count: number }) => msg`${{ count }} idle`,
};

export function summarizeSubagentStatuses(
  statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>,
  resolve: M = mSource,
): string {
  const counts = { working: 0, done: 0, failed: 0, stopped: 0, idle: 0 };
  for (const status of statuses) {
    if (status === "pending" || status === "running" || status === "waiting") counts.working += 1;
    else if (status === "completed") counts.done += 1;
    else if (status === "failed") counts.failed += 1;
    else if (status === "idle") counts.idle += 1;
    else counts.stopped += 1;
  }
  return (Object.keys(counts) as Array<keyof typeof counts>)
    .filter((key) => counts[key] > 0)
    .map((key) => resolve(SUBAGENT_STATUS_COUNTS[key]({ count: counts[key] })))
    .join(" · ");
}

export function formatSubagentDisplayTitle(title: string): string {
  const displayTitle = title.replace(/^Subagent:\s*/i, "");
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(displayTitle);
  if (path === null) return displayTitle;

  const name = path[1]!.replace(/[_\s]+/gu, " ").trim();
  return name.replace(/(^|\s)\S/gu, (letter) => letter.toUpperCase()) || displayTitle;
}

export function resolveSubagentMetadata(
  input: {
    readonly model: string | null;
    readonly modelSelection?: Pick<ModelSelection, "model"> | undefined;
    readonly provider?: Pick<ServerProvider, "driver" | "models"> | null | undefined;
    readonly parentThread?:
      | Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">
      | null
      | undefined;
    readonly childThread?:
      | Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath">
      | null
      | undefined;
    readonly parentProject?: Pick<OrchestrationProjectShell, "workspaceRoot"> | null | undefined;
    readonly childProject?:
      | Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">
      | null
      | undefined;
  },
  resolve: M = mSource,
) {
  const model = input.model?.trim() || input.modelSelection?.model.trim();
  const slug = input.provider
    ? resolveSelectableModel(input.provider.driver, model, input.provider.models)
    : model;
  const catalogModel = input.provider?.models.find((candidate) => candidate.slug === slug);
  const reportedLabel = catalogModel
    ? (resolveModelShortName(catalogModel, input.provider?.driver) ?? catalogModel.name)
    : model
      ? formatModelSlugName(model)
      : resolve(msg("Not reported"));
  const qualifier = catalogModel?.subProvider?.trim();
  const modelLabel = qualifier
    ? reportedLabel
        .replace(
          new RegExp(
            `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
            "iu",
          ),
          "",
        )
        .trim() || reportedLabel
    : reportedLabel;
  const parentWorkspace = input.parentThread?.worktreePath ?? input.parentProject?.workspaceRoot;
  const childWorkspace = input.childThread?.worktreePath ?? input.childProject?.workspaceRoot;
  const workspace = [
    ...(input.parentThread &&
    input.childProject &&
    input.childProject.id !== input.parentThread.projectId
      ? [
          {
            label: resolve(msg({ context: "field label" })`Project`),
            value: input.childProject.title,
          },
        ]
      : []),
    ...(parentWorkspace && childWorkspace && parentWorkspace !== childWorkspace
      ? [
          {
            label: input.childThread?.branch
              ? resolve(msg({ context: "field label" })`Branch`)
              : input.childThread?.worktreePath
                ? resolve(msg({ context: "field label" })`Worktree`)
                : resolve(msg({ context: "field label" })`Workspace`),
            value: input.childThread?.branch ?? fileDisplayName(childWorkspace),
          },
        ]
      : []),
  ];
  return { modelLabel, modelSlug: slug ?? model ?? null, workspace };
}

function compactDetailPreview(detail: string): string | null {
  if (detail.length === 0) return null;
  if (detail.length <= 280) return detail.trimEnd().replace(/\s+/gu, " ") || null;
  const whitespace = /\s+/uy;
  let compact = "";
  for (let index = 0; index < detail.length;) {
    whitespace.lastIndex = index;
    const gap = whitespace.exec(detail);
    if (gap) {
      index += gap[0].length;
      if (index === detail.length) break;
      if (compact.length > 0) {
        if (compact.length + 1 > 280) {
          return `${trimCutPrefix(compact, " ")}…`;
        }
        compact += " ";
      }
    }
    const character = String.fromCodePoint(detail.codePointAt(index) ?? 0);
    index += character.length;
    if (compact.length + character.length > 280) {
      compact += character;
      const cut = graphemeFloor(compact, 280);
      return `${trimCutPrefix(compact.slice(0, cut), compact.slice(cut))}…`;
    }
    compact += character;
  }
  return compact || null;
}

export function subagentDetailPreview(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
}): string | null {
  const settled = isSettledSubagentStatus(input.status);
  const preferred = settled ? input.result : input.progress;
  const fallback = settled ? input.progress : input.result;
  return compactDetailPreview(preferred?.trimStart() || fallback?.trimStart() || "");
}

const CHILD_TASK_ENDED = /^Child task ended with status\b/i;
// Bounds Markdown stripping on large payloads while letting prefix links/emphasis close.
const SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH = 2_048;
const GRAPHEME_SLICE_LOOKAHEAD = 64;

function splitsSurrogatePair(text: string, index: number): boolean {
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function sliceMarkdownSource(text: string): string {
  if (text.length <= SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH) return text;
  let windowEnd = Math.min(
    text.length,
    SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH + GRAPHEME_SLICE_LOOKAHEAD,
  );
  if (windowEnd < text.length && splitsSurrogatePair(text, windowEnd)) {
    windowEnd -= 1;
  }
  const window = text.slice(0, windowEnd);
  let cut = graphemeFloor(window, SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH);
  if (cut === 0) {
    cut = splitsSurrogatePair(window, SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH)
      ? SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH - 1
      : SUBAGENT_MARKDOWN_SOURCE_MAX_LENGTH;
  }
  return window.slice(0, cut);
}

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isSpaceOrSlash(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 47 || code === 32 || (code >= 9 && code <= 13)) return true;
  return code >= 0xa0 && /\s/.test(text[index]!);
}

interface StarRun {
  readonly start: number;
  readonly end: number;
  readonly length: 2 | 3;
  readonly canOpen: boolean;
}

// Linear O(n) pass for `**`/`***` emphasis; the equivalent regex backtracks quadratically on
// repeated unclosed `**` tokens on long lines.
function stripBoldEmphasis(text: string): string {
  if (!text.includes("**")) return text;
  let out = "";
  let copied = 0;
  let lineStart = 0;
  while (lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    const runs: Array<StarRun> = [];
    const close2: Array<number> = [];
    const close3: Array<number> = [];
    for (let i = lineStart; i < lineEnd;) {
      if (text.charCodeAt(i) !== 42) {
        i += 1;
        continue;
      }
      const start = i;
      while (i < lineEnd && text.charCodeAt(i) === 42) i += 1;
      const length = i - start;
      if (length !== 2 && length !== 3) continue;
      const prevCode = start > lineStart ? text.charCodeAt(start - 1) : -1;
      const nextCode = i < lineEnd ? text.charCodeAt(i) : -1;
      const canOpen =
        (prevCode === -1 || (!isWordChar(prevCode) && prevCode !== 47 && prevCode !== 92)) &&
        nextCode !== -1 &&
        !isSpaceOrSlash(text, i);
      const canClose =
        prevCode !== -1 &&
        !isSpaceOrSlash(text, start - 1) &&
        (nextCode === -1 || (!isWordChar(nextCode) && nextCode !== 47));
      if (!canOpen && !canClose) continue;
      const runIndex = runs.length;
      runs.push({ start, end: i, length, canOpen });
      if (canClose) {
        if (length === 2) close2.push(runIndex);
        else close3.push(runIndex);
      }
    }
    if (close2.length > 0 || close3.length > 0) {
      let p2 = 0;
      let p3 = 0;
      for (let i = 0; i < runs.length; i += 1) {
        const run = runs[i]!;
        if (!run.canOpen) continue;
        let closeIndex = -1;
        if (run.length === 2) {
          while (p2 < close2.length && close2[p2]! <= i) p2 += 1;
          if (p2 < close2.length) closeIndex = close2[p2]!;
        } else {
          while (p3 < close3.length && close3[p3]! <= i) p3 += 1;
          if (p3 < close3.length) closeIndex = close3[p3]!;
        }
        if (closeIndex === -1) continue;
        const closer = runs[closeIndex]!;
        out += text.slice(copied, run.start);
        out += text.slice(run.end, closer.start);
        copied = closer.end;
        i = closeIndex;
      }
    }
    lineStart = nl === -1 ? text.length : nl + 1;
  }
  if (copied === 0) return text;
  return out + text.slice(copied);
}

/**
 * Markdown as the text it stands for, lines kept. Headings and bullets are read per line, so this
 * runs before anything joins the lines: after that a `#` in a sentence looks like a heading.
 */
function markdownText(markdown: string): string {
  if (!/[[#*`_-]/.test(markdown)) return markdown;
  return (
    markdown
      .replace(/!?\[([^[\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g, "$1")
      .replace(/^[ \t]*[-*][ \t]+/gm, "")
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+(?=\S)/gm, "")
      // Odd parts are code spans, where `*` and `_` are literal.
      .split(/(`[^`\n]+`)/)
      .map((part, index) =>
        index % 2 === 1
          ? part.slice(1, -1)
          : // Delimiters must hug words, which leaves globs, products and snake_case alone.
            stripBoldEmphasis(part.replace(/`/g, "")).replace(
              /(?<![\w*\\/])([*_])(?=[\p{L}\p{N}"'(])([^*_\n]+?)(?<=[^\s*_/])\1(?![\w*/])/gu,
              "$2",
            ),
      )
      .join("")
  );
}

export function subagentCardDetail(detail: string | null | undefined): string | null {
  const trimmed = detail?.trimStart();
  if (!trimmed || CHILD_TASK_ENDED.test(trimmed)) return null;
  const plain = markdownText(sliceMarkdownSource(trimmed)).replace(/\s+/g, " ").trim();
  return !plain || CHILD_TASK_ENDED.test(plain) ? null : plain;
}

function normalizeCardPreviewCandidate(raw: string | null | undefined): string | null | undefined {
  const trimmed = raw?.trimStart();
  if (!trimmed) return undefined;
  if (CHILD_TASK_ENDED.test(trimmed)) return null;
  const preview = compactDetailPreview(markdownText(sliceMarkdownSource(trimmed)).trimStart());
  if (preview === null) return undefined;
  return CHILD_TASK_ENDED.test(preview) ? null : preview;
}

/** The one-line preview of a subagent's progress or result, as plain text. */
export function subagentCardPreview(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
}): string | null {
  const settled = isSettledSubagentStatus(input.status);
  const primary = normalizeCardPreviewCandidate(settled ? input.result : input.progress);
  if (primary !== undefined) return primary;
  return normalizeCardPreviewCandidate(settled ? input.progress : input.result) ?? null;
}
