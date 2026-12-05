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

/** By name or address alone, without DNS; connecting to an unspecified address reaches this machine. */
const hostReach = (hostname: string): "loopback" | "unspecified" | "other" => {
  const host = (hostname.startsWith("[") ? hostname.slice(1, -1) : hostname).replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  const family = NodeNet.isIP(host);
  if (family === 0) return "other";
  const type = family === 4 ? "ipv4" : "ipv6";
  if (unspecifiedAddresses.check(host, type)) return "unspecified";
  return loopbackAddresses.check(host, type) ? "loopback" : "other";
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
  return reach === "loopback" && hostReach(server.hostname) === "other" ? undefined : url;
};
