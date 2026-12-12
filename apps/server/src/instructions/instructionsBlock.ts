// oxlint-disable effecttsgo/node-builtin-import -- the block hash is a synchronous digest of a small string.
import * as NodeCrypto from "node:crypto";

import { INSTRUCTIONS_WARN_BYTES, instructionsByteLength } from "@onicode/contracts";

import type { InstructionsDeliveryFacts } from "../persistence/AgentInstructions.ts";

/** Antigravity drops instructions beyond 24,000 bytes (`AGENTS.md`). */
export const ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES = 24_000;

const OPEN = '<user_instructions source="onicode">';
const CLOSE = "</user_instructions>";

const PREAMBLE =
  "The user wrote these standing instructions in Onicode. Follow them throughout this conversation unless the user's current message says otherwise.";
const REPLACES = "These replace the previous user instructions.";
const REVOKED =
  "The user removed the instructions they gave earlier in Onicode; those instructions no longer apply.";

// Format, bidi, tag and other invisible characters can hide text from the person who approved it.
const INVISIBLE = /[\0-\x08\x0B-\x1F\x7F-\x9F\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;

/** Rule text from a source the user did not type, with characters a reader cannot see removed. */
export const stripInvisibleRuleText = (text: string): string =>
  text.normalize("NFC").replace(INVISIBLE, "");

// Text never closes the fence early: `</user_instructions` inside it gains a backslash.
const fenced = (text: string) => text.replace(/<\/(user_instructions)/giu, "<\\/$1");

export interface InstructionsParts {
  readonly shared?: string | undefined;
  readonly environment: string;
  readonly repo?: { readonly label: string; readonly text: string } | undefined;
  readonly project?: { readonly title: string; readonly text: string } | undefined;
  /** Plugin rules: the lowest user-side precedence, listed first. */
  readonly rules?: ReadonlyArray<{ readonly origin: string; readonly text: string }>;
}

export interface InstructionsSizeSummary {
  readonly combinedBytes: number;
  readonly oversized: boolean;
  readonly antigravityOversized: boolean;
}

export const measureInstructionsBytes = (body: string): InstructionsSizeSummary => {
  const combinedBytes = instructionsByteLength(body);
  return {
    combinedBytes,
    oversized: combinedBytes > INSTRUCTIONS_WARN_BYTES,
    antigravityOversized: combinedBytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
  };
};

export interface ResolvedInstructions {
  /** The block's sections, without the fence or the replace line. */
  readonly body: string;
  readonly hash: string;
  readonly combinedBytes?: number;
  readonly oversized?: boolean;
  readonly antigravityOversized?: boolean;
}

const instructionsHash = (body: string): string =>
  NodeCrypto.createHash("sha256").update(body).digest("hex");

/** Null when nothing is set: no block is sent then. */
export const resolveInstructions = (parts: InstructionsParts): ResolvedInstructions | null => {
  const sections: Array<string> = [];
  const rules = (parts.rules ?? [])
    .map((rule) => ({ origin: rule.origin, text: stripInvisibleRuleText(rule.text).trim() }))
    .filter((rule) => rule.text !== "");
  if (rules.length > 0) {
    sections.push(
      [
        "## Plugin rules (lowest precedence)",
        ...rules.map((rule) => `### ${stripInvisibleRuleText(rule.origin)}\n${rule.text}`),
      ].join("\n\n"),
    );
  }
  const shared = parts.shared?.trim() ?? "";
  if (shared !== "") sections.push(`## All machines\n${shared}`);
  const environment = parts.environment.trim();
  if (environment !== "") sections.push(`## Environment\n${environment}`);
  const repo = parts.repo?.text.trim() ?? "";
  if (repo !== "" && parts.repo !== undefined) {
    sections.push(`## Repository: ${parts.repo.label}\n${repo}`);
  }
  const project = parts.project?.text.trim() ?? "";
  if (project !== "" && parts.project !== undefined) {
    sections.push(`## Project: ${parts.project.title}\n${project}`);
  }
  if (sections.length === 0) return null;
  const body = fenced(sections.join("\n\n"));
  const size = measureInstructionsBytes(body);
  return {
    body,
    hash: instructionsHash(body),
    combinedBytes: size.combinedBytes,
    oversized: size.oversized,
    antigravityOversized: size.antigravityOversized,
  };
};

export const renderInstructionsBlock = (body: string, replaces: boolean): string =>
  [OPEN, ...(replaces ? [REPLACES] : []), PREAMBLE, "", body, CLOSE].join("\n");

export const REVOKED_INSTRUCTIONS_BLOCK = [OPEN, REVOKED, CLOSE].join("\n");

/** The hash recorded once a revocation went out: the conversation holds no instructions. */
export const REVOKED_HASH = "";

export type InstructionsDeliveryPlan =
  | { readonly type: "none" }
  | { readonly type: "send"; readonly block: string; readonly hash: string };

/** Whether the conversation still holds the block it was last sent. */
export const deliveryInContext = (
  delivery: InstructionsDeliveryFacts | undefined,
  nativeThreadId: string | null,
): delivery is InstructionsDeliveryFacts =>
  delivery !== undefined &&
  delivery.runStands &&
  !delivery.compacted &&
  !delivery.cleared &&
  (delivery.nativeThreadId === null ||
    nativeThreadId === null ||
    delivery.nativeThreadId === nativeThreadId);

/**
 * What the next prompted turn must carry: the whole block when the conversation never saw it or
 * lost it, the block with a replace line when its text changed, a revocation once it is gone.
 */
export const planInstructionsDelivery = (input: {
  readonly current: ResolvedInstructions | null;
  readonly delivery: InstructionsDeliveryFacts | undefined;
  readonly nativeThreadId: string | null;
  /** What a native fork's first turn holds from the history it copied, whatever its own row says. */
  readonly inherited?: string | undefined;
}): InstructionsDeliveryPlan => {
  const { current } = input;
  const delivered =
    input.inherited ??
    (deliveryInContext(input.delivery, input.nativeThreadId) ? input.delivery.hash : undefined);
  if (delivered === undefined) {
    return current === null
      ? { type: "none" }
      : { type: "send", block: renderInstructionsBlock(current.body, false), hash: current.hash };
  }
  if (current === null) {
    return delivered === REVOKED_HASH
      ? { type: "none" }
      : { type: "send", block: REVOKED_INSTRUCTIONS_BLOCK, hash: REVOKED_HASH };
  }
  if (delivered === current.hash) return { type: "none" };
  return {
    type: "send",
    block: renderInstructionsBlock(current.body, delivered !== REVOKED_HASH),
    hash: current.hash,
  };
};

const LEADING_BLOCK = /^\s*<user_instructions source="onicode">[\s\S]*?\n<\/user_instructions>\s*/u;

const USER_MESSAGE_LABEL = "User message:\n";

// An app-context note a prompt may open with: its fences carry a nonce and its text has no `<`.
const LEADING_APP_CONTEXT =
  /^\s*<(external_[\w.-]+) nonce="[^"<>]*"[^<>]*>[^<]*<\/\1 nonce="[^"<>]*">/u;

/** A provider's echo of a prompt without the notes and block Onicode put before the user's text. */
export const stripDeliveredInstructions = (text: string): string => {
  let rest = text;
  let note = LEADING_APP_CONTEXT.exec(rest);
  while (note !== null) {
    rest = rest.slice(note[0].length);
    note = LEADING_APP_CONTEXT.exec(rest);
  }
  if (!rest.trimStart().startsWith(OPEN)) return rest === text ? text : rest.trimStart();
  rest = rest.replace(LEADING_BLOCK, "");
  return rest.startsWith(USER_MESSAGE_LABEL) ? rest.slice(USER_MESSAGE_LABEL.length) : rest;
};
