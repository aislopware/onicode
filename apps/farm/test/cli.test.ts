// oxlint-disable effecttsgo/node-builtin-import -- Unit tests read farm.rb.in fixture from disk via node:fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  FarmForbidden,
  FarmGone,
  FarmNoneFree,
  FarmNotFound,
  FarmUnauthorized,
} from "@onicode/devicefarm-contracts/errors";
import {
  FarmClient,
  LocalDaemon,
  Passthrough,
  ResolveTarget,
} from "@onicode/devicefarm-core/client";
import * as CliError from "effect/cli/CliError";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeFormulaVersion,
  parseSha256Sums,
  renderHomebrewFormula,
} from "../packaging/homebrew/render.ts";
import { preSplitArgv, splitCommaValues } from "../src/argv.ts";
import {
  csvEscape,
  FarmCliError,
  formatDurationSeconds,
  formatErrorJson,
  formatErrorText,
  formatHubEventLine,
  formatRelative,
  formatUtcTimestamp,
  normalizeCliError,
  renderTable,
} from "../src/format.ts";
import { FARM_GIT_SHA, FARM_VERSION, formatFarmVersion } from "../src/version.ts";

describe("preSplitArgv", () => {
  it("routes normal subcommands to effect/cli while tracking --json before or after subcommands", () => {
    expect(preSplitArgv(["ls", "--free"])).toEqual({
      kind: "cli",
      argv: ["ls", "--free"],
      jsonHint: false,
    });
    expect(preSplitArgv(["--hub", "http://127.0.0.1:8780", "--json", "ls"])).toEqual({
      kind: "cli",
      argv: ["--hub", "http://127.0.0.1:8780", "--json", "ls"],
      jsonHint: true,
    });
    expect(preSplitArgv(["status", "--json"])).toEqual({
      kind: "cli",
      argv: ["status", "--json"],
      jsonHint: true,
    });
    expect(preSplitArgv(["--version"])).toEqual({
      kind: "cli",
      argv: ["--version"],
      jsonHint: false,
    });
  });

  it("extracts global flags and preserves raw adb passthrough args including -s and --help", () => {
    const withSep = preSplitArgv([
      "--hub",
      "http://hub.local:8780",
      "--token=tok123",
      "adb",
      "--lease",
      "l_1",
      "--json",
      "--",
      "-s",
      "emulator-5554",
      "shell",
      "--help",
    ]);
    expect(withSep).toEqual({
      kind: "passthrough",
      target: {
        kind: "adb",
        globalFlags: {
          hub: "http://hub.local:8780",
          token: "tok123",
          local: false,
          noAutoStart: false,
          json: true,
        },
        lease: "l_1",
        passthroughArgs: ["-s", "emulator-5554", "shell", "--help"],
        helpRequested: false,
      },
    });

    const withoutSep = preSplitArgv([
      "--local",
      "--no-auto-start",
      "adb",
      "--device",
      "pixel-9",
      "shell",
      "getprop",
      "--help",
    ]);
    expect(withoutSep).toEqual({
      kind: "passthrough",
      target: {
        kind: "adb",
        globalFlags: {
          local: true,
          noAutoStart: true,
          json: false,
        },
        device: "pixel-9",
        passthroughArgs: ["shell", "getprop", "--help"],
        helpRequested: false,
      },
    });

    const rawDashS = preSplitArgv(["adb", "-s", "bogus", "shell", "ls"]);
    expect(rawDashS).toEqual({
      kind: "passthrough",
      target: {
        kind: "adb",
        globalFlags: { local: false, noAutoStart: false, json: false },
        passthroughArgs: ["-s", "bogus", "shell", "ls"],
        helpRequested: false,
      },
    });
  });

  it("preserves --device on farm ad when no -- separator is used so passthrough policy sees it", () => {
    const noSep = preSplitArgv(["ad", "--lease", "l_2", "--device", "other", "snapshot"]);
    expect(noSep).toEqual({
      kind: "passthrough",
      target: {
        kind: "ad",
        globalFlags: { local: false, noAutoStart: false, json: false },
        lease: "l_2",
        passthroughArgs: ["--device", "other", "snapshot"],
        helpRequested: false,
      },
    });

    const withSep = preSplitArgv([
      "ad",
      "-l",
      "l_2",
      "--",
      "snapshot",
      "-i",
      "--device",
      "foo",
      "--help",
    ]);
    expect(withSep).toEqual({
      kind: "passthrough",
      target: {
        kind: "ad",
        globalFlags: { local: false, noAutoStart: false, json: false },
        lease: "l_2",
        passthroughArgs: ["snapshot", "-i", "--device", "foo", "--help"],
        helpRequested: false,
      },
    });
  });

  it("extracts simctl target and preserves --set and --help in passthrough tail", () => {
    const res = preSplitArgv([
      "simctl",
      "--lease=l_ios",
      "--",
      "--set",
      "/tmp/custom",
      "openurl",
      "https://example.com",
    ]);
    expect(res).toEqual({
      kind: "passthrough",
      target: {
        kind: "simctl",
        globalFlags: { local: false, noAutoStart: false, json: false },
        lease: "l_ios",
        passthroughArgs: ["--set", "/tmp/custom", "openurl", "https://example.com"],
        helpRequested: false,
      },
    });

    const help = preSplitArgv(["simctl", "--help"]);
    expect(help).toEqual({
      kind: "passthrough",
      target: {
        kind: "simctl",
        globalFlags: { local: false, noAutoStart: false, json: false },
        passthroughArgs: [],
        helpRequested: true,
      },
    });
  });

  it("parses farm run lease selectors and leaves child command flags untouched", () => {
    const res = preSplitArgv([
      "--hub",
      "http://hub:8780",
      "run",
      "--platform",
      "ios",
      "--model",
      "iPhone 16",
      "--minutes",
      "30",
      "--agent-device",
      "--mode",
      "slim",
      "--except",
      "photos,contacts",
      "--ephemeral",
      "--stop",
      "--connect",
      "--json",
      "--",
      "xcodebuild",
      "test",
      "--device",
      "foo",
      "--help",
    ]);
    expect(res).toEqual({
      kind: "passthrough",
      target: {
        kind: "run",
        globalFlags: {
          hub: "http://hub:8780",
          local: false,
          noAutoStart: false,
          json: true,
        },
        selector: {
          platform: "ios",
          model: "iPhone 16",
          minutes: 30,
          agentDevice: true,
          mode: "slim",
          except: ["photos", "contacts"],
          requires: [],
          ephemeral: true,
          excludeDevices: [],
          stopOnRelease: true,
          connect: true,
        },
        commandArgs: ["xcodebuild", "test", "--device", "foo", "--help"],
        helpRequested: false,
      },
    });
  });

  it("reports structured parse errors for missing values or invalid options before --", () => {
    const missingVal = preSplitArgv(["--json", "adb", "--lease"]);
    expect(missingVal.kind).toBe("error");
    if (missingVal.kind === "error") {
      expect(missingVal.json).toBe(true);
      expect(missingVal.message).toContain("--lease");
    }

    const unknownBeforeSep = preSplitArgv(["adb", "--bogus", "--", "shell", "ls"]);
    expect(unknownBeforeSep.kind).toBe("error");
    if (unknownBeforeSep.kind === "error") {
      expect(unknownBeforeSep.message).toContain("--bogus");
    }
  });

  it("splits comma-separated values cleanly", () => {
    expect(splitCommaValues(["a, b", "", "c", " d ,e "])).toEqual(["a", "b", "c", "d", "e"]);
  });
});

describe("normalizeCliError and error formatting", () => {
  it("maps FarmClient and CLI errors to the documented exit codes and JSON envelope", () => {
    expect(
      normalizeCliError(new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" })),
    ).toEqual({
      error: "no such lease",
      code: "LEASE_NOT_FOUND",
      exitCode: 10,
    });

    expect(
      normalizeCliError(
        new FarmNoneFree({ error: "all devices busy", code: "NONE_FREE", hint: "pass --wait 60" }),
      ),
    ).toEqual({
      error: "all devices busy",
      code: "NONE_FREE",
      exitCode: 11,
      hint: "pass --wait 60",
    });

    expect(
      normalizeCliError(new FarmUnauthorized({ error: "bad token", code: "UNAUTHORIZED" })),
    ).toEqual({
      error: "bad token",
      code: "UNAUTHORIZED",
      exitCode: 12,
    });

    expect(
      normalizeCliError(new FarmForbidden({ error: "admin only", code: "ADMIN_ONLY" })),
    ).toEqual({
      error: "admin only",
      code: "ADMIN_ONLY",
      exitCode: 13,
    });

    expect(normalizeCliError(new FarmGone({ error: "lease ended", code: "LEASE_ENDED" }))).toEqual({
      error: "lease ended",
      code: "LEASE_ENDED",
      exitCode: 14,
    });

    expect(
      normalizeCliError(
        new FarmClient.FarmTransportError({ operation: "GET /v1/devices", reason: "ECONNREFUSED" }),
      ),
    ).toEqual({
      error: "GET /v1/devices: ECONNREFUSED",
      code: "TRANSPORT_ERROR",
      exitCode: 16,
    });

    expect(
      normalizeCliError(
        new LocalDaemon.LocalDaemonError({ operation: "timeout", reason: "timed out" }),
      ),
    ).toEqual({
      error: "timed out",
      code: "LOCAL_DAEMON_ERROR",
      exitCode: 16,
    });

    expect(
      normalizeCliError(
        new Passthrough.PassthroughError({ code: "PASSTHROUGH_BLOCKED", reason: "blocked -s" }),
      ),
    ).toEqual({
      error: "blocked -s",
      code: "PASSTHROUGH_BLOCKED",
      exitCode: 13,
    });

    expect(
      normalizeCliError(new ResolveTarget.TargetResolutionError({ reason: "unknown profile" })),
    ).toEqual({
      error: "unknown profile",
      code: "CONFIG_ERROR",
      exitCode: 2,
    });

    expect(normalizeCliError(new CliError.MissingOption({ option: "config" }))).toMatchObject({
      code: "INVALID_ARGUMENTS",
      exitCode: 2,
    });

    const cliErr = normalizeCliError(
      new FarmCliError({
        code: "NO_ACTIVE_LEASE",
        reason: "no active lease",
        exitCode: 10,
        hint: "run farm lease",
      }),
    );
    expect(formatErrorJson(cliErr)).toBe(
      '{"error":"no active lease","code":"NO_ACTIVE_LEASE","hint":"run farm lease"}',
    );
    expect(formatErrorText(cliErr)).toBe("error: no active lease\nhint: run farm lease");
  });
});

describe("format helpers", () => {
  it("formats UTC timestamps accurately without Date", () => {
    expect(formatUtcTimestamp(0)).toBe("1970-01-01 00:00:00");
    expect(formatUtcTimestamp(1_700_000_000)).toBe("2023-11-14 22:13:20");
    expect(formatUtcTimestamp(1_709_164_800)).toBe("2024-02-29 00:00:00");
  });

  it("formats durations, relative times, tables, CSV cells, and SSE events", () => {
    expect(formatDurationSeconds(45)).toBe("45s");
    expect(formatDurationSeconds(125)).toBe("2m 5s");
    expect(formatDurationSeconds(7_380)).toBe("2h 3m");
    expect(formatDurationSeconds(90_000)).toBe("1d 1h");

    expect(formatRelative(1000, 1000)).toBe("now");
    expect(formatRelative(1120, 1000)).toBe("in 2m");
    expect(formatRelative(940, 1000)).toBe("1m ago");

    expect(
      renderTable(
        ["ID", "STATE"],
        [
          ["dev-1", "free"],
          ["longer-dev-2", "leased"],
        ],
      ),
    ).toBe(["ID            STATE", "dev-1         free", "longer-dev-2  leased"].join("\n"));

    expect(csvEscape("plain")).toBe("plain");
    expect(csvEscape('a, "b"')).toBe('"a, ""b"""');

    expect(
      formatHubEventLine(
        {
          _tag: "Event",
          id: "7",
          event: { type: "lease_changed", lease_id: "l_1", device_id: "d_1", action: "created" },
        },
        0,
      ),
    ).toBe("1970-01-01 00:00:00  #7 lease_changed  lease=l_1 device=d_1 action=created");
    expect(formatHubEventLine({ _tag: "Lagged", skipped: 4 }, 0)).toBe(
      "1970-01-01 00:00:00  lagged  skipped=4",
    );
  });
});

describe("Homebrew formula renderer", () => {
  it("parses SHA256SUMS and renders farm.rb.in with all placeholders substituted", () => {
    const templatePath = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../packaging/homebrew/farm.rb.in",
    );
    const template = NodeFS.readFileSync(templatePath, "utf8");
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const shaC = "c".repeat(64);
    const shaD = "d".repeat(64);

    const sums = parseSha256Sums(
      [
        `${shaA}  farm-aarch64-apple-darwin.tar.gz`,
        `${shaB}  farm-x86_64-apple-darwin.tar.gz`,
        `${shaC}  farm-aarch64-unknown-linux-gnu.tar.gz`,
        `${shaD}  farm-x86_64-unknown-linux-gnu.tar.gz`,
      ].join("\n"),
    );

    const rendered = renderHomebrewFormula(template, {
      tag: "farm-v0.5.0",
      repo: "aislopware/onicode",
      shaDarwinArm64: sums.get("farm-aarch64-apple-darwin.tar.gz")!,
      shaDarwinX64: sums.get("farm-x86_64-apple-darwin.tar.gz")!,
      shaLinuxArm64: sums.get("farm-aarch64-unknown-linux-gnu.tar.gz")!,
      shaLinuxX64: sums.get("farm-x86_64-unknown-linux-gnu.tar.gz")!,
    });

    expect(rendered).toContain('version "0.5.0"');
    expect(rendered).toContain(
      'url "https://github.com/aislopware/onicode/releases/download/farm-v0.5.0/farm-aarch64-apple-darwin.tar.gz"',
    );
    expect(rendered).toContain(`sha256 "${shaA}"`);
    expect(rendered).toContain(`sha256 "${shaB}"`);
    expect(rendered).toContain(`sha256 "${shaC}"`);
    expect(rendered).toContain(`sha256 "${shaD}"`);
    expect(rendered).not.toMatch(/@[A-Z0-9_]+@/);
    expect(normalizeFormulaVersion("farm-v0.5.0")).toBe("0.5.0");
    expect(FARM_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(FARM_GIT_SHA.length).toBeGreaterThan(0);
    expect(formatFarmVersion()).toContain(FARM_VERSION);
  });
});
