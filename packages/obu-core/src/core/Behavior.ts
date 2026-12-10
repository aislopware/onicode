import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ObuPaths from "./ObuPaths.ts";
import * as SecureFs from "./SecureFs.ts";

/**
 * The persistent behavioral "personality": generated once with small variations around the
 * defaults and reused forever, so behavior stays the same person across sessions.
 */
export interface BehavioralProfile {
  readonly clickPrecision: number;
  readonly curveFactor: number;
  readonly typingMeanMs: number;
  readonly typingSigma: number;
  readonly actionGapMeanMs: number;
  readonly actionGapSigma: number;
  readonly overshootMin: number;
  readonly overshootMax: number;
  readonly humIntervalMs: number;
  readonly version: number;
}

/** Bumped when the generated speed baseline changes; older files are rescaled on load. */
export const BEHAVIOR_VERSION = 2;

const Unsigned = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** `knowledge/behavior.json`, as obu writes it. Missing fields take their defaults. */
const BehaviorFile = Schema.Struct({
  click_precision: Schema.optionalKey(Schema.Finite),
  curve_factor: Schema.optionalKey(Schema.Finite),
  typing_mean_ms: Schema.optionalKey(Schema.Finite),
  typing_sigma: Schema.optionalKey(Schema.Finite),
  action_gap_mean_ms: Schema.optionalKey(Schema.Finite),
  action_gap_sigma: Schema.optionalKey(Schema.Finite),
  overshoot_min: Schema.optionalKey(Schema.Int),
  overshoot_max: Schema.optionalKey(Schema.Int),
  hum_interval_ms: Schema.optionalKey(Schema.Finite),
  version: Schema.optionalKey(Unsigned),
});
type BehaviorFile = typeof BehaviorFile.Type;

const decodeBehaviorFile = Schema.decodeEffect(Schema.fromJsonString(BehaviorFile));
const encodeBehaviorFile = Schema.encodeEffect(Schema.fromJsonString(BehaviorFile, { space: 2 }));

const fromFile = (file: BehaviorFile): BehavioralProfile => ({
  clickPrecision: file.click_precision ?? 2.5,
  curveFactor: file.curve_factor ?? 0.15,
  typingMeanMs: file.typing_mean_ms ?? 50,
  typingSigma: file.typing_sigma ?? 0.3,
  actionGapMeanMs: file.action_gap_mean_ms ?? 400,
  actionGapSigma: file.action_gap_sigma ?? 0.35,
  overshootMin: file.overshoot_min ?? 5,
  overshootMax: file.overshoot_max ?? 15,
  humIntervalMs: file.hum_interval_ms ?? 2000,
  version: file.version ?? 0,
});

const toFile = (profile: BehavioralProfile): BehaviorFile => ({
  click_precision: profile.clickPrecision,
  curve_factor: profile.curveFactor,
  typing_mean_ms: profile.typingMeanMs,
  typing_sigma: profile.typingSigma,
  action_gap_mean_ms: profile.actionGapMeanMs,
  action_gap_sigma: profile.actionGapSigma,
  overshoot_min: profile.overshootMin,
  overshoot_max: profile.overshootMax,
  hum_interval_ms: profile.humIntervalMs,
  version: profile.version,
});

const u64 = (value: bigint): bigint => BigInt.asUintN(64, value);

const varyF64 = (seed: bigint, base: number, range: number): number => {
  const t = Number(seed % 10000n) / 10000;
  return base + (t - 0.5) * 2 * range;
};

const varyI64 = (seed: bigint, base: number, range: number): number => {
  const t = Number(seed % 10000n);
  return base + Math.trunc(((t - 5000) * 2 * range) / 10000);
};

/** A new profile around the defaults, varied by `nanos`. */
export const generateProfile = (nanos: bigint): BehavioralProfile => {
  const t = u64(nanos);
  return {
    clickPrecision: varyF64(t, 2.5, 0.5),
    curveFactor: varyF64(u64(t * 3n), 0.15, 0.03),
    typingMeanMs: varyF64(u64(t * 5n), 50, 8),
    typingSigma: varyF64(u64(t * 7n), 0.3, 0.05),
    actionGapMeanMs: varyF64(u64(t * 11n), 400, 60),
    actionGapSigma: varyF64(u64(t * 13n), 0.35, 0.05),
    overshootMin: 5,
    overshootMax: varyI64(u64(t * 17n), 15, 3),
    humIntervalMs: varyF64(u64(t * 19n), 2000, 300),
    version: BEHAVIOR_VERSION,
  };
};

/** Rescales a pre-v2 typing speed (75–105 ms a character) onto the fast-human band (42–58). */
export const migrateProfile = (profile: BehavioralProfile): BehavioralProfile =>
  profile.version < 2
    ? { ...profile, typingMeanMs: 50 + (profile.typingMeanMs - 90) * (8 / 15), version: 2 }
    : profile;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Every field within a human range: a hand-edited or damaged file cannot make input inhuman. */
export const clampProfile = (profile: BehavioralProfile): BehavioralProfile => ({
  clickPrecision: clamp(profile.clickPrecision, 1, 5),
  curveFactor: clamp(profile.curveFactor, 0.05, 0.3),
  typingMeanMs: clamp(profile.typingMeanMs, 38, 80),
  typingSigma: clamp(profile.typingSigma, 0.1, 0.6),
  actionGapMeanMs: clamp(profile.actionGapMeanMs, 200, 800),
  actionGapSigma: clamp(profile.actionGapSigma, 0.1, 0.6),
  overshootMin: clamp(profile.overshootMin, 2, 10),
  overshootMax: clamp(profile.overshootMax, 8, 25),
  humIntervalMs: clamp(profile.humIntervalMs, 1000, 4000),
  version: profile.version,
});

export class Behavior extends Context.Service<Behavior, { readonly profile: BehavioralProfile }>()(
  "@onicode/obu-core/core/Behavior",
) {}

const make = Effect.gen(function* () {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = paths.behaviorFile;
  const write = (profile: BehavioralProfile) =>
    encodeBehaviorFile(toFile(profile)).pipe(
      Effect.flatMap((text) => fs.writeFile(file, text)),
      Effect.catch((error) => Effect.logWarning("[knowledge] could not save behavior.json", error)),
    );

  const stored = yield* Effect.result(fs.readFileNoFollow(file));
  if (Result.isSuccess(stored)) {
    const decoded = yield* Effect.result(
      decodeBehaviorFile(new TextDecoder().decode(stored.success)),
    );
    if (Result.isSuccess(decoded)) {
      const loaded = fromFile(decoded.success);
      const profile = clampProfile(migrateProfile(loaded));
      // Persist the one-time rescale so it does not run again.
      if (profile.version !== loaded.version) yield* write(profile);
      return Behavior.of({ profile });
    }
    yield* Effect.logWarning("[knowledge] corrupted behavior.json, regenerating");
    yield* fs.remove(file).pipe(Effect.ignore);
  }
  const profile = generateProfile(yield* Clock.currentTimeNanos);
  yield* fs.createDirAll(paths.knowledge).pipe(Effect.ignore);
  yield* write(profile);
  yield* Effect.logInfo("[knowledge] generated behavioral profile");
  return Behavior.of({ profile });
});

export const layer = Layer.effect(Behavior, make);
