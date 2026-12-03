import { EnvironmentId, ProjectId } from "@onicode/contracts";
import { splitsSurrogatePair } from "@onicode/shared/assistantCitations";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PullRequestListSort } from "./pullRequestListPreferences";
import { type PullRequestsSearch } from "./usePullRequestListView";

const MAX_SEARCH_LABEL_CANDIDATES = 100;
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodePullRequestListSort = Schema.decodeUnknownOption(PullRequestListSort);

function truncateSearchText(value: string, maxLength: number): string {
  return value.slice(0, splitsSurrogatePair(value, maxLength) ? maxLength - 1 : maxLength);
}

function searchString(value: unknown, maxLength?: number) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return maxLength === undefined ? trimmed : truncateSearchText(trimmed, maxLength);
}

function pullRequestSearchLabels(raw: unknown): PullRequestsSearch["labels"] {
  const values = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []).slice(
    0,
    MAX_SEARCH_LABEL_CANDIDATES,
  );
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const rawValue of values) {
    if (typeof rawValue !== "string") continue;
    const value = truncateSearchText(rawValue.trim(), 200);
    const key = value.toLowerCase();
    if (value.length === 0 || seen.has(key)) continue;
    labels.push(value);
    seen.add(key);
    if (labels.length === 10) break;
  }
  return labels.length === 0 ? undefined : labels;
}

// Include every optional key as explicit undefined when invalid so raw parent search values do
// not survive the router's search merge.
export function pullRequestsSearchFromUrl(raw: Record<string, unknown>): PullRequestsSearch {
  return {
    selectedUrl: searchString(raw.selectedUrl, 4096),
    involvement:
      raw.involvement === "reviewing" || raw.involvement === "authored" ? raw.involvement : "all",
    state:
      raw.state === "closed" || raw.state === "merged" || raw.state === "all" ? raw.state : "open",
    sort: Option.getOrUndefined(decodePullRequestListSort(raw.sort)),
    // A GitLab path and a selected host can run long; they stay whole.
    repository: searchString(raw.repository),
    number:
      typeof raw.number === "number" && Number.isInteger(raw.number) && raw.number > 0
        ? raw.number
        : undefined,
    projectId: Option.getOrUndefined(decodeProjectId(raw.projectId)),
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    host: searchString(raw.host, 200),
    selectedProjectId: Option.getOrUndefined(decodeProjectId(raw.selectedProjectId)),
    selectedHost: searchString(raw.selectedHost),
    selectedEnvironmentId: Option.getOrUndefined(decodeEnvironmentId(raw.selectedEnvironmentId)),
    q: typeof raw.q === "string" && raw.q ? truncateSearchText(raw.q, 200) : undefined,
    draft: raw.draft === "only" || raw.draft === "hide" ? raw.draft : undefined,
    review:
      raw.review === "approved" ||
      raw.review === "changes-requested" ||
      raw.review === "review-required" ||
      raw.review === "none"
        ? raw.review
        : undefined,
    checks: raw.checks === "passing" || raw.checks === "failing" ? raw.checks : undefined,
    author:
      typeof raw.author === "string" && raw.author.trim()
        ? truncateSearchText(raw.author.trim(), 200)
        : undefined,
    labels: pullRequestSearchLabels(raw.labels),
  };
}
