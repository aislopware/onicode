import { assert, it } from "@effect/vitest";

import { parseDiscoveredDestination } from "./mcpUpstreamDestination.ts";

const REMOTE = "https://mcp.example/mcp";
const LOOPBACK = "http://127.0.0.1:3000/mcp";

it.each([
  // Names hosts files map to this machine, and IPv6 forms that carry an IPv4 address.
  ["https://ip6-localhost/token", REMOTE, false],
  ["https://ip6-loopback/token", REMOTE, false],
  ["https://localhost.localdomain/token", REMOTE, false],
  ["https://mac-mini/token", REMOTE, false],
  ["https://[::127.0.0.1]/token", REMOTE, false],
  ["https://[::ffff:0:127.0.0.1]/token", REMOTE, false],
  ["https://[64:ff9b::127.0.0.1]/token", REMOTE, false],
  ["https://[64:ff9b:1::7f00:1]/token", REMOTE, false],
  ["https://[2002:7f00:1::]/token", REMOTE, false],
  // A server on this machine may use them; an unspecified address never.
  ["https://ip6-localhost/token", LOOPBACK, true],
  ["http://localhost:4000/token", LOOPBACK, true],
  ["https://[0:0:0:0:0:0:0:0]/token", LOOPBACK, false],
  // A server named that way reaches its own host; only another one that may be local is refused.
  ["https://intranet/token", "https://intranet/mcp", true],
  ["https://auth/token", "https://intranet/mcp", false],
  ["http://127.0.0.1:2375/token", "https://intranet/mcp", false],
  ["https://auth.example/token", REMOTE, true],
  ["https://[2001:db8::1]/token", REMOTE, true],
  ["https://[::ffff:203.0.113.5]/token", REMOTE, true],
] as const)("%s from %s: allowed %s", (destination, server, allowed) => {
  assert.strictEqual(
    parseDiscoveredDestination(destination, new URL(server)) !== undefined,
    allowed,
  );
});
