// @effect-diagnostics nodeBuiltinImport:off - grant digests are synchronous hashes over small strings.
import * as NodeCrypto from "node:crypto";

import type { RunCodeInput } from "@onicode/contracts";

/** JSON with object keys sorted at every depth and `undefined` members left out. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

export const sha256Hex = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * What a grant binds: the `RunCodeInput` keys only (agy's `rawInput` also carries `toolSummary`,
 * which it strips before `tools/call`). 3.5 adds `background`, 3b `from`, `fresh`, `state`, `lock`.
 */
export const runCodeInputDigest = (input: RunCodeInput) =>
  sha256Hex(canonicalJson({ code: input.code }));

export const runCodeSha256 = (input: RunCodeInput) => sha256Hex(input.code);
