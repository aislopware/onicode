import type { LeaseLimits } from "@onicode/devicefarm-contracts/views";

import type { HubConfig } from "./HubConfig.ts";
import type { LeaseRow, Principal } from "./model.ts";

const U32_MAX = 0xffff_ffff;

export const isHandover = (principal: Principal): boolean =>
  principal.handoverLeaseId !== undefined;

export const isCi = (principal: Principal): boolean =>
  principal.kind === "tagged" || principal.kind === "token";

export const roleOf = (principal: Principal): string => {
  if (principal.role !== undefined) return principal.role;
  if (isHandover(principal)) return "handover";
  if (principal.admin) return "admin";
  return isCi(principal) ? "agent" : "user";
};

type LimitConfig = Pick<
  HubConfig["Service"],
  "defaultMinutes" | "maxMinutesUser" | "maxMinutesCi" | "maxLeasesUser" | "maxLeasesCi"
>;

export const limitsFor = (config: LimitConfig, principal: Principal): LeaseLimits => {
  const maxLeases = isHandover(principal)
    ? 0
    : (principal.maxLeasesOverride ??
      (principal.admin ? U32_MAX : isCi(principal) ? config.maxLeasesCi : config.maxLeasesUser));
  const maxMinutes =
    principal.maxMinutesOverride ??
    (principal.admin ? 24 * 60 : isCi(principal) ? config.maxMinutesCi : config.maxMinutesUser);
  return {
    max_leases: maxLeases,
    default_minutes: Math.min(config.defaultMinutes, Math.max(maxMinutes, 1)),
    max_minutes: maxMinutes,
  };
};

export const clampMinutes = (
  config: LimitConfig,
  principal: Principal,
  minutes: number | null | undefined,
): number => {
  const limits = limitsFor(config, principal);
  const upper = Math.max(limits.max_minutes, 1);
  return Math.min(Math.max(minutes ?? limits.default_minutes, 1), upper);
};

/** May `principal` use the access endpoints (adb, agent-device, media, renew, release) of `lease`? */
export const mayUse = (lease: LeaseRow, principal: Principal): boolean => {
  if (principal.handoverLeaseId !== undefined) {
    return principal.handoverLeaseId === lease.id && lease.ended_at === null;
  }
  if (principal.admin) return true;
  switch (principal.kind) {
    case "user":
    case "token":
      return principal.name === lease.principal;
    case "tagged":
      return (
        principal.name === lease.principal &&
        lease.node_id !== null &&
        lease.node_id === principal.nodeId
      );
    case "local":
      return false;
  }
};

/** The holder of a token lease, admitted on its adb port only from the address it was made from. */
export const anonymousFor = (leasePrincipal: string, ip: string): Principal => ({
  name: leasePrincipal,
  kind: "token",
  displayName: `by address ${ip}`,
  tags: [],
  ip,
  admin: false,
});

/**
 * adb carries no token: a caller without a tailnet identity is let in only as the holder of a
 * token lease, from the address that lease was made from.
 */
export const adbPrincipal = <E>(
  who:
    | { readonly ok: true; readonly principal: Principal }
    | { readonly ok: false; readonly error: E },
  lease: LeaseRow | undefined,
  peer: string,
):
  | { readonly ok: true; readonly principal: Principal }
  | { readonly ok: false; readonly error: E } => {
  if (who.ok) return who;
  if (
    lease !== undefined &&
    lease.principal_kind === "token" &&
    lease.node_id === null &&
    lease.bound_ip === peer
  ) {
    return { ok: true, principal: anonymousFor(lease.principal, peer) };
  }
  return who;
};
