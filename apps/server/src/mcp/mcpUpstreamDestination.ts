import * as NodeNet from "node:net";

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (NodeNet.isIPv4(host)) return host.startsWith("127.");
  return host === "::1";
};

/**
 * Where Onicode may send an upstream credential: HTTPS anywhere, plain HTTP only to this machine.
 * A URL with userinfo is refused, since fetch would turn it into another credential.
 */
export const parseCredentialDestination = (text: string): URL | undefined => {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLoopbackHost(url.hostname) ? url : undefined;
};

// IPv4 rules also match IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`).
const loopbackAddresses = new NodeNet.BlockList();
loopbackAddresses.addSubnet("127.0.0.0", 8, "ipv4");
loopbackAddresses.addAddress("::1", "ipv6");
const unspecifiedAddresses = new NodeNet.BlockList();
unspecifiedAddresses.addSubnet("0.0.0.0", 8, "ipv4");
unspecifiedAddresses.addAddress("::", "ipv6");
// IPv4-compatible, IPv4-translated, NAT64 and 6to4 addresses carry an IPv4 address a translator
// may route to, this machine's included.
const ipv4CarryingAddresses = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["::", 96],
  ["::ffff:0:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["2002::", 16],
] as const) {
  ipv4CarryingAddresses.addSubnet(network, prefix, "ipv6");
}

const bareHost = (hostname: string) =>
  (hostname.startsWith("[") ? hostname.slice(1, -1) : hostname).replace(/\.$/, "");

/**
 * By name or address alone. DNS is out of scope: a name that resolves here needs HTTPS, so a
 * certificate for it on a local port, since plain HTTP goes only to literal loopback names.
 */
const hostReach = (hostname: string): "loopback" | "local" | "unspecified" | "other" => {
  const host = bareHost(hostname);
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  const family = NodeNet.isIP(host);
  if (family === 0) {
    // Hosts files map these, and often the machine's own single-label name, to this machine.
    return !host.includes(".") ||
      host === "ip6-localhost" ||
      host === "ip6-loopback" ||
      host.endsWith(".localdomain")
      ? "local"
      : "other";
  }
  const type = family === 4 ? "ipv4" : "ipv6";
  // Connecting to an unspecified address reaches this machine.
  if (unspecifiedAddresses.check(host, type)) return "unspecified";
  if (loopbackAddresses.check(host, type)) return "loopback";
  return type === "ipv6" && ipv4CarryingAddresses.check(host, type) ? "local" : "other";
};

/**
 * An address a server's discovery documents name. Besides the credential rules, it may reach this
 * machine only when the configured server is on it, so a remote server can't aim requests here.
 */
export const parseDiscoveredDestination = (text: string, server: URL): URL | undefined => {
  const url = parseCredentialDestination(text);
  if (url === undefined) return undefined;
  const reach = hostReach(url.hostname);
  if (reach === "unspecified") return undefined;
  if (reach === "other" || bareHost(url.hostname) === bareHost(server.hostname)) return url;
  const serverReach = hostReach(server.hostname);
  return serverReach === "loopback" || serverReach === "unspecified" ? url : undefined;
};
