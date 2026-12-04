// Behavioral oracle for `packages/shared/src/threadLinks.ts`.
// Verifies v1/v2/v3 href round-trip, unique v1 guessing, threadLinkRefs, and code/HTML-safe rewriting.
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@onicode/contracts";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  formatThreadLink,
  guessThreadLinkRef,
  hasThreadLinks,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkRefs,
  type ThreadLink,
} from "./threadLinks.ts";

const SAFE_ENV_IDS = ["env-local", "env_prod", "mac.studio"] as const;
const SPECIAL_ENV_IDS = ["team/mac", "host with space", "env<1>"] as const;
const THREAD_IDS = [
  "thread-1",
  "thread_alpha",
  "thread%20encoded",
  "thread with space",
  "thread(parens)",
] as const;

interface RoundTripHistory {
  readonly envMode: "none" | "safe" | "special";
  readonly safeEnv: (typeof SAFE_ENV_IDS)[number];
  readonly specialEnv: (typeof SPECIAL_ENV_IDS)[number];
  readonly threadId: (typeof THREAD_IDS)[number];
  readonly exact: boolean;
  readonly label: string | null;
  readonly extraEnv: (typeof SAFE_ENV_IDS)[number];
  readonly duplicateThreadAcrossEnvs: boolean;
  readonly invalidHref: string;
}

const INVALID_HREFS = [
  "https://example.com/v1/t1",
  "oni-thread://v1/",
  "oni-thread://v2/missing-slash",
  "oni-thread://v3/env/%E0%A4%A",
  "oni-thread://v9/env/t1",
] as const;

const roundTripArb: fc.Arbitrary<RoundTripHistory> = fc.record({
  envMode: fc.constantFrom("none" as const, "safe" as const, "special" as const),
  safeEnv: fc.constantFrom(...SAFE_ENV_IDS),
  specialEnv: fc.constantFrom(...SPECIAL_ENV_IDS),
  threadId: fc.constantFrom(...THREAD_IDS),
  exact: fc.boolean(),
  label: fc.oneof(
    fc.constant(null),
    fc.constantFrom("Fix bug", "With [brackets]", "Line\nbreak", "   "),
  ),
  extraEnv: fc.constantFrom(...SAFE_ENV_IDS),
  duplicateThreadAcrossEnvs: fc.boolean(),
  invalidHref: fc.constantFrom(...INVALID_HREFS),
});

function expectedLinkFromHistory(history: RoundTripHistory): ThreadLink {
  const environmentId =
    history.envMode === "none"
      ? null
      : EnvironmentId.make(history.envMode === "safe" ? history.safeEnv : history.specialEnv);
  const threadId = ThreadId.make(history.threadId);
  return history.exact && environmentId !== null
    ? { environmentId, threadId, exact: true }
    : { environmentId, threadId };
}

oracleProperty({
  id: "thread-links.round-trip-and-guess",
  owns: [
    "src/threadLinks.ts#formatThreadLink",
    "src/threadLinks.ts#parseThreadLinkHref",
    "src/threadLinks.ts#threadLinkCandidates",
    "src/threadLinks.ts#guessThreadLinkRef",
  ],
  law: {
    statement:
      "For every v1/v2/v3 ThreadLink (including environment IDs with slashes or spaces and thread IDs with spaces, parentheses, or percent-escapes), formatThreadLink emits a link whose href parses back to a candidate matching the original (environmentId, threadId), invalid hrefs parse to null, and guessThreadLinkRef resolves a unique v1 match while returning null for scoped links or ambiguous matches.",
    authority: "packages/shared/src/threadLinks.ts and threadLinks.test.ts contract",
    limits: "Environment and thread IDs are non-empty strings drawn from the grammar alphabet.",
  },
  histories: {
    arbitrary: roundTripArb,
    runs: 80,
    fixedSeeds: [42, 99],
    bases: 3,
    states: [
      "v1-autolink",
      "v2-labeled",
      "v3-special-env",
      "v1-unique-guess",
      "v1-ambiguous-guess-null",
      "v2-guess-null",
    ],
    constructed: [
      {
        name: "v1-unique-and-autolink",
        enters: ["v1-autolink", "v1-unique-guess"],
        build: (base): RoundTripHistory => ({
          ...base,
          envMode: "none",
          exact: false,
          label: null,
          duplicateThreadAcrossEnvs: false,
          invalidHref: "oni-thread://v2/missing-slash",
        }),
      },
      {
        name: "v1-ambiguous-across-envs",
        enters: ["v1-ambiguous-guess-null"],
        build: (base): RoundTripHistory => ({
          ...base,
          envMode: "none",
          safeEnv: "env-local",
          extraEnv: "env_prod",
          exact: false,
          label: "Fix bug",
          duplicateThreadAcrossEnvs: true,
          invalidHref: "oni-thread://v3/env/%E0%A4%A",
        }),
      },
      {
        name: "v2-labeled-scoped",
        enters: ["v2-labeled", "v2-guess-null"],
        build: (base): RoundTripHistory => ({
          ...base,
          envMode: "safe",
          exact: false,
          label: "With [brackets]",
          invalidHref: "https://example.com/v1/t1",
        }),
      },
      {
        name: "v3-special-env-exact",
        enters: ["v3-special-env", "v2-guess-null"],
        build: (base): RoundTripHistory => ({
          ...base,
          envMode: "special",
          specialEnv: "team/mac",
          threadId: "thread%20encoded",
          exact: true,
          label: null,
          invalidHref: "oni-thread://v1/",
        }),
      },
    ],
  },
  model: (history) => {
    const link = expectedLinkFromHistory(history);
    const defaultEnv = EnvironmentId.make(history.safeEnv);
    const expectedTargetEnv = link.environmentId ?? defaultEnv;
    const refs: Array<ScopedThreadRef> = [
      { environmentId: EnvironmentId.make(history.safeEnv), threadId: link.threadId },
      ...(history.duplicateThreadAcrossEnvs && history.extraEnv !== history.safeEnv
        ? [{ environmentId: EnvironmentId.make(history.extraEnv), threadId: link.threadId }]
        : []),
    ];
    const expectedGuess =
      link.environmentId !== null
        ? null
        : refs.length === 1
          ? { environmentId: refs[0]!.environmentId, threadId: refs[0]!.threadId }
          : null;

    const reached = new Set<string>();
    const cleanedLabel = history.label
      ?.replace(/[[\]\\\r\n]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (history.envMode === "none" && !cleanedLabel) reached.add("v1-autolink");
    if (history.envMode === "safe" && !history.exact && cleanedLabel) reached.add("v2-labeled");
    if (history.envMode === "special" || (history.envMode !== "none" && history.exact)) {
      reached.add("v3-special-env");
    }
    if (link.environmentId === null) {
      reached.add(expectedGuess !== null ? "v1-unique-guess" : "v1-ambiguous-guess-null");
    } else {
      reached.add("v2-guess-null");
    }

    return {
      expectedTargetEnv,
      expectedThreadId: link.threadId,
      expectedGuess,
      refs,
      reached,
    };
  },
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const link = expectedLinkFromHistory(history);
      const formatted = formatThreadLink(link, history.label ?? undefined);
      const extracted = /<(oni-thread:\/\/[^>\s]+)>|\((oni-thread:\/\/[^)\s]+)\)/.exec(formatted);
      const href = extracted?.[1] ?? extracted?.[2] ?? "";
      const parsed = parseThreadLinkHref(href);
      const invalidParsed = parseThreadLinkHref(history.invalidHref);
      const defaultEnv = EnvironmentId.make(history.safeEnv);
      const candidates = parsed ? threadLinkCandidates(parsed, defaultEnv) : [];
      const matchesOriginal = candidates.some(
        (candidate) =>
          candidate.environmentId === (link.environmentId ?? defaultEnv) &&
          candidate.threadId === link.threadId,
      );
      const refs: Array<ScopedThreadRef> = [
        { environmentId: EnvironmentId.make(history.safeEnv), threadId: link.threadId },
        ...(history.duplicateThreadAcrossEnvs && history.extraEnv !== history.safeEnv
          ? [{ environmentId: EnvironmentId.make(history.extraEnv), threadId: link.threadId }]
          : []),
      ];
      const guessed = parsed ? guessThreadLinkRef(parsed, refs) : null;

      observe("roundTrip", {
        parsedPresent: parsed !== null,
        invalidRejected: invalidParsed === null,
        matchesOriginal,
        guessed: guessed
          ? { environmentId: guessed.environmentId, threadId: guessed.threadId }
          : null,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `threadLinks threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "roundTrip")?.value as
      | {
          readonly parsedPresent: boolean;
          readonly invalidRejected: boolean;
          readonly matchesOriginal: boolean;
          readonly guessed: { readonly environmentId: string; readonly threadId: string } | null;
        }
      | undefined;

    return (
      differs("roundTrip", "href-round-trip", actual?.parsedPresent, true) ??
      differs("roundTrip", "invalid-href-rejected", actual?.invalidRejected, true) ??
      differs("roundTrip", "candidate-resolution", actual?.matchesOriginal, true) ??
      differs("roundTrip", "guess-scoping", actual?.guessed, expected.expectedGuess) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-failed-v3-round-trip",
      law: "candidate-resolution",
      history: { constructed: "v3-special-env-exact" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "roundTrip"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), matchesOriginal: false },
              }
            : obs,
        ),
    },
    {
      name: "rejects-leaked-v2-guess",
      law: "guess-scoping",
      history: { constructed: "v2-labeled-scoped" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "roundTrip"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  guessed: { environmentId: "env-local", threadId: "thread-1" },
                },
              }
            : obs,
        ),
    },
  ],
});

type MarkdownSegment =
  | { readonly kind: "plain-text" }
  | { readonly kind: "live-autolink"; readonly threadId: string }
  | { readonly kind: "live-labeled"; readonly threadId: string; readonly label: string }
  | {
      readonly kind: "titled-link";
      readonly threadId: string;
      readonly titleStyle: '"' | "'" | "(";
    }
  | { readonly kind: "blockquote-list-link"; readonly threadId: string }
  | { readonly kind: "inline-code"; readonly threadId: string; readonly ticks: 1 | 2 }
  | { readonly kind: "multiline-code"; readonly threadId: string }
  | { readonly kind: "fenced-code"; readonly threadId: string; readonly fence: "```" | "~~~" }
  | { readonly kind: "html-attr"; readonly threadId: string }
  | { readonly kind: "ref-def"; readonly id: string; readonly threadId: string };

interface RewriteHistory {
  readonly bom: boolean;
  readonly segments: ReadonlyArray<MarkdownSegment>;
}

const segmentArb: fc.Arbitrary<MarkdownSegment> = fc.oneof(
  fc.record({ kind: fc.constant("plain-text" as const) }),
  fc.record({
    kind: fc.constant("live-autolink" as const),
    threadId: fc.constantFrom("t1", "t2", "t3"),
  }),
  fc.record({
    kind: fc.constant("live-labeled" as const),
    threadId: fc.constantFrom("t1", "t2", "t3"),
    label: fc.constantFrom("Alpha", "Beta"),
  }),
  fc.record({
    kind: fc.constant("titled-link" as const),
    threadId: fc.constantFrom("t1", "t2"),
    titleStyle: fc.constantFrom('"' as const, "'" as const, "(" as const),
  }),
  fc.record({
    kind: fc.constant("blockquote-list-link" as const),
    threadId: fc.constantFrom("t1", "t2"),
  }),
  fc.record({
    kind: fc.constant("inline-code" as const),
    threadId: fc.constantFrom("t1", "t2"),
    ticks: fc.constantFrom(1 as const, 2 as const),
  }),
  fc.record({
    kind: fc.constant("multiline-code" as const),
    threadId: fc.constantFrom("t1", "t2"),
  }),
  fc.record({
    kind: fc.constant("fenced-code" as const),
    threadId: fc.constantFrom("t1", "t2"),
    fence: fc.constantFrom("```" as const, "~~~" as const),
  }),
  fc.record({
    kind: fc.constant("html-attr" as const),
    threadId: fc.constantFrom("t1", "t2"),
  }),
  fc.record({
    kind: fc.constant("ref-def" as const),
    id: fc.constantFrom("ref1", "ref2"),
    threadId: fc.constantFrom("t1", "t2"),
  }),
);

const rewriteHistoryArb: fc.Arbitrary<RewriteHistory> = fc.record({
  bom: fc.boolean(),
  segments: fc.array(segmentArb, { minLength: 1, maxLength: 8 }),
});

function renderRewriteFixture(history: RewriteHistory): {
  readonly markdown: string;
  readonly expectedOutput: string;
  readonly expectedDefinitions: ReadonlyArray<string>;
  readonly expectedRefThreadIds: ReadonlyArray<string>;
  readonly expectedHasLinks: boolean;
  readonly reached: ReadonlySet<string>;
} {
  const inParts: Array<string> = [];
  const outParts: Array<string> = [];
  const definitions: Array<string> = [];
  const liveAndDefIds = new Set<string>();
  const reached = new Set<string>();

  for (const seg of history.segments) {
    if (seg.kind === "plain-text") {
      inParts.push("plain prose without links");
      outParts.push("plain prose without links");
      continue;
    }
    const href = `oni-thread://v1/${seg.threadId}`;
    if (seg.kind === "live-autolink") {
      inParts.push(`see <${href}> end`);
      outParts.push(`see [[REPLACED:${seg.threadId}:auto]] end`);
      liveAndDefIds.add(seg.threadId);
      reached.add("rewrote-live-link");
    } else if (seg.kind === "live-labeled") {
      inParts.push(`see [${seg.label}](${href}) end`);
      outParts.push(`see [[REPLACED:${seg.threadId}:${seg.label}]] end`);
      liveAndDefIds.add(seg.threadId);
      reached.add("rewrote-live-link");
    } else if (seg.kind === "titled-link") {
      const title =
        seg.titleStyle === '"'
          ? '"my title"'
          : seg.titleStyle === "'"
            ? "'my title'"
            : "(my title)";
      const literal = `see [Titled](${href} ${title}) end`;
      inParts.push(literal);
      outParts.push(literal);
      reached.add("preserved-titled-link");
    } else if (seg.kind === "blockquote-list-link") {
      inParts.push(`> - item \`keep\` <${href}>`);
      outParts.push(`> - item \`keep\` [[REPLACED:${seg.threadId}:auto]]`);
      liveAndDefIds.add(seg.threadId);
      reached.add("blockquote-list-context");
    } else if (seg.kind === "inline-code") {
      const fence = seg.ticks === 1 ? "`" : "``";
      const body = seg.ticks === 1 ? `<${href}>` : `\` <${href}> \``;
      const literal = `inline ${fence}${body}${fence} stays`;
      inParts.push(literal);
      outParts.push(literal);
      reached.add("preserved-inline-code");
    } else if (seg.kind === "multiline-code") {
      const literal = `span \`line one\n<${href}>\nline three\` stays`;
      inParts.push(literal);
      outParts.push(literal);
      reached.add("preserved-inline-code");
    } else if (seg.kind === "fenced-code") {
      const literal = `${seg.fence}\n<${href}>\n${seg.fence}`;
      inParts.push(literal);
      outParts.push(literal);
      reached.add("preserved-fenced-code");
    } else if (seg.kind === "html-attr") {
      const literal = `<a data-ref="${href}">keep</a>`;
      inParts.push(literal);
      outParts.push(literal);
      reached.add("preserved-html-attr");
    } else {
      const literal = `[${seg.id}]: ${href}`;
      inParts.push(literal);
      outParts.push(literal);
      definitions.push(seg.threadId);
      liveAndDefIds.add(seg.threadId);
      reached.add("observed-ref-definition");
    }
  }
  if (history.bom) reached.add("bom-preserved");
  const prefix = history.bom ? "\uFEFF" : "";
  const markdown = prefix + inParts.join("\n\n");
  const expectedHasLinks = markdown.includes("oni-thread://v");
  if (!expectedHasLinks) reached.add("no-thread-links");

  return {
    markdown,
    expectedOutput: prefix + outParts.join("\n\n"),
    expectedDefinitions: definitions,
    expectedRefThreadIds: [...liveAndDefIds].sort(),
    expectedHasLinks,
    reached,
  };
}

oracleProperty({
  id: "thread-links.replace-isolation",
  owns: [
    "src/threadLinks.ts#hasThreadLinks",
    "src/threadLinks.ts#threadLinkRefs",
    "src/threadLinks.ts#replaceThreadLinks",
  ],
  law: {
    statement:
      "For every Markdown document combining live thread links, titled links, blockquote/list containers, inline/multiline/fenced code, HTML tag attributes, BOM prefixes, plain prose, and reference definitions, replaceThreadLinks rewrites every live link outside code/HTML/definitions, never rewrites links inside code/HTML/definitions, reports definition links via onDefinition, and threadLinkRefs collects the exact deduplicated set of live and definition thread IDs.",
    authority: "packages/shared/src/threadLinks.ts and threadLinks.test.ts contract",
    limits:
      "Structured blocks separated by blank lines so CommonMark block boundaries are unambiguous.",
  },
  histories: {
    arbitrary: rewriteHistoryArb,
    runs: 80,
    fixedSeeds: [42, 777],
    bases: 3,
    states: [
      "no-thread-links",
      "rewrote-live-link",
      "preserved-titled-link",
      "blockquote-list-context",
      "preserved-inline-code",
      "preserved-fenced-code",
      "preserved-html-attr",
      "observed-ref-definition",
      "bom-preserved",
    ],
    constructed: [
      {
        name: "plain-document-without-thread-links",
        enters: ["no-thread-links"],
        build: (): RewriteHistory => ({
          bom: false,
          segments: [{ kind: "plain-text" }],
        }),
      },
      {
        name: "mixed-live-code-html-and-defs",
        enters: [
          "rewrote-live-link",
          "preserved-titled-link",
          "blockquote-list-context",
          "preserved-inline-code",
          "preserved-fenced-code",
          "preserved-html-attr",
          "observed-ref-definition",
          "bom-preserved",
        ],
        build: (): RewriteHistory => ({
          bom: true,
          segments: [
            { kind: "live-autolink", threadId: "t1" },
            { kind: "blockquote-list-link", threadId: "t2" },
            { kind: "inline-code", threadId: "t2", ticks: 2 },
            { kind: "multiline-code", threadId: "t1" },
            { kind: "fenced-code", threadId: "t1", fence: "```" },
            { kind: "html-attr", threadId: "t2" },
            { kind: "titled-link", threadId: "t1", titleStyle: '"' },
            { kind: "ref-def", id: "ref1", threadId: "t2" },
          ],
        }),
      },
    ],
  },
  model: (history) => renderRewriteFixture(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const { markdown } = renderRewriteFixture(history);
      const seenDefs: Array<string> = [];
      const detected = hasThreadLinks(markdown);
      const output = replaceThreadLinks(
        markdown,
        (link, label) => `[[REPLACED:${link.threadId}:${label ?? "auto"}]]`,
        (def) => {
          seenDefs.push(def.threadId);
        },
      );
      const collectedRefs = threadLinkRefs(markdown, EnvironmentId.make("env-local"))
        .map((ref) => ref.threadId)
        .sort();
      observe("rewrite", { detected, output, seenDefs, collectedRefs });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `replaceThreadLinks threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "rewrite")?.value as
      | {
          readonly detected: boolean;
          readonly output: string;
          readonly seenDefs: ReadonlyArray<string>;
          readonly collectedRefs: ReadonlyArray<string>;
        }
      | undefined;

    return (
      differs("rewrite", "has-thread-links", actual?.detected, expected.expectedHasLinks) ??
      differs("rewrite", "link-rewrite-isolation", actual?.output, expected.expectedOutput) ??
      differs("rewrite", "definition-callback", actual?.seenDefs, expected.expectedDefinitions) ??
      differs(
        "rewrite",
        "thread-link-refs",
        actual?.collectedRefs,
        expected.expectedRefThreadIds,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-leaked-live-thread-link",
      law: "link-rewrite-isolation",
      history: { constructed: "mixed-live-code-html-and-defs" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "rewrite"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  output: String((obs.value as { output: string }).output).replace(
                    "[[REPLACED:t1:auto]]",
                    "<oni-thread://v1/t1>",
                  ),
                },
              }
            : obs,
        ),
    },
  ],
});
