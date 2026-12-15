import {
  FarmDeviceHostConfig,
  type EnvironmentId,
  type FarmDeviceHostConfig as FarmDeviceHostConfigType,
  type SettingsSecretValue,
} from "@onicode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const parseFarmDeviceHostDraft = Schema.decodeUnknownOption(FarmDeviceHostConfig);

export const newFarmDeviceHost = (id: string): FarmDeviceHostConfigType => ({
  kind: "farm",
  id,
  label: "Device Farm",
  hubUrl: "",
  token: "",
  sticky: true,
  stopOnRelease: false,
  iosMode: "slim",
  maxLeases: 4,
  maxLeaseMinutes: 60,
});

/** Adds, replaces, or removes one Device Farm host. */
export function updateFarmDeviceHosts(
  hosts: ReadonlyArray<FarmDeviceHostConfigType>,
  host: FarmDeviceHostConfigType,
  remove: boolean,
): ReadonlyArray<FarmDeviceHostConfigType> {
  if (remove) return hosts.filter((candidate) => candidate.id !== host.id);
  return hosts.some((candidate) => candidate.id === host.id)
    ? hosts.map((candidate) => (candidate.id === host.id ? host : candidate))
    : [...hosts, host];
}

/** Why the shared fields keep a draft from saving, or null; tokens are checked per environment. */
export function farmDeviceHostProblem(
  host: FarmDeviceHostConfigType,
  resolve: MessageResolver = mSource,
): string | null {
  const normalized = { ...host, hubUrl: host.hubUrl.trim().replace(/\/+$/, ""), token: "" };
  if (Option.isSome(parseFarmDeviceHostDraft(normalized))) return null;
  if (!host.label.trim()) return resolve(msg("Give the host a name."));
  return Option.isNone(
    parseFarmDeviceHostDraft({ ...normalized, maxLeases: 1, maxLeaseMinutes: 60 }),
  )
    ? resolve(msg("Enter the hub's origin, such as https://devicefarm.ts.example.dev."))
    : resolve(msg("Keep the limits within the ranges shown."));
}

export function farmLeaseLimits(
  host: FarmDeviceHostConfigType,
  resolve: MessageResolver = mSource,
) {
  return resolve(
    msg`${plural(
      { count: host.maxLeases },
      {
        one: part`Up to ${{ count: host.maxLeases }} device at once, ${{ minutes: host.maxLeaseMinutes }} min`,
        other: part`Up to ${{ count: host.maxLeases }} devices at once, ${{ minutes: host.maxLeaseMinutes }} min`,
      },
    )}`,
  );
}

export interface FarmHostEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hosts: ReadonlyArray<FarmDeviceHostConfigType>;
}

/** A token field: the environment's saved token, a replacement or secret reference, or none. */
export type FarmTokenEntry =
  | { kind: "saved" }
  | { kind: "new"; value: SettingsSecretValue }
  | { kind: "cleared" };

/**
 * The host list each environment saves: shared fields everywhere, and each environment's own
 * optional token (blank for Tailscale WhoIs or server farm CLI config).
 */
export function planFarmDeviceHostSave(
  environments: ReadonlyArray<FarmHostEnvironment>,
  draft: FarmDeviceHostConfigType,
  tokens: ReadonlyMap<EnvironmentId, FarmTokenEntry>,
  resolve: MessageResolver = mSource,
):
  | { readonly problem: string }
  | {
      readonly patches: ReadonlyArray<{
        environmentId: EnvironmentId;
        hosts: ReadonlyArray<FarmDeviceHostConfigType>;
      }>;
    } {
  const normalized: FarmDeviceHostConfigType = {
    ...draft,
    label: draft.label.trim(),
    hubUrl: draft.hubUrl.trim().replace(/\/+$/, ""),
  };
  const shared = farmDeviceHostProblem(normalized, resolve);
  if (shared) return { problem: shared };
  const patches = [];
  for (const environment of environments) {
    const saved = environment.hosts.find((host) => host.id === normalized.id)?.token ?? "";
    const entry = tokens.get(environment.environmentId) ?? { kind: "cleared" };
    const token =
      entry.kind === "saved"
        ? saved
        : entry.kind !== "new"
          ? ""
          : typeof entry.value === "string"
            ? entry.value.trim()
            : entry.value;
    patches.push({
      environmentId: environment.environmentId,
      hosts: updateFarmDeviceHosts(environment.hosts, { ...normalized, token }, false),
    });
  }
  return { patches };
}
