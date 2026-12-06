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
}

/** One `MEMORY.md` line, shaped like Claude Code's own index lines. */
export const indexLine = (
  note: Pick<MemoryNote, "name" | "title" | "type" | "description">,
): string =>
  `- [${singleLine(note.title).replaceAll("]", ")")}](${note.name}.md) (${note.type}): ${singleLine(note.description)}`;

/** Newest first, so a cut keeps what changed last. */
export const byNewest = <T extends Pick<MemoryNote, "updatedAt" | "createdAt" | "name">>(
  left: T,
  right: T,
) => {
  const time = (note: T) => note.updatedAt ?? note.createdAt ?? "";
  const order = time(right).localeCompare(time(left));
  return order !== 0 ? order : left.name.localeCompare(right.name);
};

/**
 * Sections cut to fit Claude's index limits together: whole lines only, earlier sections first,
 * and a closing line naming how many notes were left out.
 */
export const fitIndex = (
  sections: ReadonlyArray<IndexSection>,
  limits: { readonly maxBytes: number; readonly maxLines: number } = {
    maxBytes: MEMORY_INDEX_MAX_BYTES,
    maxLines: MEMORY_INDEX_MAX_LINES,
  },
): string => {
  const encoder = new TextEncoder();
  const reserve = 120;
  let bytes = 0;
  let lines = 0;
  let omitted = 0;
  const out: Array<string> = [];
  for (const section of sections) {
    if (section.lines.length === 0) continue;
    const heading = `\n## ${section.heading}`;
    const headingBytes = encoder.encode(heading).byteLength + 1;
    if (bytes + headingBytes + reserve > limits.maxBytes || lines + 2 > limits.maxLines) {
      omitted += section.lines.length;
      continue;
    }
    out.push(heading);
    bytes += headingBytes;
    lines += 2;
    for (const line of section.lines) {
      const lineBytes = encoder.encode(line).byteLength + 1;
      if (bytes + lineBytes + reserve > limits.maxBytes || lines + 2 > limits.maxLines) {
        omitted += 1;
        continue;
      }
      out.push(line);
      bytes += lineBytes;
      lines += 1;
    }
  }
  if (omitted > 0) {
    out.push(
      `\n(${omitted} more ${omitted === 1 ? "note is" : "notes are"} not listed here; find them with \`oni.memory.search\`.)`,
    );
  }
  return out.join("\n").trim();
};
