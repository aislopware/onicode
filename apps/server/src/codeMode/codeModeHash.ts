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

/** Saved state and pinned packages a run reads, as `CodeModeBoundary.decide` resolved them. */
export interface RunCodeResolved {
  readonly hydrated?: ReadonlyArray<{
    readonly name: string;
    readonly kind: string;
    readonly sha: string;
  }>;
  readonly packages?: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly integrity: string;
  }>;
}

/**
 * What a grant binds: the `RunCodeInput` keys only (agy's `rawInput` also carries `toolSummary`,
 * which it strips before `tools/call`). A field absent or at its default is left out, so
 * `{ code }` hashes as in 3.0. Taint never joins it (canon 49).
 */
export const runCodeInputDigest = (input: RunCodeInput, resolved: RunCodeResolved = {}) => {
  const hydrated = resolved.hydrated ?? [];
  const packages = resolved.packages ?? [];
  return sha256Hex(
    canonicalJson({
      code: input.code,
      background: input.background === true ? true : undefined,
      from: input.from,
      fresh: input.fresh === true ? true : undefined,
      state:
        hydrated.length === 0
          ? undefined
          : sha256Hex(
              canonicalJson(
                hydrated.map((entry) => [entry.name, entry.kind, entry.sha]).toSorted(byFirst),
              ),
            ),
      lock:
        packages.length === 0
          ? undefined
          : sha256Hex(
              canonicalJson(
                packages
                  .map((entry) => [entry.name, entry.version, entry.integrity])
                  .toSorted(byFirst),
              ),
            ),
    }),
  );
};

const byFirst = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
  const left = a.join("\u0000");
  const right = b.join("\u0000");
  return left < right ? -1 : left > right ? 1 : 0;
};

export const runCodeSha256 = (input: RunCodeInput) => sha256Hex(input.code);
