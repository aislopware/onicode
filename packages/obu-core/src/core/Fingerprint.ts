import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import {
  type Json,
  type JsonObject,
  decodeJsonText,
  isJsonObject,
  jsonEqual,
  toJsonText,
} from "../cdp/json.ts";
import * as ObuPaths from "./ObuPaths.ts";
import { redactProxy } from "./ObuProxy.ts";
import * as SecureFs from "./SecureFs.ts";
import * as WorkerConfig from "./WorkerConfig.ts";

/**
 * `.fingerprint.json`: the stealth noise seed, generated once and kept, plus the proxy, timezone
 * and locale of the last session so a change can be warned about. It can hold proxy credentials:
 * 0600, read without following a symlink, and never logged unredacted.
 */
export class Fingerprint extends Context.Service<Fingerprint, { readonly seed: number }>()(
  "@onicode/obu-core/core/Fingerprint",
) {}

/** `OBU_PROXY`, `OBU_TZ`, `OBU_LOCALE` as set: unset keeps the stored value, empty drops it. */
export interface FingerprintEnv {
  readonly proxy: string | undefined;
  readonly timezone: string | undefined;
  readonly locale: string | undefined;
}

const FIELDS = [
  ["proxy", "proxy"],
  ["timezone", "timezone"],
  ["locale", "locale"],
] as const;

/** A stored seed as a 32-bit odd number: zero would degenerate the page's xorshift32 noise. */
export const storedSeed = (stored: JsonObject): number | undefined => {
  const seed = stored.seed;
  if (typeof seed !== "number" || !Number.isSafeInteger(seed) || seed < 0) return undefined;
  return ((seed % 2 ** 32) | 1) >>> 0;
};

/** A new fingerprint record. */
export const freshFingerprint = (seed: number, env: FingerprintEnv): JsonObject => {
  const record: Record<string, string | number> = { seed };
  for (const [field, key] of FIELDS) {
    const value = env[field];
    if (value !== undefined && value !== "") record[key] = value;
  }
  return record;
};

/** The record to keep after a session starts with `env`. */
export const updatedFingerprint = (
  stored: JsonObject,
  seed: number,
  env: FingerprintEnv,
): JsonObject => {
  const record: Record<string, Json> = { seed };
  for (const [field, key] of FIELDS) {
    const value = env[field];
    if (value === undefined) {
      const kept = stored[key];
      if (kept !== undefined) record[key] = kept;
    } else if (value !== "") {
      record[key] = value;
    }
  }
  return record;
};

/** Warnings for a proxy, timezone or locale that changed since the stored session. */
export const driftWarnings = (stored: JsonObject, env: FingerprintEnv): ReadonlyArray<string> => {
  const warnings: Array<string> = [];
  const changed = (key: string, now: string | undefined) => {
    const before = stored[key];
    return typeof before === "string" && now !== undefined && now !== "" && now !== before
      ? before
      : undefined;
  };
  const proxy = changed("proxy", env.proxy);
  if (proxy !== undefined && env.proxy !== undefined) {
    warnings.push(
      `[stealth] WARNING: proxy changed since last session (${redactProxy(proxy)} → ${redactProxy(env.proxy)}). Sites may flag this as suspicious.`,
    );
  }
  const timezone = changed("timezone", env.timezone);
  if (timezone !== undefined) {
    warnings.push(
      `[stealth] WARNING: timezone changed since last session (${timezone} → ${env.timezone}). A browser switching timezone between visits is a bot signal.`,
    );
  }
  const locale = changed("locale", env.locale);
  if (locale !== undefined) {
    warnings.push(
      `[stealth] WARNING: locale changed since last session (${locale} → ${env.locale}).`,
    );
  }
  return warnings;
};

const randomSeed = Effect.sync(
  () => ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) | 1) >>> 0,
);

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = paths.fingerprintFile;
  const env: FingerprintEnv = {
    proxy: config.env.proxy,
    timezone: config.env.timezone,
    locale: config.env.locale,
  };
  const save = (record: JsonObject) =>
    fs
      .writeFile(file, toJsonText(record))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("[stealth] could not save .fingerprint.json", error.code),
        ),
      );

  const read = yield* Effect.result(fs.readFileNoFollow(file));
  if (Result.isSuccess(read)) {
    const parsed = yield* Effect.result(decodeJsonText(new TextDecoder().decode(read.success)));
    if (Result.isFailure(parsed)) {
      yield* Effect.logWarning("[stealth] WARNING: corrupt .fingerprint.json; regenerating seed");
    } else if (isJsonObject(parsed.success)) {
      const stored = parsed.success;
      const seed = storedSeed(stored);
      if (seed !== undefined) {
        for (const warning of driftWarnings(stored, env)) yield* Effect.logWarning(warning);
        const updated = updatedFingerprint(stored, seed, env);
        if (!jsonEqual(updated, stored)) yield* save(updated);
        return Fingerprint.of({ seed });
      }
    }
  }
  const seed = yield* randomSeed;
  yield* fs.createDirAll(paths.root).pipe(Effect.ignore);
  yield* save(freshFingerprint(seed, env));
  yield* Effect.logInfo(`[stealth] generated new fingerprint seed: ${seed}`);
  return Fingerprint.of({ seed });
});

export const layer = Layer.effect(Fingerprint, make);
