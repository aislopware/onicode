// oxlint-disable effecttsgo/node-builtin-import -- The private-network gate guards the node:http server.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  formatHostForUrl,
  isBenchmarkingAddressHost,
  isLinkLocalIpv6Address,
  isMachineLocalInterface,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isWildcardHost,
} from "@onicode/shared/hostClassification";
import * as HostProcess from "@onicode/shared/HostProcess";
import { QrCode } from "@onicode/shared/qrCode";
import { buildPairingAppLink } from "@onicode/shared/remote";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "./config.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { hostShellWord } from "./cli/invocation.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import { resolveBaseDir } from "./os-jank.ts";

export interface HeadlessServeAccessInfo {
  readonly connectionString: string;
  readonly token: string;
  readonly pairingUrl: string;
}

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

export const isLoopbackHost = (host: string | undefined): boolean => {
  if (!host || host.length === 0) {
    return true;
  }

  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.startsWith("127.")
  );
};

/**
 * Loopback or private-range IPv4 (LAN, tailnet, CGNAT), not link-local, in
 * plain or IPv4-mapped IPv6 form.
 */
export const isPrivateNetworkAddress = (address: string): boolean => {
  const ipv4 = address.replace(/^::ffff:/i, "");
  return NodeNet.isIPv4(ipv4) && !ipv4.startsWith("169.254.") && isPrivateNetworkHost(ipv4);
};

/**
 * A private-network listener binds every interface but serves only
 * connections that stay on loopback, a LAN, or the tailnet. Both ends must be
 * private: a cloud VM or a router port forward hands public clients to a
 * private local address.
 */
export const acceptsPrivateNetworkConnection = (socket: {
  readonly localAddress?: string | undefined;
  readonly remoteAddress?: string | undefined;
}): boolean =>
  [socket.localAddress, socket.remoteAddress].every(
    (address) => address !== undefined && isPrivateNetworkAddress(address),
  );

/**
 * A tailnet-only listener binds every interface but serves only loopback, which Tailscale Serve
 * also uses, and connections between tailnet addresses. Other VPNs share the 100.64.0.0/10 range,
 * so on a machine running one this admits that VPN too.
 */
export const acceptsTailnetConnection = (socket: {
  readonly localAddress?: string | undefined;
  readonly remoteAddress?: string | undefined;
}): boolean => {
  const ends = [socket.localAddress, socket.remoteAddress].map((address) =>
    address?.replace(/^::ffff:/i, ""),
  );
  return (
    ends.every((address) => address !== undefined && isLoopbackHost(address)) ||
    ends.every(
      (address) =>
        address !== undefined && NodeNet.isIPv4(address) && isSharedAddressSpaceHost(address),
    )
  );
};

const CLOSED_CONNECTION_LOG_INTERVAL_NANOS = 60_000_000_000n;

/**
 * Closing is silent to the client, so closed connections are logged with both
 * addresses: the first at once, then at most one line a minute with a count, so
 * a connect flood from outside cannot grow the service log without bound.
 */
// Untraced: the captured context would otherwise tie every later warning to a span that ended at startup.
export const closeNonPrivateNetworkConnections = Effect.fnUntraced(function* (
  server: NodeHttp.Server,
  network: "private network" | "tailnet" = "private network",
) {
  const accepts =
    network === "tailnet" ? acceptsTailnetConnection : acceptsPrivateNetworkConnection;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  let nextLogAt: bigint | undefined;
  let closedSinceLastLog = 0;
  server.on("connection", (socket) => {
    if (accepts(socket)) return;
    // Read before destroy: Node forgets localAddress once the handle closes.
    const addresses = { localAddress: socket.localAddress, remoteAddress: socket.remoteAddress };
    socket.destroy();
    runSync(
      Effect.gen(function* () {
        // Monotonic: a wall clock set backwards must not silence the warnings.
        const now = yield* Clock.monotonicTimeNanos;
        if (nextLogAt !== undefined && now < nextLogAt) {
          closedSinceLastLog += 1;
          return;
        }
        nextLogAt = now + CLOSED_CONNECTION_LOG_INTERVAL_NANOS;
        yield* Effect.logWarning(`closed a connection outside the ${network}`, {
          ...addresses,
          ...(closedSinceLastLog > 0 ? { closedSinceLastLog } : {}),
        });
        closedSinceLastLog = 0;
      }),
    );
  });
});

export const loopbackUrlHostForAddress = (address: NetAddress.InetAddress): string =>
  NetAddress.isUnspecified(address.address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));

const normalizeHost = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const isIpv4Family = (family: string | number): boolean => family === "IPv4" || family === 4;

const isIpv6Family = (family: string | number): boolean => family === "IPv6" || family === 6;

// A startup URL names the address the server bound; `localhost` can resolve to the other
// address family, where this server is not listening.
const loopbackAddressFor = (host: string | undefined): string =>
  host !== undefined && normalizeHost(host) === "::" ? "::1" : "127.0.0.1";

/** The origin a browser on this machine uses to reach a server bound to `host`. */
export const resolveLocalOrigin = (host: string | undefined, port: number): string =>
  `http://${formatHostForUrl(host && !isWildcardHost(host) ? normalizeHost(host) : loopbackAddressFor(host))}:${port}`;

const resolveHeadlessConnectionHost = (
  host: string | undefined,
  interfaces: NetworkInterfacesMap,
  privateNetworkOnly: boolean,
  tailnetOnly: boolean,
  platform: NodeJS.Platform,
): string => {
  if (!host) {
    return loopbackAddressFor(host);
  }

  if (!isWildcardHost(host)) {
    return normalizeHost(host);
  }

  // Non-Docker `br-*` bridges can be isolated and may be listed before the NIC;
  // unfiltered, a non-machine-local host bridge still beats `docker0` via `!machineLocal` below.
  const isLastResort = (name: string) => name.startsWith("br-");
  const entries = Object.entries(interfaces)
    .toSorted(([a], [b]) => Number(isLastResort(a)) - Number(isLastResort(b)))
    .flatMap(([name, list]) => {
      const lastResort = isLastResort(name);
      return (list ?? []).flatMap((entry) => {
        if (entry.internal) return [];
        const machineLocal = isMachineLocalInterface(name, entry.mac, platform);
        return (privateNetworkOnly || tailnetOnly) && machineLocal
          ? []
          : [{ entry, machineLocal, lastResort }];
      });
    });
  const eligibleIpv4 = entries.filter(
    ({ entry }) =>
      isIpv4Family(entry.family) &&
      (!privateNetworkOnly || isPrivateNetworkAddress(entry.address)) &&
      (!tailnetOnly || isSharedAddressSpaceHost(entry.address)),
  );
  // Proxy TUN adapters use 198.18.0.0/15 for fake-IP routing; use one only when nothing else is
  // external, since falling back to loopback would point the scanning device at itself.
  const routableIpv4 = eligibleIpv4.filter(
    ({ entry }) => !isBenchmarkingAddressHost(entry.address),
  );
  const ipv4 = routableIpv4.length > 0 ? routableIpv4 : eligibleIpv4;
  if (privateNetworkOnly || tailnetOnly) {
    // A tailnet or other CGNAT address reaches fewer devices than the LAN one.
    const preferred =
      ipv4.find(
        ({ entry, machineLocal }) => !machineLocal && !isSharedAddressSpaceHost(entry.address),
      ) ??
      ipv4.find(({ machineLocal }) => !machineLocal) ??
      ipv4[0];
    return preferred?.entry.address ?? loopbackAddressFor(host);
  }
  // Only `::` listens on IPv6; a link-local address needs a zone a URL cannot carry.
  const ipv6 =
    host === "0.0.0.0"
      ? []
      : entries.filter(
          ({ entry }) => isIpv6Family(entry.family) && !isLinkLocalIpv6Address(entry.address),
        );
  // Real NICs beat `br-*` bridges, and container/VM/host-only adapters are last resorts.
  const preferred =
    [...ipv4, ...ipv6].find(({ machineLocal, lastResort }) => !machineLocal && !lastResort) ??
    [...ipv4, ...ipv6].find(({ machineLocal }) => !machineLocal) ??
    ipv4[0] ??
    ipv6[0];
  return preferred ? normalizeHost(preferred.entry.address) : loopbackAddressFor(host);
};

export const resolveHeadlessConnectionString = (
  host: string | undefined,
  port: number,
  options: {
    readonly interfaces?: NetworkInterfacesMap;
    readonly privateNetworkOnly?: boolean | undefined;
    readonly tailnetOnly?: boolean | undefined;
    readonly platform: NodeJS.Platform;
  },
): string => {
  const connectionHost = resolveHeadlessConnectionHost(
    host,
    options.interfaces ?? NodeOS.networkInterfaces(),
    options.privateNetworkOnly === true,
    options.tailnetOnly === true,
    options.platform,
  );
  return `http://${formatHostForUrl(connectionHost)}:${port}`;
};

const resolveListeningPort = (address: unknown, fallbackPort: number): number => {
  if (
    typeof address === "object" &&
    address !== null &&
    "port" in address &&
    typeof address.port === "number"
  ) {
    return address.port;
  }
  return fallbackPort;
};

export const buildPairingUrl = (connectionString: string, token: string): string => {
  const url = new URL(connectionString);
  url.pathname = "/pair";
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["token", token]]).toString();
  return url.toString();
};

export const renderTerminalQrCode = (value: string, margin = 2): string => {
  const qrCode = QrCode.encodeText(value, QrCode.Ecc.MEDIUM);
  const rows: Array<string> = [];
  const isDark = (x: number, y: number): boolean =>
    x >= 0 && x < qrCode.size && y >= 0 && y < qrCode.size && qrCode.getModule(x, y);

  for (let y = -margin; y < qrCode.size + margin; y += 2) {
    let row = "";

    for (let x = -margin; x < qrCode.size + margin; x += 1) {
      const topDark = isDark(x, y);
      const bottomDark = isDark(x, y + 1);

      row += topDark ? (bottomDark ? "█" : "▀") : bottomDark ? "▄" : " ";
    }

    rows.push(row);
  }

  return rows.join("\n");
};

const formatHeadlessServeOutput = (accessInfo: HeadlessServeAccessInfo): string =>
  [
    "Onicode server is ready.",
    `Connection string: ${accessInfo.connectionString}`,
    `Token: ${accessInfo.token}`,
    `Pairing URL: ${accessInfo.pairingUrl}`,
    `App link: ${buildPairingAppLink(accessInfo.pairingUrl)}`,
    ...(accessInfo.connectionString.startsWith("https://") ||
    isLoopbackHost(new URL(accessInfo.connectionString).hostname)
      ? []
      : [
          "",
          "Warning: this address uses plain HTTP. Anyone on the same network can read the",
          "token and control this machine. Use it over a VPN or tailnet you trust.",
        ]),
    "",
    renderTerminalQrCode(buildPairingAppLink(accessInfo.pairingUrl)),
    "",
  ].join("\n");

const resolveServeConnectionString = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const httpServer = yield* HttpServer.HttpServer;
  const platform = yield* HostProcess.Platform;
  return resolveHeadlessConnectionString(
    serverConfig.host,
    resolveListeningPort(httpServer.address, serverConfig.port),
    {
      privateNetworkOnly: serverConfig.privateNetworkOnly,
      tailnetOnly: serverConfig.tailnetOnly,
      platform,
    },
  );
});

// Tailscale's first HTTPS request may take seconds to provision a certificate.
const TAILSCALE_SERVE_ENDPOINT_ATTEMPTS = 5;
const TAILSCALE_SERVE_ENDPOINT_RETRY_DELAY = Duration.seconds(1);

/**
 * The Tailscale Serve HTTPS origin once Serve setup has ended and the address answers as this
 * server. Setup runs beside startup, so reading the address before it ends finds nothing.
 */
const resolveTailscaleServeConnectionString = Effect.fn("resolveTailscaleServeConnectionString")(
  function* (awaitPublished: Effect.Effect<boolean>) {
    const serverConfig = yield* ServerConfig.ServerConfig;
    if (!serverConfig.tailscaleServeEnabled || !(yield* awaitPublished)) {
      return undefined;
    }
    const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
    for (let attempt = 0; attempt < TAILSCALE_SERVE_ENDPOINT_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        yield* Effect.sleep(TAILSCALE_SERVE_ENDPOINT_RETRY_DELAY);
      }
      const served = (yield* directEndpoints.resolve()).find(
        (endpoint) => endpoint.kind === "tailnet" && endpoint.httpBaseUrl.startsWith("https://"),
      );
      if (served) {
        return new URL(served.httpBaseUrl).origin;
      }
    }
    return undefined;
  },
);

const issueHeadlessServeAccessInfo = Effect.fn("issueHeadlessServeAccessInfo")(function* (
  awaitTailscaleServePublished: Effect.Effect<boolean>,
) {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const connectionString =
    (yield* resolveTailscaleServeConnectionString(awaitTailscaleServePublished)) ??
    (yield* resolveServeConnectionString);
  const issued = yield* serverAuth.issueStartupPairingCredential();

  return {
    connectionString,
    token: issued.credential,
    pairingUrl: buildPairingUrl(connectionString, issued.credential),
  } satisfies HeadlessServeAccessInfo;
});

/**
 * What `onicode serve` prints once it is ready. A terminal gets pairing details. The background
 * service's output is its log file, so it gets the address and the command that pairs a device.
 */
export const headlessServeOutput = Effect.fn("headlessServeOutput")(function* (options: {
  readonly serviceManaged: boolean;
  /** Ends with whether Tailscale Serve setup published this server. */
  readonly awaitTailscaleServePublished?: Effect.Effect<boolean>;
}) {
  if (!options.serviceManaged) {
    return formatHeadlessServeOutput(
      yield* issueHeadlessServeAccessInfo(
        options.awaitTailscaleServePublished ?? Effect.succeed(true),
      ),
    );
  }
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const pairCommand =
    baseDir === (yield* resolveBaseDir(undefined))
      ? "onicode pair"
      : `onicode pair --base-dir ${hostShellWord(yield* HostProcess.Platform, baseDir)}`;
  return [
    "Onicode server is ready.",
    `Connection string: ${yield* resolveServeConnectionString}`,
    `Run \`${pairCommand}\` on this machine to connect a device.`,
    "",
  ].join("\n");
});
