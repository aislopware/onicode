import { type RemoteOpenTarget } from "@onicode/contracts";
import {
  isLinkLocalAddress,
  isLocalLoopbackHost,
  isMachineLocalInterface,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@onicode/shared/hostClassification";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NetService from "@onicode/shared/Net";
import {
  isTailscaleInterface,
  readTailscaleSshEnabled,
  readTailscaleStatus,
} from "@onicode/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

const SSH_PORT = 22;
const TARGETS_CACHE_TTL = "60 seconds";
// Point-to-point VPN tunnels do not participate in local LAN mDNS discovery.
const TUNNEL_INTERFACE = /^(utun|ipsec|ppp|tun|tap|wg)/;

export class RemoteOpenTargets extends Context.Service<
  RemoteOpenTargets,
  {
    readonly resolveTargets: () => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
    /** Waits for an expired value's refresh instead of answering stale. */
    readonly resolveSettledTargets: () => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
  }
>()("onicode/environment/RemoteOpenTargets") {}

/** @public */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;

  const sshdListensOnAny = (addresses: Iterable<string>) =>
    Effect.forEach(addresses, (address) => net.hasListenerOnHost(SSH_PORT, address), {
      concurrency: "unbounded",
    }).pipe(Effect.map((listening) => listening.includes(true)));

  const discoverTargets = Effect.gen(function* () {
    const username = yield* HostProcess.Username;

    const tailscaleStatus = yield* readTailscaleStatus.pipe(
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const magicDnsName =
      tailscaleStatus?.running === false ? null : (tailscaleStatus?.magicDnsName ?? null);
    const platform = yield* HostProcess.Platform;
    const networkInterfaces = yield* yield* HostProcess.NetworkInterfaces;
    const interfaceEntries = Object.entries(networkInterfaces).flatMap(([name, entries]) => {
      const tailscale = isTailscaleInterface(name, entries);
      return (entries ?? []).map((entry) => ({
        name,
        entry,
        tailscale,
      }));
    });
    // Status lists only IPv4; take the tailnet IPv6 address from the interfaces.
    const tailnetAddresses = new Set([
      ...(tailscaleStatus?.tailnetIpv4Addresses ?? []),
      ...interfaceEntries.map(({ entry }) => entry.address).filter(isTailnetHost),
    ]);

    const targets: Array<RemoteOpenTarget> = [];

    // Probe the addresses each peer dials: sshd may be bound (ListenAddress) to
    // loopback, the LAN or the tailnet alone, and Tailscale SSH needs no sshd.
    if (magicDnsName !== null) {
      const sshRoute =
        (yield* sshdListensOnAny(tailnetAddresses)) ||
        (yield* readTailscaleSshEnabled.pipe(
          Effect.orElseSucceed(() => false),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ));
      if (sshRoute) {
        targets.push({
          kind: "tailscale",
          host: magicDnsName,
          ...(username === null ? {} : { username }),
        });
      }
    }

    // Dialing a VPN tunnel address (no link-layer address) can loop inside the VPN client (Zscaler on macOS).
    const lanAddresses = new Set(
      interfaceEntries
        .filter(
          ({ name, entry, tailscale }) =>
            !entry.internal &&
            !tailscale &&
            entry.mac !== "00:00:00:00:00:00" &&
            !TUNNEL_INTERFACE.test(name) &&
            !isLocalLoopbackHost(entry.address) &&
            !isLinkLocalAddress(entry.address) &&
            !isSharedAddressSpaceHost(entry.address) &&
            !isMachineLocalInterface(name, entry.mac, platform) &&
            !tailnetAddresses.has(entry.address),
        )
        .map(({ entry }) => entry.address),
    );
    if (!(yield* sshdListensOnAny(lanAddresses))) return targets;

    // hostname() may be an FQDN; mDNS always uses <first-label>.local.
    const hostname = yield* HostProcess.Hostname;
    const shortHostname = hostname.split(".")[0]?.trim();
    if (shortHostname !== undefined && shortHostname.length > 0) {
      targets.push({
        kind: "mdns",
        host: `${shortHostname}.local`,
        ...(username === null ? {} : { username }),
      });
    }

    return targets;
  });

  // Advertised on every client connect; probing sshd and tailscaled is slow
  // on a loaded host, so serve the last result while it refreshes.
  const cachedTargets = yield* makeStaleWhileRevalidate(discoverTargets, TARGETS_CACHE_TTL);

  return RemoteOpenTargets.of({
    resolveTargets: Effect.fn("RemoteOpenTargets.resolveTargets")(function () {
      return cachedTargets.read;
    }),
    resolveSettledTargets: Effect.fn("RemoteOpenTargets.resolveSettledTargets")(function () {
      return cachedTargets.settled;
    }),
  });
});

export const layer = Layer.effect(RemoteOpenTargets, make);
