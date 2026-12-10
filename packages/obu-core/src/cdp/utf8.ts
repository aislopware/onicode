// @effect-diagnostics nodeBuiltinImport:off - Buffer measures UTF-8 without encoding the whole string.
import * as NodeBuffer from "node:buffer";

export const utf8ByteLength = (text: string): number => NodeBuffer.Buffer.byteLength(text, "utf8");

/** The longest prefix of `text` that is at most `maxBytes` UTF-8 bytes and ends on a character. */
export const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (text.length * 3 <= maxBytes) return text;
  const bytes = NodeBuffer.Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
};
