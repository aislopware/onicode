export interface GlobalCliFlags {
  readonly hub?: string | undefined;
  readonly profile?: string | undefined;
  readonly token?: string | undefined;
  readonly local: boolean;
  readonly noAutoStart: boolean;
  readonly json: boolean;
}

export interface RunSelectorFlags {
  readonly platform?: string | undefined;
  readonly kind?: string | undefined;
  readonly class?: string | undefined;
  readonly model?: string | undefined;
  readonly minOs?: number | undefined;
  readonly os?: string | undefined;
  readonly device?: string | undefined;
  readonly minutes?: number | undefined;
  readonly sticky?: boolean | undefined;
  readonly wait?: number | undefined;
  readonly purpose?: string | undefined;
  readonly agentDevice: boolean;
  readonly mode?: "slim" | "full" | undefined;
  readonly except: ReadonlyArray<string>;
  readonly baseline?: string | undefined;
  readonly imageTag?: string | undefined;
  readonly requires: ReadonlyArray<string>;
  readonly ephemeral: boolean;
  readonly runId?: string | undefined;
  readonly label?: string | undefined;
  readonly leaseId?: string | undefined;
  readonly requester?: string | undefined;
  readonly excludeDevices: ReadonlyArray<string>;
  readonly stopOnRelease: boolean;
  readonly connect: boolean;
}

type ToolPassthroughKind = "adb" | "simctl" | "ad";

export type PreSplitPassthrough =
  | {
      readonly kind: ToolPassthroughKind;
      readonly globalFlags: GlobalCliFlags;
      readonly lease?: string | undefined;
      readonly device?: string | undefined;
      readonly passthroughArgs: ReadonlyArray<string>;
      readonly helpRequested: boolean;
    }
  | {
      readonly kind: "run";
      readonly globalFlags: GlobalCliFlags;
      readonly selector: RunSelectorFlags;
      readonly commandArgs: ReadonlyArray<string>;
      readonly helpRequested: boolean;
    };

type PreSplitResult =
  | {
      readonly kind: "cli";
      readonly argv: ReadonlyArray<string>;
      readonly jsonHint: boolean;
    }
  | {
      readonly kind: "passthrough";
      readonly target: PreSplitPassthrough;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly hint?: string | undefined;
      readonly json: boolean;
    };

interface MutableGlobalFlags {
  hub?: string | undefined;
  profile?: string | undefined;
  token?: string | undefined;
  local: boolean;
  noAutoStart: boolean;
  json: boolean;
}

interface MutableRunSelector {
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

const DEFAULT_GLOBAL_FLAGS = (): MutableGlobalFlags => ({
  local: false,
  noAutoStart: false,
  json: false,
});

const DEFAULT_RUN_SELECTOR = (): MutableRunSelector => ({
  agentDevice: false,
  except: [],
  requires: [],
  ephemeral: false,
  excludeDevices: [],
  stopOnRelease: false,
  connect: false,
});

const GLOBAL_VALUE_FLAGS = new Set(["--hub", "--profile", "--token"]);

export const splitCommaValues = (values: ReadonlyArray<string>): Array<string> => {
  const out: Array<string> = [];
  for (const item of values) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
};

const splitFlagToken = (
  token: string,
): readonly [flag: string, inlineValue: string | undefined] => {
  const eq = token.indexOf("=");
  if (eq > 0) {
    return [token.slice(0, eq), token.slice(eq + 1)];
  }
  return [token, undefined];
};

type FlagParseOutcome =
  | { readonly matched: false }
  | { readonly matched: true; readonly nextIndex: number }
  | { readonly matched: true; readonly error: string };

const consumeValue = (
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
  inlineValue: string | undefined,
):
  | { readonly ok: true; readonly value: string; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string } => {
  if (inlineValue !== undefined) {
    return { ok: true, value: inlineValue, nextIndex: index + 1 };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    return { ok: false, error: `Flag ${flag} requires a value` };
  }
  return { ok: true, value: next, nextIndex: index + 2 };
};

const parseIntValue = (
  flag: string,
  raw: string,
  min: number,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } => {
  if (!/^-?\d+$/.test(raw.trim())) {
    return { ok: false, error: `Flag ${flag} expects an integer, got '${raw}'` };
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) {
    return { ok: false, error: `Flag ${flag} must be an integer >= ${min}, got '${raw}'` };
  }
  return { ok: true, value: n };
};

const tryParseGlobalFlag = (
  argv: ReadonlyArray<string>,
  index: number,
  flags: MutableGlobalFlags,
): FlagParseOutcome => {
  const token = argv[index];
  if (token === undefined) return { matched: false };
  const [name, inlineValue] = splitFlagToken(token);

  if (GLOBAL_VALUE_FLAGS.has(name)) {
    const val = consumeValue(argv, index, name, inlineValue);
    if (!val.ok) return { matched: true, error: val.error };
    if (name === "--hub") flags.hub = val.value;
    else if (name === "--profile") flags.profile = val.value;
    else flags.token = val.value;
    return { matched: true, nextIndex: val.nextIndex };
  }

  switch (name) {
    case "--local":
      flags.local = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--no-local":
      flags.local = false;
      return { matched: true, nextIndex: index + 1 };
    case "--no-auto-start":
      flags.noAutoStart = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--auto-start":
      flags.noAutoStart = false;
      return { matched: true, nextIndex: index + 1 };
    case "--json":
      flags.json = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--no-json":
      flags.json = false;
      return { matched: true, nextIndex: index + 1 };
    default:
      return { matched: false };
  }
};

const detectJsonHint = (argv: ReadonlyArray<string>): boolean => {
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") break;
    if (tok === "--json" || tok === "--json=true") json = true;
    else if (tok === "--no-json" || tok === "--json=false") json = false;
  }
  return json;
};

const parseToolPassthrough = (
  kind: ToolPassthroughKind,
  tail: ReadonlyArray<string>,
  globalFlags: MutableGlobalFlags,
): PreSplitResult => {
  const separatorIdx = tail.indexOf("--");
  let lease: string | undefined;
  let device: string | undefined;
  let helpRequested = false;

  if (separatorIdx >= 0) {
    const beforeSep = tail.slice(0, separatorIdx);
    const afterSep = tail.slice(separatorIdx + 1);
    let i = 0;
    while (i < beforeSep.length) {
      const tok = beforeSep[i]!;
      if (tok === "-h" || tok === "--help") {
        helpRequested = true;
        i += 1;
        continue;
      }
      const g = tryParseGlobalFlag(beforeSep, i, globalFlags);
      if (g.matched) {
        if ("error" in g) return { kind: "error", message: g.error, json: globalFlags.json };
        i = g.nextIndex;
        continue;
      }
      const [name, inlineValue] = splitFlagToken(tok);
      if (name === "--lease" || name === "-l") {
        const val = consumeValue(beforeSep, i, name, inlineValue);
        if (!val.ok) return { kind: "error", message: val.error, json: globalFlags.json };
        lease = val.value;
        i = val.nextIndex;
        continue;
      }
      if (name === "--device" || name === "-d") {
        const val = consumeValue(beforeSep, i, name, inlineValue);
        if (!val.ok) return { kind: "error", message: val.error, json: globalFlags.json };
        device = val.value;
        i = val.nextIndex;
        continue;
      }
      return {
        kind: "error",
        message: `Unrecognized option '${tok}' before '--' for 'farm ${kind}'`,
        hint: `Place ${kind} flags after '--', e.g. 'farm ${kind} -- ${tok} ...'`,
        json: globalFlags.json,
      };
    }
    return {
      kind: "passthrough",
      target: {
        kind,
        globalFlags,
        ...(lease !== undefined ? { lease } : {}),
        ...(device !== undefined ? { device } : {}),
        passthroughArgs: afterSep,
        helpRequested,
      },
    };
  }

  let i = 0;
  while (i < tail.length) {
    const tok = tail[i]!;
    if (tok === "-h" || tok === "--help") {
      helpRequested = true;
      i += 1;
      continue;
    }
    const g = tryParseGlobalFlag(tail, i, globalFlags);
    if (g.matched) {
      if ("error" in g) return { kind: "error", message: g.error, json: globalFlags.json };
      i = g.nextIndex;
      continue;
    }
    const [name, inlineValue] = splitFlagToken(tok);
    if (name === "--lease" || name === "-l") {
      const val = consumeValue(tail, i, name, inlineValue);
      if (!val.ok) return { kind: "error", message: val.error, json: globalFlags.json };
      lease = val.value;
      i = val.nextIndex;
      continue;
    }
    // Leave `--device` untouched on `farm ad` when no `--` separator is present so
    // `Passthrough.buildAdArgs` can reject or handle agent-device targeting flags directly.
    if (kind !== "ad" && name === "--device") {
      const val = consumeValue(tail, i, name, inlineValue);
      if (!val.ok) return { kind: "error", message: val.error, json: globalFlags.json };
      device = val.value;
      i = val.nextIndex;
      continue;
    }
    break;
  }

  return {
    kind: "passthrough",
    target: {
      kind,
      globalFlags,
      ...(lease !== undefined ? { lease } : {}),
      ...(device !== undefined ? { device } : {}),
      passthroughArgs: tail.slice(i),
      helpRequested,
    },
  };
};

const tryParseRunFlag = (
  tokens: ReadonlyArray<string>,
  index: number,
  selector: MutableRunSelector,
): FlagParseOutcome => {
  const token = tokens[index];
  if (token === undefined) return { matched: false };
  const [name, inlineValue] = splitFlagToken(token);

  switch (name) {
    case "--platform":
    case "-p": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.platform = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--kind":
    case "-k": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.kind = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--class": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.class = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--model":
    case "-m": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.model = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--min-os": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      const parsed = parseIntValue(name, val.value, 0);
      if (!parsed.ok) return { matched: true, error: parsed.error };
      selector.minOs = parsed.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--os": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.os = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--device":
    case "-d": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.device = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--minutes":
    case "-t": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      const parsed = parseIntValue(name, val.value, 1);
      if (!parsed.ok) return { matched: true, error: parsed.error };
      selector.minutes = parsed.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--sticky":
      selector.sticky = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--no-sticky":
      selector.sticky = false;
      return { matched: true, nextIndex: index + 1 };
    case "--wait":
    case "-w": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      const parsed = parseIntValue(name, val.value, 0);
      if (!parsed.ok) return { matched: true, error: parsed.error };
      selector.wait = parsed.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--purpose": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.purpose = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--agent-device":
      selector.agentDevice = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--mode": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      const lower = val.value.trim().toLowerCase();
      if (lower !== "slim" && lower !== "full") {
        return { matched: true, error: `Flag --mode expects 'slim' or 'full', got '${val.value}'` };
      }
      selector.mode = lower;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--except": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.except.push(...splitCommaValues([val.value]));
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--baseline": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.baseline = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--image-tag": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.imageTag = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--requires": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.requires.push(...splitCommaValues([val.value]));
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--ephemeral":
      selector.ephemeral = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--run-id": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.runId = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--label": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.label = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--lease-id": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.leaseId = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--requester": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.requester = val.value;
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--exclude-device": {
      const val = consumeValue(tokens, index, name, inlineValue);
      if (!val.ok) return { matched: true, error: val.error };
      selector.excludeDevices.push(...splitCommaValues([val.value]));
      return { matched: true, nextIndex: val.nextIndex };
    }
    case "--stop":
      selector.stopOnRelease = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    case "--connect":
      selector.connect = inlineValue === undefined ? true : inlineValue !== "false";
      return { matched: true, nextIndex: index + 1 };
    default:
      return { matched: false };
  }
};

const parseRunPassthrough = (
  tail: ReadonlyArray<string>,
  globalFlags: MutableGlobalFlags,
): PreSplitResult => {
  const selector = DEFAULT_RUN_SELECTOR();
  const separatorIdx = tail.indexOf("--");
  let helpRequested = false;

  if (separatorIdx >= 0) {
    const beforeSep = tail.slice(0, separatorIdx);
    const afterSep = tail.slice(separatorIdx + 1);
    let i = 0;
    while (i < beforeSep.length) {
      const tok = beforeSep[i]!;
      if (tok === "-h" || tok === "--help") {
        helpRequested = true;
        i += 1;
        continue;
      }
      const g = tryParseGlobalFlag(beforeSep, i, globalFlags);
      if (g.matched) {
        if ("error" in g) return { kind: "error", message: g.error, json: globalFlags.json };
        i = g.nextIndex;
        continue;
      }
      const r = tryParseRunFlag(beforeSep, i, selector);
      if (r.matched) {
        if ("error" in r) return { kind: "error", message: r.error, json: globalFlags.json };
        i = r.nextIndex;
        continue;
      }
      return {
        kind: "error",
        message: `Unrecognized option '${tok}' before '--' for 'farm run'`,
        hint: `Place command arguments after '--', e.g. 'farm run -- ${tok} ...'`,
        json: globalFlags.json,
      };
    }
    return {
      kind: "passthrough",
      target: {
        kind: "run",
        globalFlags,
        selector,
        commandArgs: afterSep,
        helpRequested,
      },
    };
  }

  let i = 0;
  while (i < tail.length) {
    const tok = tail[i]!;
    if (tok === "-h" || tok === "--help") {
      helpRequested = true;
      i += 1;
      continue;
    }
    const g = tryParseGlobalFlag(tail, i, globalFlags);
    if (g.matched) {
      if ("error" in g) return { kind: "error", message: g.error, json: globalFlags.json };
      i = g.nextIndex;
      continue;
    }
    const r = tryParseRunFlag(tail, i, selector);
    if (r.matched) {
      if ("error" in r) return { kind: "error", message: r.error, json: globalFlags.json };
      i = r.nextIndex;
      continue;
    }
    if (tok.startsWith("-")) {
      return {
        kind: "error",
        message: `Unrecognized option '${tok}' for 'farm run'`,
        hint: "Use '--' before the command to pass flags to it",
        json: globalFlags.json,
      };
    }
    break;
  }

  return {
    kind: "passthrough",
    target: {
      kind: "run",
      globalFlags,
      selector,
      commandArgs: tail.slice(i),
      helpRequested,
    },
  };
};

/**
 * Splits argv before `effect/cli` runs so `adb`, `simctl`, `ad`, and `run` keep their
 * passthrough tails verbatim without option parsing collisions.
 */
export const preSplitArgv = (argv: ReadonlyArray<string>): PreSplitResult => {
  const globalFlags = DEFAULT_GLOBAL_FLAGS();
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === "--") {
      return { kind: "cli", argv, jsonHint: detectJsonHint(argv) };
    }
    if (tok === "-h" || tok === "--help" || tok === "-V" || tok === "--version") {
      return { kind: "cli", argv, jsonHint: detectJsonHint(argv) };
    }
    const g = tryParseGlobalFlag(argv, i, globalFlags);
    if (g.matched) {
      if ("error" in g) {
        return { kind: "error", message: g.error, json: globalFlags.json || detectJsonHint(argv) };
      }
      i = g.nextIndex;
      continue;
    }
    if (tok.startsWith("-")) {
      return { kind: "cli", argv, jsonHint: detectJsonHint(argv) };
    }
    break;
  }

  const subcommand = argv[i];
  if (subcommand === undefined) {
    return { kind: "cli", argv, jsonHint: globalFlags.json };
  }
  const tail = argv.slice(i + 1);
  if (subcommand === "adb" || subcommand === "simctl" || subcommand === "ad") {
    return parseToolPassthrough(subcommand, tail, globalFlags);
  }
  if (subcommand === "run") {
    return parseRunPassthrough(tail, globalFlags);
  }
  return { kind: "cli", argv, jsonHint: globalFlags.json || detectJsonHint(argv) };
};
