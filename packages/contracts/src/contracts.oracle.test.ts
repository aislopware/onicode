// Schema-driven bidirectional round-trip and forward-compatibility oracles for `@onicode/contracts`.
// Uses `effect/Arbitrary.schema` across core wire schemas and directly checks `baseSchemas.ts` codecs.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import * as Schema from "effect/Schema";
import fc from "fast-check";

import {
  AuthAccessSnapshot,
  AuthClientPresentationMetadata,
  AuthMcpTokenResult,
  AuthPairingLink,
  AuthSessionState,
  AuthTokenExchangeRequest,
  ServerAuthDescriptor,
} from "./auth.ts";
import {
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  ForwardCompatibleUnion,
  ForwardCompatibleUnionArray,
  GitRefName,
  OmittedWhenNull,
  UnknownUnionMember,
  hasUnknownUnionTag,
  isUnknownUnionMember,
  trimAsciiWhitespace,
} from "./baseSchemas.ts";
import {
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadsInput,
} from "./orchestrationV2.ts";
import { PullRequestListFilters } from "./pullRequest.ts";
import {
  ServerEventLoopStall,
  ServerFeatureFlags,
  ServerLifecycleReadyPayload,
  ServerLifecycleWelcomePayload,
  ServerObservability,
} from "./server.ts";
import {
  BackgroundActivitySettings,
  ClientSettingsSchema,
  ObservabilitySettings,
  SourceControlWritingStyleSettings,
  StorageCleanupSettings,
  WorktreeCleanup,
} from "./settings.ts";
import {
  CloudSpeechKeys,
  EnvironmentSpeechModel,
  EnvironmentSpeechStatus,
  SpeechAcceleration,
  SpeechModelUnloadTimeout,
} from "./speech.ts";
import { sampleSchemaValues } from "./testkit/arbitrarySampler.ts";

function makeCompatCodecs() {
  const SampleLiteral = Schema.Literals(["alpha", "beta"]);
  const SampleTaggedA = Schema.Struct({ type: Schema.Literal("a"), count: Schema.Int });
  const SampleTaggedB = Schema.Struct({ type: Schema.Literal("b"), label: Schema.String });
  const SampleTaggedMembers = [SampleTaggedA, SampleTaggedB] as const;
  const CompatContainer = Schema.Struct({
    opt: ForwardCompatibleOptional(SampleLiteral),
    nullable: ForwardCompatibleNullable(SampleLiteral),
    omitted: OmittedWhenNull(SampleLiteral),
    items: ForwardCompatibleArray(SampleLiteral),
    union: ForwardCompatibleUnion(SampleTaggedMembers, "type"),
    unionList: ForwardCompatibleUnionArray(SampleTaggedMembers, "type"),
  });
  return {
    decodeCompat: Schema.decodeUnknownSync(CompatContainer),
    encodeCompat: Schema.encodeSync(CompatContainer),
    decodeGitRef: Schema.decodeUnknownSync(GitRefName),
    encodeGitRef: Schema.encodeSync(GitRefName),
    checkUnknownTag: hasUnknownUnionTag(SampleTaggedMembers, "type"),
  };
}

interface BaseCompatHistory {
  readonly optRaw: "alpha" | "beta" | "future-enum" | null | undefined;
  readonly nullableRaw: "alpha" | "beta" | "future-enum" | null;
  readonly omittedRaw: "alpha" | "beta" | "future-enum" | null | undefined;
  readonly arrayRaws: ReadonlyArray<"alpha" | "beta" | "future-item" | number>;
  readonly unionMode: "known-a" | "known-b" | "unknown-future" | "malformed-known-a";
  readonly gitRefPrefix: "" | "  \t\r\n" | "\u00a0" | "\u3000";
  readonly gitRefBody: "main" | "feat/v2" | "release\u00a01";
  readonly gitRefSuffix: "" | " \n" | "\u00a0" | "\u3000";
}

const baseCompatArb: fc.Arbitrary<BaseCompatHistory> = fc.record({
  optRaw: fc.constantFrom(
    "alpha" as const,
    "beta" as const,
    "future-enum" as const,
    null,
    undefined,
  ),
  nullableRaw: fc.constantFrom("alpha" as const, "beta" as const, "future-enum" as const, null),
  omittedRaw: fc.constantFrom(
    "alpha" as const,
    "beta" as const,
    "future-enum" as const,
    null,
    undefined,
  ),
  arrayRaws: fc.array(
    fc.constantFrom("alpha" as const, "beta" as const, "future-item" as const, 99),
    { minLength: 0, maxLength: 6 },
  ),
  unionMode: fc.constantFrom(
    "known-a" as const,
    "known-b" as const,
    "unknown-future" as const,
    "malformed-known-a" as const,
  ),
  gitRefPrefix: fc.constantFrom(
    "" as const,
    "  \t\r\n" as const,
    "\u00a0" as const,
    "\u3000" as const,
  ),
  gitRefBody: fc.constantFrom("main" as const, "feat/v2" as const, "release\u00a01" as const),
  gitRefSuffix: fc.constantFrom("" as const, " \n" as const, "\u00a0" as const, "\u3000" as const),
});

function isKnownLiteral(v: unknown): v is "alpha" | "beta" {
  return v === "alpha" || v === "beta";
}

oracleProperty({
  id: "contracts.base-forward-compat-codecs",
  owns: [
    "src/baseSchemas.ts#trimAsciiWhitespace",
    "src/baseSchemas.ts#ForwardCompatibleOptional",
    "src/baseSchemas.ts#ForwardCompatibleNullable",
    "src/baseSchemas.ts#OmittedWhenNull",
    "src/baseSchemas.ts#ForwardCompatibleArray",
    "src/baseSchemas.ts#ForwardCompatibleUnion",
    "src/baseSchemas.ts#hasUnknownUnionTag",
    "src/baseSchemas.ts#isUnknownUnionMember",
    "src/baseSchemas.ts#ForwardCompatibleUnionArray",
  ],
  law: {
    statement:
      "Forward-compatibility codecs drop or null unreadable optional/nullable/omitted fields without emitting own undefined keys on encode, filter unknown array/union-array elements, wrap unknown union tags in UnknownUnionMember while still rejecting malformed known tags and forbidding encoding of UnknownUnionMember, and trimAsciiWhitespace/GitRefName trim ASCII whitespace while preserving Unicode whitespace.",
    authority: "packages/contracts/src/baseSchemas.ts contract",
    limits: "Tested against representative tagged struct union and literal schemas.",
  },
  histories: {
    arbitrary: baseCompatArb,
    runs: 80,
    fixedSeeds: [42, 2026],
    bases: 2,
    states: [
      "unknown-optional-dropped",
      "omitted-null-absent-on-encode",
      "unknown-array-filtered",
      "unknown-union-captured",
      "malformed-known-rejected",
      "unicode-ws-preserved",
    ],
    constructed: [
      {
        name: "unknown-future-fields-and-unicode-git-ref",
        enters: [
          "unknown-optional-dropped",
          "omitted-null-absent-on-encode",
          "unknown-array-filtered",
          "unknown-union-captured",
          "unicode-ws-preserved",
        ],
        build: (): BaseCompatHistory => ({
          optRaw: "future-enum",
          nullableRaw: "future-enum",
          omittedRaw: "future-enum",
          arrayRaws: ["alpha", "future-item", 99, "beta"],
          unionMode: "unknown-future",
          gitRefPrefix: "\u00a0",
          gitRefBody: "release\u00a01",
          gitRefSuffix: "\u3000",
        }),
      },
      {
        name: "malformed-known-union-rejected-and-ascii-trimmed",
        enters: ["malformed-known-rejected"],
        build: (): BaseCompatHistory => ({
          optRaw: "alpha",
          nullableRaw: "beta",
          omittedRaw: "alpha",
          arrayRaws: ["alpha"],
          unionMode: "malformed-known-a",
          gitRefPrefix: "  \t\r\n",
          gitRefBody: "feat/v2",
          gitRefSuffix: " \n",
        }),
      },
    ],
  },
  model: (history) => {
    const expectedOpt = isKnownLiteral(history.optRaw) ? history.optRaw : undefined;
    const expectedNullable = isKnownLiteral(history.nullableRaw) ? history.nullableRaw : null;
    const expectedOmitted = isKnownLiteral(history.omittedRaw) ? history.omittedRaw : null;
    const expectedItems = history.arrayRaws.filter(isKnownLiteral);
    const rawGitRef = `${history.gitRefPrefix}${history.gitRefBody}${history.gitRefSuffix}`;
    const expectedTrimmed = rawGitRef.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "");

    const reached = new Set<string>();
    if (history.optRaw === "future-enum") reached.add("unknown-optional-dropped");
    if (expectedOmitted === null) reached.add("omitted-null-absent-on-encode");
    if (expectedItems.length < history.arrayRaws.length) reached.add("unknown-array-filtered");
    if (history.unionMode === "unknown-future") reached.add("unknown-union-captured");
    if (history.unionMode === "malformed-known-a") reached.add("malformed-known-rejected");
    if (history.gitRefPrefix === "\u00a0" || history.gitRefSuffix === "\u3000") {
      reached.add("unicode-ws-preserved");
    }

    return {
      expectedOpt,
      expectedNullable,
      expectedOmitted,
      expectedItems,
      expectDecodeFailure: history.unionMode === "malformed-known-a",
      expectedUnionUnknown: history.unionMode === "unknown-future",
      expectedTrimmed,
      reached,
    };
  },
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const { decodeCompat, encodeCompat, decodeGitRef, encodeGitRef, checkUnknownTag } =
        makeCompatCodecs();
      const rawGitRef = `${history.gitRefPrefix}${history.gitRefBody}${history.gitRefSuffix}`;
      const trimmedAscii = trimAsciiWhitespace(rawGitRef);
      const gitRefRoundTrip = encodeGitRef(decodeGitRef(rawGitRef));

      const unionInput =
        history.unionMode === "known-a"
          ? { type: "a", count: 7 }
          : history.unionMode === "known-b"
            ? { type: "b", label: "ok" }
            : history.unionMode === "unknown-future"
              ? { type: "future_v99", extra: true }
              : { type: "a", count: "not-a-number" };

      const payload: Record<string, unknown> = {
        ...(history.optRaw !== undefined ? { opt: history.optRaw } : {}),
        nullable: history.nullableRaw,
        ...(history.omittedRaw !== undefined ? { omitted: history.omittedRaw } : {}),
        items: history.arrayRaws,
        union: unionInput,
        unionList: [{ type: "a", count: 1 }, { type: "future_v99" }, { type: "b", label: "x" }],
      };

      const unknownTagDetected = checkUnknownTag(unionInput);
      let decodeFailed = false;
      let decoded: ReturnType<typeof decodeCompat> | undefined;
      try {
        decoded = decodeCompat(payload);
      } catch {
        decodeFailed = true;
      }

      if (decodeFailed || decoded === undefined) {
        observe("compat", {
          trimmedAscii,
          gitRefRoundTrip,
          decodeFailed: true,
          unknownTagDetected,
        });
        return;
      }

      const unionIsUnknown = isUnknownUnionMember(decoded.union);
      let encodeUnknownForbidden = false;
      let encodedHasOptKey = false;
      let encodedHasOmittedKey = false;
      if (unionIsUnknown) {
        try {
          encodeCompat(decoded);
        } catch {
          encodeUnknownForbidden = true;
        }
        const safeEncode = encodeCompat({ ...decoded, union: { type: "a", count: 1 } });
        encodedHasOptKey = Object.hasOwn(safeEncode, "opt");
        encodedHasOmittedKey = Object.hasOwn(safeEncode, "omitted");
      } else {
        const encoded = encodeCompat(decoded);
        encodedHasOptKey = Object.hasOwn(encoded, "opt");
        encodedHasOmittedKey = Object.hasOwn(encoded, "omitted");
      }

      observe("compat", {
        trimmedAscii,
        gitRefRoundTrip,
        decodeFailed: false,
        unknownTagDetected,
        opt: decoded.opt,
        nullable: decoded.nullable,
        omitted: decoded.omitted,
        items: decoded.items,
        unionIsUnknown,
        unionUnknownTagValue: unionIsUnknown
          ? (decoded.union as UnknownUnionMember<"type">).value
          : null,
        unionListLength: decoded.unionList.length,
        encodeUnknownForbidden,
        encodedHasOptKey,
        encodedHasOmittedKey,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `baseSchemas threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "compat")?.value as
      | {
          readonly trimmedAscii: string;
          readonly gitRefRoundTrip: string;
          readonly decodeFailed: boolean;
          readonly unknownTagDetected: boolean;
          readonly opt?: string | undefined;
          readonly nullable?: string | null;
          readonly omitted?: string | null;
          readonly items?: ReadonlyArray<string>;
          readonly unionIsUnknown?: boolean;
          readonly unionUnknownTagValue?: string | null;
          readonly unionListLength?: number;
          readonly encodeUnknownForbidden?: boolean;
          readonly encodedHasOptKey?: boolean;
          readonly encodedHasOmittedKey?: boolean;
        }
      | undefined;

    const baseChecks =
      differs("compat", "trim-ascii-whitespace", actual?.trimmedAscii, expected.expectedTrimmed) ??
      differs("compat", "git-ref-round-trip", actual?.gitRefRoundTrip, expected.expectedTrimmed) ??
      differs(
        "compat",
        "malformed-known-union",
        actual?.decodeFailed,
        expected.expectDecodeFailure,
      ) ??
      differs(
        "compat",
        "has-unknown-union-tag",
        actual?.unknownTagDetected,
        expected.expectedUnionUnknown,
      );

    if (baseChecks !== undefined || expected.expectDecodeFailure) {
      return baseChecks ?? pass;
    }

    return (
      differs("compat", "forward-compat-optional", actual?.opt, expected.expectedOpt) ??
      differs("compat", "forward-compat-nullable", actual?.nullable, expected.expectedNullable) ??
      differs("compat", "omitted-when-null", actual?.omitted, expected.expectedOmitted) ??
      differs("compat", "forward-compat-array", actual?.items, expected.expectedItems) ??
      differs(
        "compat",
        "forward-compat-union",
        actual?.unionIsUnknown,
        expected.expectedUnionUnknown,
      ) ??
      (expected.expectedUnionUnknown
        ? (differs("compat", "unknown-union-value", actual?.unionUnknownTagValue, "future_v99") ??
          differs("compat", "unknown-union-encode-forbidden", actual?.encodeUnknownForbidden, true))
        : undefined) ??
      differs("compat", "forward-compat-union-array", actual?.unionListLength, 2) ??
      differs(
        "compat",
        "optional-key-omission",
        actual?.encodedHasOptKey,
        expected.expectedOpt !== undefined,
      ) ??
      differs(
        "compat",
        "omitted-null-key-omission",
        actual?.encodedHasOmittedKey,
        expected.expectedOmitted !== null,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-leaked-null-omitted-key",
      law: "omitted-null-key-omission",
      history: { constructed: "unknown-future-fields-and-unicode-git-ref" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "compat"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), encodedHasOmittedKey: true },
              }
            : obs,
        ),
    },
    {
      name: "rejects-swallowed-malformed-known-union",
      law: "malformed-known-union",
      history: { constructed: "malformed-known-union-rejected-and-ascii-trimmed" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "compat"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), decodeFailed: false } }
            : obs,
        ),
    },
  ],
});

interface ContractSchemaEntry {
  readonly name: string;
  readonly schema: Schema.Top;
  readonly isObject: boolean;
}

const CORE_WIRE_SCHEMAS: ReadonlyArray<ContractSchemaEntry> = [
  {
    name: "OrchestrationV2SearchThreadInput",
    schema: OrchestrationV2SearchThreadInput,
    isObject: true,
  },
  {
    name: "OrchestrationV2SearchThreadsInput",
    schema: OrchestrationV2SearchThreadsInput,
    isObject: true,
  },
  { name: "PullRequestListFilters", schema: PullRequestListFilters, isObject: true },
  { name: "ServerAuthDescriptor", schema: ServerAuthDescriptor, isObject: true },
  {
    name: "AuthClientPresentationMetadata",
    schema: AuthClientPresentationMetadata,
    isObject: true,
  },
  { name: "AuthTokenExchangeRequest", schema: AuthTokenExchangeRequest, isObject: true },
  { name: "AuthPairingLink", schema: AuthPairingLink, isObject: true },
  { name: "AuthSessionState", schema: AuthSessionState, isObject: true },
  { name: "AuthAccessSnapshot", schema: AuthAccessSnapshot, isObject: true },
  { name: "AuthMcpTokenResult", schema: AuthMcpTokenResult, isObject: true },
  { name: "ServerObservability", schema: ServerObservability, isObject: true },
  { name: "ServerEventLoopStall", schema: ServerEventLoopStall, isObject: true },
  { name: "ServerFeatureFlags", schema: ServerFeatureFlags, isObject: true },
  { name: "ServerLifecycleReadyPayload", schema: ServerLifecycleReadyPayload, isObject: true },
  { name: "ServerLifecycleWelcomePayload", schema: ServerLifecycleWelcomePayload, isObject: true },
  { name: "CloudSpeechKeys", schema: CloudSpeechKeys, isObject: true },
  { name: "EnvironmentSpeechModel", schema: EnvironmentSpeechModel, isObject: true },
  { name: "EnvironmentSpeechStatus", schema: EnvironmentSpeechStatus, isObject: true },
  { name: "SpeechAcceleration", schema: SpeechAcceleration, isObject: false },
  { name: "SpeechModelUnloadTimeout", schema: SpeechModelUnloadTimeout, isObject: false },
  { name: "ClientSettingsSchema", schema: ClientSettingsSchema, isObject: true },
  { name: "ObservabilitySettings", schema: ObservabilitySettings, isObject: true },
  { name: "StorageCleanupSettings", schema: StorageCleanupSettings, isObject: true },
  { name: "BackgroundActivitySettings", schema: BackgroundActivitySettings, isObject: true },
  {
    name: "SourceControlWritingStyleSettings",
    schema: SourceControlWritingStyleSettings,
    isObject: true,
  },
  { name: "WorktreeCleanup", schema: WorktreeCleanup, isObject: false },
];

interface SchemaRoundTripHistory {
  readonly schemaIndex: number;
  readonly sampleSeed: number;
}

const schemaRoundTripArb: fc.Arbitrary<SchemaRoundTripHistory> = fc.record({
  schemaIndex: fc.integer({ min: 0, max: CORE_WIRE_SCHEMAS.length - 1 }),
  sampleSeed: fc.integer({ min: 1, max: 10_000 }),
});

function hasOnlyFiniteNumbers(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(hasOnlyFiniteNumbers);
  if (typeof value === "object" && value !== null) {
    return Object.values(value as Record<string, unknown>).every(hasOnlyFiniteNumbers);
  }
  return true;
}

function stableWireJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) {
      return Number.isNaN(item) ? "__NaN__" : item > 0 ? "__Infinity__" : "__-Infinity__";
    }
    return item;
  });
}

oracleProperty({
  id: "contracts.schema-arbitrary-roundtrip-and-forward-compat",
  law: {
    statement:
      "For every core Onicode wire contract schema (OrchestrationV2, PullRequest, Auth, ServerConfig, Speech, ClientSettings, ServerSettings), values generated by effect/Arbitrary.schema survive encode -> decode round-trips identically (including JSON wire serialization whenever encoded numbers are finite), and injecting unknown extra fields into encoded structs still decodes to the identical value.",
    authority: "packages/contracts/src wire schema compatibility guarantee",
    limits:
      "Samples 3 values per (schema, seed) with size=2 using effect/Arbitrary.schema. Non-finite Duration.infinity values in Schema.DurationFromMillis use direct encoded round-trip since JSON.stringify maps Infinity to null.",
  },
  histories: {
    arbitrary: schemaRoundTripArb,
    runs: 44,
    fixedSeeds: [42],
    bases: 2,
    states: ["struct-forward-compat-checked", "non-object-round-trip-checked"],
    constructed: [
      {
        name: "client-and-server-settings-round-trip",
        enters: ["struct-forward-compat-checked"],
        build: (): SchemaRoundTripHistory => ({
          schemaIndex: CORE_WIRE_SCHEMAS.findIndex(
            (entry) => entry.name === "ClientSettingsSchema",
          ),
          sampleSeed: 42,
        }),
      },
      {
        name: "speech-acceleration-union-round-trip",
        enters: ["non-object-round-trip-checked"],
        build: (): SchemaRoundTripHistory => ({
          schemaIndex: CORE_WIRE_SCHEMAS.findIndex((entry) => entry.name === "SpeechAcceleration"),
          sampleSeed: 77,
        }),
      },
      {
        name: "search-threads-trimmed-query-round-trip",
        enters: ["struct-forward-compat-checked"],
        build: (): SchemaRoundTripHistory => ({
          schemaIndex: CORE_WIRE_SCHEMAS.findIndex(
            (entry) => entry.name === "OrchestrationV2SearchThreadsInput",
          ),
          sampleSeed: 6327,
        }),
      },
    ],
  },
  model: (history) => {
    const entry = CORE_WIRE_SCHEMAS[history.schemaIndex]!;
    return {
      schemaName: entry.name,
      reached: new Set([
        entry.isObject ? "struct-forward-compat-checked" : "non-object-round-trip-checked",
      ]),
    };
  },
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    const entry = CORE_WIRE_SCHEMAS[history.schemaIndex]!;
    try {
      const values = sampleSchemaValues(entry.schema, {
        seed: history.sampleSeed,
        count: 3,
        size: 2,
      });
      const wireCodec = Schema.toCodecJson(entry.schema as never);
      const encode = Schema.encodeUnknownSync(wireCodec as never) as unknown as (
        value: unknown,
      ) => unknown;
      const decode = Schema.decodeUnknownSync(wireCodec as never) as unknown as (
        value: unknown,
      ) => unknown;

      let allRoundTripsMatch = true;
      let allForwardCompatMatch = true;
      for (const value of values) {
        const encoded = encode(value);
        const wireInput = hasOnlyFiniteNumbers(encoded)
          ? (JSON.parse(JSON.stringify(encoded)) as unknown)
          : encoded;
        const decoded = decode(wireInput);
        const reencoded = encode(decoded);
        if (stableWireJson(reencoded) !== stableWireJson(wireInput)) {
          allRoundTripsMatch = false;
        }
        if (
          entry.isObject &&
          typeof wireInput === "object" &&
          wireInput !== null &&
          !Array.isArray(wireInput)
        ) {
          const withUnknownField = {
            ...(wireInput as Record<string, unknown>),
            __onicodeFutureFieldV99: { nested: [1, "unknown", true] },
          };
          const decodedFuture = decode(withUnknownField);
          const reencodedFuture = encode(decodedFuture);
          if (stableWireJson(reencodedFuture) !== stableWireJson(wireInput)) {
            allForwardCompatMatch = false;
          }
        }
      }

      observe("schemaCheck", {
        schemaName: entry.name,
        sampleCount: values.length,
        allRoundTripsMatch,
        allForwardCompatMatch,
      });
    } catch (error) {
      const detail =
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : typeof error === "object" && error !== null
            ? JSON.stringify(error)
            : String(error);
      observe("error", `${entry.name}: ${detail}`);
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `contract schema failed: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "schemaCheck")?.value as
      | {
          readonly schemaName: string;
          readonly sampleCount: number;
          readonly allRoundTripsMatch: boolean;
          readonly allForwardCompatMatch: boolean;
        }
      | undefined;

    return (
      differs("schemaCheck", "schema-name", actual?.schemaName, expected.schemaName) ??
      differs("schemaCheck", "sampled-values", actual?.sampleCount, 3) ??
      differs("schemaCheck", "json-round-trip", actual?.allRoundTripsMatch, true) ??
      differs("schemaCheck", "forward-compat-extra-fields", actual?.allForwardCompatMatch, true) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-forward-compat",
      law: "forward-compat-extra-fields",
      history: { constructed: "client-and-server-settings-round-trip" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "schemaCheck"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), allForwardCompatMatch: false },
              }
            : obs,
        ),
    },
  ],
});
