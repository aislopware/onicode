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

/** Preferences before facts, newest first within each: a cut drops facts first. */
const byIndexValue = <T extends Pick<MemoryNote, "type" | "updatedAt" | "createdAt" | "name">>(
  left: T,
  right: T,
) => Number(isPreference(right.type)) - Number(isPreference(left.type)) || byNewest(left, right);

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

const memoryIndexSections = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  repoHeading: string,
  repoNotes: ReadonlyArray<T>,
  globalNotes: ReadonlyArray<T>,
  changed: (note: T) => boolean = () => false,
): ReadonlyArray<IndexSection> => [
  {
    heading: repoHeading,
    lines: repoNotes.toSorted(byIndexValue).map((note) => indexLine(note, changed(note))),
    label: "in this repository",
  },
  {
    heading: "Every repository",
    lines: globalNotes.toSorted(byIndexValue).map((note) => indexLine(note, changed(note))),
    floor: 0.25,
    label: "global",
  },
];

/**
 * The index body a turn in a repository carries. Global notes keep a quarter of the budget, so a
 * busy repository cannot push the user's own preferences out of every turn.
 */
export const memoryIndexBody = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  repoHeading: string,
  repoNotes: ReadonlyArray<T>,
  globalNotes: ReadonlyArray<T>,
  limits?: { readonly maxBytes: number; readonly maxLines: number },
  changed: (note: T) => boolean = () => false,
): string => fitIndex(memoryIndexSections(repoHeading, repoNotes, globalNotes, changed), limits);

export const memoryIndexLines = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  notes: ReadonlyArray<T>,
  changed: (note: T) => boolean = () => false,
): ReadonlyArray<string> =>
  notes.toSorted(byIndexValue).map((note) => indexLine(note, changed(note)));

export const memoryIndexStats = <
  T extends Pick<MemoryNote, "name" | "title" | "type" | "description" | "updatedAt" | "createdAt">,
>(
  repoHeading: string | null,
  repoNotes: ReadonlyArray<T>,
  globalLines: ReadonlyArray<string>,
  limits?: { readonly maxBytes: number; readonly maxLines: number },
): { readonly bytes: number; readonly omitted: number } => {
  const sections: ReadonlyArray<IndexSection> =
    repoHeading === null
      ? [
          {
            heading: "Every repository",
            lines: globalLines,
            label: "global",
          },
        ]
      : [
          {
            heading: repoHeading,
            lines: memoryIndexLines(repoNotes),
            label: "in this repository",
          },
          {
            heading: "Every repository",
            lines: globalLines,
            floor: 0.25,
            label: "global",
          },
        ];
  const { bytes, sectionOmitted } = fitIndexStats(sections, limits);
  // Report only how many notes from this scope's own section were cut from the turn index.
  return { bytes, omitted: sectionOmitted[0] ?? 0 };
};
