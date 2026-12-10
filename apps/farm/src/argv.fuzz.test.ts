// Seeded fuzzer for `preSplitArgv` and `splitCommaValues` (`apps/farm/src/argv.ts`).
// Runs 300 iterations by default; scale with `FUZZ_ITERATIONS` and `FUZZ_SEED`.
import { mutateString, readFuzzConfig, runFuzzSync } from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import { preSplitArgv, splitCommaValues } from "./argv.ts";

const ARGV_SEEDS: ReadonlyArray<ReadonlyArray<string>> = [
  [],
  ["--"],
  ["--hub"],
  ["--hub="],
  ["--json", "adb", "--lease"],
  ["adb", "-s", "emulator-5554", "shell", "--help"],
  ["adb", "--lease", "l_1", "--", "-s", "emu", "--help", "--"],
  ["simctl", "--device", "ios-1", "--set", "/tmp/set", "boot"],
  ["ad", "--lease", "l_2", "--device", "other", "snapshot"],
  ["ad", "-l", "l_2", "-d", "dev-1", "--", "--device", "ignored"],
  ["run", "--platform", "ios", "--minutes", "0", "--", "echo", "hi"],
  ["run", "--minutes", "99999999999999999999", "echo"],
  ["run", "--mode", "INVALID", "echo"],
  ["run", "--except", "a,b,,c", "--", "xcodebuild", "--help"],
  ["--unknown", "ls", "--json=false"],
  ["--version", "adb"],
  ["adb", "--", "\0", "\uD83D", "\uDE00", "-s", "--set"],
];

const ARGV_TOKEN_POOL: ReadonlyArray<string> = [
  "",
  "-",
  "--",
  "-h",
  "--help",
  "-V",
  "--version",
  "--hub",
  "--hub=http://127.0.0.1:8780",
  "--profile",
  "--token",
  "--local",
  "--no-local",
  "--no-auto-start",
  "--auto-start",
  "--json",
  "--no-json",
  "--json=false",
  "--json=true",
  "adb",
  "simctl",
  "ad",
  "run",
  "ls",
  "status",
  "--lease",
  "-l",
  "--device",
  "-d",
  "-s",
  "--set",
  "--platform",
  "-p",
  "--kind",
  "-k",
  "--class",
  "--model",
  "-m",
  "--min-os",
  "--os",
  "--minutes",
  "-t",
  "--sticky",
  "--no-sticky",
  "--wait",
  "-w",
  "--purpose",
  "--agent-device",
  "--mode",
  "slim",
  "full",
  "--except",
  "--baseline",
  "--image-tag",
  "--requires",
  "--ephemeral",
  "--run-id",
  "--label",
  "--lease-id",
  "--requester",
  "--exclude-device",
  "--stop",
  "--connect",
  "0",
  "-1",
  "15",
  "99999999999999999999",
  "not-an-int",
  "a, b, ,c",
  "\0",
  "\uD83D",
  "\uDE00",
];

const STRING_MUTATION_TOKENS = [
  "-",
  "--",
  "=",
  ",",
  " ",
  "\t",
  "\n",
  "\0",
  "false",
  "true",
  "slim",
  "full",
  "0",
  "-9",
  "999999999999999999",
  "\uD83D",
  "\uDE00",
] as const;

const PASSTHROUGH_KINDS = new Set(["adb", "simctl", "ad", "run"]);

const assertValidResult = (argv: ReadonlyArray<string>): void => {
  const snapshot = [...argv];
  const result = preSplitArgv(argv);
  expect(argv).toStrictEqual(snapshot);

  if (result.kind === "cli") {
    expect(result.argv).toStrictEqual(snapshot);
    expect(typeof result.jsonHint).toBe("boolean");
    return;
  }

  if (result.kind === "error") {
    expect(typeof result.message).toBe("string");
    expect(result.message.length).toBeGreaterThan(0);
    expect(typeof result.json).toBe("boolean");
    expect(result.hint === undefined || typeof result.hint === "string").toBe(true);
    return;
  }

  expect(result.kind).toBe("passthrough");
  const { target } = result;
  expect(PASSTHROUGH_KINDS.has(target.kind)).toBe(true);
  expect(typeof target.globalFlags.local).toBe("boolean");
  expect(typeof target.globalFlags.noAutoStart).toBe("boolean");
  expect(typeof target.globalFlags.json).toBe("boolean");
  expect(typeof target.helpRequested).toBe("boolean");

  const tail = target.kind === "run" ? target.commandArgs : target.passthroughArgs;
  expect(tail.length).toBeLessThanOrEqual(snapshot.length);
  expect(snapshot.slice(snapshot.length - tail.length)).toStrictEqual(tail);

  if (target.kind === "run") {
    if (target.selector.minOs !== undefined) {
      expect(Number.isSafeInteger(target.selector.minOs) && target.selector.minOs >= 0).toBe(true);
    }
    if (target.selector.minutes !== undefined) {
      expect(Number.isSafeInteger(target.selector.minutes) && target.selector.minutes >= 1).toBe(
        true,
      );
    }
    if (target.selector.wait !== undefined) {
      expect(Number.isSafeInteger(target.selector.wait) && target.selector.wait >= 0).toBe(true);
    }
    if (target.selector.mode !== undefined) {
      expect(["slim", "full"]).toContain(target.selector.mode);
    }
  }
};

describe("farm argv fuzz suite", () => {
  const config = readFuzzConfig(300);

  it("never throws, never mutates argv, and always returns a valid PreSplitResult", () => {
    for (const seed of ARGV_SEEDS) {
      assertValidResult(seed);
    }

    runFuzzSync("preSplitArgv", config, (rng) => {
      const argv = [...rng.pick(ARGV_SEEDS)];
      const rounds = rng.range(1, 6);
      for (let r = 0; r < rounds; r += 1) {
        const op = rng.int(4);
        if (argv.length === 0 || op === 0) {
          const at = rng.int(argv.length + 1);
          const tok = rng.bool(0.75)
            ? rng.pick(ARGV_TOKEN_POOL)
            : mutateString(rng.pick(ARGV_TOKEN_POOL), rng, STRING_MUTATION_TOKENS, 128);
          argv.splice(at, 0, tok);
        } else if (op === 1) {
          argv.splice(rng.int(argv.length), 1);
        } else if (op === 2) {
          const at = rng.int(argv.length);
          argv[at] = mutateString(argv[at]!, rng, STRING_MUTATION_TOKENS, 128);
        } else {
          const a = rng.int(argv.length);
          const b = rng.int(argv.length);
          const tmp = argv[a]!;
          argv[a] = argv[b]!;
          argv[b] = tmp;
        }
        if (argv.length > 24) argv.length = 24;
      }
      assertValidResult(argv);
    });
  });

  it("splits arbitrary comma-separated values into clean trimmed non-empty entries", () => {
    runFuzzSync("splitCommaValues", config, (rng) => {
      const count = rng.range(0, 8);
      const raw: Array<string> = [];
      for (let i = 0; i < count; i += 1) {
        raw.push(mutateString("a, b,,c", rng, STRING_MUTATION_TOKENS, 128));
      }
      const parts = splitCommaValues(raw);
      for (const part of parts) {
        expect(part.length).toBeGreaterThan(0);
        expect(part.includes(",")).toBe(false);
        expect(part.trim()).toBe(part);
      }
    });
  });
});
