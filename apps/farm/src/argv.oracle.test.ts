// Behavioral oracle for `preSplitArgv` (`apps/farm/src/argv.ts`).
// Compares against an independent reference parser verifying global flags, passthrough tails, and errors.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import { preSplitArgv, type GlobalCliFlags, type RunSelectorFlags } from "./argv.ts";

type PreSplitResult = ReturnType<typeof preSplitArgv>;

interface ArgvHistory {
  readonly preTokens: ReadonlyArray<string>;
  readonly command: "adb" | "simctl" | "ad" | "run" | "ls" | "status" | null;
  readonly postTokens: ReadonlyArray<string>;
  readonly useSeparator: boolean;
  readonly tailTokens: ReadonlyArray<string>;
}

interface ObservedArgv {
  readonly result: PreSplitResult;
  readonly inputMutated: boolean;
  readonly tailPreservedVerbatim: boolean;
}

const refSplitComma = (raw: string): Array<string> =>
  raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const refSplitEq = (tok: string): readonly [string, string | undefined] => {
  const eq = tok.indexOf("=");
  return eq > 0 ? [tok.slice(0, eq), tok.slice(eq + 1)] : [tok, undefined];
};

const refDetectJson = (argv: ReadonlyArray<string>): boolean => {
  let json = false;
  for (const tok of argv) {
    if (tok === "--") break;
    if (tok === "--json" || tok === "--json=true") json = true;
    else if (tok === "--no-json" || tok === "--json=false") json = false;
  }
  return json;
};

const refConsume = (
  tokens: ReadonlyArray<string>,
  idx: number,
  name: string,
  inline: string | undefined,
):
  | { readonly ok: true; readonly value: string; readonly next: number }
  | { readonly ok: false; readonly error: string } => {
  if (inline !== undefined) return { ok: true, value: inline, next: idx + 1 };
  const next = tokens[idx + 1];
  if (next === undefined) return { ok: false, error: `Flag ${name} requires a value` };
  return { ok: true, value: next, next: idx + 2 };
};

const refInt = (
  name: string,
  raw: string,
  min: number,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } => {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, error: `Flag ${name} expects an integer, got '${raw}'` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) {
    return { ok: false, error: `Flag ${name} must be an integer >= ${min}, got '${raw}'` };
  }
  return { ok: true, value };
};

interface MutableGlobals {
  hub?: string | undefined;
  profile?: string | undefined;
  token?: string | undefined;
  local: boolean;
  noAutoStart: boolean;
  json: boolean;
}

interface MutableSelector {
  platform?: string | undefined;
  kind?: string | undefined;
  class?: string | undefined;
  model?: string | undefined;
  minOs?: number | undefined;
  os?: string | undefined;
  device?: string | undefined;
  minutes?: number | undefined;
  sticky?: boolean | undefined;
  wait?: number | undefined;
  purpose?: string | undefined;
  agentDevice: boolean;
  mode?: "slim" | "full" | undefined;
  except: Array<string>;
  baseline?: string | undefined;
  imageTag?: string | undefined;
  requires: Array<string>;
  ephemeral: boolean;
  runId?: string | undefined;
  label?: string | undefined;
  leaseId?: string | undefined;
  requester?: string | undefined;
  excludeDevices: Array<string>;
  stopOnRelease: boolean;
  connect: boolean;
}

const refParseGlobal = (
  tokens: ReadonlyArray<string>,
  idx: number,
  globals: MutableGlobals,
):
  | { readonly kind: "miss" }
  | { readonly kind: "ok"; readonly next: number }
  | { readonly kind: "err"; readonly error: string } => {
  const tok = tokens[idx];
  if (tok === undefined) return { kind: "miss" };
  const [name, inline] = refSplitEq(tok);
  if (name === "--hub" || name === "--profile" || name === "--token") {
    const res = refConsume(tokens, idx, name, inline);
    if (!res.ok) return { kind: "err", error: res.error };
    if (name === "--hub") globals.hub = res.value;
    else if (name === "--profile") globals.profile = res.value;
    else globals.token = res.value;
    return { kind: "ok", next: res.next };
  }
  if (name === "--local") {
    globals.local = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--no-local") {
    globals.local = false;
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--no-auto-start") {
    globals.noAutoStart = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--auto-start") {
    globals.noAutoStart = false;
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--json") {
    globals.json = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--no-json") {
    globals.json = false;
    return { kind: "ok", next: idx + 1 };
  }
  return { kind: "miss" };
};

const refParseRunFlag = (
  tokens: ReadonlyArray<string>,
  idx: number,
  sel: MutableSelector,
):
  | { readonly kind: "miss" }
  | { readonly kind: "ok"; readonly next: number }
  | { readonly kind: "err"; readonly error: string } => {
  const tok = tokens[idx];
  if (tok === undefined) return { kind: "miss" };
  const [name, inline] = refSplitEq(tok);
  const strMap: Record<
    string,
    | "platform"
    | "kind"
    | "class"
    | "model"
    | "os"
    | "device"
    | "purpose"
    | "baseline"
    | "imageTag"
    | "runId"
    | "label"
    | "leaseId"
    | "requester"
  > = {
    "--platform": "platform",
    "-p": "platform",
    "--kind": "kind",
    "-k": "kind",
    "--class": "class",
    "--model": "model",
    "-m": "model",
    "--os": "os",
    "--device": "device",
    "-d": "device",
    "--purpose": "purpose",
    "--baseline": "baseline",
    "--image-tag": "imageTag",
    "--run-id": "runId",
    "--label": "label",
    "--lease-id": "leaseId",
    "--requester": "requester",
  };
  const strField = strMap[name];
  if (strField !== undefined) {
    const res = refConsume(tokens, idx, name, inline);
    if (!res.ok) return { kind: "err", error: res.error };
    sel[strField] = res.value;
    return { kind: "ok", next: res.next };
  }
  if (
    name === "--min-os" ||
    name === "--minutes" ||
    name === "-t" ||
    name === "--wait" ||
    name === "-w"
  ) {
    const res = refConsume(tokens, idx, name, inline);
    if (!res.ok) return { kind: "err", error: res.error };
    const min = name === "--minutes" || name === "-t" ? 1 : 0;
    const parsed = refInt(name, res.value, min);
    if (!parsed.ok) return { kind: "err", error: parsed.error };
    if (name === "--min-os") sel.minOs = parsed.value;
    else if (name === "--minutes" || name === "-t") sel.minutes = parsed.value;
    else sel.wait = parsed.value;
    return { kind: "ok", next: res.next };
  }
  if (name === "--mode") {
    const res = refConsume(tokens, idx, name, inline);
    if (!res.ok) return { kind: "err", error: res.error };
    const lower = res.value.trim().toLowerCase();
    if (lower !== "slim" && lower !== "full") {
      return { kind: "err", error: `Flag --mode expects 'slim' or 'full', got '${res.value}'` };
    }
    sel.mode = lower;
    return { kind: "ok", next: res.next };
  }
  if (name === "--except" || name === "--requires" || name === "--exclude-device") {
    const res = refConsume(tokens, idx, name, inline);
    if (!res.ok) return { kind: "err", error: res.error };
    const parts = refSplitComma(res.value);
    if (name === "--except") sel.except.push(...parts);
    else if (name === "--requires") sel.requires.push(...parts);
    else sel.excludeDevices.push(...parts);
    return { kind: "ok", next: res.next };
  }
  if (name === "--sticky") {
    sel.sticky = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--no-sticky") {
    sel.sticky = false;
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--agent-device") {
    sel.agentDevice = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--ephemeral") {
    sel.ephemeral = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--stop") {
    sel.stopOnRelease = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  if (name === "--connect") {
    sel.connect = inline === undefined ? true : inline !== "false";
    return { kind: "ok", next: idx + 1 };
  }
  return { kind: "miss" };
};

const runReferenceModel = (argv: ReadonlyArray<string>): PreSplitResult => {
  const globals: MutableGlobals = { local: false, noAutoStart: false, json: false };
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === "--" || tok === "-h" || tok === "--help" || tok === "-V" || tok === "--version") {
      return { kind: "cli", argv, jsonHint: refDetectJson(argv) };
    }
    const g = refParseGlobal(argv, i, globals);
    if (g.kind === "err") {
      return { kind: "error", message: g.error, json: globals.json || refDetectJson(argv) };
    }
    if (g.kind === "ok") {
      i = g.next;
      continue;
    }
    if (tok.startsWith("-")) {
      return { kind: "cli", argv, jsonHint: refDetectJson(argv) };
    }
    break;
  }

  const sub = argv[i];
  if (sub === undefined) {
    return { kind: "cli", argv, jsonHint: globals.json };
  }
  const rest = argv.slice(i + 1);

  if (sub === "adb" || sub === "simctl" || sub === "ad") {
    const sep = rest.indexOf("--");
    let lease: string | undefined;
    let device: string | undefined;
    let helpRequested = false;

    if (sep >= 0) {
      const prefix = rest.slice(0, sep);
      const after = rest.slice(sep + 1);
      let k = 0;
      while (k < prefix.length) {
        const tok = prefix[k]!;
        if (tok === "-h" || tok === "--help") {
          helpRequested = true;
          k += 1;
          continue;
        }
        const g = refParseGlobal(prefix, k, globals);
        if (g.kind === "err") return { kind: "error", message: g.error, json: globals.json };
        if (g.kind === "ok") {
          k = g.next;
          continue;
        }
        const [name, inline] = refSplitEq(tok);
        if (name === "--lease" || name === "-l") {
          const val = refConsume(prefix, k, name, inline);
          if (!val.ok) return { kind: "error", message: val.error, json: globals.json };
          lease = val.value;
          k = val.next;
          continue;
        }
        if (name === "--device" || name === "-d") {
          const val = refConsume(prefix, k, name, inline);
          if (!val.ok) return { kind: "error", message: val.error, json: globals.json };
          device = val.value;
          k = val.next;
          continue;
        }
        return {
          kind: "error",
          message: `Unrecognized option '${tok}' before '--' for 'farm ${sub}'`,
          hint: `Place ${sub} flags after '--', e.g. 'farm ${sub} -- ${tok} ...'`,
          json: globals.json,
        };
      }
      return {
        kind: "passthrough",
        target: {
          kind: sub,
          globalFlags: globals as GlobalCliFlags,
          ...(lease !== undefined ? { lease } : {}),
          ...(device !== undefined ? { device } : {}),
          passthroughArgs: after,
          helpRequested,
        },
      };
    }

    let k = 0;
    while (k < rest.length) {
      const tok = rest[k]!;
      if (tok === "-h" || tok === "--help") {
        helpRequested = true;
        k += 1;
        continue;
      }
      const g = refParseGlobal(rest, k, globals);
      if (g.kind === "err") return { kind: "error", message: g.error, json: globals.json };
      if (g.kind === "ok") {
        k = g.next;
        continue;
      }
      const [name, inline] = refSplitEq(tok);
      if (name === "--lease" || name === "-l") {
        const val = refConsume(rest, k, name, inline);
        if (!val.ok) return { kind: "error", message: val.error, json: globals.json };
        lease = val.value;
        k = val.next;
        continue;
      }
      if (sub !== "ad" && name === "--device") {
        const val = refConsume(rest, k, name, inline);
        if (!val.ok) return { kind: "error", message: val.error, json: globals.json };
        device = val.value;
        k = val.next;
        continue;
      }
      break;
    }

    return {
      kind: "passthrough",
      target: {
        kind: sub,
        globalFlags: globals as GlobalCliFlags,
        ...(lease !== undefined ? { lease } : {}),
        ...(device !== undefined ? { device } : {}),
        passthroughArgs: rest.slice(k),
        helpRequested,
      },
    };
  }

  if (sub === "run") {
    const sel: MutableSelector = {
      agentDevice: false,
      except: [],
      requires: [],
      ephemeral: false,
      excludeDevices: [],
      stopOnRelease: false,
      connect: false,
    };
    const sep = rest.indexOf("--");
    let helpRequested = false;

    if (sep >= 0) {
      const prefix = rest.slice(0, sep);
      const after = rest.slice(sep + 1);
      let k = 0;
      while (k < prefix.length) {
        const tok = prefix[k]!;
        if (tok === "-h" || tok === "--help") {
          helpRequested = true;
          k += 1;
          continue;
        }
        const g = refParseGlobal(prefix, k, globals);
        if (g.kind === "err") return { kind: "error", message: g.error, json: globals.json };
        if (g.kind === "ok") {
          k = g.next;
          continue;
        }
        const r = refParseRunFlag(prefix, k, sel);
        if (r.kind === "err") return { kind: "error", message: r.error, json: globals.json };
        if (r.kind === "ok") {
          k = r.next;
          continue;
        }
        return {
          kind: "error",
          message: `Unrecognized option '${tok}' before '--' for 'farm run'`,
          hint: `Place command arguments after '--', e.g. 'farm run -- ${tok} ...'`,
          json: globals.json,
        };
      }
      return {
        kind: "passthrough",
        target: {
          kind: "run",
          globalFlags: globals as GlobalCliFlags,
          selector: sel as RunSelectorFlags,
          commandArgs: after,
          helpRequested,
        },
      };
    }

    let k = 0;
    while (k < rest.length) {
      const tok = rest[k]!;
      if (tok === "-h" || tok === "--help") {
        helpRequested = true;
        k += 1;
        continue;
      }
      const g = refParseGlobal(rest, k, globals);
      if (g.kind === "err") return { kind: "error", message: g.error, json: globals.json };
      if (g.kind === "ok") {
        k = g.next;
        continue;
      }
      const r = refParseRunFlag(rest, k, sel);
      if (r.kind === "err") return { kind: "error", message: r.error, json: globals.json };
      if (r.kind === "ok") {
        k = r.next;
        continue;
      }
      if (tok.startsWith("-")) {
        return {
          kind: "error",
          message: `Unrecognized option '${tok}' for 'farm run'`,
          hint: "Use '--' before the command to pass flags to it",
          json: globals.json,
        };
      }
      break;
    }

    return {
      kind: "passthrough",
      target: {
        kind: "run",
        globalFlags: globals as GlobalCliFlags,
        selector: sel as RunSelectorFlags,
        commandArgs: rest.slice(k),
        helpRequested,
      },
    };
  }

  return { kind: "cli", argv, jsonHint: globals.json || refDetectJson(argv) };
};

const materializeArgv = (history: ArgvHistory): Array<string> => {
  const out: Array<string> = [...history.preTokens];
  if (history.command !== null) {
    out.push(history.command);
    out.push(...history.postTokens);
    if (history.useSeparator) out.push("--");
    out.push(...history.tailTokens);
  }
  return out;
};

const arraysEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((v, idx) => v === b[idx]);

const isVerbatimSuffix = (argv: ReadonlyArray<string>, suffix: ReadonlyArray<string>): boolean => {
  if (suffix.length > argv.length) return false;
  const offset = argv.length - suffix.length;
  for (let i = 0; i < suffix.length; i += 1) {
    if (argv[offset + i] !== suffix[i]) return false;
  }
  return true;
};

const COMMAND_CHOICES = ["adb", "simctl", "ad", "run", "ls", "status", null] as const;

const PRE_TOKENS = [
  "--hub",
  "http://hub.local:8780",
  "http://127.0.0.1:8780",
  "http://hub:8780",
  "--hub=http://127.0.0.1:8780",
  "--profile",
  "staging",
  "--token=tok-1",
  "--token=tok123",
  "--local",
  "--no-local",
  "--no-auto-start",
  "--auto-start",
  "--json",
  "--no-json",
  "--json=false",
  "--version",
  "--help",
  "--unknown-pre",
] as const;

const POST_TOKENS = [
  "--json",
  "--local",
  "--lease",
  "l_1",
  "-l",
  "l_2",
  "--lease=l_3",
  "--lease=l_ios",
  "--device",
  "dev-1",
  "-d",
  "dev-2",
  "dev-9",
  "--platform",
  "ios",
  "--minutes",
  "15",
  "30",
  "0",
  "--min-os",
  "18",
  "--wait",
  "--mode",
  "slim",
  "bogus",
  "--except",
  "photos, contacts",
  "photos,contacts",
  "--requires",
  "adb,stream",
  "--exclude-device",
  "d1,d2",
  "--sticky",
  "--no-sticky",
  "--agent-device",
  "--ephemeral",
  "--stop",
  "--connect",
  "--help",
  "--bogus",
] as const;

const TAIL_TOKENS = [
  "-s",
  "emulator-5554",
  "bogus",
  "--device",
  "target-dev",
  "other",
  "foo",
  "--set",
  "/tmp/simset",
  "/tmp/custom",
  "--help",
  "-h",
  "--json",
  "--free",
  "--",
  "literal",
  "devices",
  "shell",
  "getprop",
  "openurl",
  "https://example.com",
  "snapshot",
  "xcodebuild",
  "test",
  "echo",
  "hi",
  "value with spaces",
] as const;

const preTokensArb: fc.Arbitrary<ReadonlyArray<string>> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.tuple(
      fc.constantFrom("--hub", "--profile"),
      fc.constantFrom(
        "http://hub.local:8780",
        "http://127.0.0.1:8780",
        "http://hub:8780",
        "staging",
      ),
    ),
  },
  {
    weight: 2,
    arbitrary: fc.tuple(
      fc.constantFrom(
        "--local",
        "--no-local",
        "--no-auto-start",
        "--auto-start",
        "--json",
        "--no-json",
        "--json=false",
        "--hub=http://127.0.0.1:8780",
        "--token=tok-1",
        "--version",
        "--help",
        "--unknown-pre",
      ),
    ),
  },
  {
    weight: 3,
    arbitrary: fc.array(fc.constantFrom(...PRE_TOKENS), { minLength: 0, maxLength: 6 }),
  },
);

const postTokensArb: fc.Arbitrary<ReadonlyArray<string>> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.tuple(
      fc.constantFrom(
        "--lease",
        "-l",
        "--device",
        "-d",
        "--platform",
        "--minutes",
        "--min-os",
        "--wait",
        "--mode",
        "--except",
        "--requires",
        "--exclude-device",
      ),
      fc.constantFrom(
        "l_1",
        "l_2",
        "dev-1",
        "dev-2",
        "ios",
        "15",
        "30",
        "0",
        "18",
        "slim",
        "bogus",
        "photos, contacts",
        "adb,stream",
        "d1,d2",
      ),
    ),
  },
  {
    weight: 3,
    arbitrary: fc.array(fc.constantFrom(...POST_TOKENS), { minLength: 0, maxLength: 6 }),
  },
  {
    weight: 1,
    arbitrary: fc.array(fc.constantFrom(...POST_TOKENS), { minLength: 0, maxLength: 16 }),
  },
);

const tailTokenArb = fc.constantFrom(...TAIL_TOKENS);

const historyArb: fc.Arbitrary<ArgvHistory> = fc.record({
  preTokens: preTokensArb,
  command: fc.constantFrom(...COMMAND_CHOICES),
  postTokens: postTokensArb,
  useSeparator: fc.boolean(),
  tailTokens: fc.array(tailTokenArb, { maxLength: 8 }),
});

oracleProperty({
  id: "farm-cli.pre-split-argv",
  owns: ["src/argv.ts#preSplitArgv"],
  law: {
    statement:
      "For every CLI invocation across adb, simctl, ad, run, and standard subcommands, preSplitArgv never throws or mutates input argv, matches the independent reference splitter on global flags, selectors, helpRequested, and structured error variants, and preserves passthrough tail tokens verbatim in exact order without intercepting -s, --device, --set, or --help inside passthrough tails.",
    authority: "apps/farm/src/argv.ts and apps/farm/test/cli.test.ts behavioral contract",
    limits: "Argv entries are arbitrary strings representing POSIX argv tokens after binary name.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 120,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "cli-subcommand",
      "cli-top-level-flag",
      "adb-with-separator",
      "adb-no-sep-dash-s",
      "simctl-with-set-tail",
      "ad-preserves-device-no-sep",
      "ad-with-separator",
      "run-selectors-and-command",
      "global-flags-before-and-after",
      "help-before-vs-tail",
      "structured-error",
    ],
    constructed: [
      {
        name: "cli-normal-subcommand",
        enters: ["cli-subcommand"],
        build: (): ArgvHistory => ({
          preTokens: ["--hub", "http://127.0.0.1:8780", "--json"],
          command: "ls",
          postTokens: [],
          useSeparator: false,
          tailTokens: ["--free"],
        }),
      },
      {
        name: "cli-top-level-version",
        enters: ["cli-top-level-flag"],
        build: (): ArgvHistory => ({
          preTokens: ["--version"],
          command: "adb",
          postTokens: [],
          useSeparator: false,
          tailTokens: ["devices"],
        }),
      },
      {
        name: "adb-with-sep-and-globals-before-after",
        enters: ["adb-with-separator", "global-flags-before-and-after", "help-before-vs-tail"],
        build: (): ArgvHistory => ({
          preTokens: ["--hub", "http://hub.local:8780", "--token=tok123"],
          command: "adb",
          postTokens: ["--lease", "l_1", "--json"],
          useSeparator: true,
          tailTokens: ["-s", "emulator-5554", "shell", "--help", "--", "literal"],
        }),
      },
      {
        name: "adb-no-sep-with-dash-s",
        enters: ["adb-no-sep-dash-s"],
        build: (): ArgvHistory => ({
          preTokens: ["--local"],
          command: "adb",
          postTokens: [],
          useSeparator: false,
          tailTokens: ["-s", "bogus", "shell", "getprop", "--help"],
        }),
      },
      {
        name: "simctl-with-set-tail",
        enters: ["simctl-with-set-tail"],
        build: (): ArgvHistory => ({
          preTokens: [],
          command: "simctl",
          postTokens: ["--lease=l_ios"],
          useSeparator: true,
          tailTokens: ["--set", "/tmp/custom", "openurl", "https://example.com", "--help"],
        }),
      },
      {
        name: "ad-no-sep-preserves-device",
        enters: ["ad-preserves-device-no-sep"],
        build: (): ArgvHistory => ({
          preTokens: [],
          command: "ad",
          postTokens: ["--lease", "l_2"],
          useSeparator: false,
          tailTokens: ["--device", "other", "snapshot", "--help"],
        }),
      },
      {
        name: "ad-with-separator-and-help",
        enters: ["ad-with-separator", "help-before-vs-tail"],
        build: (): ArgvHistory => ({
          preTokens: [],
          command: "ad",
          postTokens: ["-l", "l_2", "-d", "dev-9", "--help"],
          useSeparator: true,
          tailTokens: ["snapshot", "--device", "foo", "--help"],
        }),
      },
      {
        name: "run-full-selectors-and-command",
        enters: ["run-selectors-and-command", "global-flags-before-and-after"],
        build: (): ArgvHistory => ({
          preTokens: ["--hub", "http://hub:8780"],
          command: "run",
          postTokens: [
            "--platform",
            "ios",
            "--minutes",
            "30",
            "--mode",
            "slim",
            "--except",
            "photos,contacts",
            "--agent-device",
            "--ephemeral",
            "--stop",
            "--connect",
            "--json",
          ],
          useSeparator: true,
          tailTokens: ["xcodebuild", "test", "--device", "foo", "--help"],
        }),
      },
      {
        name: "invalid-run-flag-error",
        enters: ["structured-error"],
        build: (): ArgvHistory => ({
          preTokens: ["--json"],
          command: "run",
          postTokens: ["--minutes", "0"],
          useSeparator: true,
          tailTokens: ["echo", "hi"],
        }),
      },
    ],
  },
  model: (history) => {
    const argv = materializeArgv(history);
    const expected = runReferenceModel(argv);
    const reached = new Set<string>();

    if (expected.kind === "cli") {
      if (
        history.preTokens.some(
          (t) => t === "--version" || t === "-V" || t === "--help" || t === "-h" || t === "--",
        )
      ) {
        reached.add("cli-top-level-flag");
      } else if (history.command === "ls" || history.command === "status") {
        reached.add("cli-subcommand");
      }
    } else if (expected.kind === "error") {
      reached.add("structured-error");
    } else {
      const target = expected.target;
      if (history.preTokens.length > 0 && history.postTokens.includes("--json")) {
        reached.add("global-flags-before-and-after");
      }
      if (target.kind === "adb") {
        if (history.useSeparator) reached.add("adb-with-separator");
        if (!history.useSeparator && target.passthroughArgs[0] === "-s") {
          reached.add("adb-no-sep-dash-s");
        }
        if (!target.helpRequested && target.passthroughArgs.includes("--help")) {
          reached.add("help-before-vs-tail");
        }
      } else if (target.kind === "simctl") {
        if (target.passthroughArgs.includes("--set")) reached.add("simctl-with-set-tail");
      } else if (target.kind === "ad") {
        if (history.useSeparator) {
          reached.add("ad-with-separator");
          if (target.helpRequested) reached.add("help-before-vs-tail");
        } else if (target.device === undefined && target.passthroughArgs[0] === "--device") {
          reached.add("ad-preserves-device-no-sep");
        }
      } else if (target.kind === "run") {
        if (target.commandArgs.length > 0) reached.add("run-selectors-and-command");
      }
    }

    return { expected, reached };
  },
  reached: (_history, _trace, modelOut) => modelOut.reached,
  driver: (history, observe) => {
    try {
      const argv = materializeArgv(history);
      const snapshot = [...argv];
      const result = preSplitArgv(argv);
      const inputMutated = !arraysEqual(argv, snapshot);
      const tailPreservedVerbatim =
        result.kind !== "passthrough"
          ? true
          : isVerbatimSuffix(
              snapshot,
              result.target.kind === "run"
                ? result.target.commandArgs
                : result.target.passthroughArgs,
            );
      observe("split", {
        result,
        inputMutated,
        tailPreservedVerbatim,
      } satisfies ObservedArgv);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, modelOut) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `preSplitArgv threw: ${String(errorObs.value)}`, "no-throw", {
        actual: errorObs.value,
        expected: null,
      });
    }
    const actual = observations.find((obs) => obs.checkpoint === "split")?.value as
      | ObservedArgv
      | undefined;
    return (
      differs(
        "split",
        "input-immutability",
        actual?.inputMutated,
        false,
        "preSplitArgv mutated caller argv array",
      ) ??
      differs(
        "split",
        "tail-verbatim-suffix",
        actual?.tailPreservedVerbatim,
        true,
        "passthrough tail is not a verbatim suffix of argv",
      ) ??
      differs(
        "split",
        "split-result",
        actual?.result,
        modelOut.expected,
        "preSplitArgv result differs from independent reference splitter",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-mutated-passthrough-tail",
      law: "split-result",
      history: { constructed: "adb-no-sep-with-dash-s" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "split") return obs;
          const observed = obs.value as ObservedArgv;
          if (observed.result.kind !== "passthrough" || observed.result.target.kind !== "adb") {
            return obs;
          }
          return {
            ...obs,
            value: {
              ...observed,
              result: {
                ...observed.result,
                target: {
                  ...observed.result.target,
                  passthroughArgs: observed.result.target.passthroughArgs.slice(2),
                },
              },
            },
          };
        }),
    },
    {
      name: "rejects-consumed-ad-device-without-separator",
      law: "split-result",
      history: { constructed: "ad-no-sep-preserves-device" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "split") return obs;
          const observed = obs.value as ObservedArgv;
          if (observed.result.kind !== "passthrough" || observed.result.target.kind !== "ad") {
            return obs;
          }
          return {
            ...obs,
            value: {
              ...observed,
              result: {
                ...observed.result,
                target: {
                  ...observed.result.target,
                  device: "other",
                  passthroughArgs: observed.result.target.passthroughArgs.slice(2),
                },
              },
            },
          };
        }),
    },
    {
      name: "rejects-swallowed-parse-error",
      law: "split-result",
      history: { constructed: "invalid-run-flag-error" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "split") return obs;
          const observed = obs.value as ObservedArgv;
          return {
            ...obs,
            value: {
              ...observed,
              result: { kind: "cli", argv: [], jsonHint: true },
            },
          };
        }),
    },
  ],
});
