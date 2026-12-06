// @effect-diagnostics nodeBuiltinImport:off -- gunzip of a verified tarball held in memory.
import * as NodeZlib from "node:zlib";

/** One regular file of an npm tarball, its path relative to the package root. */
export interface TarFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface TarLimits {
  readonly maxBytes: number;
  readonly maxFiles: number;
}

const NPM_PACKAGE_LIMITS: TarLimits = { maxBytes: 32 * 1024 * 1024, maxFiles: 2_000 };

export type TarRefusal =
  | { readonly _tag: "Corrupt"; readonly message: string }
  | { readonly _tag: "Link"; readonly path: string }
  | { readonly _tag: "Special"; readonly path: string; readonly type: string }
  | { readonly _tag: "UnsafePath"; readonly path: string }
  | { readonly _tag: "TooLarge"; readonly bytes: number }
  | { readonly _tag: "TooManyFiles"; readonly files: number };

const BLOCK = 512;
const decoder = new TextDecoder();

const cString = (block: Uint8Array, offset: number, length: number) => {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return decoder.decode(end === -1 ? slice : slice.subarray(0, end));
};

/** Octal, or GNU base-256 when the high bit of the first byte is set. */
const numeric = (block: Uint8Array, offset: number, length: number): number | undefined => {
  const field = block.subarray(offset, offset + length);
  if ((field[0]! & 0x80) !== 0) {
    let value = field[0]! & 0x7f;
    for (let index = 1; index < field.length; index++) value = value * 256 + field[index]!;
    return Number.isSafeInteger(value) ? value : undefined;
  }
  const text = cString(block, offset, length).trim();
  if (text === "") return 0;
  return /^[0-7]+$/.test(text) ? Number.parseInt(text, 8) : undefined;
};

const checksumOk = (block: Uint8Array) => {
  const stored = numeric(block, 148, 8);
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : block[index]!;
  }
  return stored === sum;
};

/** `key=value` records of a pax extended header: `"<len> <key>=<value>\n"`. */
const paxRecords = (bytes: Uint8Array): ReadonlyMap<string, string> => {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(decoder.decode(bytes.subarray(offset, space)), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > bytes.length) break;
    const record = decoder.decode(bytes.subarray(space + 1, offset + length - 1));
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
};

/**
 * Strips the tarball's top directory (`package/` for npm) and refuses anything that could land
 * outside the package root: absolute paths, `..`, backslashes, NUL.
 */
const packagePath = (raw: string): string | undefined => {
  if (raw.includes("\\") || raw.includes("\0") || raw.startsWith("/")) return undefined;
  const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === "..")) return undefined;
  segments.shift();
  return segments.length === 0 ? "" : segments.join("/");
};

/**
 * Reads an npm `.tgz`: ustar entries with pax (and GNU long) names, regular files only. Links and
 * special files refuse the whole package; directories are implied by file paths.
 */
export const readNpmTarball = (
  gzipped: Uint8Array,
  limits: TarLimits = NPM_PACKAGE_LIMITS,
): { readonly _tag: "Ok"; readonly files: ReadonlyArray<TarFile> } | TarRefusal => {
  let tar: Uint8Array;
  try {
    // The cap bounds a gzip bomb: past it the archive is too large anyway.
    tar = new Uint8Array(
      NodeZlib.gunzipSync(gzipped, { maxOutputLength: limits.maxBytes + 64 * BLOCK + 1 }),
    );
  } catch (cause) {
    const tooLarge = (cause as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
    return tooLarge
      ? { _tag: "TooLarge", bytes: limits.maxBytes + 1 }
      : { _tag: "Corrupt", message: `gunzip failed: ${String(cause)}` };
  }
  const files: Array<TarFile> = [];
  let total = 0;
  let offset = 0;
  let pendingPath: string | undefined;
  let pendingSize: number | undefined;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    if (!checksumOk(header))
      return { _tag: "Corrupt", message: `bad header checksum at ${offset}` };
    const type = String.fromCharCode(header[156]!);
    const size = pendingSize ?? numeric(header, 124, 12);
    if (size === undefined) return { _tag: "Corrupt", message: `bad size at ${offset}` };
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) return { _tag: "Corrupt", message: "truncated entry" };
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    const prefix = cString(header, 345, 155);
    const name = cString(header, 0, 100);
    const rawPath = pendingPath ?? (prefix === "" ? name : `${prefix}/${name}`);
    switch (type) {
      case "x": {
        const records = paxRecords(data);
        pendingPath = records.get("path");
        const paxSize = records.get("size");
        // Digits only: a negative size would move the offset back and loop forever.
        if (paxSize !== undefined && !/^\d+$/.test(paxSize)) {
          return { _tag: "Corrupt", message: "bad pax size" };
        }
        pendingSize = paxSize === undefined ? undefined : Number.parseInt(paxSize, 10);
        if (pendingSize !== undefined && !Number.isSafeInteger(pendingSize)) {
          return { _tag: "Corrupt", message: "bad pax size" };
        }
        continue;
      }
      case "L":
        pendingPath = cString(data, 0, data.length);
        pendingSize = undefined;
        continue;
      case "g":
        continue;
    }
    pendingPath = undefined;
    pendingSize = undefined;
    if (type === "1" || type === "2") return { _tag: "Link", path: rawPath };
    if (type === "5") continue;
    if (type !== "0" && type !== "\0" && type !== "7") {
      return { _tag: "Special", path: rawPath, type };
    }
    const path = packagePath(rawPath);
    if (path === undefined || path === "") return { _tag: "UnsafePath", path: rawPath };
    total += size;
    if (total > limits.maxBytes) return { _tag: "TooLarge", bytes: total };
    if (files.length + 1 > limits.maxFiles)
      return { _tag: "TooManyFiles", files: files.length + 1 };
    files.push({ path, bytes: data.slice() });
  }
  return { _tag: "Ok", files };
};
