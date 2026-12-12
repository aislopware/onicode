import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@onicode/provider-core/server/runtimeInstructions";

import { onicodeOrchestrationSections } from "@onicode/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

const encoder = new TextEncoder();
const utf8Length = (text: string) => encoder.encode(text).byteLength;
/** One code point's UTF-8 size; a lone surrogate encodes as U+FFFD, 3 bytes. */
const charUtf8Length = (char: string) => {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
};

/**
 * One keyed note as Codex can hold it: whole when it fits, else `key_01`, `key_02`… parts cut at
 * line ends, or between characters inside a line too long for one part.
 */
export function codexContextParts(
  key: string,
  text: string,
  maxBytes = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
): ReadonlyArray<readonly [string, string]> {
  if (utf8Length(text) <= maxBytes) return [[key, text]];
  const parts: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  const add = (piece: string, bytes: number) => {
    if (current.length > 0 && currentBytes + bytes > maxBytes) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += piece;
    currentBytes += bytes;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const lineBytes = utf8Length(line);
    if (lineBytes <= maxBytes) add(line, lineBytes);
    else for (const char of line) add(char, charUtf8Length(char));
  }
  if (current.length > 0) parts.push(current);
  return parts.map((part, index) => [`${key}_${String(index + 1).padStart(2, "0")}`, part]);
}

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  options: { readonly nativeSubagents?: boolean; readonly device?: boolean } = {},
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      onicodeOrchestrationSections(options.nativeSubagents, options.device, {
        themeRouting: true,
      }).map(
        (section, index) => [
          `oni_code_orchestration_${String(index + 1).padStart(2, "0")}`,
          { kind: "application" as const, value: section },
        ],
      ),
    ),
    oni_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
  };
}
