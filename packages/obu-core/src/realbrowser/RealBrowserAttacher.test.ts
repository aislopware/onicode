// oxlint-disable effecttsgo/node-builtin-import -- Tests build synthetic browser profile trees in temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as SecureFs from "../core/SecureFs.ts";
import { removeTree } from "../profile/copy.ts";
import {
  type BrowserSpec,
  brandFromBinaryPath,
  brandFromVersion,
  browserCandidates,
  requiresNonDefaultDir,
} from "./browsers.ts";
import {
  listProfiles,
  parseDevToolsActivePort,
  parseRemoteDebuggingPortArg,
  parseSingletonOwner,
} from "./profiles.ts";
import { pickRecencyIndex, resolveAbsProfile, selectPersonalTarget } from "./select.ts";
import {
  forgetTemplate,
  importTemplate,
  templateDirFor,
  templateImportGeneration,
  templateIsFresh,
  templateMatches,
} from "./template.ts";

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "obu-rb-test-"))),
      (dir) => removeTree(dir),
    ).pipe(Effect.flatMap(use)),
  );

describe("realbrowser parsers and browser tables", () => {
  it("parses DevToolsActivePort, --remote-debugging-port args, and SingletonLock targets", () => {
    assert.strictEqual(parseDevToolsActivePort("9222\n/devtools/browser/abc\n"), 9222);
    assert.strictEqual(parseDevToolsActivePort("0\n/devtools/browser/abc\n"), undefined);
    assert.strictEqual(parseDevToolsActivePort("not-a-port"), undefined);

    assert.strictEqual(
      parseRemoteDebuggingPortArg("/usr/bin/chrome\0--remote-debugging-port=9333\0--flag\0"),
      9333,
    );
    assert.strictEqual(
      parseRemoteDebuggingPortArg("/usr/bin/chrome --remote-debugging-port=0"),
      undefined,
    );

    assert.strictEqual(parseSingletonOwner("workstation-4242"), 4242);
    assert.strictEqual(parseSingletonOwner("my-host-name-9001"), 9001);
    assert.strictEqual(parseSingletonOwner("invalid"), undefined);
  });

  it("infers brands from version strings and binary paths across platforms", () => {
    assert.strictEqual(brandFromVersion("Google Chrome 144.0.7559.1"), "Chrome");
    assert.strictEqual(brandFromVersion("Brave Browser 1.75.175"), "Brave");
    assert.strictEqual(brandFromVersion("Microsoft Edge 135.0.0.0"), "Edge");
    assert.strictEqual(brandFromVersion("Chromium 144.0.0.0"), "Chromium");

    assert.isTrue(requiresNonDefaultDir("Chrome"));
    assert.isFalse(requiresNonDefaultDir("Brave"));
    assert.isFalse(requiresNonDefaultDir("Chromium"));

    assert.strictEqual(
      brandFromBinaryPath("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "Chrome",
    );
    assert.strictEqual(brandFromBinaryPath("/Applications/Arc.app/Contents/MacOS/Arc"), "Arc");
    assert.strictEqual(brandFromBinaryPath("/usr/bin/vivaldi-stable"), "Vivaldi");

    const macIds = browserCandidates({ platform: "darwin", homeDir: "/Users/alice" }).map(
      (b) => b.id,
    );
    assert.include(macIds, "chrome");
    assert.include(macIds, "chrome-canary");
    assert.include(macIds, "brave");
    assert.include(macIds, "arc");
    assert.include(macIds, "opera-gx");

    const linuxIds = browserCandidates({
      platform: "linux",
      homeDir: "/home/alice",
      env: () => undefined,
    }).map((b) => b.id);
    assert.strictEqual(linuxIds[0], "chromium");
    assert.include(linuxIds, "chrome");
    assert.include(linuxIds, "brave");
    assert.include(linuxIds, "edge");
    assert.include(linuxIds, "vivaldi");
  });
});

describe("realbrowser profile enumeration and selection", () => {
  it.effect(
    "lists Local State profiles, drops System/Guest/traversal entries, and detects Opera flat roots",
    () =>
      withTempDir((dir) =>
        Effect.promise(async () => {
          const chromeRoot = NodePath.join(dir, "chrome");
          await NodeFSP.mkdir(NodePath.join(chromeRoot, "Default"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(chromeRoot, "Profile 1"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(chromeRoot, "System Profile"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(chromeRoot, "Guest Profile"), { recursive: true });

          await NodeFSP.writeFile(
            NodePath.join(chromeRoot, "Local State"),
            JSON.stringify({
              profile: {
                last_used: "Profile 1",
                info_cache: {
                  Default: { name: "Personal" },
                  "Profile 1": { name: "Work" },
                  "../escape": { name: "Evil" },
                  Ghost: { name: "Deleted" },
                },
              },
            }),
          );
          await NodeFSP.writeFile(NodePath.join(chromeRoot, "Default", "Preferences"), "{}");
          await NodeFSP.writeFile(NodePath.join(chromeRoot, "Profile 1", "Preferences"), "{}");
          await NodeFSP.writeFile(NodePath.join(chromeRoot, "System Profile", "Preferences"), "{}");
          await NodeFSP.writeFile(NodePath.join(chromeRoot, "Guest Profile", "Preferences"), "{}");

          const profiles = listProfiles(chromeRoot);
          assert.deepStrictEqual(profiles.map((p) => p.key).sort(), ["Default", "Profile 1"]);
          const work = profiles.find((p) => p.key === "Profile 1");
          assert.strictEqual(work?.name, "Work");

          // Absolute profile subdir re-roots to parent user-data-dir.
          const resolvedSub = resolveAbsProfile(NodePath.join(chromeRoot, "Profile 1"));
          assert.isTrue(Result.isSuccess(resolvedSub));
          if (Result.isSuccess(resolvedSub)) {
            assert.strictEqual(resolvedSub.success.root, chromeRoot);
            assert.strictEqual(resolvedSub.success.key, "Profile 1");
          }

          // Opera flat-root stores Preferences directly in root -> sentinel key ".".
          const operaRoot = NodePath.join(dir, "opera");
          await NodeFSP.mkdir(operaRoot, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(operaRoot, "Preferences"), "{}");
          const operaProfiles = listProfiles(operaRoot);
          assert.strictEqual(operaProfiles.length, 1);
          assert.strictEqual(operaProfiles[0]?.key, ".");
        }),
      ),
  );

  it.effect(
    "selectPersonalTarget chooses attach-first (fixed port or DevToolsActivePort) and falls back to clone",
    () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          assert.strictEqual(pickRecencyIndex([100, 100, 50]), 0);
          assert.strictEqual(pickRecencyIndex([10, 50, 50]), 1);

          const root = NodePath.join(dir, "chrome-root");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(root, "Default"), { recursive: true });
            await NodeFSP.writeFile(NodePath.join(root, "Default", "Preferences"), "{}");
          });

          const fakeSpec: BrowserSpec = {
            id: "chrome",
            name: "Google Chrome",
            brand: "Chrome",
            binary: "/fake/chrome",
            profileRoot: root,
          };

          // 1. Live fixed personalPort (from WorkerConfig.personal?.port) -> attach immediately.
          const fixedPlan = yield* selectPersonalTarget({
            personalPort: 9222,
            probeFixedPortLive: () => Effect.succeed(true),
            browsers: [],
          });
          assert.strictEqual(fixedPlan.mode, "attach");
          if (fixedPlan.mode === "attach") {
            assert.strictEqual(fixedPlan.port, 9222);
            assert.strictEqual(fixedPlan.source, "fixed-port");
          }

          // 2. Dead fixed port + live DevToolsActivePort on root -> attach via DevToolsActivePort.
          const activePlan = yield* selectPersonalTarget({
            personalPort: 9222,
            probeFixedPortLive: () => Effect.succeed(false),
            browsers: [fakeSpec],
            probeRootLivePort: () => Effect.succeed(9444),
          });
          assert.strictEqual(activePlan.mode, "attach");
          if (activePlan.mode === "attach") {
            assert.strictEqual(activePlan.port, 9444);
            assert.strictEqual(activePlan.source, "devtools-active-port");
          }

          // 3. No live debug endpoint -> automatic fallback to clone (never Profile mode).
          const noLivePort: number | undefined = undefined;
          const clonePlan = yield* selectPersonalTarget({
            personalPort: 9222,
            probeFixedPortLive: () => Effect.succeed(false),
            browsers: [fakeSpec],
            probeRootLivePort: () => Effect.succeed(noLivePort),
          });
          assert.strictEqual(clonePlan.mode, "clone");
          if (clonePlan.mode === "clone") {
            assert.strictEqual(clonePlan.spec.id, "chrome");
            assert.strictEqual(clonePlan.profileDirectory, "Default");
          }
        }),
      ),
  );
});

describe("realbrowser clone template import, sanitization, and freshness", () => {
  it.effect(
    "imports template, clears crash markers, detects source updates, and forgets cleanly",
    () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const fs = yield* SecureFs.SecureFs;
          const obuRoot = NodePath.join(dir, "obu");
          const srcRoot = NodePath.join(dir, "source-chrome");
          yield* fs.createDirAll(NodePath.join(srcRoot, "Default", "Network"));
          yield* fs.createDirAll(NodePath.join(srcRoot, "Sessions"));

          yield* fs.writeFile(
            NodePath.join(srcRoot, "Local State"),
            JSON.stringify({ profile: { info_cache: { Default: { name: "Main" } } } }),
          );
          yield* fs.writeFile(
            NodePath.join(srcRoot, "Default", "Preferences"),
            JSON.stringify({ profile: { exit_type: "Crashed", exited_cleanly: false } }),
          );
          yield* fs.writeFile(NodePath.join(srcRoot, "Default", "Network", "Cookies"), "cookie-v1");
          yield* fs.writeFile(NodePath.join(srcRoot, "Sessions", "Session_1"), "old-tabs");

          const stats = yield* importTemplate(obuRoot, "chrome", srcRoot, fs);
          assert.isTrue(stats.copiedCookies);
          assert.deepStrictEqual(stats.failedCritical, []);
          assert.isTrue(templateMatches(obuRoot, "chrome", srcRoot));
          assert.isTrue(templateIsFresh(obuRoot, "chrome", srcRoot, "Default"));
          assert.isDefined(yield* templateImportGeneration(obuRoot, "chrome", fs));

          // Session restore files excluded; crash markers sanitized to Normal/true.
          const tpl = templateDirFor(obuRoot, "chrome");
          assert.isUndefined(yield* fs.lstat(NodePath.join(tpl, "Sessions")));
          const sanitizedRaw = new TextDecoder().decode(
            yield* fs.readFileNoFollow(NodePath.join(tpl, "Default", "Preferences")),
          );
          const sanitized = JSON.parse(sanitizedRaw) as {
            profile?: { exit_type?: string; exited_cleanly?: boolean };
          };
          assert.strictEqual(sanitized.profile?.exit_type, "Normal");
          assert.strictEqual(sanitized.profile?.exited_cleanly, true);

          // Updating cookie bytes in source invalidates freshness immediately.
          yield* fs.writeFile(
            NodePath.join(srcRoot, "Default", "Network", "Cookies"),
            "cookie-v2-longer-payload",
          );
          assert.isFalse(templateIsFresh(obuRoot, "chrome", srcRoot, "Default"));

          assert.isTrue(yield* forgetTemplate(obuRoot, "chrome"));
          assert.isFalse(templateMatches(obuRoot, "chrome", srcRoot));
        }).pipe(Effect.provide(SecureFs.layer)),
      ),
  );
});
