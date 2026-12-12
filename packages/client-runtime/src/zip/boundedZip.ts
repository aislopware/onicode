// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Plain promise code reading ZIP archives, outside an Effect runtime.
import { checkZipDirectory, decodeLegacyName, readZipDirectory } from "./zipDirectory.ts";
import { ZipError } from "./zipError.ts";

export const ARCHIVE_MAX_BYTES = 50 * 1024 * 1024;
export const ARCHIVE_ENTRY_MAX_BYTES = 10 * 1024 * 1024;
export const ARCHIVE_MAX_ENTRIES = 2048;
export const ARCHIVE_MAX_RATIO = 200;
const ABORT_CHECK_INTERVAL_MS = 50;

export async function boundedZip(
  bytes: ArrayBuffer,
  entryLimit = ARCHIVE_MAX_BYTES,
  limits: {
    maxFileBytes?: number;
    totalLimit?: number;
    xmlLimit?: number;
    ratioFloor?: number;
    markupLimit?: number;
    password?: string | undefined;
    maxEntries?: number;
    signal?: AbortSignal | undefined;
  } = {},
) {
  if (bytes.byteLength > (limits.maxFileBytes ?? ARCHIVE_MAX_BYTES))
    throw new ZipError({ code: "file-too-large" });
  const maxEntries = limits.maxEntries ?? ARCHIVE_MAX_ENTRIES;
  const { encrypted } = checkZipDirectory(bytes, maxEntries);
  if (encrypted) {
    if (limits.password === undefined) throw new ZipError({ code: "password-required" });
    const { readEncryptedZip } = await import("./encryptedZip.ts");
    return readEncryptedZip(bytes, limits.password, {
      entryLimit,
      totalLimit: Math.min(
        limits.totalLimit ?? ARCHIVE_MAX_BYTES,
        Math.max(limits.ratioFloor ?? 0, bytes.byteLength * ARCHIVE_MAX_RATIO),
      ),
      xmlLimit: limits.xmlLimit ?? 8 * 1024 * 1024,
      markupLimit: limits.markupLimit,
      signal: limits.signal,
      decodeFileName: decodeLegacyName,
    });
  }
  const { signal } = limits;
  signal?.throwIfAborted();
  const entries = readZipDirectory(bytes, maxEntries);
  signal?.throwIfAborted();
  const files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; date: Date; directory: boolean }
  >();
  let total = 0;
  let markup = 0;
  let lastYield = signal ? Date.now() : 0;
  for (const entry of entries.values()) {
    signal?.throwIfAborted();
    // React Native runs setImmediate as a microtask, so yield via setTimeout(0) so a UI abort event can land.
    if (signal && Date.now() - lastYield > ABORT_CHECK_INTERVAL_MS) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      lastYield = Date.now();
      signal.throwIfAborted();
    }
    if (entry.name.length > 1024) throw new ZipError({ code: "archive-path-too-long" });
    const chunks: Uint8Array[] = [];
    let length = 0;
    const xml = entry.name.toLowerCase().endsWith(".xml");
    await entry.read(
      (chunk) => {
        signal?.throwIfAborted();
        total += chunk.length;
        length += chunk.length;
        // Word relationship targets can use arbitrary extensions, so count every part.
        if (limits.markupLimit !== undefined) for (const byte of chunk) if (byte === 0x3c) markup++;
        if (
          markup > (limits.markupLimit ?? Infinity) ||
          total > (limits.totalLimit ?? ARCHIVE_MAX_BYTES) ||
          total >
            Math.max(limits.ratioFloor ?? 0, Math.max(1, bytes.byteLength) * ARCHIVE_MAX_RATIO) ||
          length > entryLimit ||
          (xml && length > (limits.xmlLimit ?? 8 * 1024 * 1024))
        )
          throw new ZipError({ code: "archive-expanded-too-large" });
        chunks.push(chunk);
      },
      { signal, abortCheckIntervalMs: ABORT_CHECK_INTERVAL_MS },
    );
    signal?.throwIfAborted();
    const content = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    files.set(entry.name, { bytes: content, date: entry.date, directory: entry.directory });
  }
  return files;
}
