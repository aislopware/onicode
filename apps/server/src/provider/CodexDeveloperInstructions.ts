import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@onicode/provider-core/server/runtimeInstructions";

import {
  ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS,
  ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS,
  onicodeOrchestrationSections,
} from "@onicode/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

const encoder = new TextEncoder();
const utf8Length = (text: string) => encoder.encode(text).byteLength;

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
  const push = (piece: string) => {
    if (current.length > 0 && utf8Length(current) + utf8Length(piece) > maxBytes) {
      parts.push(current);
      current = "";
    }
    if (utf8Length(piece) <= maxBytes) {
      current += piece;
      return;
    }
    for (const char of piece) {
      if (utf8Length(current) + utf8Length(char) > maxBytes) {
        parts.push(current);
        current = "";
      }
      current += char;
    }
  };
  for (const line of text.split(/(?<=\n)/)) push(line);
  if (current.length > 0) parts.push(current);
  return parts.map((part, index) => [`${key}_${String(index + 1).padStart(2, "0")}`, part]);
}

export interface OnicodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  /** Code mode reaches browsers and devices through run_code, so their direct-tool texts go. */
  readonly codeMode?: boolean;
}

const normalizeAvailability = (
  availability: boolean | OnicodeToolAvailability,
): OnicodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: OnicodeToolAvailability): string =>
  [
    tools.browser ? ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | OnicodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const codeMode = availability.codeMode === true;
  const tools = codeMode ? "" : toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      onicodeOrchestrationSections(availability.nativeSubagents, codeMode).map((section, index) => [
        `oni_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    oni_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime, codeMode }),
    },
    ...(tools ? { oni_code_tools: { kind: "application", value: tools } } : {}),
  };
}
