// Seeded fuzzer for Tailscale LocalAPI pure IP and sameuserproof parsers.
// Runs 300 iterations by default; scale with `FUZZ_ITERATIONS` and `FUZZ_SEED`.
import { mutateString, readFuzzConfig, runFuzzSync } from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import { formatWhoisAddr, normalizeWhoisIp, parseSameUserProofFilename } from "./localApi.ts";

const IP_CORPUS: ReadonlyArray<string> = [
  "",
  "   ",
  "100.64.1.2",
  "[100.64.1.2]",
  "[[100.64.1.2]]",
  "[ 100.64.1.2 ]",
  "::ffff:100.64.1.2",
  "::FFFF:100.64.1.2",
  "::ffff:6440:0102",
  "0:0:0:0:0:ffff:100.64.1.2",
  "fd7a:115c:a1e0::1",
  "[fe80::1%en0]",
  "[::1]%eth0",
  "::1 %eth0",
  "::ffff:0.0.0.0",
  "::ffff:999.0.0.1",
  "100.64.1.2\0evil",
  "[::1\uD83D]",
  "../../../etc/passwd",
];

const IP_TOKENS = [
  "[",
  "]",
  ":",
  "::",
  "::ffff:",
  "::FFFF:",
  ".",
  "%",
  "%en0",
  "%25eth0",
  " ",
  "\t",
  "\n",
  "\0",
  "/",
  "\\",
  "../",
  "0",
  "1",
  "255",
  "999",
  "ffff",
  "\uD83D",
  "\uDE00",
  "\uFEFF",
] as const;

const PROOF_CORPUS: ReadonlyArray<string> = [
  "",
  "sameuserproof-1-a",
  "sameuserproof-41112-abcdef012345",
  "sameuserproof-65535-tok-with-dashes",
  "sameuserproof-0-abcdef",
  "sameuserproof-01234-abcdef",
  "sameuserproof-65536-abcdef",
  "sameuserproof-41112-",
  "sameuserproof--abcdef",
  "sameuserproof-41112-../secret",
  "sameuserproof-41112-a/b",
  "sameuserproof-41112-a\\b",
  "sameuserproof-41112-tok\0nul",
  "sameuserproof-41112-tok\nnewline",
  "../../sameuserproof-41112-abcdef",
  "other-41112-abcdef",
];

const PROOF_TOKENS = [
  "sameuserproof-",
  "-",
  "0",
  "1",
  "01",
  "41112",
  "65535",
  "65536",
  "999999",
  "../",
  "/",
  "\\",
  "\0",
  "\n",
  "\r",
  " ",
  "abc",
  "\uD83D",
  "\uDE00",
  "\uD83D\uDE80",
] as const;

const assertIpInvariants = (candidate: string): void => {
  const once = normalizeWhoisIp(candidate);
  const twice = normalizeWhoisIp(once);
  expect(twice).toBe(once);

  const addr = formatWhoisAddr(candidate);
  expect(addr.endsWith(":1")).toBe(true);
  expect(addr).toBe(once.includes(":") ? `[${once}]:1` : `${once}:1`);
  expect(addr.startsWith("[[")).toBe(false);
};

const assertProofInvariants = (candidate: string): void => {
  const parsed = parseSameUserProofFilename(candidate);
  if (parsed === undefined) return;
  expect(Number.isInteger(parsed.port)).toBe(true);
  expect(parsed.port).toBeGreaterThanOrEqual(1);
  expect(parsed.port).toBeLessThanOrEqual(65535);
  expect(parsed.token.length).toBeGreaterThan(0);
  expect(candidate).toBe(`sameuserproof-${parsed.port}-${parsed.token}`);
  expect(/[\0/\\]/u.test(parsed.token)).toBe(false);
};

describe("tailscale localApi fuzz suite", () => {
  const config = readFuzzConfig(300);

  it("keeps normalizeWhoisIp and formatWhoisAddr crash-free and idempotent across mutated inputs", () => {
    for (const seed of IP_CORPUS) {
      assertIpInvariants(seed);
    }

    runFuzzSync("localApiIp", config, (rng) => {
      const candidate = mutateString(rng.pick(IP_CORPUS), rng, IP_TOKENS, 1024);
      assertIpInvariants(candidate);
    });
  });

  it("enforces strict port and filename-safe token validation in parseSameUserProofFilename", () => {
    for (const seed of PROOF_CORPUS) {
      assertProofInvariants(seed);
    }

    runFuzzSync("localApiSameUserProof", config, (rng) => {
      const candidate = mutateString(rng.pick(PROOF_CORPUS), rng, PROOF_TOKENS, 1024);
      assertProofInvariants(candidate);
    });
  });
});
