import type { VersionMismatchDetails } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";

import { mSource, msg, type M } from "gt-i18n";

import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  type ConnectionHop,
  type SupervisorConnectionState,
} from "./model.ts";
import { presentConnectionState } from "./presentation.ts";

export type ConnectionHopResult = "ok" | "failed" | "unchecked";

export interface ConnectionDiagnosisHop {
  readonly hop: ConnectionHop;
  readonly label: string;
  readonly result: ConnectionHopResult;
}

export interface ConnectionDiagnosis {
  /** Names the part that failed, e.g. "Onicode on Mac mini did not answer". */
  readonly headline: string;
  readonly retryAttempt: number | null;
  readonly hops: ReadonlyArray<ConnectionDiagnosisHop>;
  readonly steps: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [label: string, value: string]>;
}

export interface ConnectionDiagnosisInput {
  readonly hostLabel: string;
  readonly state: SupervisorConnectionState;
  readonly clientVersion?: string | undefined;
  readonly serverVersion?: string | null | undefined;
  /** Structured version mismatch from the registry entry when the supervisor has already paused. */
  readonly versionMismatch?: VersionMismatchDetails | undefined;
  /** This desktop app's own server, which cannot be removed. */
  readonly primary?: boolean | undefined;
}

function resolveEffectiveFailure(input: ConnectionDiagnosisInput): ConnectionAttemptError | null {
  if (input.state.lastFailure !== null) return input.state.lastFailure;
  if (input.versionMismatch === undefined) return null;
  const mismatch = input.versionMismatch;
  return new ConnectionBlockedError({
    reason: "unsupported",
    detail: mismatch.guidance,
    hop: mismatch.outdatedSide === "server" ? "server" : "device",
    ...(mismatch.action === "update_server" ? { serverUpdateRequired: true } : {}),
    versionMismatch: mismatch,
  });
}

interface Located {
  readonly hop: ConnectionHop;
  readonly cause:
    | "offline"
    | "outdated"
    | "client_outdated"
    | "mismatch"
    | "session_expired"
    | "session_revoked"
    | "missing_credential"
    | null;
  /** The failure named no hop, so the hops before this one were never probed. */
  readonly guessed?: true;
}

function locate(
  input: ConnectionDiagnosisInput,
  failure: ConnectionAttemptError | null,
): Located | null {
  if (input.state.network === "offline" || input.state.phase === "offline") {
    return { hop: "device", cause: "offline" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.versionMismatch !== undefined) {
    return failure.versionMismatch.outdatedSide === "server"
      ? { hop: "server", cause: "outdated" }
      : { hop: "device", cause: "client_outdated" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.serverUpdateRequired) {
    return { hop: "server", cause: "outdated" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.environmentMismatch) {
    return { hop: "server", cause: "mismatch" };
  }
  if (failure?.hop !== undefined) {
    return { hop: failure.hop, cause: failure.failureCause ?? null };
  }
  if (failure !== null) {
    return { hop: "server", cause: failure.failureCause ?? null, guessed: true };
  }
  return null;
}

function headline(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  resolve: M,
): string {
  switch (located.cause) {
    case "offline":
      return resolve(msg("This device is offline"));
    case "outdated":
      return resolve(msg`${{ host }} runs an older Onicode`);
    case "client_outdated":
      return resolve(msg("This app needs an update to connect"));
    case "mismatch":
      return resolve(msg`Another Onicode answers at the address of ${{ host }}`);
    case "session_expired":
      return resolve(msg`This device's session on ${{ host }} expired`);
    case "session_revoked":
      return resolve(msg`This device's access to ${{ host }} was revoked`);
    case "missing_credential":
      return resolve(msg`Onicode on ${{ host }} did not receive this device's sign-in`);
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return resolve(msg("This device could not prepare the connection"));
    case "server":
      if (failure?.reason === "permission") {
        return resolve(msg`This device does not have permission to access ${{ host }}`);
      }
      return failure?.reason === "authentication"
        ? resolve(msg`Onicode on ${{ host }} did not accept this device`)
        : failure?.reason === "configuration"
          ? resolve(msg`Could not connect to Onicode on ${{ host }}`)
          : resolve(msg`Onicode on ${{ host }} did not answer`);
  }
}

function steps(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  primary: boolean,
  resolve: M,
): string[] {
  switch (located.cause) {
    case "offline":
      return [resolve(msg("Connect this device to the network. Onicode reconnects on its own."))];
    case "outdated":
      return [
        failure?._tag === "ConnectionBlockedError" &&
        failure.versionMismatch?.action === "update_server_manually"
          ? resolve(msg`Run \`onicode update\` on ${{ host }} so it matches this app's version.`)
          : resolve(msg`Update Onicode on ${{ host }}.`),
      ];
    case "client_outdated": {
      const mismatch =
        failure?._tag === "ConnectionBlockedError" ? failure.versionMismatch : undefined;
      return mismatch?.outdatedSide === "both"
        ? [
            resolve(
              msg`Update Onicode on this device to ${{ minVersion: mismatch.minClientVersion }} or newer, then update ${{ host }} to match.`,
            ),
          ]
        : [
            resolve(
              msg`Update Onicode on this device to ${{ targetVersion: mismatch?.minClientVersion ?? mismatch?.serverVersion ?? "the latest version" }}.`,
            ),
          ];
    }
    case "mismatch":
      return [
        resolve(
          msg(
            "If this device is on another network, another machine may have that address there. Onicode tries again when the network changes.",
          ),
        ),
        primary
          ? resolve(msg("Restart Onicode on this device."))
          : resolve(
              msg`If Onicode on ${{ host }} was reinstalled, remove ${{ host }} and pair it again.`,
            ),
      ];
    case "session_expired":
      return [
        resolve(
          msg`This device's session on ${{ host }} expired. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "session_revoked":
      return [
        resolve(
          msg`This device's access to ${{ host }} was revoked. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "missing_credential":
      return [
        resolve(
          msg`Check whether a reverse proxy in front of ${{ host }} is stripping the Authorization header, or pair this device again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return [
        resolve(msg("Restart Onicode on this device.")),
        resolve(msg`If it keeps failing, remove ${{ host }} from this device and add it again.`),
      ];
    case "server":
      if (failure?.reason === "permission") {
        return [
          resolve(
            msg`This device's sign-in to ${{ host }} does not grant the required access. Pair it again with a pairing link from ${{ host }} that grants the needed permissions.`,
          ),
        ];
      }
      return failure?.reason === "authentication"
        ? [
            resolve(
              msg`This device's sign-in to ${{ host }} expired or was revoked. Pair it again with a new pairing link from ${{ host }}.`,
            ),
          ]
        : [
            // A configuration failure comes from a host that answered, or never asked it.
            ...(failure?.reason === "configuration"
              ? []
              : [resolve(msg`Make sure Onicode is running on ${{ host }}.`)]),
            resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
          ];
  }
}

const HOP_ORDER: ReadonlyArray<ConnectionHop> = ["device", "server"];

function hopLabel(hop: ConnectionHop, host: string, resolve: M): string {
  switch (hop) {
    case "device":
      return resolve(msg("This device"));
    case "server":
      return resolve(msg`Onicode on ${{ host }}`);
  }
}

/**
 * Turns a connection state into what failed, in order, and what to try. Returns
 * null when nothing has failed. Web and mobile render this same model.
 */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: M = mSource,
): ConnectionDiagnosis | null {
  const failure = resolveEffectiveFailure(input);
  const located = locate(input, failure);
  if (located === null) return null;
  const host = input.hostLabel;
  const failedIndex = HOP_ORDER.indexOf(located.hop);
  const hops = HOP_ORDER.map((hop, index): ConnectionDiagnosisHop => ({
    hop,
    label: hopLabel(hop, host, resolve),
    result:
      index === failedIndex
        ? "failed"
        : index < failedIndex && located.guessed !== true
          ? "ok"
          : "unchecked",
  }));

  const facts: Array<readonly [string, string]> = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push([label, String(value)]);
  };
  add(
    resolve(msg({ context: "diagnostics field label" })`Cause`),
    located.cause ?? failure?.reason,
  );
  add(
    resolve(msg({ context: "diagnostics field label" })`Attempts`),
    input.state.attempt > 0 ? input.state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    input.state.retryAt === null
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(input.state.retryAt)),
  );
  const versionMismatch =
    failure?._tag === "ConnectionBlockedError" ? failure.versionMismatch : undefined;
  add(resolve(msg("App version")), input.clientVersion ?? versionMismatch?.clientVersion);
  add(resolve(msg("Host version")), input.serverVersion ?? versionMismatch?.serverVersion);
  add(resolve(msg("Minimum version")), versionMismatch?.minClientVersion);
  add(resolve(msg({ context: "diagnostics field label" })`Error`), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);

  return {
    headline: headline(host, located, failure, resolve),
    retryAttempt:
      presentConnectionState(input.state).phase === "reconnecting" ? input.state.attempt : null,
    hops,
    steps: steps(host, located, failure, input.primary === true, resolve),
    facts,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `Onicode connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
  ].join("\n");
}
