// @effect-diagnostics nodeBuiltinImport:off - positional reads of large files, chunk by chunk.
import * as NodeFSP from "node:fs/promises";

import { OniError, oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const isOniError = Schema.is(OniError);

export const ONI_FS_READ_MAX_BYTES = 256 * 1024;
export const ONI_FS_LINES_DEFAULT = 200;
export const ONI_FS_LINES_MAX = 2_000;
const BINARY_SNIFF_BYTES = 8 * 1024;
const LINE_CHUNK_BYTES = 64 * 1024;

export interface FsReadResult {
  readonly text: string;
  readonly bytes: number;
  readonly nextOffset: number;
  readonly eof: boolean;
}

export interface FsLinesResult {
  readonly lines: ReadonlyArray<string>;
  readonly totalLines?: number;
  readonly eof: boolean;
}

const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;

/** Bytes to drop from the end so the slice ends on a whole UTF-8 sequence. */
const incompleteTail = (buffer: Uint8Array, length: number) => {
  let start = length - 1;
  while (start >= 0 && length - start <= 4 && isContinuation(buffer[start]!)) start -= 1;
  if (start < 0) return 0;
  const lead = buffer[start]!;
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return length - start < needed ? length - start : 0;
};

const notFound = (path: string, tool: string) =>
  oniError("not_found", `${path} does not exist.`, { tool });

const openFailure = (path: string, tool: string) => (cause: unknown) => {
  const code = (cause as { readonly code?: unknown }).code;
  if (code === "ENOENT" || code === "ENOTDIR") return notFound(path, tool);
  if (code === "EISDIR") {
    return oniError("invalid_arguments", `${path} is a directory.`, { tool });
  }
  return oniError("upstream_error", `${path} could not be read.`, { tool });
};

const binaryFile = (path: string, tool: string) =>
  oniError("invalid_arguments", `${path} is a binary file.`, {
    reason: "binary_file",
    tool,
    hint: "Binary files cannot be read as text.",
  });

const withFile = <A>(path: string, tool: string, use: (file: NodeFSP.FileHandle) => Promise<A>) =>
  Effect.tryPromise({
    try: async () => {
      const file = await NodeFSP.open(path, "r");
      try {
        const stat = await file.stat();
        if (stat.isDirectory()) throw Object.assign(new Error("directory"), { code: "EISDIR" });
        return await use(file);
      } finally {
        await file.close();
      }
    },
    catch: (cause) => (isOniError(cause) ? cause : openFailure(path, tool)(cause)),
  });

const sniffBinary = async (file: NodeFSP.FileHandle) => {
  const sniff = new Uint8Array(BINARY_SNIFF_BYTES);
  const { bytesRead } = await file.read(sniff, 0, sniff.length, 0);
  return sniff.subarray(0, bytesRead).includes(0);
};

// An OniError is an Error, so it carries a refusal out of the promise body as is.
const fail = (oni: OniError): never => {
  throw oni;
};

/** `offset` snaps back to a UTF-8 boundary; `length` defaults to and is capped at 256 KiB. */
export const readFileSlice = (
  path: string,
  input: { readonly offset?: number | undefined; readonly length?: number | undefined },
  tool = "oni.fs.read",
) =>
  withFile(path, tool, async (file): Promise<FsReadResult> => {
    if (await sniffBinary(file)) fail(binaryFile(path, tool));
    const { size } = await file.stat();
    let offset = Math.min(input.offset ?? 0, size);
    const length = Math.min(input.length ?? ONI_FS_READ_MAX_BYTES, ONI_FS_READ_MAX_BYTES);
    const probe = new Uint8Array(1);
    while (offset > 0 && offset < size) {
      await file.read(probe, 0, 1, offset);
      if (!isContinuation(probe[0]!)) break;
      offset -= 1;
    }
    const buffer = new Uint8Array(Math.min(length, size - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    const end =
      offset + bytesRead >= size ? bytesRead : bytesRead - incompleteTail(buffer, bytesRead);
    const text = new TextDecoder("utf-8").decode(buffer.subarray(0, end));
    return { text, bytes: end, nextOffset: offset + end, eof: offset + end >= size };
  });

/** 1-based `startLine`; `limit` defaults to 200, capped at 2,000. */
export const readFileLines = (
  path: string,
  input: { readonly startLine?: number | undefined; readonly limit?: number | undefined },
  tool = "oni.fs.lines",
) =>
  withFile(path, tool, async (file): Promise<FsLinesResult> => {
    if (await sniffBinary(file)) fail(binaryFile(path, tool));
    const start = input.startLine ?? 1;
    const limit = Math.min(input.limit ?? ONI_FS_LINES_DEFAULT, ONI_FS_LINES_MAX);
    const last = start + limit - 1;
    const decoder = new TextDecoder("utf-8");
    const lines: Array<string> = [];
    const chunk = new Uint8Array(LINE_CHUNK_BYTES);
    let position = 0;
    let lineNumber = 1;
    let partial = "";
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      position += bytesRead;
      const text =
        partial + decoder.decode(chunk.subarray(0, bytesRead), { stream: bytesRead > 0 });
      const parts = text.split("\n");
      partial = bytesRead === 0 ? "" : (parts.pop() ?? "");
      if (bytesRead === 0 && parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      for (const line of parts) {
        if (lineNumber >= start && lineNumber <= last) lines.push(line.replace(/\r$/, ""));
        lineNumber += 1;
        if (lineNumber > last + 1) return { lines, eof: false };
      }
      if (bytesRead === 0) return { lines, totalLines: lineNumber - 1, eof: true };
    }
  });
