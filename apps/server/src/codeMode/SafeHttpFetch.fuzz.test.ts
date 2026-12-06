// Deterministic fuzz of SafeHttpFetch's address rules: random URLs, DNS answers and redirect chains.
// Invariant: no connection ever reaches an address its URL's policy does not allow.
// @effect-diagnostics nodeBuiltinImport:off -- the fake connector resolves through a Node lookup callback.
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import {
  mutateString,
  readFuzzConfig,
  runFuzzSync,
  type FuzzRng,
} from "@onicode/shared/testing/fuzz";
import * as Effect from "effect/Effect";

import { isAllowedAddress, isPrivateOrTailnetAddress } from "../mcp/McpWebhookTransport.ts";
import { isLoopbackLiteralHost, make, type SafeHttpTransport } from "./SafeHttpFetch.ts";

const ADDRESSES = [
  "93.184.216.34",
  "8.8.8.8",
  "2606:4700::1111",
  "10.0.0.5",
  "192.168.1.9",
  "100.101.102.103",
  "fd7a:115c:a1e0::5",
  "127.0.0.1",
  "127.5.5.5",
  "::1",
  "169.254.169.254",
  "100.100.100.200",
  "fd00:ec2::254",
  "fe80::1",
  "0.0.0.0",
  "224.0.0.1",
  "::ffff:169.254.169.254",
  "::ffff:127.0.0.1",
  "::",
  "192.0.2.1",
] as const;
const NAMES = ["a.test", "b.test", "localhost", "lan.test", "rebind.test"] as const;
const HOSTS = [
  ...NAMES,
  "127.0.0.1",
  "[::1]",
  "169.254.169.254",
  "[fd00:ec2::254]",
  "10.0.0.5",
  "8.8.8.8",
  "[::ffff:127.0.0.1]",
  "0.0.0.0",
  "LocalHost.",
  "user:pw@a.test",
] as const;
const SCHEMES = ["http://", "https://", "ftp://", "file://", "HTTPS://", "javascript:"] as const;
const TOKENS = [
  "/",
  ":",
  "@",
  "[",
  "]",
  ".",
  "%2e",
  "#",
  "?",
  "\\",
  "\t",
  "localhost",
  "80",
  "::1",
];
const STEPS = 12;

const randomUrl = (rng: FuzzRng) => {
  const port = rng.bool(0.3) ? `:${rng.range(1, 65535)}` : "";
  const base = `${rng.pick(SCHEMES)}${rng.pick(HOSTS)}${port}/${rng.int(100)}`;
  return rng.bool(0.3) ? mutateString(base, rng, TOKENS, 200) : base;
};

interface Scenario {
  readonly iteration: number;
  readonly url: string;
  readonly method: string;
  readonly dns: ReadonlyMap<string, ReadonlyArray<string>>;
  /** One answer per lookup; `undefined` uses the stable DNS entry, so names can rebind. */
  readonly lookups: ReadonlyArray<string | undefined>;
  readonly responses: ReadonlyArray<{ readonly status: number; readonly location?: string }>;
}

const scenarios = (() => {
  const config = readFuzzConfig();
  const generated: Array<Scenario> = [];
  runFuzzSync("safe-http-fetch-scenarios", config, (rng, iteration) => {
    generated.push({
      iteration,
      url: randomUrl(rng),
      method: rng.pick(["GET", "HEAD", "POST"]),
      dns: new Map(
        NAMES.map((name) => [
          name,
          Array.from({ length: rng.range(1, 3) }, () => rng.pick(ADDRESSES)),
        ]),
      ),
      lookups: Array.from({ length: STEPS }, () =>
        rng.bool(0.3) ? rng.pick(ADDRESSES) : undefined,
      ),
      responses: Array.from({ length: STEPS }, () =>
        rng.bool(0.5)
          ? { status: rng.pick([301, 302, 303, 307, 308]), location: randomUrl(rng) }
          : { status: 200 },
      ),
    });
  });
  return { config, generated };
})();

const isAddressOk = (urlHost: string, protocol: string, address: string) => {
  if (isLoopbackLiteralHost(urlHost)) {
    return NodeNet.isIPv4(address) ? address.startsWith("127.") : address === "::1";
  }
  return protocol === "http:" ? isPrivateOrTailnetAddress(address) : isAllowedAddress(address);
};

const runScenario = (scenario: Scenario) => {
  const violations: Array<string> = [];
  let lookup = 0;
  let response = 0;
  const transport: SafeHttpTransport = (request) =>
    new Promise((done, fail) => {
      const open = (addresses: ReadonlyArray<string>) => {
        for (const address of addresses) {
          if (!isAddressOk(request.url.hostname, request.url.protocol, address)) {
            violations.push(`${request.url.href} -> ${address}`);
          }
        }
        const next = scenario.responses[response++ % STEPS]!;
        done({
          status: next.status,
          statusText: "",
          headers: next.location === undefined ? [] : [["location", next.location]],
          body: NodeStream.Readable.from([Buffer.from("ok")]),
        });
      };
      const host = request.url.hostname.replace(/^\[|\]$/g, "");
      if (NodeNet.isIP(host) !== 0) return open([host]);
      request.lookup(host, { all: true }, (error, addresses) =>
        error
          ? fail(error)
          : open(
              Array.isArray(addresses)
                ? addresses.map((entry) => entry.address)
                : [String(addresses)],
            ),
      );
    });
  const safe = make({
    resolve: async (host) => {
      const drawn = scenario.lookups[lookup++ % STEPS];
      return drawn !== undefined ? [drawn] : (scenario.dns.get(host.toLowerCase()) ?? []);
    },
    transport,
    ownPorts: () => [],
    ownAddresses: () => [],
  });
  return safe
    .fetch({ url: scenario.url, method: scenario.method, headers: [], maxBytes: 1024 })
    .pipe(Effect.exit, Effect.as(violations));
};

describe("SafeHttpFetch fuzz", () => {
  it.effect("never connects outside the URL's address policy", () =>
    Effect.forEach(
      scenarios.generated,
      (scenario) =>
        runScenario(scenario).pipe(
          Effect.map((violations) =>
            expect(
              violations,
              `FUZZ_SEED=${scenarios.config.seed} iteration ${scenario.iteration}: ${scenario.url}`,
            ).toEqual([]),
          ),
        ),
      { discard: true },
    ),
  );
});
