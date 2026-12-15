import {
  type MemoryNote,
  type MemoryNoteType,
  type MemoryNoteWriter,
  type MemoryRevisionOp,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { leadingFrontmatterLength } from "@onicode/shared/markdownFrontmatter";
import { MEMORY_NAME_PATTERN, singleLine } from "@onicode/shared/memoryText";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const NOTE_TYPES: ReadonlySet<string> = new Set(["user", "feedback", "project", "reference"]);
const WRITERS: ReadonlySet<string> = new Set(["agent", "user", "import:claude", "import:codex"]);

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : value instanceof Date
      ? Option.getOrUndefined(Option.map(DateTime.make(value), DateTime.formatIso))
      : undefined;

const isoTime = (value: unknown): string | undefined => {
  const raw = text(value);
  if (raw === undefined) return undefined;
  return Option.getOrUndefined(Option.map(DateTime.make(raw), DateTime.formatIso));
};

/** A note file split into its frontmatter fields and body. */
interface ParsedNoteFile {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly body: string;
}

const splitNoteFile = (contents: string): ParsedNoteFile => {
  const end = leadingFrontmatterLength(contents);
  if (end === 0) return { fields: {}, body: contents.trim() };
  const header = contents.slice(0, end).replace(/^﻿?---[ \t]*\r?\n?/, "");
  const yaml = header.replace(/\r?\n?(?:---|\.\.\.)[ \t]*$/, "");
  let fields: Readonly<Record<string, unknown>> = {};
  try {
    fields = record(parseYaml(yaml));
  } catch {
    fields = {};
  }
  return { fields, body: contents.slice(end).trim() };
};

/**
 * A note as Onicode or Claude Code wrote it. Claude's files carry `name`, `description` and
 * `metadata.type` (older ones a top-level `type`); Onicode adds its provenance under `metadata`.
 * `fallbackName` is the file's own name, for files whose frontmatter names none.
 */
export const parseNote = (
  contents: string,
  fallbackName: string,
  defaults: { readonly writer: MemoryNoteWriter },
): MemoryNote => {
  const { fields, body } = splitNoteFile(contents);
  const metadata = record(fields.metadata);
  const rawName = text(fields.name);
  const name = rawName !== undefined && MEMORY_NAME_PATTERN.test(rawName) ? rawName : fallbackName;
  const rawType = text(metadata.type) ?? text(fields.type);
  const type: MemoryNoteType =
    rawType !== undefined && NOTE_TYPES.has(rawType) ? (rawType as MemoryNoteType) : "project";
  const rawWriter = text(metadata.writer);
  const writer =
    rawWriter !== undefined && WRITERS.has(rawWriter)
      ? (rawWriter as MemoryNoteWriter)
      : defaults.writer;
  const origin = text(metadata.origin_thread);
  const provider = text(metadata.provider);
  const createdAt = isoTime(metadata.created);
  const updatedAt = isoTime(metadata.updated);
  return {
    name,
    type,
    title: singleLine(text(metadata.title) ?? text(fields.title) ?? rawName ?? name),
    description: singleLine(text(fields.description) ?? ""),
    writer,
    ...(origin === undefined || origin.length === 0
      ? {}
      : { originThreadId: ThreadId.make(origin) }),
    ...(provider === undefined ? {} : { provider }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(metadata.confirmed === true ? { confirmed: true } : {}),
    body,
  };
};

/** The file Onicode writes for `note`, in Claude Code's memory format. */
export const serializeNote = (note: MemoryNote): string => {
  const metadata: Record<string, unknown> = { type: note.type };
  if (note.title !== note.name) metadata.title = note.title;
  metadata.writer = note.writer;
  if (note.originThreadId !== undefined) metadata.origin_thread = note.originThreadId;
  if (note.provider !== undefined) metadata.provider = note.provider;
  if (note.createdAt !== undefined) metadata.created = note.createdAt;
  if (note.updatedAt !== undefined) metadata.updated = note.updatedAt;
  if (note.confirmed === true) metadata.confirmed = true;
  const header = stringifyYaml(
    { name: note.name, description: note.description, metadata },
    { lineWidth: 0 },
  );
  return `---\n${header}---\n\n${note.body}\n`;
};

/** A revision file: the note as it was, plus which change replaced it and when. */
export const serializeRevision = (note: MemoryNote, op: MemoryRevisionOp, at: string): string => {
  const contents = serializeNote(note);
  return `---\nrevision_op: ${op}\nrevision_at: ${at}\n${contents.slice(4)}`;
};

export const parseRevisionMeta = (
  contents: string,
): { readonly op: MemoryRevisionOp; readonly at: string } | undefined => {
  const { fields } = splitNoteFile(contents);
  const op = text(fields.revision_op);
  const at = isoTime(fields.revision_at);
  const ops: ReadonlySet<string> = new Set([
    "save",
    "update",
    "delete",
    "restore",
    "import",
    "confirm",
  ]);
  return op !== undefined && ops.has(op) && at !== undefined
    ? { op: op as MemoryRevisionOp, at }
    : undefined;
};

export interface IndexSection {
  readonly heading: string;
  readonly lines: ReadonlyArray<string>;
  /** Share of both limits this section keeps before later sections fill what is left. */
  readonly floor?: number;
  /** How the closing line names this section's notes when some are cut. */
  readonly label?: string;
}

/** One `MEMORY.md` line, shaped like Claude Code's own index lines. */
export const indexLine = (
  note: Pick<MemoryNote, "name" | "title" | "type" | "description">,
  changed = false,
): string =>
  `- [${singleLine(note.title).replaceAll("]", ")")}](${note.name}.md) (${note.type}): ${singleLine(note.description)}${changed ? CHANGED_NOTE_MARK : ""}`;

// A compacted conversation's summary may still hold the note's old body; the index outlives it.
const CHANGED_NOTE_MARK =
  " (changed since this conversation began: read it again rather than relying on what you remember)";

/** A name as an agent may copy it from the index link (`name.md`), back to the note's name. */
export const bareNoteName = (name: string) => name.trim().replace(/\.md$/i, "");

/** `memory.md` is the index file itself on a case-insensitive disk, so no note may take it. */
export const isReservedNoteName = (name: string) => name.toLowerCase() === "memory";

/** Newest first, so a cut keeps what changed last. */
export const byNewest = <T extends Pick<MemoryNote, "updatedAt" | "createdAt" | "name">>(
  left: T,
  right: T,
) => {
  const time = (note: T) => note.updatedAt ?? note.createdAt ?? "";
  const order = time(right).localeCompare(time(left));
  return order !== 0 ? order : left.name.localeCompare(right.name);
};

const isPreference = (type: string) => type === "user" || type === "feedback";

const textEncoder = new TextEncoder();

/** UTF-8 byte size of a note's readable text (title, description, body). */
export const noteContentBytes = (
  note: Pick<MemoryNote, "title" | "description" | "body">,
): number =>
  textEncoder.encode(note.title).byteLength +
  textEncoder.encode(note.description).byteLength +
  textEncoder.encode(note.body).byteLength;

/**
 * Sections cut to fit Claude's index limits together: whole lines only, each section's `floor`
 * kept first, then earlier sections first, and a closing line naming what was left out.
 */
const fitIndexStats = (
  sections: ReadonlyArray<IndexSection>,
  limits: { readonly maxBytes: number; readonly maxLines: number } = {
    maxBytes: MEMORY_INDEX_MAX_BYTES,
    maxLines: MEMORY_INDEX_MAX_LINES,
  },
): {
  readonly body: string;
  readonly bytes: number;
  readonly omitted: number;
  readonly sectionOmitted: ReadonlyArray<number>;
} => {
  const size = (text: string) => textEncoder.encode(text).byteLength + 1;
  const reserve = 160;
  let bytes = 0;
  let lines = 0;
  const kept = sections.map(() => new Set<number>());
  const used = sections.map(() => ({ bytes: 0, lines: 0 }));
  const fill = (index: number, cap: { readonly bytes: number; readonly lines: number }) => {
    const section = sections[index]!;
    const chosen = kept[index]!;
    const own = used[index]!;
    for (const [at, line] of section.lines.entries()) {
      if (chosen.has(at)) continue;
      const first = chosen.size === 0;
      const cost = size(line) + (first ? size(`\n## ${section.heading}`) : 0);
      const costLines = first ? 3 : 1;
      // Lines come in priority order: a shorter one further down must not take the place.
      if (bytes + cost + reserve > limits.maxBytes || lines + costLines + 1 > limits.maxLines) {
        break;
      }
      if (own.bytes + cost > cap.bytes || own.lines + costLines > cap.lines) break;
      chosen.add(at);
      bytes += cost;
      lines += costLines;
      own.bytes += cost;
      own.lines += costLines;
    }
  };
  for (const [index, section] of sections.entries()) {
    if (section.floor !== undefined && section.floor > 0) {
      fill(index, {
        bytes: limits.maxBytes * section.floor,
        lines: limits.maxLines * section.floor,
      });
    }
  }
  for (const index of sections.keys()) {
    fill(index, { bytes: Number.POSITIVE_INFINITY, lines: Number.POSITIVE_INFINITY });
  }
  const out: Array<string> = [];
  const cut: Array<string> = [];
  const sectionOmitted: Array<number> = [];
  let omitted = 0;
  for (const [index, section] of sections.entries()) {
    const chosen = kept[index]!;
    if (chosen.size > 0) {
      out.push(`\n## ${section.heading}`);
      for (const [at, line] of section.lines.entries()) {
        if (chosen.has(at)) out.push(line);
      }
    }
    const left = section.lines.length - chosen.size;
    sectionOmitted.push(left);
    if (left > 0) {
      omitted += left;
      cut.push(`${left} ${section.label ?? `in ${section.heading}`}`);
    }
  }
  if (omitted > 0) {
    const where = sections.length > 1 ? `: ${cut.join(", ")}. Find` : "; find";
    out.push(
      `\n(${omitted} more ${omitted === 1 ? "note is" : "notes are"} not listed here${where} them with \`oni.memory.search\`.)`,
    );
  }
  const body = out.join("\n").trim();
  return { body, bytes: textEncoder.encode(body).byteLength, omitted, sectionOmitted };
};

export const fitIndex = (
  sections: ReadonlyArray<IndexSection>,
  limits: { readonly maxBytes: number; readonly maxLines: number } = {
    maxBytes: MEMORY_INDEX_MAX_BYTES,
    maxLines: MEMORY_INDEX_MAX_LINES,
  },
): string => fitIndexStats(sections, limits).body;

export const TURN_INDEX_PREF_MAX_BYTES = 12 * 1024;
export const TURN_INDEX_PREF_MAX_LINES = 100;
export const TURN_INDEX_FACT_MAX_BYTES = 4 * 1024;
export const TURN_INDEX_FACT_MAX_LINES = 16;
const GLOBAL_PREFERENCES_FLOOR = 0.25;
const TAIL_LINE_MAX_BYTES = 180;
const OMITTED_RESERVE_BYTES = 160;
const OMITTED_RESERVE_LINES = 2;
const TAIL_FIRST_PREFIX = "- Other notes (read with `oni.memory.read`): ";
const TAIL_CONT_PREFIX = "  ";

const USAGE_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Per-note read counts bucketed by UTC calendar day (`YYYY-MM-DD`). */
export type DailyNoteUsage = Readonly<Record<string, Readonly<Record<string, number>>>>;

/** UTC calendar day (`YYYY-MM-DD`) for `timestampMs`. */
export const utcDayKey = (timestampMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(timestampMs)).slice(0, 10);

export const dayCutoffKey = (today: string, windowDays = USAGE_WINDOW_DAYS): string => {
  const parsed = DateTime.make(`${today}T00:00:00.000Z`);
  if (Option.isNone(parsed)) return "";
  return utcDayKey(DateTime.toEpochMillis(parsed.value) - windowDays * DAY_MS);
};

/** Increments today's bucket for each read note and prunes buckets older than `windowDays`. */
export const recordDailyUsage = (
  current: DailyNoteUsage,
  names: ReadonlyArray<string>,
  today: string,
  windowDays = USAGE_WINDOW_DAYS,
): DailyNoteUsage => {
  const cutoff = dayCutoffKey(today, windowDays);
  const next: Record<string, Record<string, number>> = {};
  for (const [name, buckets] of Object.entries(current)) {
    const kept: Record<string, number> = {};
    for (const [day, count] of Object.entries(buckets)) {
      if (count > 0 && (cutoff.length === 0 || day >= cutoff)) {
        kept[day] = count;
      }
    }
    if (Object.keys(kept).length > 0) next[name] = kept;
  }
  for (const name of names) {
    const buckets = next[name] ?? {};
    buckets[today] = (buckets[today] ?? 0) + 1;
    next[name] = buckets;
  }
  return next;
};

/**
 * Sums completed prior-day reads strictly before `today` within `windowDays`.
 * Excluding `today` prevents per-read reordering from busting the prompt cache within a day.
 */
export const priorDayUsageCounts = (
  usage: DailyNoteUsage,
  today: string,
  windowDays = USAGE_WINDOW_DAYS,
): ReadonlyMap<string, number> => {
  const cutoff = dayCutoffKey(today, windowDays);
  const counts = new Map<string, number>();
  for (const [name, buckets] of Object.entries(usage)) {
    let total = 0;
    for (const [day, count] of Object.entries(buckets)) {
      if (count > 0 && day < today && (cutoff.length === 0 || day >= cutoff)) {
        total += count;
      }
    }
    if (total > 0) counts.set(name, total);
  }
  return counts;
};

export interface TurnIndexLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
  readonly maxPrefBytes?: number;
  readonly maxPrefLines?: number;
  readonly maxFactBytes?: number;
  readonly maxFactLines?: number;
}

export interface TurnMemoryIndexResult {
  readonly body: string;
  readonly bytes: number;
  readonly omitted: number;
  readonly repoOmitted: number;
  readonly globalOmitted: number;
  readonly compacted: boolean;
  readonly repoCompacted: boolean;
  readonly globalCompacted: boolean;
  readonly partBytes: {
    readonly preferences: number;
    readonly facts: number;
    readonly tail: number;
  };
}

const utf8Bytes = (text: string) => textEncoder.encode(text).byteLength;

const joinedBytes = (lines: ReadonlyArray<string>): number =>
  lines.length === 0 ? 0 : utf8Bytes(lines.join("\n"));

const byFactPriority =
  (usage: ReadonlyMap<string, number> | undefined) =>
  <T extends Pick<MemoryNote, "updatedAt" | "createdAt" | "name">>(left: T, right: T) => {
    const usageOrder = (usage?.get(right.name) ?? 0) - (usage?.get(left.name) ?? 0);
    return usageOrder !== 0 ? usageOrder : byNewest(left, right);
  };

/**
 * Builds the server-only turn memory index under the 25 KB / 200 line hard cap in strict priority:
 * global-preference floor, repo preferences, remaining global preferences, repo facts (~4 KB / 16
 * full lines), global facts (remaining fact budget), then compact name-only tails.
 */
export const buildTurnMemoryIndex = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  repoHeading: string | null,
  repoNotes: ReadonlyArray<T>,
  globalNotes: ReadonlyArray<T>,
  options?: {
    readonly limits?: TurnIndexLimits;
    readonly changed?: (note: T) => boolean;
    readonly repoUsage?: ReadonlyMap<string, number>;
    readonly globalUsage?: ReadonlyMap<string, number>;
  },
): TurnMemoryIndexResult => {
  const maxBytes = options?.limits?.maxBytes ?? MEMORY_INDEX_MAX_BYTES;
  const maxLines = options?.limits?.maxLines ?? MEMORY_INDEX_MAX_LINES;
  const maxPrefBytes = Math.min(
    options?.limits?.maxPrefBytes ?? TURN_INDEX_PREF_MAX_BYTES,
    maxBytes,
  );
  const maxPrefLines = Math.min(
    options?.limits?.maxPrefLines ?? TURN_INDEX_PREF_MAX_LINES,
    maxLines,
  );
  const maxFactBytes = Math.min(
    options?.limits?.maxFactBytes ?? TURN_INDEX_FACT_MAX_BYTES,
    maxBytes,
  );
  const maxFactLines = Math.min(
    options?.limits?.maxFactLines ?? TURN_INDEX_FACT_MAX_LINES,
    maxLines,
  );
  const changed = options?.changed ?? (() => false);
  const hasRepo = repoHeading !== null;

  const repoPrefs = hasRepo
    ? repoNotes.filter((note) => isPreference(note.type)).toSorted(byNewest)
    : [];
  const repoFacts = hasRepo
    ? repoNotes
        .filter((note) => !isPreference(note.type))
        .toSorted(byFactPriority(options?.repoUsage))
    : [];
  const globalPrefs = globalNotes.filter((note) => isPreference(note.type)).toSorted(byNewest);
  const globalFacts = globalNotes
    .filter((note) => !isPreference(note.type))
    .toSorted(byFactPriority(options?.globalUsage));

  const totalNotes = repoPrefs.length + repoFacts.length + globalPrefs.length + globalFacts.length;

  interface SectionState {
    readonly heading: string;
    readonly prefs: Array<string>;
    readonly facts: Array<string>;
    readonly tailLines: Array<string>;
    tailCount: number;
    opened: boolean;
  }

  const repoSection: SectionState = {
    heading: repoHeading ?? "",
    prefs: [],
    facts: [],
    tailLines: [],
    tailCount: 0,
    opened: false,
  };
  const globalSection: SectionState = {
    heading: "Every repository",
    prefs: [],
    facts: [],
    tailLines: [],
    tailCount: 0,
    opened: false,
  };

  let totalBytes = 0;
  let totalLines = 0;
  let openedSections = 0;
  let placedNotes = 0;
  let anyOmitted = false;

  const openingCost = (section: SectionState) => {
    if (section.opened) return { bytes: 0, lines: 0 };
    return {
      bytes: utf8Bytes(`## ${section.heading}`) + (openedSections > 0 ? 2 : 0),
      lines: openedSections > 0 ? 2 : 1,
    };
  };

  const fitsHardCap = (deltaBytes: number, deltaLines: number): boolean => {
    const reserveNeeded = anyOmitted || placedNotes + 1 < totalNotes;
    const reserveBytes = reserveNeeded ? OMITTED_RESERVE_BYTES : 0;
    const reserveLines = reserveNeeded ? OMITTED_RESERVE_LINES : 0;
    return (
      totalBytes + deltaBytes + reserveBytes <= maxBytes &&
      totalLines + deltaLines + reserveLines <= maxLines
    );
  };

  const commitNewLine = (section: SectionState, target: Array<string>, line: string): boolean => {
    const heading = openingCost(section);
    const deltaBytes = heading.bytes + utf8Bytes(line) + 1;
    const deltaLines = heading.lines + 1;
    if (!fitsHardCap(deltaBytes, deltaLines)) return false;
    if (!section.opened) {
      section.opened = true;
      openedSections += 1;
    }
    target.push(line);
    totalBytes += deltaBytes;
    totalLines += deltaLines;
    placedNotes += 1;
    return true;
  };

  // Reserve a floor for global preferences so a busy repository or tight budget can never starve them.
  let prefBytesUsed = 0;
  let prefLinesUsed = 0;
  let globalPrefIndex = 0;
  if (globalPrefs.length > 0) {
    const floorBytes = Math.floor(maxPrefBytes * GLOBAL_PREFERENCES_FLOOR);
    const floorLines = Math.min(
      maxPrefLines,
      Math.max(2, Math.floor(maxPrefLines * GLOBAL_PREFERENCES_FLOOR)),
    );
    let usedFloorBytes = 0;
    let usedFloorLines = 0;
    while (globalPrefIndex < globalPrefs.length) {
      const note = globalPrefs[globalPrefIndex]!;
      const line = indexLine(note, changed(note));
      const entryBytes = utf8Bytes(line) + 1;
      const heading = openingCost(globalSection);
      const deltaBytes = heading.bytes + entryBytes;
      const deltaLines = heading.lines + 1;
      if (usedFloorBytes + deltaBytes > floorBytes || usedFloorLines + deltaLines > floorLines) {
        break;
      }
      if (!commitNewLine(globalSection, globalSection.prefs, line)) break;
      usedFloorBytes += deltaBytes;
      usedFloorLines += deltaLines;
      prefBytesUsed += entryBytes;
      prefLinesUsed += 1;
      globalPrefIndex += 1;
    }
  }

  // Priority 1: Repo user/feedback preferences (full lines up to preference cap and hard cap).
  let prefsCapped = false;
  let hardCapReached = false;
  for (const note of repoPrefs) {
    const line = indexLine(note, changed(note));
    const entryBytes = utf8Bytes(line) + 1;
    if (prefBytesUsed + entryBytes > maxPrefBytes || prefLinesUsed + 1 > maxPrefLines) {
      anyOmitted = true;
      prefsCapped = true;
      break;
    }
    if (!commitNewLine(repoSection, repoSection.prefs, line)) {
      anyOmitted = true;
      prefsCapped = true;
      hardCapReached = true;
      break;
    }
    prefBytesUsed += entryBytes;
    prefLinesUsed += 1;
  }

  // Priority 2: Remaining global user/feedback preferences (full lines up to preference cap and hard cap).
  if (!prefsCapped) {
    while (globalPrefIndex < globalPrefs.length) {
      const note = globalPrefs[globalPrefIndex]!;
      const line = indexLine(note, changed(note));
      const entryBytes = utf8Bytes(line) + 1;
      if (prefBytesUsed + entryBytes > maxPrefBytes || prefLinesUsed + 1 > maxPrefLines) {
        anyOmitted = true;
        prefsCapped = true;
        break;
      }
      if (!commitNewLine(globalSection, globalSection.prefs, line)) {
        anyOmitted = true;
        prefsCapped = true;
        hardCapReached = true;
        break;
      }
      prefBytesUsed += entryBytes;
      prefLinesUsed += 1;
      globalPrefIndex += 1;
    }
  }

  // Priority 3 & 4: Full lines for repo facts, then global facts, within the shared fact budget.
  let factBytesUsed = 0;
  let factLinesUsed = 0;
  const fillFacts = (section: SectionState, facts: ReadonlyArray<T>): ReadonlyArray<T> => {
    if (hardCapReached) return facts;
    let index = 0;
    while (index < facts.length) {
      const note = facts[index]!;
      const line = indexLine(note, changed(note));
      const entryBytes = utf8Bytes(line) + 1;
      const heading = openingCost(section);
      const deltaBytes = heading.bytes + entryBytes;
      const deltaLines = heading.lines + 1;
      if (
        factBytesUsed + entryBytes > maxFactBytes ||
        factLinesUsed + 1 > maxFactLines ||
        !fitsHardCap(deltaBytes, deltaLines)
      ) {
        break;
      }
      if (!commitNewLine(section, section.facts, line)) break;
      factBytesUsed += entryBytes;
      factLinesUsed += 1;
      index += 1;
    }
    return facts.slice(index);
  };

  const overflowRepoFacts = fillFacts(repoSection, repoFacts);
  const overflowGlobalFacts = fillFacts(globalSection, globalFacts);

  // Remaining facts become compact name-only tails under the hard cap (repo first, then global).
  const fillTail = (section: SectionState, overflow: ReadonlyArray<T>) => {
    if (hardCapReached) return;
    for (const note of overflow) {
      const token = changed(note) ? `${note.name} (changed)` : note.name;
      if (section.tailLines.length > 0) {
        const lastIndex = section.tailLines.length - 1;
        const currentLine = section.tailLines[lastIndex]!;
        const addition = `, ${token}`;
        const additionBytes = utf8Bytes(addition);
        if (utf8Bytes(currentLine) + additionBytes <= TAIL_LINE_MAX_BYTES) {
          if (!fitsHardCap(additionBytes, 0)) {
            anyOmitted = true;
            break;
          }
          section.tailLines[lastIndex] = `${currentLine}${addition}`;
          totalBytes += additionBytes;
          section.tailCount += 1;
          placedNotes += 1;
          continue;
        }
      }
      const prefix = section.tailLines.length === 0 ? TAIL_FIRST_PREFIX : TAIL_CONT_PREFIX;
      if (!commitNewLine(section, section.tailLines, `${prefix}${token}`)) {
        anyOmitted = true;
        break;
      }
      section.tailCount += 1;
    }
  };

  if (hasRepo) fillTail(repoSection, overflowRepoFacts);
  fillTail(globalSection, overflowGlobalFacts);

  const out: Array<string> = [];
  const pushSection = (section: SectionState) => {
    if (!section.opened) return;
    out.push(`\n## ${section.heading}`);
    for (const line of section.prefs) out.push(line);
    for (const line of section.facts) out.push(line);
    for (const line of section.tailLines) out.push(line);
  };
  if (hasRepo) pushSection(repoSection);
  pushSection(globalSection);

  const repoOmitted =
    repoPrefs.length -
    repoSection.prefs.length +
    (repoFacts.length - repoSection.facts.length - repoSection.tailCount);
  const globalOmitted =
    globalPrefs.length -
    globalSection.prefs.length +
    (globalFacts.length - globalSection.facts.length - globalSection.tailCount);
  const omitted = repoOmitted + globalOmitted;

  if (omitted > 0) {
    const cut: Array<string> = [];
    if (hasRepo && repoOmitted > 0) cut.push(`${repoOmitted} in this repository`);
    if (globalOmitted > 0) cut.push(`${globalOmitted} global`);
    const where = hasRepo ? `: ${cut.join(", ")}. Find` : "; find";
    out.push(
      `\n(${omitted} more ${omitted === 1 ? "note is" : "notes are"} not listed here${where} them with \`oni.memory.search\`.)`,
    );
  }

  const body = out.join("\n").trim();
  const repoCompacted = repoSection.tailCount > 0 || repoOmitted > 0;
  const globalCompacted = globalSection.tailCount > 0 || globalOmitted > 0;
  return {
    body,
    bytes: utf8Bytes(body),
    omitted,
    repoOmitted,
    globalOmitted,
    compacted: repoCompacted || globalCompacted,
    repoCompacted,
    globalCompacted,
    partBytes: {
      preferences: joinedBytes([...repoSection.prefs, ...globalSection.prefs]),
      facts: joinedBytes([...repoSection.facts, ...globalSection.facts]),
      tail: joinedBytes([...repoSection.tailLines, ...globalSection.tailLines]),
    },
  };
};

/**
 * The index body a turn in a repository carries. Global preferences keep a reserved floor,
 * facts get a compact full-line budget plus a name-only tail, and only absent notes are omitted.
 */
export const memoryIndexBody = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  repoHeading: string,
  repoNotes: ReadonlyArray<T>,
  globalNotes: ReadonlyArray<T>,
  limits?: TurnIndexLimits,
  changed: (note: T) => boolean = () => false,
  usage?: {
    readonly repo?: ReadonlyMap<string, number>;
    readonly global?: ReadonlyMap<string, number>;
  },
): string =>
  buildTurnMemoryIndex(repoHeading, repoNotes, globalNotes, {
    ...(limits === undefined ? {} : { limits }),
    changed,
    ...(usage?.repo === undefined ? {} : { repoUsage: usage.repo }),
    ...(usage?.global === undefined ? {} : { globalUsage: usage.global }),
  }).body;

export const memoryIndexStats = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  repoHeading: string | null,
  repoNotes: ReadonlyArray<T>,
  globalNotes: ReadonlyArray<T>,
  options?: {
    readonly limits?: TurnIndexLimits;
    readonly repoUsage?: ReadonlyMap<string, number>;
    readonly globalUsage?: ReadonlyMap<string, number>;
  },
): { readonly bytes: number; readonly omitted: number; readonly compacted: boolean } => {
  const built = buildTurnMemoryIndex(repoHeading, repoNotes, globalNotes, options);
  // `omitted` reports wholly absent notes from this scope's section; `compacted` covers both repo and global tails.
  return repoHeading === null
    ? { bytes: built.bytes, omitted: built.globalOmitted, compacted: built.compacted }
    : { bytes: built.bytes, omitted: built.repoOmitted, compacted: built.compacted };
};
