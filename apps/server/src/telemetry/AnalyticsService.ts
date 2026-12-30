// Onicode sends no product analytics. This keeps upstream's service so its callers stay unchanged.
import {
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
  TelemetryLockedError,
} from "@onicode/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { TelemetryOwner } from "./Identify.ts";

export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;
    /** Whether the event was queued to send. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError>;
    readonly flush: Effect.Effect<void>;
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
  }
>()("onicode/telemetry/AnalyticsService") {}

const TELEMETRY_OFF: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
  lockedBy: "environment",
  lockDetail: "Onicode",
};

export const layer = Layer.succeed(AnalyticsService, {
  status: Effect.succeed(TELEMETRY_OFF),
  statusChanges: Stream.succeed(TELEMETRY_OFF),
  record: Function.constant(Effect.succeed(false)),
  recordError: Function.constant(Effect.succeed(false)),
  setTier: Function.constant(
    Effect.fail(
      new TelemetryLockedError({
        lockedBy: "environment",
        lockDetail: "Onicode",
        effectiveTier: "off",
      }),
    ),
  ),
  flush: Effect.void,
  recordOwners: Function.constant(Effect.void),
  watchOwners: Function.constant(Effect.void),
});
