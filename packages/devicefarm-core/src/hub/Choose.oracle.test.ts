// Behavioral oracles for `Choose.ts` (fleet filtering + deterministic ranking) and `AdPolicy.ts` /
// agent-device boundary enforcement (`pinRpc`, `buildAdArgs`, `rewritePreflightUploadUrl`).
import {
  AD_BLOCKED_FLAGS,
  AD_BLOCKED_SHORT_FLAGS,
  AD_BLOCKED_SUBCOMMANDS,
  AD_CREDENTIAL_HEADERS,
  AD_RPC_METHODS,
  TARGETING_FLAGS,
} from "@onicode/devicefarm-contracts/agentDevice";
import {
  NO_CAPABILITIES,
  type DeviceCapabilities,
  type DeviceInfo,
  type DeviceKind,
  type DeviceState,
  type DriverKind,
  type Platform,
} from "@onicode/devicefarm-contracts/domain";
import type { LeaseRequest } from "@onicode/devicefarm-contracts/views";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import * as Result from "effect/Result";
import fc from "fast-check";

import { buildAdArgs } from "../client/Passthrough.ts";
import { type Pin, pinRpc } from "./AdPolicy.ts";
import { rewritePreflightUploadUrl } from "./AgentDeviceProxy.ts";
import { type Affinity, choose, refusalReason } from "./Choose.ts";
import type { DevEntry } from "./model.ts";

const U32_MAX = 0xffff_ffff;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const asciiLower = (raw: string): string => raw.replace(/[A-Z]/g, (c) => c.toLowerCase());
const compareAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

interface DeviceSpec {
  readonly agent: string;
  readonly online: boolean;
  readonly disabled: boolean;
  readonly platform: Platform;
  readonly kind: DeviceKind;
  readonly driver: DriverKind | undefined;
  readonly model: string;
  readonly os_version: string;
  readonly deviceClass: string | undefined;
  readonly state: DeviceState;
  readonly detail: string | undefined;
  readonly tags: ReadonlyArray<string>;
  readonly capabilities: DeviceCapabilities;
  readonly imageTagProp: string | undefined;
}

interface RequestSpec {
  readonly platform: string | null;
  readonly kind: string | null;
  readonly deviceClass: string | null;
  readonly model: string | null;
  readonly min_os: number | null;
  readonly os: string | null;
  readonly device: string | null;
  readonly exclude_devices: ReadonlyArray<string>;
  readonly image_tag: string | null;
  readonly agent_device: boolean;
  readonly requires: ReadonlyArray<string>;
}

interface ChooseHistory {
  readonly fleet: ReadonlyArray<DeviceSpec>;
  readonly agentAdCaps: ReadonlyArray<readonly [string, boolean]>;
  readonly drainedAgents: ReadonlyArray<string>;
  readonly busyLeases: ReadonlyArray<readonly [string, string]>;
  readonly affinity: ReadonlyArray<Affinity>;
  readonly me: string;
  readonly sticky: boolean;
  readonly request: RequestSpec;
}

interface ChooseObservation {
  readonly refusals: Readonly<Record<string, string | null>>;
  readonly chosen: readonly [string, boolean] | null;
  readonly reversedMatches: boolean;
  readonly rotatedMatches: boolean;
  readonly selectedIsEligible: boolean;
}

const toDevEntry = (spec: DeviceSpec, index: number): DevEntry => {
  const id = `dev-${index}`;
  const info: DeviceInfo = {
    id,
    platform: spec.platform,
    kind: spec.kind,
    ...(spec.driver !== undefined ? { driver: spec.driver } : {}),
    serial: `SER-${index}`,
    model: spec.model,
    name: `name-${index}`,
    os_version: spec.os_version,
    ...(spec.deviceClass !== undefined ? { class: spec.deviceClass } : {}),
    state: spec.state,
    ...(spec.detail !== undefined ? { detail: spec.detail } : {}),
    tags: [...spec.tags],
    capabilities: spec.capabilities,
    props: spec.imageTagProp !== undefined ? { image_tag: spec.imageTagProp } : {},
  };
  return {
    info,
    agent: spec.agent,
    online: spec.online,
    disabled: spec.disabled,
    adbPort: spec.platform === "android" ? 15000 + index : null,
  };
};

const toLeaseRequest = (req: RequestSpec, sticky: boolean): LeaseRequest => ({
  platform: req.platform,
  kind: req.kind,
  class: req.deviceClass,
  model: req.model,
  min_os: req.min_os,
  os: req.os,
  device: req.device,
  minutes: null,
  sticky,
  wait: null,
  purpose: null,
  agent_device: req.agent_device,
  mode: null,
  except: [],
  baseline: null,
  image_tag: req.image_tag,
  requires: [...req.requires],
  ephemeral: false,
  run_id: null,
  label: null,
  lease_id: null,
  requester: null,
  exclude_devices: [...req.exclude_devices],
});

// Independent reference version parser and matcher.
function parseVerRef(text: string): readonly [number, number, number, number] | undefined {
  const match = /[0-9][0-9.]*/.exec(text);
  if (match === null) return undefined;
  const run = match[0].replace(/\.+$/, "");
  const parts = run.split(".").filter((p) => p.length > 0);
  const readPart = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n <= U32_MAX ? n : undefined;
  };
  const major = readPart(parts[0]);
  if (major === undefined) return undefined;
  const minor = readPart(parts[1]);
  const patch = readPart(parts[2]);
  const depth = 1 + (minor === undefined ? 0 : 1) + (patch === undefined ? 0 : 1);
  return [major, minor ?? 0, patch ?? 0, depth];
}

function cmpTuple(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function upperRef(v: readonly [number, number, number, number]): readonly [number, number, number] {
  if (v[3] === 1) return [v[0], U32_MAX, U32_MAX];
  if (v[3] === 2) return [v[0], v[1], U32_MAX];
  return [v[0], v[1], v[2]];
}

function osMatchesRef(actual: string, expr: string): boolean {
  const av = parseVerRef(actual);
  if (av === undefined) return false;
  const actualTuple: readonly [number, number, number] = [av[0], av[1], av[2]];
  for (const rawClause of expr.split(",")) {
    const clause = rawClause.trim();
    if (clause === "") continue;
    const incIdx = clause.indexOf("..=");
    const excIdx = incIdx < 0 ? clause.indexOf("..") : -1;
    let ok = false;
    if (incIdx >= 0) {
      const lo = parseVerRef(clause.slice(0, incIdx));
      const hi = parseVerRef(clause.slice(incIdx + 3));
      ok =
        lo !== undefined &&
        hi !== undefined &&
        cmpTuple(actualTuple, [lo[0], lo[1], lo[2]]) >= 0 &&
        cmpTuple(actualTuple, upperRef(hi)) <= 0;
    } else if (excIdx >= 0) {
      const lo = parseVerRef(clause.slice(0, excIdx));
      const hi = parseVerRef(clause.slice(excIdx + 2));
      ok =
        lo !== undefined &&
        hi !== undefined &&
        cmpTuple(actualTuple, [lo[0], lo[1], lo[2]]) >= 0 &&
        cmpTuple(actualTuple, [hi[0], hi[1], hi[2]]) < 0;
    } else if (clause.startsWith(">=")) {
      const v = parseVerRef(clause.slice(2));
      ok = v !== undefined && cmpTuple(actualTuple, [v[0], v[1], v[2]]) >= 0;
    } else if (clause.startsWith("<=")) {
      const v = parseVerRef(clause.slice(2));
      ok = v !== undefined && cmpTuple(actualTuple, upperRef(v)) <= 0;
    } else if (clause.startsWith(">")) {
      const v = parseVerRef(clause.slice(1));
      ok = v !== undefined && cmpTuple(actualTuple, [v[0], v[1], v[2]]) > 0;
    } else if (clause.startsWith("<")) {
      const v = parseVerRef(clause.slice(1));
      ok = v !== undefined && cmpTuple(actualTuple, [v[0], v[1], v[2]]) < 0;
    } else {
      const clean = clause.startsWith("==")
        ? clause.slice(2)
        : clause.startsWith("=")
          ? clause.slice(1)
          : clause;
      const v = parseVerRef(clean);
      ok =
        v !== undefined &&
        (v[3] === 1
          ? av[0] === v[0]
          : v[3] === 2
            ? av[0] === v[0] && av[1] === v[1]
            : cmpTuple(actualTuple, [v[0], v[1], v[2]]) === 0);
    }
    if (!ok) return false;
  }
  return true;
}

function parseKindRef(raw: string): DeviceKind | undefined {
  const lower = asciiLower(raw);
  if (lower === "real" || lower === "physical") return "real";
  if (lower === "virtual" || lower === "simulator" || lower === "emulator") return "virtual";
  return undefined;
}

function effectiveCapsRef(entry: DevEntry, agentAdCap: boolean): DeviceCapabilities {
  const own = entry.info.capabilities;
  const empty = !own.adb && !own.agent_device && !own.stream && !own.mjpeg && !own.screenshot;
  const base: DeviceCapabilities = empty
    ? { ...own, adb: entry.info.platform === "android", screenshot: true }
    : own;
  return agentAdCap ? { ...base, agent_device: true } : base;
}

function hasCapRef(caps: DeviceCapabilities, name: string): boolean {
  switch (asciiLower(name)) {
    case "adb":
      return caps.adb;
    case "agent-device":
    case "agent_device":
      return caps.agent_device;
    case "stream":
    case "avcc":
    case "video":
      return caps.stream;
    case "mjpeg":
      return caps.mjpeg;
    case "screenshot":
      return caps.screenshot;
    default:
      return false;
  }
}

function refusalReasonRef(
  entry: DevEntry,
  agentAdCap: boolean,
  drained: ReadonlySet<string>,
  busy: ReadonlyMap<string, string>,
  req: RequestSpec,
): string | null {
  const info = entry.info;
  if (!entry.online) return "offline";
  if (entry.disabled) return "disabled";
  if (info.state === "stopped" && info.kind !== "virtual") return "stopped";
  if (info.state === "unavailable") return info.detail ?? "unavailable";
  if (req.platform !== null && asciiLower(req.platform) !== asciiLower(info.platform)) {
    return `platform ${info.platform}`;
  }
  if (req.kind !== null && parseKindRef(req.kind) !== info.kind) {
    return `kind ${info.kind}`;
  }
  if (
    req.deviceClass !== null &&
    !(info.class !== undefined && asciiLower(info.class) === asciiLower(req.deviceClass))
  ) {
    return `class ${info.class ?? "unspecified"}`;
  }
  if (
    req.device !== null &&
    req.device !== info.id &&
    req.device !== info.serial &&
    req.device !== info.name
  ) {
    return "different device";
  }
  if (req.exclude_devices.some((ex) => ex === info.id || ex === info.serial || ex === info.name)) {
    return "excluded by request";
  }
  if (req.model !== null) {
    const needle = req.model.toLowerCase();
    if (!info.model.toLowerCase().includes(needle) && !info.name.toLowerCase().includes(needle)) {
      return `model ${info.model}`;
    }
  }
  if (req.min_os !== null && (parseVerRef(info.os_version)?.[0] ?? 0) < req.min_os) {
    return `os ${info.os_version} < ${req.min_os}`;
  }
  if (req.os !== null && !osMatchesRef(info.os_version, req.os)) {
    return `os ${info.os_version} != ${req.os}`;
  }
  if (req.image_tag !== null) {
    const target = asciiLower(req.image_tag);
    const prop = info.props.image_tag;
    const hasProp = prop !== undefined && asciiLower(prop) === target;
    const hasTag = info.tags.some((t) => asciiLower(t) === target);
    if (!hasProp && !hasTag) return `missing image_tag ${req.image_tag}`;
  }
  const caps = effectiveCapsRef(entry, agentAdCap);
  if (req.agent_device && req.device === null && !caps.agent_device) {
    return "missing capability agent-device";
  }
  for (const need of req.requires) {
    const ok =
      hasCapRef(caps, need) ||
      info.tags.some((t) => asciiLower(t) === asciiLower(need)) ||
      (info.driver !== undefined && asciiLower(info.driver) === asciiLower(need));
    if (!ok) return `missing requirement ${need}`;
  }
  if (drained.has(entry.agent)) return `agent '${entry.agent}' is drained`;
  const holder = busy.get(info.id);
  if (holder !== undefined) return `leased by ${holder}`;
  return null;
}

function runChooseReferenceModel(history: ChooseHistory): {
  readonly expected: ChooseObservation;
  readonly reached: ReadonlySet<string>;
} {
  const entries = history.fleet.map(toDevEntry);
  const agentAdMap = new Map(history.agentAdCaps);
  const drained = new Set(history.drainedAgents);
  const busy = new Map(history.busyLeases);
  const reached = new Set<string>();

  const refusals: Record<string, string | null> = {};
  const eligible: Array<DevEntry> = [];

  for (const entry of entries) {
    const agentAd = agentAdMap.get(entry.agent) ?? false;
    const reason = refusalReasonRef(entry, agentAd, drained, busy, history.request);
    refusals[entry.info.id] = reason;
    if (reason === null) {
      eligible.push(entry);
      if (entry.info.state === "stopped" && entry.info.kind === "virtual") {
        reached.add("stopped-virtual-eligible");
      }
      if (history.request.os !== null) {
        reached.add("os-range-and-clause-matched");
      }
      if (
        history.request.agent_device &&
        history.request.device !== null &&
        !effectiveCapsRef(entry, agentAd).agent_device
      ) {
        reached.add("explicit-device-bypasses-agent-device-cap");
      }
    } else {
      reached.add("ineligible-filtered-out");
    }
  }

  const freeIds = eligible.map((e) => e.info.id);
  if (freeIds.length === 0) {
    reached.add("none-eligible");
    return {
      expected: {
        refusals,
        chosen: null,
        reversedMatches: true,
        rotatedMatches: true,
        selectedIsEligible: true,
      },
      reached,
    };
  }

  const mine = new Map<string, number>();
  const others = new Map<string, number>();
  const uses = new Map<string, number>();
  for (const row of history.affinity) {
    uses.set(row.device_id, (uses.get(row.device_id) ?? 0) + row.uses);
    const map = row.principal === history.me ? mine : others;
    map.set(row.device_id, Math.max(map.get(row.device_id) ?? 0, row.last_used));
  }

  let chosen: readonly [string, boolean];
  if (history.sticky) {
    const myEligible = freeIds
      .filter((id) => mine.has(id))
      .map((id) => [mine.get(id)!, id] as const)
      .sort((a, b) => (b[0] !== a[0] ? b[0] - a[0] : compareAscii(a[1], b[1])));
    if (myEligible.length > 0) {
      chosen = [myEligible[0]![1], true];
      reached.add("sticky-hit");
      const topLast = myEligible[0]![0];
      if (myEligible.filter((item) => item[0] === topLast).length >= 2) {
        reached.add("sticky-tie-broken-by-id");
      }
      return {
        expected: {
          refusals,
          chosen,
          reversedMatches: true,
          rotatedMatches: true,
          selectedIsEligible: true,
        },
        reached,
      };
    }
  }

  const ranked = [...freeIds].sort((a, b) => {
    const o = (others.get(a) ?? 0) - (others.get(b) ?? 0);
    if (o !== 0) return o;
    const u = (uses.get(a) ?? 0) - (uses.get(b) ?? 0);
    return u !== 0 ? u : compareAscii(a, b);
  });
  chosen = [ranked[0]!, false];

  const distinctOthers = new Set(freeIds.map((id) => others.get(id) ?? 0));
  if (distinctOthers.size >= 2) {
    reached.add("fallback-least-recently-used-by-others");
  }
  const minOthers = others.get(ranked[0]!) ?? 0;
  const tiedAtMinOthers = freeIds.filter((id) => (others.get(id) ?? 0) === minOthers);
  const distinctUsesAmongTied = new Set(tiedAtMinOthers.map((id) => uses.get(id) ?? 0));
  if (distinctUsesAmongTied.size >= 2) {
    reached.add("fallback-least-total-uses");
  }

  return {
    expected: {
      refusals,
      chosen,
      reversedMatches: true,
      rotatedMatches: true,
      selectedIsEligible: true,
    },
    reached,
  };
}

const capsArb: fc.Arbitrary<DeviceCapabilities> = fc.oneof(
  fc.record({
    adb: fc.constant(false),
    agent_device: fc.constant(false),
    stream: fc.constant(false),
    mjpeg: fc.constant(false),
    screenshot: fc.constant(false),
  }),
  fc.record({
    adb: fc.boolean(),
    agent_device: fc.boolean(),
    stream: fc.boolean(),
    mjpeg: fc.boolean(),
    screenshot: fc.boolean(),
  }),
);

const deviceSpecArb: fc.Arbitrary<DeviceSpec> = fc.record({
  agent: fc.constantFrom("agent-a", "agent-b"),
  online: fc.boolean(),
  disabled: fc.boolean(),
  platform: fc.constantFrom("android" as const, "ios" as const),
  kind: fc.constantFrom("real" as const, "virtual" as const),
  driver: fc.constantFrom(
    "android-usb" as const,
    "android-emulator" as const,
    "ios-simulator" as const,
    "vphone" as const,
    undefined,
  ),
  model: fc.constantFrom("Pixel 9", "iPhone 16", "iPad Air"),
  os_version: fc.constantFrom("15.1", "Android 14.0", "iOS 17.1", "iOS 18.5", "17.2.1", "unknown"),
  deviceClass: fc.constantFrom("phone", "tablet", undefined),
  state: fc.constantFrom("ready" as const, "stopped" as const, "unavailable" as const),
  detail: fc.constantFrom("boot loop", undefined),
  tags: fc.subarray(["gpu", "canary", "release-42"], { maxLength: 2 }),
  capabilities: capsArb,
  imageTagProp: fc.constantFrom("release-42", "nightly", undefined),
});

const requestSpecArb: fc.Arbitrary<RequestSpec> = fc.record({
  platform: fc.constantFrom(null, "android", "IOS"),
  kind: fc.constantFrom(null, "real", "physical", "virtual", "simulator", "bogus"),
  deviceClass: fc.constantFrom(null, "phone", "TABLET"),
  model: fc.constantFrom(null, "pixel", "iphone"),
  min_os: fc.constantFrom(null, 15, 18),
  os: fc.constantFrom(null, "18", ">=17, <19", ">=18, <19", "15..=18", "14..16"),
  device: fc.constantFrom(null, "dev-0", "SER-1", "name-2"),
  exclude_devices: fc.subarray(["dev-0", "SER-1"], { maxLength: 1 }),
  image_tag: fc.constantFrom(null, "RELEASE-42", "nightly"),
  agent_device: fc.boolean(),
  requires: fc.subarray(["adb", "agent-device", "gpu", "ios-simulator"], { maxLength: 2 }),
});

const chooseHistoryArb: fc.Arbitrary<ChooseHistory> = fc.record({
  fleet: fc.array(deviceSpecArb, { minLength: 1, maxLength: 6 }),
  agentAdCaps: fc.array(fc.tuple(fc.constantFrom("agent-a", "agent-b"), fc.boolean()), {
    minLength: 0,
    maxLength: 2,
  }),
  drainedAgents: fc.subarray(["agent-a", "agent-b"], { maxLength: 1 }),
  busyLeases: fc.array(
    fc.tuple(fc.constantFrom("dev-0", "dev-1", "dev-2"), fc.constantFrom("bob", "ci")),
    { maxLength: 2 },
  ),
  affinity: fc.array(
    fc.record({
      principal: fc.constantFrom("alice", "bob", "ci"),
      device_id: fc.constantFrom("dev-0", "dev-1", "dev-2", "dev-3", "dev-4"),
      last_used: fc.constantFrom(100, 200, 400, 500, 900),
      uses: fc.integer({ min: 1, max: 10 }),
    }),
    { maxLength: 8 },
  ),
  me: fc.constant("alice"),
  sticky: fc.boolean(),
  request: requestSpecArb,
});

const readyDeviceSpec = (overrides?: Partial<DeviceSpec>): DeviceSpec => ({
  agent: "agent-a",
  online: true,
  disabled: false,
  platform: "android",
  kind: "real",
  driver: "android-usb",
  model: "Pixel 9",
  os_version: "15.1",
  deviceClass: "phone",
  state: "ready",
  detail: undefined,
  tags: [],
  capabilities: { adb: true, agent_device: true, stream: true, mjpeg: true, screenshot: true },
  imageTagProp: undefined,
  ...overrides,
});

const openRequestSpec = (overrides?: Partial<RequestSpec>): RequestSpec => ({
  platform: null,
  kind: null,
  deviceClass: null,
  model: null,
  min_os: null,
  os: null,
  device: null,
  exclude_devices: [],
  image_tag: null,
  agent_device: false,
  requires: [],
  ...overrides,
});

oracleProperty({
  id: "devicefarm.choose",
  owns: [
    "src/hub/Choose.ts#choose",
    "src/hub/Choose.ts#refusalReason",
    "src/hub/Choose.ts#osMatches",
    "src/hub/Choose.ts#effectiveCapabilities",
  ],
  law: {
    statement:
      "For every device fleet, affinity history, and lease request, refusalReason filters ineligible devices in exact 16-check priority order, and choose never selects an ineligible device, is invariant to input order permutation, prefers the caller's most recently used eligible device (ties to smaller id) when sticky, and otherwise ranks by least recently used by others, then fewest total uses, then lexicographical id.",
    authority: "packages/devicefarm-core/src/hub/Choose.ts eligibility and ranking contract",
    limits: "Uses distinct fleet ids dev-0..dev-N and non-negative integer affinity timestamps.",
  },
  histories: {
    arbitrary: chooseHistoryArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "sticky-hit",
      "sticky-tie-broken-by-id",
      "fallback-least-recently-used-by-others",
      "fallback-least-total-uses",
      "stopped-virtual-eligible",
      "ineligible-filtered-out",
      "explicit-device-bypasses-agent-device-cap",
      "os-range-and-clause-matched",
      "none-eligible",
    ],
    constructed: [
      {
        name: "sticky-hit-and-tie-break",
        enters: ["sticky-hit", "sticky-tie-broken-by-id"],
        build: (): ChooseHistory => ({
          fleet: [readyDeviceSpec(), readyDeviceSpec(), readyDeviceSpec()],
          agentAdCaps: [],
          drainedAgents: [],
          busyLeases: [],
          affinity: [
            { principal: "alice", device_id: "dev-1", last_used: 500, uses: 1 },
            { principal: "alice", device_id: "dev-0", last_used: 500, uses: 3 },
            { principal: "bob", device_id: "dev-2", last_used: 900, uses: 1 },
          ],
          me: "alice",
          sticky: true,
          request: openRequestSpec(),
        }),
      },
      {
        name: "fallback-ranking-by-others-and-uses",
        enters: ["fallback-least-recently-used-by-others", "fallback-least-total-uses"],
        build: (): ChooseHistory => ({
          fleet: [readyDeviceSpec(), readyDeviceSpec(), readyDeviceSpec()],
          agentAdCaps: [],
          drainedAgents: [],
          busyLeases: [],
          affinity: [
            { principal: "bob", device_id: "dev-0", last_used: 400, uses: 1 },
            { principal: "alice", device_id: "dev-1", last_used: 900, uses: 5 },
            { principal: "alice", device_id: "dev-2", last_used: 900, uses: 2 },
          ],
          me: "alice",
          sticky: false,
          request: openRequestSpec(),
        }),
      },
      {
        name: "ineligible-devices-filtered-and-stopped-virtual-allowed",
        enters: [
          "stopped-virtual-eligible",
          "ineligible-filtered-out",
          "os-range-and-clause-matched",
        ],
        build: (): ChooseHistory => ({
          fleet: [
            readyDeviceSpec({ online: false }),
            readyDeviceSpec({ disabled: true }),
            readyDeviceSpec({ state: "stopped", kind: "real" }),
            readyDeviceSpec({
              platform: "ios",
              kind: "virtual",
              driver: "ios-simulator",
              state: "stopped",
              os_version: "iOS 18.5",
            }),
            readyDeviceSpec({
              platform: "ios",
              kind: "virtual",
              driver: "ios-simulator",
              state: "ready",
              os_version: "iOS 17.1",
            }),
          ],
          agentAdCaps: [],
          drainedAgents: [],
          busyLeases: [],
          affinity: [],
          me: "alice",
          sticky: true,
          request: openRequestSpec({ os: ">=18, <19" }),
        }),
      },
      {
        name: "explicit-device-bypasses-agent-device-cap",
        enters: ["explicit-device-bypasses-agent-device-cap", "ineligible-filtered-out"],
        build: (): ChooseHistory => ({
          fleet: [
            readyDeviceSpec({
              capabilities: { ...NO_CAPABILITIES, adb: true, screenshot: true },
            }),
            readyDeviceSpec(),
          ],
          agentAdCaps: [],
          drainedAgents: [],
          busyLeases: [],
          affinity: [],
          me: "alice",
          sticky: false,
          request: openRequestSpec({ agent_device: true, device: "dev-0" }),
        }),
      },
      {
        name: "all-devices-ineligible-returns-none",
        enters: ["ineligible-filtered-out", "none-eligible"],
        build: (): ChooseHistory => ({
          fleet: [readyDeviceSpec({ agent: "agent-a" }), readyDeviceSpec({ agent: "agent-b" })],
          agentAdCaps: [],
          drainedAgents: ["agent-a"],
          busyLeases: [["dev-1", "bob"]],
          affinity: [],
          me: "alice",
          sticky: true,
          request: openRequestSpec(),
        }),
      },
    ],
  },
  model: (history) => runChooseReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const entries = history.fleet.map(toDevEntry);
      const agentCapsMap = new Map<string, DeviceCapabilities>(
        history.agentAdCaps.map(([agent, ad]) => [agent, { ...NO_CAPABILITIES, agent_device: ad }]),
      );
      const drained = new Set(history.drainedAgents);
      const busy = new Map(history.busyLeases);
      const req = toLeaseRequest(history.request, history.sticky);

      const refusals: Record<string, string | null> = {};
      const free: Array<string> = [];
      for (const entry of entries) {
        const reason = refusalReason(entry, agentCapsMap.get(entry.agent), drained, busy, req);
        refusals[entry.info.id] = reason ?? null;
        if (reason === undefined) free.push(entry.info.id);
      }

      const chosen = choose(free, history.affinity, history.me, history.sticky);
      const reversed = choose([...free].reverse(), history.affinity, history.me, history.sticky);
      const rotated = choose(
        free.length > 1 ? [...free.slice(1), free[0]!] : [...free],
        history.affinity,
        history.me,
        history.sticky,
      );
      const eqPick = (
        a: readonly [string, boolean] | undefined,
        b: readonly [string, boolean] | undefined,
      ): boolean =>
        a === undefined && b === undefined
          ? true
          : a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1];

      observe("choose", {
        refusals,
        chosen: chosen === undefined ? null : [chosen[0], chosen[1]],
        reversedMatches: eqPick(chosen, reversed),
        rotatedMatches: eqPick(chosen, rotated),
        selectedIsEligible: chosen === undefined || refusals[chosen[0]] === null,
      } satisfies ChooseObservation);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, { expected }) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `Choose threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "choose")?.value as
      | ChooseObservation
      | undefined;
    return (
      differs("choose", "refusal-reasons", actual?.refusals, expected.refusals) ??
      differs("choose", "selected-eligible", actual?.selectedIsEligible, true) ??
      differs("choose", "chosen-device", actual?.chosen, expected.chosen) ??
      differs("choose", "permutation-invariance", actual?.reversedMatches, true) ??
      differs("choose", "permutation-invariance", actual?.rotatedMatches, true) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-selecting-ineligible-device",
      law: "chosen-device",
      history: { constructed: "ineligible-devices-filtered-and-stopped-virtual-allowed" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "choose"
            ? { ...obs, value: { ...(obs.value as ChooseObservation), chosen: ["dev-0", false] } }
            : obs,
        ),
    },
    {
      name: "rejects-broken-sticky-preference",
      law: "chosen-device",
      history: { constructed: "sticky-hit-and-tie-break" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "choose"
            ? { ...obs, value: { ...(obs.value as ChooseObservation), chosen: ["dev-1", true] } }
            : obs,
        ),
    },
    {
      name: "rejects-order-dependent-ranking",
      law: "permutation-invariance",
      history: { constructed: "fallback-ranking-by-others-and-uses" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "choose"
            ? { ...obs, value: { ...(obs.value as ChooseObservation), reversedMatches: false } }
            : obs,
        ),
    },
  ],
});

type AdPolicyCase =
  | {
      readonly case: "rpc";
      readonly pin: Pin;
      readonly mode: "valid" | "missing-params" | "non-object-flags" | "malformed-body";
      readonly method: string;
      readonly command: string;
      readonly hostileTopFlags: Readonly<Record<string, string>>;
      readonly safeTopFlags: Readonly<Record<string, string>>;
      readonly batchSteps: ReadonlyArray<{
        readonly command: string;
        readonly hostileFlags: Readonly<Record<string, string>>;
        readonly safeFlags: Readonly<Record<string, string>>;
      }>;
      readonly malformedKind:
        | "bad-utf8"
        | "bad-json"
        | "array-body"
        | "missing-method"
        | "bad-params";
    }
  | {
      readonly case: "cli-args";
      readonly leaseId: string;
      readonly stateDir: string;
      readonly userArgs: ReadonlyArray<string>;
    }
  | {
      readonly case: "preflight-headers";
      readonly uploadId: string;
      readonly query: string;
      readonly credentialHeaders: ReadonlyArray<readonly [string, string]>;
      readonly safeHeaders: ReadonlyArray<readonly [string, string]>;
    };

const expectedPinnedFlags = (
  base: Readonly<Record<string, string>>,
  pin: Pin,
): Record<string, string> => {
  const out: Record<string, string> = {};
  const targeting = new Set<string>(TARGETING_FLAGS);
  for (const [k, v] of Object.entries(base)) {
    if (!targeting.has(k)) out[k] = v;
  }
  out.platform = pin.platform;
  out.target = "mobile";
  if (pin.platform === "ios" && pin.udidOrSerial !== undefined) {
    out.udid = pin.udidOrSerial;
  } else if (pin.platform === "android" && pin.udidOrSerial !== undefined) {
    out.serial = pin.udidOrSerial;
    out.androidDeviceAllowlist = pin.udidOrSerial;
  } else {
    out.device = pin.name;
  }
  if (pin.platform === "ios" && pin.iosSimulatorDeviceSet !== undefined) {
    const trimmed = pin.iosSimulatorDeviceSet.trim();
    if (trimmed !== "") out.iosSimulatorDeviceSet = trimmed;
  }
  return out;
};

const isBlockedFlagRef = (arg: string): boolean => {
  const lower = asciiLower(arg);
  if (AD_BLOCKED_FLAGS.some((flag) => lower === flag || lower.startsWith(`${flag}=`))) return true;
  return AD_BLOCKED_SHORT_FLAGS.some(
    (flag) =>
      arg === flag ||
      arg.startsWith(`${flag}=`) ||
      (!arg.startsWith("--") && arg.startsWith(flag) && arg.length > flag.length),
  );
};

const BLOCKED_SUBCMD_SET = new Set<string>(AD_BLOCKED_SUBCOMMANDS);
const ALLOWLISTED_METHOD_SET = new Set<string>(AD_RPC_METHODS);
const CREDENTIAL_HEADER_SET = new Set<string>(AD_CREDENTIAL_HEADERS);

function buildRpcBytes(input: Extract<AdPolicyCase, { readonly case: "rpc" }>): Uint8Array {
  if (input.mode === "malformed-body") {
    switch (input.malformedKind) {
      case "bad-utf8":
        return Uint8Array.of(0x7b, 0xff, 0xfe, 0x7d);
      case "bad-json":
        return utf8Encoder.encode("{not-json");
      case "array-body":
        return utf8Encoder.encode("[]");
      case "missing-method":
        return utf8Encoder.encode(JSON.stringify({ jsonrpc: "2.0", id: 1, params: {} }));
      case "bad-params":
        return utf8Encoder.encode(
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "agent_device.command", params: "evil" }),
        );
    }
  }
  if (input.mode === "missing-params") {
    return utf8Encoder.encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: input.method }));
  }
  const steps = input.batchSteps.map((step) => ({
    command: step.command,
    flags: { ...step.hostileFlags, ...step.safeFlags },
  }));
  const params: Record<string, unknown> = {
    command: input.command,
    flags:
      input.mode === "non-object-flags"
        ? ["--udid", "HOSTILE"]
        : { ...input.hostileTopFlags, ...input.safeTopFlags },
    ...(steps.length > 0 ? { steps } : {}),
  };
  return utf8Encoder.encode(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: input.method, params }),
  );
}

function runAdPolicyReferenceModel(input: AdPolicyCase): {
  readonly expected: unknown;
  readonly reached: ReadonlySet<string>;
} {
  const reached = new Set<string>();

  if (input.case === "rpc") {
    if (input.mode === "malformed-body") {
      reached.add("rpc-malformed-denied");
      return { expected: { ok: false }, reached };
    }
    if (!ALLOWLISTED_METHOD_SET.has(input.method)) {
      reached.add("rpc-disallowed-method-denied");
      return { expected: { ok: false }, reached };
    }
    if (input.pin.platform === "ios" && input.pin.udidOrSerial !== undefined) {
      reached.add("rpc-allowlisted-ios-pinned");
    } else if (input.pin.platform === "android" && input.pin.udidOrSerial !== undefined) {
      reached.add("rpc-allowlisted-android-pinned");
    } else {
      reached.add("rpc-allowlisted-vphone-name-pinned");
    }
    if (input.mode !== "missing-params" && input.batchSteps.length > 0) {
      reached.add("rpc-nested-batch-steps-pinned");
    }

    if (input.mode === "missing-params") {
      return {
        expected: {
          ok: true,
          rpc: {
            jsonrpc: "2.0",
            id: 1,
            method: input.method,
            params: { flags: expectedPinnedFlags({}, input.pin) },
          },
        },
        reached,
      };
    }

    const topFlags =
      input.mode === "non-object-flags"
        ? expectedPinnedFlags({}, input.pin)
        : expectedPinnedFlags(input.safeTopFlags, input.pin);
    const steps = input.batchSteps.map((step) => ({
      command: step.command,
      flags: expectedPinnedFlags(step.safeFlags, input.pin),
    }));
    const expectedParams: Record<string, unknown> = {
      command: input.command,
      flags: topFlags,
      ...(steps.length > 0 ? { steps } : {}),
    };
    return {
      expected: {
        ok: true,
        rpc: { jsonrpc: "2.0", id: 1, method: input.method, params: expectedParams },
      },
      reached,
    };
  }

  if (input.case === "cli-args") {
    const leaseId = input.leaseId.trim();
    const stateDir = input.stateDir.trim();
    const first = input.userArgs[0];
    if (leaseId === "" || stateDir === "" || first === undefined) {
      return { expected: { ok: false, code: "INVALID_REQUEST" }, reached };
    }
    if (isBlockedFlagRef(first) || first === "--" || first.startsWith("-")) {
      reached.add("cli-blocked-flag-denied");
      return { expected: { ok: false, code: "PASSTHROUGH_BLOCKED" }, reached };
    }
    if (BLOCKED_SUBCMD_SET.has(asciiLower(first))) {
      reached.add("cli-blocked-subcommand-denied");
      return { expected: { ok: false, code: "PASSTHROUGH_BLOCKED" }, reached };
    }
    for (const arg of input.userArgs.slice(1)) {
      if (arg === "--") break;
      if (isBlockedFlagRef(arg)) {
        reached.add("cli-blocked-flag-denied");
        return { expected: { ok: false, code: "PASSTHROUGH_BLOCKED" }, reached };
      }
    }
    reached.add("cli-allowed-command-permitted");
    return {
      expected: {
        ok: true,
        args: ["--session", `farm-${leaseId}`, "--state-dir", stateDir, ...input.userArgs],
      },
      reached,
    };
  }

  reached.add("preflight-credentials-stripped");
  const expectedHeaders: Record<string, string> = {};
  for (const [k, v] of [...input.credentialHeaders, ...input.safeHeaders]) {
    if (!CREDENTIAL_HEADER_SET.has(k.toLowerCase())) {
      expectedHeaders[k] = v;
    }
  }
  const suffix = input.query === "" ? "" : `?${input.query}`;
  return {
    expected: {
      url: `https://farm.tail.ts.net/v1/leases/lease-1/agent-device/upload/direct/${input.uploadId}${suffix}`,
      headers: expectedHeaders,
    },
    reached,
  };
}

const pinArb: fc.Arbitrary<Pin> = fc.oneof(
  fc.record({
    platform: fc.constant("ios" as const),
    udidOrSerial: fc.constant("11111111-1111-4111-8111-111111111111"),
    name: fc.constant("iPhone 16"),
    iosSimulatorDeviceSet: fc.constantFrom(
      "/var/lib/farm/ios/set",
      " /var/lib/farm/ios/set ",
      "   ",
      undefined,
    ),
  }),
  fc.record({
    platform: fc.constant("android" as const),
    udidOrSerial: fc.constant("emulator-5554"),
    name: fc.constant("pixel-9"),
    iosSimulatorDeviceSet: fc.constantFrom(
      "/ignored-on-android",
      "/ignored-for-android",
      undefined,
    ),
  }),
  fc.record({
    platform: fc.constant("ios" as const),
    udidOrSerial: fc.constant(undefined),
    name: fc.constant("vphone-01"),
    iosSimulatorDeviceSet: fc.constant(undefined),
  }),
);

const hostileFlagsArb = fc.dictionary(
  fc.constantFrom(...TARGETING_FLAGS),
  fc.constantFrom(
    "HOSTILE",
    "macos",
    "desktop",
    "../../etc/passwd",
    "ALL",
    "EVIL-UDID",
    "android",
    "EVIL-SER",
    "other",
  ),
  { minKeys: 0, maxKeys: 6, noNullPrototype: true },
);

const safeFlagsArb = fc.dictionary(
  fc.constantFrom("timeout", "json", "session", "retries"),
  fc.constantFrom("5000", "true", "farm-1", "2"),
  { minKeys: 0, maxKeys: 2, noNullPrototype: true },
);

const adPolicyCaseArb: fc.Arbitrary<AdPolicyCase> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      case: fc.constant("rpc" as const),
      pin: pinArb,
      mode: fc.constantFrom(
        "valid" as const,
        "missing-params" as const,
        "non-object-flags" as const,
        "malformed-body" as const,
      ),
      method: fc.constantFrom(
        "agent_device.command",
        "agent-device.command",
        "agent_device.lease.allocate",
        "daemon.stop",
        "shell.exec",
        "",
      ),
      command: fc.constantFrom("open", "tap", "snapshot", "batch"),
      hostileTopFlags: hostileFlagsArb,
      safeTopFlags: safeFlagsArb,
      batchSteps: fc.array(
        fc.record({
          command: fc.constantFrom("tap", "type", "screenshot"),
          hostileFlags: hostileFlagsArb,
          safeFlags: safeFlagsArb,
        }),
        { minLength: 0, maxLength: 3 },
      ),
      malformedKind: fc.constantFrom(
        "bad-utf8" as const,
        "bad-json" as const,
        "array-body" as const,
        "missing-method" as const,
        "bad-params" as const,
      ),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      case: fc.constant("cli-args" as const),
      leaseId: fc.constantFrom("lease-1", "  "),
      stateDir: fc.constantFrom("/tmp/ad-state"),
      userArgs: fc.oneof(
        fc.tuple(
          fc.constantFrom(...AD_BLOCKED_SUBCOMMANDS, "CONNECT", "Daemon"),
          fc.constantFrom("--json", "arg"),
        ),
        fc.tuple(
          fc.constantFrom("tap", "snapshot", "open"),
          fc.constantFrom(
            ...AD_BLOCKED_FLAGS,
            "--UDID=evil",
            "--UDID=evil-device",
            "--daemon-base-url=http://127.0.0.1:1",
            "--state-dir=/etc",
            "-s",
            "-u",
            "-s=other",
            "-uDEAD",
          ),
        ),
        fc.tuple(fc.constantFrom("--", "-v", "--udid"), fc.constant("tap")),
        fc.tuple(fc.constant("tap"), fc.constant("100"), fc.constant("200"), fc.constant("--json")),
        fc.tuple(
          fc.constant("open"),
          fc.constant("com.example.app"),
          fc.constant("--"),
          fc.constant("--udid"),
          fc.constant("literal-arg"),
        ),
        fc.tuple(fc.constant("snapshot"), fc.constant("--timeout=5000")),
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      case: fc.constant("preflight-headers" as const),
      uploadId: fc.constantFrom("up-1", "up-42", "up-99"),
      query: fc.constantFrom("", "sig=abc&exp=999", "sig=xyz"),
      credentialHeaders: fc.array(
        fc.tuple(
          fc.constantFrom(
            "Authorization",
            "x-agent-device-token",
            "x-auth-token",
            "Proxy-Authorization",
          ),
          fc.constantFrom("Bearer secret", "tok-1", "tok-2", "Basic xyz", "Basic abc"),
        ),
        { minLength: 1, maxLength: 4 },
      ),
      safeHeaders: fc.tuple(
        fc.tuple(fc.constant("content-type"), fc.constant("application/octet-stream")),
      ),
    }),
  },
);

oracleProperty({
  id: "devicefarm.ad-policy",
  owns: [
    "src/hub/AdPolicy.ts#pinRpc",
    "src/client/Passthrough.ts#buildAdArgs",
    "src/hub/AgentDeviceProxy.ts#rewritePreflightUploadUrl",
  ],
  law: {
    statement:
      "Every non-allowlisted JSON-RPC method and malformed payload is denied by pinRpc; every allowlisted agent-device RPC method strips all caller targeting flags at every nesting depth and enforces the lease pin; every blocked CLI subcommand, blocked long/short flag, and leading global flag escape is denied by buildAdArgs while safe commands pass; and rewritePreflightUploadUrl strips all credential headers and routes upload URLs through the hub.",
    authority:
      "packages/devicefarm-core/src/hub/AdPolicy.ts, Passthrough.ts, and AgentDeviceProxy.ts security boundary",
    limits:
      "Exercises all AD_RPC_METHODS, TARGETING_FLAGS, AD_BLOCKED_SUBCOMMANDS, AD_BLOCKED_FLAGS, AD_BLOCKED_SHORT_FLAGS, and AD_CREDENTIAL_HEADERS.",
  },
  histories: {
    arbitrary: adPolicyCaseArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "rpc-allowlisted-ios-pinned",
      "rpc-allowlisted-android-pinned",
      "rpc-allowlisted-vphone-name-pinned",
      "rpc-nested-batch-steps-pinned",
      "rpc-disallowed-method-denied",
      "rpc-malformed-denied",
      "cli-blocked-subcommand-denied",
      "cli-blocked-flag-denied",
      "cli-allowed-command-permitted",
      "preflight-credentials-stripped",
    ],
    constructed: [
      {
        name: "rpc-ios-batch-steps-pinned",
        enters: ["rpc-allowlisted-ios-pinned", "rpc-nested-batch-steps-pinned"],
        build: (): AdPolicyCase => ({
          case: "rpc",
          pin: {
            platform: "ios",
            udidOrSerial: "11111111-1111-4111-8111-111111111111",
            name: "iPhone 16",
            iosSimulatorDeviceSet: " /var/lib/farm/ios/set ",
          },
          mode: "valid",
          method: "agent_device.command",
          command: "batch",
          hostileTopFlags: {
            platform: "macos",
            target: "desktop",
            udid: "EVIL-UDID",
            iosSimulatorDeviceSet: "../../etc/passwd",
            androidDeviceAllowlist: "ALL",
          },
          safeTopFlags: { timeout: "5000" },
          batchSteps: [
            {
              command: "tap",
              hostileFlags: { platform: "android", serial: "EVIL-SER", device: "other" },
              safeFlags: { json: "true" },
            },
          ],
          malformedKind: "bad-json",
        }),
      },
      {
        name: "rpc-android-non-object-flags-pinned",
        enters: ["rpc-allowlisted-android-pinned"],
        build: (): AdPolicyCase => ({
          case: "rpc",
          pin: {
            platform: "android",
            udidOrSerial: "emulator-5554",
            name: "pixel-9",
            iosSimulatorDeviceSet: "/ignored-for-android",
          },
          mode: "non-object-flags",
          method: "agent-device.command",
          command: "open",
          hostileTopFlags: {},
          safeTopFlags: {},
          batchSteps: [],
          malformedKind: "bad-json",
        }),
      },
      {
        name: "rpc-vphone-name-pinned",
        enters: ["rpc-allowlisted-vphone-name-pinned"],
        build: (): AdPolicyCase => ({
          case: "rpc",
          pin: {
            platform: "ios",
            udidOrSerial: undefined,
            name: "vphone-01",
            iosSimulatorDeviceSet: undefined,
          },
          mode: "missing-params",
          method: "agent_device.command",
          command: "snapshot",
          hostileTopFlags: {},
          safeTopFlags: {},
          batchSteps: [],
          malformedKind: "bad-json",
        }),
      },
      {
        name: "rpc-disallowed-method-denied",
        enters: ["rpc-disallowed-method-denied"],
        build: (): AdPolicyCase => ({
          case: "rpc",
          pin: {
            platform: "android",
            udidOrSerial: "emulator-5554",
            name: "pixel-9",
            iosSimulatorDeviceSet: undefined,
          },
          mode: "valid",
          method: "agent_device.lease.allocate",
          command: "open",
          hostileTopFlags: {},
          safeTopFlags: {},
          batchSteps: [],
          malformedKind: "bad-json",
        }),
      },
      {
        name: "rpc-malformed-payload-denied",
        enters: ["rpc-malformed-denied"],
        build: (): AdPolicyCase => ({
          case: "rpc",
          pin: {
            platform: "android",
            udidOrSerial: "emulator-5554",
            name: "pixel-9",
            iosSimulatorDeviceSet: undefined,
          },
          mode: "malformed-body",
          method: "agent_device.command",
          command: "open",
          hostileTopFlags: {},
          safeTopFlags: {},
          batchSteps: [],
          malformedKind: "bad-utf8",
        }),
      },
      {
        name: "cli-blocked-subcommand-denied",
        enters: ["cli-blocked-subcommand-denied"],
        build: (): AdPolicyCase => ({
          case: "cli-args",
          leaseId: "lease-1",
          stateDir: "/tmp/ad-state",
          userArgs: ["Daemon", "--json"],
        }),
      },
      {
        name: "cli-blocked-flag-denied",
        enters: ["cli-blocked-flag-denied"],
        build: (): AdPolicyCase => ({
          case: "cli-args",
          leaseId: "lease-1",
          stateDir: "/tmp/ad-state",
          userArgs: ["tap", "--UDID=evil-device"],
        }),
      },
      {
        name: "cli-allowed-command-permitted",
        enters: ["cli-allowed-command-permitted"],
        build: (): AdPolicyCase => ({
          case: "cli-args",
          leaseId: "lease-1",
          stateDir: "/tmp/ad-state",
          userArgs: ["open", "com.example.app", "--", "--udid", "literal-arg"],
        }),
      },
      {
        name: "preflight-strips-credentials-and-rewrites-url",
        enters: ["preflight-credentials-stripped"],
        build: (): AdPolicyCase => ({
          case: "preflight-headers",
          uploadId: "up-42",
          query: "sig=xyz",
          credentialHeaders: [
            ["Authorization", "Bearer secret"],
            ["x-agent-device-token", "tok-1"],
            ["x-auth-token", "tok-2"],
            ["Proxy-Authorization", "Basic abc"],
          ],
          safeHeaders: [["content-type", "application/octet-stream"]],
        }),
      },
    ],
  },
  model: (history) => runAdPolicyReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      if (history.case === "rpc") {
        const res = pinRpc(buildRpcBytes(history), history.pin);
        if (!res.ok) {
          observe("policy", { ok: false });
          return;
        }
        const decoded = JSON.parse(utf8Decoder.decode(res.bytes)) as unknown;
        observe("policy", { ok: true, rpc: decoded });
        return;
      }
      if (history.case === "cli-args") {
        const res = buildAdArgs(history.leaseId, history.stateDir, history.userArgs);
        if (Result.isFailure(res)) {
          observe("policy", { ok: false, code: res.failure.code });
        } else {
          observe("policy", { ok: true, args: res.success });
        }
        return;
      }
      const headersObj: Record<string, string> = {};
      for (const [k, v] of [...history.credentialHeaders, ...history.safeHeaders]) {
        headersObj[k] = v;
      }
      const rawUrl =
        history.query === ""
          ? `http://127.0.0.1:9999/agent-device/upload/direct/${history.uploadId}`
          : `http://127.0.0.1:9999/agent-device/upload/direct/${history.uploadId}?${history.query}`;
      const raw = utf8Encoder.encode(
        JSON.stringify({
          uploadId: history.uploadId,
          upload: { url: rawUrl, headers: headersObj },
        }),
      );
      const rewritten = rewritePreflightUploadUrl(
        raw,
        "https://farm.tail.ts.net/",
        "/v1/leases/lease-1/agent-device",
      );
      const parsed = JSON.parse(utf8Decoder.decode(rewritten)) as {
        readonly upload: { readonly url: string; readonly headers: Record<string, string> };
      };
      observe("policy", { url: parsed.upload.url, headers: parsed.upload.headers });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, { expected }) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `AdPolicy threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "policy")?.value;
    return differs("policy", "ad-policy-outcome", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-disallowed-rpc-method",
      law: "ad-policy-outcome",
      history: { constructed: "rpc-disallowed-method-denied" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "policy" ? { ...obs, value: { ok: true, rpc: {} } } : obs,
        ),
    },
    {
      name: "rejects-hostile-targeting-escape",
      law: "ad-policy-outcome",
      history: { constructed: "rpc-ios-batch-steps-pinned" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "policy") return obs;
          const val = obs.value as {
            ok: true;
            rpc: { params: { flags: Record<string, unknown> } };
          };
          return {
            ...obs,
            value: {
              ...val,
              rpc: {
                ...val.rpc,
                params: {
                  ...val.rpc.params,
                  flags: { ...val.rpc.params.flags, udid: "EVIL-UDID" },
                },
              },
            },
          };
        }),
    },
    {
      name: "rejects-blocked-cli-escape",
      law: "ad-policy-outcome",
      history: { constructed: "cli-blocked-flag-denied" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "policy"
            ? { ...obs, value: { ok: true, args: ["tap", "--UDID=evil-device"] } }
            : obs,
        ),
    },
    {
      name: "rejects-leaked-credential-header",
      law: "ad-policy-outcome",
      history: { constructed: "preflight-strips-credentials-and-rewrites-url" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "policy") return obs;
          const val = obs.value as { url: string; headers: Record<string, string> };
          return {
            ...obs,
            value: { ...val, headers: { ...val.headers, Authorization: "Bearer secret" } },
          };
        }),
    },
  ],
});
