import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { loadWarnings } from "../core/report.ts";
import { compareMetrics, activityRenewalMissed, heapRetainers, nextActivityReport, noisePairProblem, parsePsCpuTime, inheritedServerEnvironment, profileMismatch, parseRunSelection, retainerGrowth, pathRewrites, pathSpellings, ServerMetrics } from "./report.ts";

const decodeMetrics = Schema.decodeSync(ServerMetrics);

type Quiet = {
  cpuPct: number;
  wakeupsPerSec: number | null;
  rssPeakMB: number;
  loopDelayP99Ms?: number;
  loopDelayMaxMs?: number;
  gcPauseMs?: number;
};
const loopAtRest = {
  loopDelayP50Ms: 0.1,
  loopDelayP99Ms: 1.5,
  loopDelayMaxMs: 8,
  gcCount: 12,
  gcPauseMs: 6,
};
const meta = { commit: "abc", platform: "linux-x64", noAgentScope: true };
const quietRuns = (...runs: Quiet[]) =>
  ({
    meta,
    runs: runs.map((quiet) => ({
      quiet: { ...loopAtRest, ...quiet, rssMB: 500, heapAfterGcMB: 200 },
    })),
  }) satisfies ServerMetrics;
const base: Quiet = { cpuPct: 0.3, wakeupsPerSec: 7, rssPeakMB: 500 };
const cpuRuns = (...values: number[]) =>
  quietRuns(...values.map((cpuPct) => ({ ...base, cpuPct })));

// Fixed floors, so these cases test how compare gates rather than the calibrated table.
const gatedRules = [
  { pattern: /cpuPct$/, floor: 1, gate: true },
  { pattern: /wakeupsPerSec$/, floor: 20, gate: true },
  { pattern: /MB$/, floor: 15, gate: true },
  { pattern: /loopDelayP99Ms$/, floor: 5, gate: true },
  { pattern: /loopDelayMaxMs$/, floor: 20, gate: true },
  { pattern: /gcPauseMs$/, floor: 10, gate: true },
  { pattern: /./, floor: 300, gate: true },
];

describe("compareMetrics", () => {
  it.each([
    ["a CPU jump past both the percentage and the floor", { cpuPct: 18.6 }, ["quiet.cpuPct"], []],
    ["a large relative change under the 1 point CPU floor", { cpuPct: 0.9 }, [], []],
    ["RSS growth under the 15 MB floor", { rssPeakMB: 512 }, [], []],
    ["RSS growth past it", { rssPeakMB: 585 }, ["quiet.rssPeakMB"], []],
    ["a doubled p99 loop delay under the 5 ms floor", { loopDelayP99Ms: 3 }, [], []],
    ["a p99 loop delay past it", { loopDelayP99Ms: 40 }, ["quiet.loopDelayP99Ms"], []],
    ["one longer stall under the 20 ms max floor", { loopDelayMaxMs: 25 }, [], []],
    ["GC pauses past the 10 ms floor", { gcPauseMs: 30 }, ["quiet.gcPauseMs"], []],
    [
      "an improvement past the floors",
      { cpuPct: 0.1, wakeupsPerSec: 7, rssPeakMB: 400 },
      [],
      ["quiet.rssPeakMB"],
    ],
  ])("one run each: %s", (_name, change, regressed, improved) => {
    const result = compareMetrics(
      quietRuns(base),
      quietRuns({ ...base, ...change }),
      10,
      gatedRules,
    );
    expect(result.regressed).toEqual(regressed);
    expect(result.improved).toEqual(improved);
  });

  it("flags repeated runs only when the whole interval clears the limit", () => {
    const steady = cpuRuns(26.1, 27.4, 25.8);
    const fixed = cpuRuns(2.2, 2.5, 2.1);
    expect(compareMetrics(steady, fixed, 10, gatedRules).improved).toContain("quiet.cpuPct");
    expect(compareMetrics(fixed, steady, 10, gatedRules).regressed).toContain("quiet.cpuPct");
    // The medians differ by 2.8 points, past the floor, but a resampled median can match.
    expect(compareMetrics(fixed, cpuRuns(2.2, 5, 9), 10, gatedRules).regressed).toEqual([]);
  });

});

describe("compareMetrics with noise rules", () => {
  const rules = [
    { pattern: /cpuPct$/, floor: 1, gate: true },
    { pattern: /loopDelayMaxMs$/, floor: 20, gate: false },
    { pattern: /./, floor: 1_000, gate: true },
  ];
  it.each([
    ["a gated metric past its floor", { cpuPct: 5 }, ["quiet.cpuPct"], []],
    ["an ungated metric far past its floor", { loopDelayMaxMs: 300 }, [], ["quiet.loopDelayMaxMs"]],
    ["an ungated metric under its floor", { loopDelayMaxMs: 20 }, [], []],
  ])("%s", (_name, change, regressed, informational) => {
    const result = compareMetrics(quietRuns(base), quietRuns({ ...base, ...change }), 10, rules);
    expect(result.regressed).toEqual(regressed);
    expect(result.informational).toEqual(informational);
  });

});

describe("noisePairProblem", () => {
  const at = (commit: string | null): ServerMetrics => ({ meta: { ...meta, commit }, runs: [] });
  it.each([
    ["one commit against itself", at("abc"), at("abc"), undefined],
    [
      "an A/B directory",
      at("abc"),
      at("def"),
      "ab-out: a.json is abc and b.json def; noise floors need one commit against itself",
    ],
    [
      "a file with no commit",
      at(null),
      at(null),
      "ab-out: a.json or b.json records no commit, so it cannot be shown to be an A/A run",
    ],
  ])("%s", (_name, a, b, problem) => {
    expect(noisePairProblem("ab-out", a, b)).toBe(problem);
  });
});

describe("loadWarnings", () => {
  const loaded = (cpus: number | null, ...machines: Array<[number | null, number | null]>) =>
    ({
      meta: { ...meta, cpus },
      runs: machines.map(([load1, otherCpuCores]) => ({
        machine: { load1, otherCpuCores, minutes: 10 },
      })),
    }) satisfies ServerMetrics;
  it.each([
    ["a quiet machine", loaded(16, [4, 1], [5, 2]), 0],
    ["load past 0.75 per CPU with other processes unknown", loaded(16, [4, null], [12.5, null]), 1],
    ["high load from the run's own agents", loaded(16, [21, 1]), 0],
    ["other processes on a quarter of the cores", loaded(16, [4, 4.1]), 1],
    ["no CPU count", loaded(null, [40, 40]), 0],
    ["no machine state, as in older files", { meta: { ...meta, cpus: 16 }, runs: [{}] }, 0],
  ])("%s", (_name, metrics, count) => {
    expect(loadWarnings("before", metrics)).toHaveLength(count);
  });

});

describe("compareMetrics on working throughput", () => {
  const working = (turnsPerMin: number) =>
    ({
      meta,
      runs: [
        {
          working: {
            active: {
              "20": {
                ...loopAtRest,
                cpuPct: 90,
                wakeupsPerSec: 1_600,
                rssPeakMB: 700,
                rssMB: 560,
                heapAfterGcMB: 218,
                turnsPerMin,
                toRequestMs: { median: 4_000, p90: 9_000 },
                turnEndMs: { median: 16_000, p90: 25_000 },
                turnMs: { median: 24_000, p90: 36_000 },
              },
            },
            heapMBPerThread: 0.2,
            rssMBPerThread: 0.8,
            cpuPctPerThread: 0,
            loopDelayP99MsPerThread: 0,
          },
        },
      ],
    }) satisfies ServerMetrics;
  const rules = [{ pattern: /turnsPerMin$/, floor: 2, gate: true }];
  it.each([
    ["fewer turns a minute", 20, ["working.active.20.turnsPerMin"], []],
    ["more turns a minute", 45, [], ["working.active.20.turnsPerMin"]],
    ["a move under the floor", 34, [], []],
  ])("%s", (_name, turnsPerMin, regressed, improved) => {
    const result = compareMetrics(working(33), working(turnsPerMin), 5, rules);
    expect(result.regressed).toEqual(regressed);
    expect(result.improved).toEqual(improved);
  });
});

describe("compareMetrics on the busy shell snapshot", () => {
  const window = { cpuPct: 1, wakeupsPerSec: 10, rssPeakMB: 500, rssMB: 500, heapAfterGcMB: 200 };
  const busyRun = (shellMs: number, shellKB: number) =>
    ({
      meta,
      runs: [
        {
          busy: {
            readyMs: 8_000,
            projects: 9,
            ballastMB: 768,
            rest: window,
            shellMs: { median: shellMs, p90: shellMs },
            shellKB,
            git: window,
          },
        },
      ],
    }) satisfies ServerMetrics;
  it.each([
    ["40 ms slower, under the 50 ms floor", busyRun(230, 100), []],
    ["150 ms slower, past it", busyRun(340, 100), ["busy.shellMs.median", "busy.shellMs.p90"]],
    ["15 KB larger, under the 20 KB floor", busyRun(190, 115), []],
    ["40 KB larger, past it", busyRun(190, 140), ["busy.shellKB"]],
  ])("%s", (_name, after, regressed) => {
    expect(compareMetrics(busyRun(190, 100), after).regressed).toEqual(regressed);
  });
});

describe("profileMismatch", () => {
  const withProfile = (profile?: string): ServerMetrics => ({
    meta: profile === undefined ? meta : { ...meta, profile },
    runs: [],
  });
  it.each([
    ["two full runs", withProfile("full"), withProfile("full"), false],
    ["a file from before profiles, against a full run", withProfile(), withProfile("full"), false],
    ["two quick runs", withProfile("quick"), withProfile("quick"), false],
    ["a full run against a quick one", withProfile(), withProfile("quick"), true],
  ])("%s", (_name, before, after, refused) => {
    expect(profileMismatch(before, after) !== undefined).toBe(refused);
  });
});

describe("heapRetainers", () => {
  it("sums what each object alone keeps alive and names only code on the way to it", () => {
    // root → Holder.cache → Map → [0] array → [0] string; Holder also points at the string weakly.
    const node = (type: number, name: number, id: number, size: number, edges: number) => [
      type,
      name,
      id,
      size,
      edges,
    ];
    const retainers = heapRetainers(
      {
        snapshot: {
          meta: {
            node_fields: ["type", "name", "id", "self_size", "edge_count"],
            node_types: [["synthetic", "object", "array", "string"]],
            edge_fields: ["type", "name_or_index", "to_node"],
            edge_types: [["property", "element", "weak", "hidden"]],
          },
        },
        nodes: [
          ...node(0, 4, 1, 0, 1),
          ...node(1, 1, 3, 100, 2),
          ...node(1, 2, 5, 50, 1),
          ...node(2, 0, 7, 1_000, 1),
          ...node(3, 5, 9, 500, 0),
        ],
        edges: [0, 6, 5, 0, 3, 10, 2, 0, 20, 3, 0, 15, 1, 0, 20],
        strings: ["", "Holder", "Map", "cache", "(GC roots)", "a secret", "holder"],
      },
      0,
      0,
    );
    expect(retainers.get(5)).toEqual({
      retained: 1_550,
      dominator: 3,
      path: "holder → Holder.cache → Map",
    });
    expect(retainers.get(3)?.retained).toBe(1_650);
    expect(retainers.get(9)?.path).toBe("holder → Holder.cache → Map.[0] → (array).[0] → (string)");
  });
});

describe("retainerGrowth", () => {
  const at = (sizes: Record<number, number>) =>
    new Map(
      Object.entries(sizes).map(([id, retained]) => [
        Number(id),
        { retained, dominator: Number(id) === 3 ? undefined : 3, path: `node ${id}` },
      ]),
    );
  it("reports the deepest object holding the growth, and only growth at every snapshot", () => {
    const growth = retainerGrowth([
      at({ 3: 1_000_000, 5: 900_000, 7: 2_000_000 }),
      at({ 3: 3_000_000, 5: 2_900_000, 7: 4_000_000 }),
      at({ 3: 5_000_000, 5: 4_900_000, 7: 3_500_000 }),
    ]);
    expect(growth).toEqual([{ path: "node 5", MB: 4, retainedMB: 4.9 }]);
  });
});

describe("parsePsCpuTime", () => {
  it.each([
    ["0:00.00", 0],
    ["1:02.50", 62.5],
    ["1:00:00.00", 3600],
    ["2-01:00:00", 2 * 86_400 + 3600],
    ["1-02:03", Number.NaN],
    ["::", Number.NaN],
    ["", Number.NaN],
    ["1:2:3:4", Number.NaN],
  ])("%s", (text, seconds) => {
    expect(parsePsCpuTime(text)).toBe(seconds);
  });
});

describe("inheritedServerEnvironment", () => {
  it("drops every inherited ONICODE_ variable and the user's Claude credentials", () => {
    const host = {
      PATH: "/usr/bin",
      ONICODE_HOME: "/home/me/.onicode",
      ONICODE_OTLP_TRACES_URL: "http://collector:4318",
      ONICODE_TAILSCALE_SERVE: "1",
      ANTHROPIC_AUTH_TOKEN: "token",
      CLAUDE_CONFIG_DIR: "/home/me/.claude",
      XDG_RUNTIME_DIR: "/run/user/1000",
      UNSET: undefined,
    };
    expect(inheritedServerEnvironment(host, { noAgentScope: false })).toEqual({
      PATH: "/usr/bin",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
    expect(inheritedServerEnvironment(host, { noAgentScope: true })).toEqual({ PATH: "/usr/bin" });
  });
});

describe("parseRunSelection", () => {
  const scenarios = ["rest", "quiet", "streaming"];
  it.each([
    [
      "the default thread counts",
      { only: "", threads: "0,5,10,20", soak: 0 },
      { only: [], threads: [0, 5, 10, 20] },
    ],
    [
      "descending thread counts",
      { only: "", threads: "5,20,10", soak: 0 },
      { error: "--threads takes ascending counts such as 0,5,10,20" },
    ],
    [
      "an empty thread count",
      { only: "", threads: "0,,10", soak: 0 },
      { error: "--threads takes ascending counts such as 0,5,10,20" },
    ],
    [
      "named scenarios",
      { only: "rest,quiet", threads: "0", soak: 0 },
      { only: ["rest", "quiet"], threads: [0] },
    ],
    [
      "an unknown scenario",
      { only: "rest,idle", threads: "0", soak: 0 },
      { error: "unknown scenario: idle" },
    ],
    ["a soak alone", { only: "", threads: "0", soak: 10 }, { only: ["none"], threads: [0] }],
    [
      "a soak with scenarios",
      { only: "rest", threads: "0", soak: 10 },
      { only: ["rest"], threads: [0] },
    ],
    [
      "a negative soak",
      { only: "", threads: "0", soak: -1 },
      { error: "--soak takes minutes, 0 for none" },
    ],
    [
      "an infinite soak",
      { only: "", threads: "0", soak: Number.POSITIVE_INFINITY },
      { error: "--soak takes minutes, 0 for none" },
    ],
  ])("%s", (_name, input, expected) => {
    expect(parseRunSelection({ ...input, scenarios })).toEqual(expected);
  });
});

describe("pathSpellings", () => {
  it.each([
    ["a POSIX path, one spelling", "/home/dev/repo", ["/home/dev/repo"]],
    [
      "a Windows path as written, JSON-escaped, and with forward slashes",
      "C:\\Users\\dev\\repo",
      ["C:\\Users\\dev\\repo", "C:\\\\Users\\\\dev\\\\repo", "C:/Users/dev/repo"],
    ],
    [
      "a path with a quote, escaped the way JSON stores it",
      '/mnt/dev/quote"repo',
      ['/mnt/dev/quote"repo', '/mnt/dev/quote\\"repo'],
    ],
    [
      "a path with a control character, escaped the way JSON stores it",
      "/mnt/dev/new\nline",
      ["/mnt/dev/new\nline", "/mnt/dev/new\\nline"],
    ],
  ])("%s", (_name, path, spellings) => {
    expect(pathSpellings(path)).toEqual(spellings);
  });
});

describe("pathRewrites", () => {
  const rewrite = (text: string, from: string, to: string) =>
    pathRewrites(from, to).reduce((value, [a, b]) => value.replaceAll(a, b), text);
  it.each([
    [
      "a POSIX path in JSON",
      '{"cwd":"/home/dev/repo/x"}',
      "/home/dev/repo",
      "/tmp/run/gone/root-0",
      '{"cwd":"/tmp/run/gone/root-0/x"}',
    ],
    [
      "a Windows path stored JSON-escaped",
      '{"cwd":"C:\\\\Users\\\\dev\\\\repo\\\\x"}',
      "C:\\Users\\dev\\repo",
      "D:\\run\\gone\\root-0",
      '{"cwd":"D:\\\\run\\\\gone\\\\root-0\\\\x"}',
    ],
    [
      "a Windows path written with forward slashes",
      "see C:/Users/dev/repo/x",
      "C:\\Users\\dev\\repo",
      "D:\\run\\gone\\root-0",
      "see D:/run/gone/root-0/x",
    ],
  ])("%s", (_name, text, from, to, expected) => {
    expect(rewrite(text, from, to)).toBe(expected);
  });
});

describe("nextActivityReport", () => {
  it.each([
    ["before it is due: wait out the interval", 1_000, 10_000, { waitMs: 16_000, late: false }],
    ["a slow reply: send now, still inside the lease", 1_000, 31_000, { waitMs: 0, late: false }],
    ["past the safe point: the lease would lapse", 1_000, 42_000, { waitMs: 0, late: true }],
  ])("%s", (_name, lastSentAt, now, expected) => {
    expect(nextActivityReport(lastSentAt, now)).toEqual(expected);
  });
});

describe("activityRenewalMissed", () => {
  it.each([
    ["sent on time, answered inside the lease", 25_000, 30_000, false],
    ["a delayed wake: sent past the safe point", 41_000, 42_000, true],
    ["sent on time, answered after the lease lapsed", 25_000, 46_000, true],
  ])("%s", (_name, sentAt, repliedAt, missed) => {
    expect(activityRenewalMissed(0, sentAt, repliedAt)).toBe(missed);
  });
});
