// Behavioral and algebraic oracle for `packages/client-runtime/src/pullRequestQuery.ts`.
// Verifies GitHub/GitLab query parsing, length/count/surrogate bounds, filter combination, and menu edits.
import type { PullRequestListFilters } from "@onicode/contracts";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  applyPullRequestFilterChange,
  boundPullRequestFilters,
  combinePullRequestFilters,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "./pullRequestQuery.ts";

type QueryAtom =
  | { readonly kind: "word"; readonly text: string }
  | { readonly kind: "label"; readonly negated: boolean; readonly values: ReadonlyArray<string> }
  | { readonly kind: "empty-label" }
  | { readonly kind: "empty-gitlab" }
  | {
      readonly kind: "gitlab-scoped";
      readonly negated: boolean;
      readonly ns: string;
      readonly values: ReadonlyArray<string>;
    }
  | {
      readonly kind: "colon-label";
      readonly negated: boolean;
      readonly ns: string;
      readonly values: ReadonlyArray<string>;
    }
  | { readonly kind: "author"; readonly negated: boolean; readonly login: string }
  | { readonly kind: "draft"; readonly negated: boolean; readonly value: "true" | "false" }
  | { readonly kind: "is"; readonly negated: boolean; readonly value: "draft" | "pr" | "open" }
  | {
      readonly kind: "review";
      readonly negated: boolean;
      readonly value:
        | "approved"
        | "changes_requested"
        | "changes-requested"
        | "required"
        | "review-required"
        | "none"
        | "constructor";
    }
  | {
      readonly kind: "checks";
      readonly negated: boolean;
      readonly key: "checks" | "status";
      readonly value: "passing" | "success" | "failing" | "failure" | "pending" | "__proto__";
    }
  | {
      readonly kind: "ignored";
      readonly negated: boolean;
      readonly key: "state" | "repo" | "assignee" | "base";
      readonly value: string;
    }
  | { readonly kind: "type-pr"; readonly negated: boolean }
  | { readonly kind: "url-word"; readonly value: string };

interface QueryHistory {
  readonly atoms: ReadonlyArray<QueryAtom>;
}

const SHORT_LABELS = [
  "bug",
  "needs design",
  "needs,triage",
  'say "hi"',
  "wip",
  "a".repeat(210),
  `${"x".repeat(199)}😀`,
] as const;

const atomArb: fc.Arbitrary<QueryAtom> = fc.oneof(
  fc.record({
    kind: fc.constant("word" as const),
    text: fc.constantFrom(
      "fix",
      "parser",
      "status:",
      "draft:maybe",
      "x".repeat(120),
      `${"x".repeat(199)}😀`,
    ),
  }),
  fc.record({
    kind: fc.constant("label" as const),
    negated: fc.boolean(),
    values: fc.array(fc.constantFrom(...SHORT_LABELS), { minLength: 1, maxLength: 3 }),
  }),
  fc.record({ kind: fc.constant("empty-label" as const) }),
  fc.record({ kind: fc.constant("empty-gitlab" as const) }),
  fc.record({
    kind: fc.constant("gitlab-scoped" as const),
    negated: fc.boolean(),
    ns: fc.constantFrom("team", "state", "author", "status"),
    values: fc.array(fc.constantFrom("frontend", "in progress", "blocked", "area::web"), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  fc.record({
    kind: fc.constant("colon-label" as const),
    negated: fc.boolean(),
    ns: fc.constantFrom("size", "area"),
    values: fc.array(fc.constantFrom("XXL", "web", "mobile", "other:tag"), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  fc.record({
    kind: fc.constant("author" as const),
    negated: fc.boolean(),
    login: fc.constantFrom("octocat", "alice", "me", "@me", "bot"),
  }),
  fc.record({
    kind: fc.constant("draft" as const),
    negated: fc.boolean(),
    value: fc.constantFrom("true" as const, "false" as const),
  }),
  fc.record({
    kind: fc.constant("is" as const),
    negated: fc.boolean(),
    value: fc.constantFrom("draft" as const, "pr" as const, "open" as const),
  }),
  fc.record({
    kind: fc.constant("review" as const),
    negated: fc.boolean(),
    value: fc.constantFrom(
      "approved" as const,
      "changes_requested" as const,
      "changes-requested" as const,
      "required" as const,
      "review-required" as const,
      "none" as const,
      "constructor" as const,
    ),
  }),
  fc.record({
    kind: fc.constant("checks" as const),
    negated: fc.boolean(),
    key: fc.constantFrom("checks" as const, "status" as const),
    value: fc.constantFrom(
      "passing" as const,
      "success" as const,
      "failing" as const,
      "failure" as const,
      "pending" as const,
      "__proto__" as const,
    ),
  }),
  fc.record({
    kind: fc.constant("ignored" as const),
    negated: fc.boolean(),
    key: fc.constantFrom("state" as const, "repo" as const, "assignee" as const, "base" as const),
    value: fc.constantFrom("open", "org/repo", "@me", "main"),
  }),
  fc.record({
    kind: fc.constant("type-pr" as const),
    negated: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("url-word" as const),
    value: fc.constantFrom("https://example.com/pr/1", "http://localhost:3000"),
  }),
);

const queryHistoryArb: fc.Arbitrary<QueryHistory> = fc.record({
  atoms: fc.array(atomArb, { minLength: 0, maxLength: 16 }),
});

function formatQualifierPart(value: string): string {
  if (/[\s,"]/.test(value)) {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return value;
}

function serializeAtom(atom: QueryAtom): string {
  switch (atom.kind) {
    case "word":
      return atom.text;
    case "label":
      return `${atom.negated ? "-" : ""}label:${atom.values.map(formatQualifierPart).join(",")}`;
    case "empty-label":
      return 'label:","';
    case "empty-gitlab":
      return "team::";
    case "gitlab-scoped":
      return `${atom.negated ? "-" : ""}${atom.ns}::${atom.values.map(formatQualifierPart).join(",")}`;
    case "colon-label":
      return `${atom.negated ? "-" : ""}${atom.ns}:${atom.values.map(formatQualifierPart).join(",")}`;
    case "author":
      return `${atom.negated ? "-" : ""}author:${atom.login}`;
    case "draft":
      return `${atom.negated ? "-" : ""}draft:${atom.value}`;
    case "is":
      return `${atom.negated ? "-" : ""}is:${atom.value}`;
    case "review":
      return `${atom.negated ? "-" : ""}review:${atom.value}`;
    case "checks":
      return `${atom.negated ? "-" : ""}${atom.key}:${atom.value}`;
    case "ignored":
      return `${atom.negated ? "-" : ""}${atom.key}:${atom.value}`;
    case "type-pr":
      return `${atom.negated ? "-" : ""}type:pr`;
    case "url-word":
      return atom.value;
  }
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function clip200(value: string): string {
  if (value.length <= 200) return value.trim();
  const hi = value.charCodeAt(199);
  const lo = value.charCodeAt(200);
  const end = hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? 199 : 200;
  return value.slice(0, end).trim();
}

const REF_REVIEW: Record<string, PullRequestListFilters["review"]> = {
  approved: "approved",
  changes_requested: "changes-requested",
  "changes-requested": "changes-requested",
  required: "review-required",
  "review-required": "review-required",
  none: "none",
};
const REF_CHECKS: Record<string, PullRequestListFilters["checks"]> = {
  passing: "passing",
  success: "passing",
  failing: "failing",
  failure: "failing",
};

function dedupeNames(names: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of names) {
    const clipped = clip200(raw);
    if (!clipped) continue;
    const key = clipped.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clipped);
    }
  }
  return out.slice(0, 10);
}

function dedupeGroups(groups: ReadonlyArray<ReadonlyArray<string>>): Array<Array<string>> {
  const seen = new Set<string>();
  const out: Array<Array<string>> = [];
  for (const group of groups) {
    const key = JSON.stringify([...new Set(group.map((n) => n.trim().toLowerCase()))].sort());
    if (!seen.has(key)) {
      seen.add(key);
      out.push([...group]);
    }
  }
  return out.slice(0, 10);
}

function referenceParse(history: QueryHistory): {
  readonly query: string;
  readonly expected: ReturnType<typeof parsePullRequestQuery>;
  readonly reached: ReadonlySet<string>;
} {
  const tokens = history.atoms.map(serializeAtom);
  const query = tokens.join(" ");
  const textParts: Array<string> = [];
  const labels: Array<Array<string>> = [];
  const excludedLabels: Array<string> = [];
  const ignoredQualifiers: Array<string> = [];
  const seenIgnored = new Set<string>();
  const reached = new Set<string>();
  let author: string | null | undefined;
  let draft: PullRequestListFilters["draft"];
  let review: PullRequestListFilters["review"];
  let checks: PullRequestListFilters["checks"];

  const addIgnored = (token: string) => {
    const clipped = clip200(token);
    const key = clipped.toLowerCase();
    if (clipped.length > 0 && !seenIgnored.has(key) && ignoredQualifiers.length < 10) {
      seenIgnored.add(key);
      ignoredQualifiers.push(clipped);
      reached.add("ignored-qualifier");
    }
  };

  for (let i = 0; i < history.atoms.length; i += 1) {
    const atom = history.atoms[i]!;
    const token = tokens[i]!;
    switch (atom.kind) {
      case "word":
      case "url-word":
      case "empty-gitlab":
        textParts.push(token);
        if (atom.kind === "url-word") reached.add("url-stays-text");
        if (atom.kind === "empty-gitlab") reached.add("empty-qualifier-stays-text");
        break;
      case "empty-label":
        labels.push([","]);
        reached.add("label-parsed");
        break;
      case "label": {
        const names = dedupeNames(atom.values);
        if (atom.negated) excludedLabels.push(...names);
        else labels.push(names);
        reached.add("label-parsed");
        break;
      }
      case "gitlab-scoped": {
        const names = dedupeNames(
          atom.values.map((v, idx) => (idx === 0 || !v.includes(":") ? `${atom.ns}::${v}` : v)),
        );
        if (atom.negated) excludedLabels.push(...names);
        else labels.push(names);
        reached.add("gitlab-scoped-label");
        break;
      }
      case "colon-label": {
        const names = dedupeNames(
          atom.values.map((v, idx) => (idx === 0 || !v.includes(":") ? `${atom.ns}:${v}` : v)),
        );
        if (atom.negated) excludedLabels.push(...names);
        else labels.push(names);
        reached.add("label-parsed");
        break;
      }
      case "author": {
        if (atom.negated) {
          addIgnored(token);
          break;
        }
        const login = clip200(atom.login);
        const norm = (s: string) => s.toLowerCase().replace(/^@me$/, "me");
        if (author === undefined) author = login;
        else if (author === null || norm(author) !== norm(login)) {
          author = null;
          reached.add("conflicting-authors-cleared");
        }
        break;
      }
      case "draft":
        draft = (atom.value === "true") !== atom.negated ? "only" : "hide";
        break;
      case "is":
        if (atom.value === "draft") draft = atom.negated ? "hide" : "only";
        else if (atom.negated || atom.value !== "pr") addIgnored(token);
        break;
      case "review":
        if (!Object.hasOwn(REF_REVIEW, atom.value)) {
          textParts.push(token);
          reached.add("proto-key-safe");
        } else if (atom.negated) {
          addIgnored(token);
        } else {
          review = REF_REVIEW[atom.value];
        }
        break;
      case "checks":
        if (atom.key === "status" && atom.value === "pending") {
          addIgnored(token);
        } else if (!Object.hasOwn(REF_CHECKS, atom.value)) {
          textParts.push(token);
          if (atom.value === "__proto__") reached.add("proto-key-safe");
        } else if (atom.negated) {
          addIgnored(token);
        } else {
          checks = REF_CHECKS[atom.value];
        }
        break;
      case "ignored":
        addIgnored(token);
        break;
      case "type-pr":
        if (atom.negated) excludedLabels.push("type:pr");
        break;
    }
  }

  const dedupedLabels = dedupeGroups(labels);
  const dedupedExcluded = dedupeNames(excludedLabels);

  return {
    query,
    expected: {
      text: clip200(textParts.join(" ")),
      filters: {
        ...(dedupedLabels.length === 0 ? {} : { labels: dedupedLabels }),
        ...(dedupedExcluded.length === 0 ? {} : { excludedLabels: dedupedExcluded }),
        ...(author === undefined ? {} : { author: author ?? undefined }),
        ...(draft === undefined ? {} : { draft }),
        ...(review === undefined ? {} : { review }),
        ...(checks === undefined ? {} : { checks }),
      },
      ignoredQualifiers,
    },
    reached,
  };
}

oracleProperty({
  id: "pr-query.parse-differential-and-bounds",
  owns: ["src/pullRequestQuery.ts#parsePullRequestQuery"],
  law: {
    statement:
      "For every query composed of labels, GitLab :: scoped labels, colon-namespaced labels, scalar qualifiers (author/draft/is/review/checks/status), negated qualifiers, ignored GitHub qualifiers, prototype keys, URLs, and oversized/astral values, parsePullRequestQuery matches the independent reference parser, enforces <=200 char and <=10 item contract bounds, and never splits UTF-16 surrogate pairs.",
    authority:
      "packages/client-runtime/src/pullRequestQuery.ts and pullRequestQuery.test.ts contract",
    limits: "Well-formed quoted tokens generated by the structured query grammar.",
  },
  histories: {
    arbitrary: queryHistoryArb,
    runs: 100,
    fixedSeeds: [42, 2026],
    bases: 2,
    states: [
      "label-parsed",
      "gitlab-scoped-label",
      "empty-qualifier-stays-text",
      "ignored-qualifier",
      "conflicting-authors-cleared",
      "proto-key-safe",
      "url-stays-text",
    ],
    constructed: [
      {
        name: "mixed-github-gitlab-conflicts-and-bounds",
        enters: [
          "label-parsed",
          "gitlab-scoped-label",
          "empty-qualifier-stays-text",
          "ignored-qualifier",
          "conflicting-authors-cleared",
          "proto-key-safe",
          "url-stays-text",
        ],
        build: (): QueryHistory => ({
          atoms: [
            {
              kind: "label",
              negated: false,
              values: ["needs design", 'say "hi"', `${"x".repeat(199)}😀`],
            },
            {
              kind: "gitlab-scoped",
              negated: false,
              ns: "team",
              values: ["in progress", "area::web"],
            },
            { kind: "gitlab-scoped", negated: true, ns: "state", values: ["blocked"] },
            { kind: "colon-label", negated: false, ns: "area", values: ["web", "other:tag"] },
            { kind: "empty-gitlab" },
            { kind: "author", negated: false, login: "alice" },
            { kind: "author", negated: false, login: "octocat" },
            { kind: "author", negated: true, login: "bot" },
            { kind: "review", negated: false, value: "changes-requested" },
            { kind: "review", negated: false, value: "review-required" },
            { kind: "review", negated: false, value: "constructor" },
            { kind: "checks", negated: false, key: "checks", value: "__proto__" },
            { kind: "ignored", negated: false, key: "state", value: "open" },
            { kind: "url-word", value: "https://example.com/pr/1" },
          ],
        }),
      },
    ],
  },
  model: (history) => referenceParse(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const { query } = referenceParse(history);
      const parsed = parsePullRequestQuery(query);
      const allStrings = [
        parsed.text,
        ...(parsed.filters.author ? [parsed.filters.author] : []),
        ...(parsed.filters.labels?.flat() ?? []),
        ...(parsed.filters.excludedLabels ?? []),
        ...parsed.ignoredQualifiers,
      ];
      observe("parsed", {
        parsed,
        boundsOk:
          parsed.text.length <= 200 &&
          parsed.ignoredQualifiers.length <= 10 &&
          (parsed.filters.labels?.length ?? 0) <= 10 &&
          (parsed.filters.excludedLabels?.length ?? 0) <= 10 &&
          allStrings.every((s) => s.length <= 200),
        anyLoneSurrogate: allStrings.some(hasLoneSurrogate),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation(
        "error",
        `parsePullRequestQuery threw: ${String(errorObs.value)}`,
        "no-throw",
      );
    }
    const actual = observations.find((obs) => obs.checkpoint === "parsed")?.value as
      | {
          readonly parsed: ReturnType<typeof parsePullRequestQuery>;
          readonly boundsOk: boolean;
          readonly anyLoneSurrogate: boolean;
        }
      | undefined;

    return (
      differs("parsed", "parse-differential", actual?.parsed, expected.expected) ??
      differs("parsed", "contract-bounds", actual?.boundsOk, true) ??
      differs("parsed", "surrogate-integrity", actual?.anyLoneSurrogate, false) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-author-conflict-leak",
      law: "parse-differential",
      history: { constructed: "mixed-github-gitlab-conflicts-and-bounds" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "parsed"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  parsed: {
                    ...(obs.value as { parsed: ReturnType<typeof parsePullRequestQuery> }).parsed,
                    filters: {
                      ...(obs.value as { parsed: ReturnType<typeof parsePullRequestQuery> }).parsed
                        .filters,
                      author: "octocat",
                    },
                  },
                },
              }
            : obs,
        ),
    },
  ],
});

interface FilterAlgebraHistory {
  readonly query: string;
  readonly menuAuthor: string | undefined;
  readonly menuDraft: PullRequestListFilters["draft"];
  readonly menuReview: PullRequestListFilters["review"];
  readonly menuChecks: PullRequestListFilters["checks"];
  readonly menuLabels: ReadonlyArray<ReadonlyArray<string>>;
  readonly menuExcluded: ReadonlyArray<string>;
  readonly nextAuthor: string | undefined;
  readonly nextDraft: PullRequestListFilters["draft"];
  readonly nextReview: PullRequestListFilters["review"];
  readonly nextChecks: PullRequestListFilters["checks"];
}

const filterAlgebraArb: fc.Arbitrary<FilterAlgebraHistory> = fc.record({
  query: fc.constantFrom(
    "author:@me draft:true fix",
    "review:approved checks:passing label:bug search",
    'author:octocat label:"needs design" -label:blocked "unclosed quote',
    "plain search",
  ),
  menuAuthor: fc.constantFrom(undefined, "me", "alice"),
  menuDraft: fc.constantFrom(undefined, "only" as const, "hide" as const),
  menuReview: fc.constantFrom(undefined, "approved" as const, "none" as const),
  menuChecks: fc.constantFrom(undefined, "passing" as const, "failing" as const),
  menuLabels: fc.array(
    fc.array(fc.constantFrom("bug", "BUG", "ui", "api", "l1", "l2", "l3", "l4"), {
      minLength: 1,
      maxLength: 2,
    }),
    { minLength: 0, maxLength: 12 },
  ),
  menuExcluded: fc.array(
    fc.constantFrom("wip", "WIP", "blocked", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9"),
    { minLength: 0, maxLength: 12 },
  ),
  nextAuthor: fc.constantFrom(undefined, "me", "bob"),
  nextDraft: fc.constantFrom(undefined, "only" as const, "hide" as const),
  nextReview: fc.constantFrom(
    undefined,
    "approved" as const,
    "review-required" as const,
    "none" as const,
  ),
  nextChecks: fc.constantFrom(undefined, "passing" as const, "failing" as const),
});

function referenceCombine(
  menu: PullRequestListFilters,
  typed: PullRequestListFilters,
): PullRequestListFilters {
  const seenGroups = new Set<string>();
  const labels: Array<ReadonlyArray<string>> = [];
  for (const group of [...(menu.labels ?? []), ...(typed.labels ?? [])]) {
    const key = JSON.stringify([...new Set(group.map((n) => n.trim().toLowerCase()))].sort());
    if (!seenGroups.has(key)) {
      seenGroups.add(key);
      labels.push(group);
    }
  }
  const seenExcluded = new Set<string>();
  const excludedLabels: Array<string> = [];
  for (const name of [...(menu.excludedLabels ?? []), ...(typed.excludedLabels ?? [])]) {
    const key = name.trim().toLowerCase();
    if (!seenExcluded.has(key)) {
      seenExcluded.add(key);
      excludedLabels.push(name);
    }
  }
  const { author, ...rest } = { ...menu, ...typed };
  return {
    ...rest,
    ...(author === undefined ? {} : { author }),
    ...(labels.length === 0 ? {} : { labels }),
    ...(excludedLabels.length === 0 ? {} : { excludedLabels }),
  };
}

function referenceBound(filters: PullRequestListFilters): PullRequestListFilters {
  return {
    ...filters,
    ...(filters.labels ? { labels: filters.labels.slice(0, 10) } : {}),
    ...(filters.excludedLabels ? { excludedLabels: filters.excludedLabels.slice(0, 10) } : {}),
  };
}

oracleProperty({
  id: "pr-query.filter-algebra-and-menu-change",
  owns: [
    "src/pullRequestQuery.ts#combinePullRequestFilters",
    "src/pullRequestQuery.ts#boundPullRequestFilters",
    "src/pullRequestQuery.ts#pullRequestMenuFilters",
    "src/pullRequestQuery.ts#applyPullRequestFilterChange",
  ],
  law: {
    statement:
      "combinePullRequestFilters merges and deduplicates label groups while letting typed scalars override menu scalars; boundPullRequestFilters caps label arrays at 10 and is idempotent; pullRequestMenuFilters normalizes @me to me; applyPullRequestFilterChange updates only changed menu fields and strips overridden typed qualifiers while preserving unrelated tokens and unclosed quotes.",
    authority: "packages/client-runtime/src/pullRequestQuery.ts contract",
    limits: "Menu changes operate on the four radio qualifiers (author, draft, review, checks).",
  },
  histories: {
    arbitrary: filterAlgebraArb,
    runs: 80,
    fixedSeeds: [42, 77],
    bases: 2,
    states: ["capped-by-bound", "typed-qualifier-stripped", "query-unchanged", "me-normalized"],
    constructed: [
      {
        name: "strip-typed-author-keep-unclosed-quote-and-cap-labels",
        enters: ["capped-by-bound", "typed-qualifier-stripped"],
        build: (base): FilterAlgebraHistory => ({
          ...base,
          query: 'author:octocat label:"needs design" -label:blocked "unclosed quote',
          menuAuthor: "alice",
          menuDraft: "only",
          menuReview: "approved",
          menuChecks: "passing",
          menuLabels: [
            ["bug"],
            ["BUG"],
            ["ui"],
            ["api"],
            ["l1"],
            ["l2"],
            ["l3"],
            ["l4"],
            ["bug", "ui"],
            ["bug", "api"],
            ["ui", "api"],
            ["l1", "l2"],
          ],
          menuExcluded: [
            "wip",
            "WIP",
            "blocked",
            "e1",
            "e2",
            "e3",
            "e4",
            "e5",
            "e6",
            "e7",
            "e8",
            "e9",
          ],
          nextAuthor: "bob",
          nextDraft: "only",
          nextReview: "approved",
          nextChecks: "passing",
        }),
      },
      {
        name: "no-change-preserves-at-me-query",
        enters: ["query-unchanged", "me-normalized"],
        build: (base): FilterAlgebraHistory => ({
          ...base,
          query: "author:@me draft:true fix",
          menuAuthor: "alice",
          menuDraft: "hide",
          menuReview: "none",
          menuChecks: "failing",
          menuLabels: [],
          menuExcluded: [],
          nextAuthor: "me",
          nextDraft: "only",
          nextReview: "none",
          nextChecks: "failing",
        }),
      },
    ],
  },
  model: (history) => {
    const typed = parsePullRequestQuery(history.query).filters;
    const menu: PullRequestListFilters = {
      ...(history.menuLabels.length > 0 ? { labels: history.menuLabels } : {}),
      ...(history.menuExcluded.length > 0 ? { excludedLabels: history.menuExcluded } : {}),
      ...(history.menuAuthor !== undefined ? { author: history.menuAuthor } : {}),
      ...(history.menuDraft !== undefined ? { draft: history.menuDraft } : {}),
      ...(history.menuReview !== undefined ? { review: history.menuReview } : {}),
      ...(history.menuChecks !== undefined ? { checks: history.menuChecks } : {}),
    };
    const next: PullRequestListFilters = {
      ...(history.nextAuthor !== undefined ? { author: history.nextAuthor } : {}),
      ...(history.nextDraft !== undefined ? { draft: history.nextDraft } : {}),
      ...(history.nextReview !== undefined ? { review: history.nextReview } : {}),
      ...(history.nextChecks !== undefined ? { checks: history.nextChecks } : {}),
    };
    const normMe = (v: string | undefined) => (v && v.toLowerCase() === "@me" ? "me" : v);
    const expectedCombined = referenceCombine(menu, typed);
    const expectedBounded = referenceBound(expectedCombined);
    const expectedShown: PullRequestListFilters = {
      ...menu,
      author: normMe("author" in typed ? typed.author : menu.author),
      draft: typed.draft ?? menu.draft,
      review: typed.review ?? menu.review,
      checks: typed.checks ?? menu.checks,
    };

    const changedAuthor = normMe(next.author) !== expectedShown.author;
    const changedDraft = next.draft !== expectedShown.draft;
    const changedReview = next.review !== expectedShown.review;
    const changedChecks = next.checks !== expectedShown.checks;

    const replacedAny =
      ("author" in typed && changedAuthor) ||
      (typed.draft !== undefined && changedDraft) ||
      (typed.review !== undefined && changedReview) ||
      (typed.checks !== undefined && changedChecks);

    const expectedAppliedFilters: PullRequestListFilters = {
      ...next,
      author: changedAuthor ? next.author : menu.author,
      draft: changedDraft ? next.draft : menu.draft,
      review: changedReview ? next.review : menu.review,
      checks: changedChecks ? next.checks : menu.checks,
    };

    return {
      expectedCombined,
      expectedBounded,
      expectedShown,
      expectedAppliedFilters,
      replacedAny,
      expectedNextQueryUnchanged: !replacedAny,
    };
  },
  reached: (history, trace, expected) => {
    const reached = new Set<string>();
    const obs = trace.find((o) => o.checkpoint === "algebra")?.value as
      | {
          readonly combined: PullRequestListFilters;
          readonly bounded: PullRequestListFilters;
          readonly changedQuery: string;
          readonly shown: PullRequestListFilters;
        }
      | undefined;
    if (
      (obs?.combined.labels?.length ?? 0) > (obs?.bounded.labels?.length ?? 0) ||
      (obs?.combined.excludedLabels?.length ?? 0) > (obs?.bounded.excludedLabels?.length ?? 0)
    ) {
      reached.add("capped-by-bound");
    }
    if (expected.replacedAny && obs?.changedQuery !== history.query) {
      reached.add("typed-qualifier-stripped");
    }
    if (!expected.replacedAny && obs?.changedQuery === history.query) {
      reached.add("query-unchanged");
    }
    if (history.query.includes("@me") && obs?.shown.author === "me") {
      reached.add("me-normalized");
    }
    return reached;
  },
  driver: (history, observe) => {
    try {
      const typed = parsePullRequestQuery(history.query).filters;
      const menu: PullRequestListFilters = {
        ...(history.menuLabels.length > 0 ? { labels: history.menuLabels } : {}),
        ...(history.menuExcluded.length > 0 ? { excludedLabels: history.menuExcluded } : {}),
        ...(history.menuAuthor !== undefined ? { author: history.menuAuthor } : {}),
        ...(history.menuDraft !== undefined ? { draft: history.menuDraft } : {}),
        ...(history.menuReview !== undefined ? { review: history.menuReview } : {}),
        ...(history.menuChecks !== undefined ? { checks: history.menuChecks } : {}),
      };
      const next: PullRequestListFilters = {
        ...(history.nextAuthor !== undefined ? { author: history.nextAuthor } : {}),
        ...(history.nextDraft !== undefined ? { draft: history.nextDraft } : {}),
        ...(history.nextReview !== undefined ? { review: history.nextReview } : {}),
        ...(history.nextChecks !== undefined ? { checks: history.nextChecks } : {}),
      };
      const combined = combinePullRequestFilters(menu, typed);
      const bounded = boundPullRequestFilters(combined);
      const boundedTwice = boundPullRequestFilters(bounded);
      const shown = pullRequestMenuFilters(typed, menu);
      const applied = applyPullRequestFilterChange(history.query, menu, next);
      const reparsedAfterApply = parsePullRequestQuery(applied.query).filters;
      const finalEffective = combinePullRequestFilters(applied.filters, reparsedAfterApply);

      observe("algebra", {
        combined,
        bounded,
        boundIdempotent: JSON.stringify(bounded) === JSON.stringify(boundedTwice),
        shown,
        appliedFilters: applied.filters,
        changedQuery: applied.query,
        unclosedQuotePreserved:
          !history.query.includes('"unclosed quote') || applied.query.includes('"unclosed quote'),
        appliedAuthorEffective:
          finalEffective.author === undefined
            ? undefined
            : finalEffective.author.toLowerCase() === "@me"
              ? "me"
              : finalEffective.author,
        appliedDraftEffective: finalEffective.draft,
        appliedReviewEffective: finalEffective.review,
        appliedChecksEffective: finalEffective.checks,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `filter algebra threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "algebra")?.value as
      | {
          readonly combined: PullRequestListFilters;
          readonly bounded: PullRequestListFilters;
          readonly boundIdempotent: boolean;
          readonly shown: PullRequestListFilters;
          readonly appliedFilters: PullRequestListFilters;
          readonly changedQuery: string;
          readonly unclosedQuotePreserved: boolean;
          readonly appliedAuthorEffective: string | undefined;
          readonly appliedDraftEffective: PullRequestListFilters["draft"];
          readonly appliedReviewEffective: PullRequestListFilters["review"];
          readonly appliedChecksEffective: PullRequestListFilters["checks"];
        }
      | undefined;

    return (
      differs("algebra", "combine-differential", actual?.combined, expected.expectedCombined) ??
      differs("algebra", "bound-differential", actual?.bounded, expected.expectedBounded) ??
      differs("algebra", "bound-idempotence", actual?.boundIdempotent, true) ??
      differs("algebra", "menu-filters-differential", actual?.shown, expected.expectedShown) ??
      differs(
        "algebra",
        "applied-filters-differential",
        actual?.appliedFilters,
        expected.expectedAppliedFilters,
      ) ??
      differs("algebra", "unclosed-quote-preserved", actual?.unclosedQuotePreserved, true) ??
      (expected.expectedNextQueryUnchanged
        ? differs("algebra", "unchanged-query-preserved", actual?.changedQuery, history.query)
        : null) ??
      differs(
        "algebra",
        "applied-author-wins",
        actual?.appliedAuthorEffective,
        history.nextAuthor,
      ) ??
      differs("algebra", "applied-draft-wins", actual?.appliedDraftEffective, history.nextDraft) ??
      differs(
        "algebra",
        "applied-review-wins",
        actual?.appliedReviewEffective,
        history.nextReview,
      ) ??
      differs(
        "algebra",
        "applied-checks-wins",
        actual?.appliedChecksEffective,
        history.nextChecks,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-unstripped-typed-author",
      law: "applied-author-wins",
      history: { constructed: "strip-typed-author-keep-unclosed-quote-and-cap-labels" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "algebra"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  appliedAuthorEffective: "octocat",
                },
              }
            : obs,
        ),
    },
  ],
});
