// oxlint-disable effecttsgo/node-builtin-import -- Tests create temporary directories and executables for discovery and Flatpak checks.
import * as NodeBuffer from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import { removeTree } from "../profile/copy.ts";
import { OBU_WORKER_PROTOCOL } from "../rpc/schemas.ts";
import * as Alerts from "./alerts.ts";
import { discoverChromeWith, isSnapConfined, pickBrowser } from "./ChromeDiscovery.ts";
import {
  capabilitiesForVersion,
  decideIncognito,
  isAffectedPi,
  parseChromeVersion,
} from "./compat.ts";
import { applyXvfbEnv, buildXauthorityRecord } from "./Display.ts";
import {
  escapeFlatpakFilesystemArg,
  findFlatpakBrowser,
  flatpakInstallations,
  flatpakRunArgs,
  isAppId,
  parseFlatpakExport,
} from "./Flatpak.ts";
import {
  DISK_CACHE_SIZE_BYTES,
  GL_STAGES,
  audioEnabledFrom,
  launchArgs,
  launchArgsReal,
  mergeFeatureLists,
  orderedGlStages,
  splitChromeFlags,
} from "./flags.ts";
import { extractOnceReply } from "./glProbe.ts";
import { formatProxyFlags, resolveBrowserProxy } from "./proxy.ts";

const makeEnv = (pairs: Readonly<Record<string, string>>) => (key: string) => pairs[key];

const makeAlertLayer = (options?: {
  readonly target?: "isolated" | "personal" | "panel";
  readonly env?: Record<string, string>;
}) => {
  const configLayer = WorkerConfig.layer(
    {
      protocol: OBU_WORKER_PROTOCOL,
      buildHash: "test",
      home: "/tmp/obu-browser-test",
      sessionName: "s1",
      target: options?.target ?? "isolated",
      noActivate: true,
    },
    options?.env ?? {},
  );
  const deps = Layer.mergeAll(configLayer, LaunchFacts.layer);
  return Alerts.layer.pipe(Layer.provideMerge(deps));
};

describe("Chrome flags and GL ladder", () => {
  it("promotes host-learned GL stage while preserving remaining fallbacks", () => {
    assert.deepStrictEqual(orderedGlStages(undefined), GL_STAGES);
    assert.deepStrictEqual(orderedGlStages("gl-egl"), GL_STAGES);
    assert.deepStrictEqual(orderedGlStages("swiftshader"), [
      "swiftshader",
      "gl-egl",
      "gl-egl",
      "gl",
    ]);
    assert.deepStrictEqual(orderedGlStages("gl"), ["gl", "gl-egl", "gl-egl", "swiftshader"]);
  });

  it("builds isolated flags with platform-pinned ANGLE, disk cache, feature merge, and no --disable-gpu", () => {
    const linuxHeadful = launchArgs({
      stage: "gl-egl",
      headful: true,
      noSandbox: false,
      muteAudio: true,
      port: 9222,
      userDataDir: "/tmp/sess-1",
      diskCacheDir: "/tmp/cache-0",
      extra: ["--disable-features=CustomFeature,PdfPlugin"],
      platform: "linux",
    });

    assert.include(linuxHeadful, "--ozone-platform=x11");
    assert.include(linuxHeadful, "--use-angle=gl-egl");
    assert.include(linuxHeadful, "--window-size=1920,1080");
    assert.include(linuxHeadful, "--ignore-gpu-blocklist");
    assert.include(linuxHeadful, "--enable-unsafe-swiftshader");
    assert.include(linuxHeadful, "--mute-audio");
    assert.include(linuxHeadful, "--disk-cache-dir=/tmp/cache-0");
    assert.include(linuxHeadful, `--disk-cache-size=${DISK_CACHE_SIZE_BYTES}`);
    assert.notInclude(linuxHeadful, "--headless=new");
    assert.notInclude(linuxHeadful, "--disable-gpu");

    // Feature lists merged into first occurrence with duplicates dropped.
    const disableFeatures = linuxHeadful.filter((f) => f.startsWith("--disable-features="));
    assert.strictEqual(disableFeatures.length, 1);
    assert.isTrue(disableFeatures[0]?.includes("PdfPlugin"));
    assert.isTrue(disableFeatures[0]?.includes("CustomFeature"));
    assert.strictEqual(
      disableFeatures[0]?.split("PdfPlugin").length,
      2,
      "PdfPlugin must appear once",
    );

    const macGl = launchArgs({
      stage: "gl",
      headful: true,
      noSandbox: false,
      muteAudio: false,
      port: 9222,
      userDataDir: "/tmp/sess-1",
      extra: [],
      platform: "darwin",
    });
    assert.include(macGl, "--use-angle=metal");
    assert.notInclude(macGl, "--ozone-platform=x11");
    assert.notInclude(macGl, "--mute-audio");

    const winGl = launchArgs({
      stage: "gl",
      headful: false,
      noSandbox: true,
      muteAudio: true,
      port: 9333,
      userDataDir: "C:\\tmp\\sess",
      extra: [],
      platform: "win32",
    });
    assert.include(winGl, "--use-angle=d3d11");
    assert.include(winGl, "--headless=new");
    assert.include(winGl, "--no-sandbox");
  });

  it("builds real-browser clone flags without stealth masks and skips '.' sentinel profile directory", () => {
    const operaClone = launchArgsReal({
      headless: false,
      noSandbox: false,
      muteAudio: true,
      ozoneX11: true,
      port: 9444,
      userDataDir: "/tmp/rb-opera",
      profileDirectory: ".",
      extra: [],
    });
    assert.notInclude(operaClone, "--disable-extensions");
    assert.include(operaClone, "--ozone-platform=x11");
    assert.isFalse(operaClone.some((flag) => flag.startsWith("--profile-directory=")));

    const chromeClone = launchArgsReal({
      headless: true,
      noSandbox: false,
      muteAudio: false,
      ozoneX11: false,
      port: 9445,
      userDataDir: "/tmp/rb-chrome",
      profileDirectory: "Profile 2",
      extra: [],
    });
    assert.include(chromeClone, "--headless=new");
    assert.include(chromeClone, "--profile-directory=Profile 2");
  });

  it("splits OBU_CHROME_FLAGS shell-style and refuses unterminated quotes without echoing input", () => {
    const ok = splitChromeFlags('--user-agent="Mozilla/5.0 (X11; Linux)" --lang=en-US');
    assert.isTrue(Result.isSuccess(ok));
    if (Result.isSuccess(ok)) {
      assert.deepStrictEqual(ok.success, ["--user-agent=Mozilla/5.0 (X11; Linux)", "--lang=en-US"]);
    }

    const bad = splitChromeFlags('--secret-token="unclosed-secret-123');
    assert.isTrue(Result.isFailure(bad));
    if (Result.isFailure(bad)) {
      assert.notInclude(bad.failure, "unclosed-secret-123");
    }

    assert.isTrue(audioEnabledFrom("1", false));
    assert.isFalse(audioEnabledFrom("off", true));
    assert.isTrue(audioEnabledFrom(undefined, true));
    assert.deepStrictEqual(
      mergeFeatureLists(["--enable-features=A,B", "--foo", "--enable-features=B,C"]),
      ["--enable-features=A,B,C", "--foo"],
    );
  });
});

describe("Chrome version compat and proxy flags", () => {
  it("parses Chrome versions and derives capability gates", () => {
    const v139 = parseChromeVersion("Google Chrome 139.0.7258.66");
    assert.isDefined(v139);
    assert.strictEqual(v139.major, 139);
    assert.deepStrictEqual(capabilitiesForVersion(v139), {
      headlessNew: true,
      requiresUnsafeSwiftShader: true,
      refusesDefaultProfileDebug: true,
      inspectRemoteDebugging: false,
    });

    const v144 = parseChromeVersion("Chrome/144.0.7559.1");
    assert.isDefined(v144);
    assert.isTrue(capabilitiesForVersion(v144).inspectRemoteDebugging);
  });

  it("confines Raspberry Pi incognito compat to Debian/Raspbian trixie on Linux arm64", () => {
    const debian = "ID=debian\nVERSION_CODENAME=trixie\n";
    assert.isTrue(isAffectedPi("linux", "arm64", debian, "Raspberry Pi 5 Model B Rev 1.0\0"));
    assert.isFalse(isAffectedPi("linux", "x64", debian, "Raspberry Pi 5"));
    assert.isFalse(
      isAffectedPi("linux", "arm64", "ID=ubuntu\nVERSION_CODENAME=trixie", "Raspberry Pi 5"),
    );

    const auto = decideIncognito("auto", true, false, []);
    assert.isTrue(Result.isSuccess(auto) && auto.success);
    const customDir = decideIncognito("auto", true, true, []);
    assert.isTrue(Result.isSuccess(customDir) && !customDir.success);
    const disabled = decideIncognito("0", true, false, []);
    assert.isTrue(Result.isSuccess(disabled) && !disabled.success);
    const invalid = decideIncognito("typo", false, false, []);
    assert.isTrue(Result.isFailure(invalid));
  });

  it.effect("validates browser proxies and redacts credentials on rejection", () =>
    Effect.gen(function* () {
      const ok = yield* resolveBrowserProxy("socks5://127.0.0.1:1080");
      assert.isDefined(ok);
      assert.deepStrictEqual(
        formatProxyFlags(ok, { bypassList: "<-loopback>", forceWebRtcProxy: true }),
        [
          "--proxy-server=socks5://127.0.0.1:1080",
          "--proxy-bypass-list=<-loopback>",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      );

      const rejected = yield* Effect.result(
        resolveBrowserProxy("http://alice:super-secret@proxy.example:8080"),
      );
      assert.isTrue(Result.isFailure(rejected));
      if (Result.isFailure(rejected)) {
        assert.notInclude(rejected.failure.message, "super-secret");
        assert.include(rejected.failure.message, "value redacted");
      }
    }),
  );
});

describe("Chrome discovery, Flatpak, Xauthority, and GL probe helpers", () => {
  it("prefers native installs over snap-confined paths and orders Flatpak exports", () => {
    assert.isTrue(isSnapConfined("/snap/bin/chromium"));
    assert.isFalse(isSnapConfined("/usr/bin/chromium"));

    assert.strictEqual(
      pickBrowser([
        ["chromium", "/snap/bin/chromium"],
        ["google-chrome", "/usr/bin/google-chrome"],
      ]),
      "/usr/bin/google-chrome",
    );
    assert.strictEqual(pickBrowser([["chromium", "/snap/bin/chromium"]]), "/snap/bin/chromium");

    const installed = new Set([
      "/user-fp/exports/bin/com.brave.Browser",
      "/sys-fp/exports/bin/org.chromium.Chromium",
    ]);
    const env = makeEnv({
      PATH: "",
      FLATPAK_USER_DIR: "/user-fp",
      FLATPAK_SYSTEM_DIR: "/sys-fp",
    });
    assert.strictEqual(
      findFlatpakBrowser(env, (p) => installed.has(p)),
      "/sys-fp/exports/bin/org.chromium.Chromium",
    );
    assert.strictEqual(
      discoverChromeWith({
        platform: "linux",
        env,
        checkExecutable: (p) => installed.has(p),
        hasNixStore: false,
      }),
      "/sys-fp/exports/bin/org.chromium.Chromium",
    );
  });

  it("parses Flatpak exports, escapes filesystem paths, and formats Xauthority records", () => {
    assert.isTrue(isAppId("org.chromium.Chromium"));
    assert.isFalse(isAppId("--command=sh.a.b"));

    const env = makeEnv({
      FLATPAK_USER_DIR: "/fp/user",
      FLATPAK_SYSTEM_DIR: "/fp/sys",
    });
    assert.deepStrictEqual(flatpakInstallations(env), ["/fp/user", "/fp/sys"]);

    const parsed = parseFlatpakExport("/fp/user/exports/bin/org.chromium.Chromium", env);
    assert.deepStrictEqual(parsed, { appId: "org.chromium.Chromium", scope: "--user" });
    assert.strictEqual(
      escapeFlatpakFilesystemArg("/odd:dir\\x/sess-1"),
      "--filesystem=/odd\\:dir\\\\x/sess-1",
    );
    if (parsed !== undefined) {
      assert.deepStrictEqual(
        flatpakRunArgs({
          exportInfo: parsed,
          userDataDir: "/state/sess",
          downloadsDir: "/state/dl",
          stagingDir: "/state/up",
          xdg: { dataHome: "/state/xdg", dataDirs: "/usr/share" },
        }),
        [
          "run",
          "--user",
          "--filesystem=/state/sess",
          "--filesystem=/state/dl",
          "--filesystem=/state/up",
          "--env=XDG_DATA_HOME=/state/xdg",
          "--env=XDG_DATA_DIRS=/usr/share",
          "org.chromium.Chromium",
        ],
      );
    }

    const cookie = new Uint8Array(16).fill(0xab);
    const rec = buildXauthorityRecord("testbox", 105, cookie);
    const view = NodeBuffer.Buffer.from(rec);
    assert.strictEqual(view.readUInt16BE(0), 256);
    assert.isTrue(view.includes(NodeBuffer.Buffer.from("MIT-MAGIC-COOKIE-1", "ascii")));
    assert.isTrue(view.includes(NodeBuffer.Buffer.from("105", "ascii")));

    const updatedEnv = applyXvfbEnv(
      { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", HOME: "/home/u" },
      { display: ":105", authFile: "/tmp/.obu-x105-xauth" },
    );
    assert.strictEqual(updatedEnv.DISPLAY, ":105");
    assert.strictEqual(updatedEnv.XAUTHORITY, "/tmp/.obu-x105-xauth");
    assert.isUndefined(updatedEnv.WAYLAND_DISPLAY);
    assert.isUndefined(updatedEnv.XDG_SESSION_TYPE);
  });

  it("classifies GL probe replies and drains Alerts one-shot latches cleanly", () => {
    assert.deepStrictEqual(
      extractOnceReply({ result: { value: JSON.stringify({ m: "ANGLE (Intel)", w: null }) } }),
      { _tag: "Live", renderer: "ANGLE (Intel)" },
    );
    assert.deepStrictEqual(extractOnceReply({ result: { value: "__bb_skip__" } }), {
      _tag: "Skip",
    });
  });

  it.effect("Alerts drains each degradation latch once and re-arms GL alert", () =>
    Effect.gen(function* () {
      const facts = yield* LaunchFacts.LaunchFacts;
      const alerts = yield* Alerts.Alerts;

      yield* facts.update({ launchedHeadless: true, launchedNoSandbox: true });
      const first = yield* alerts.pendingNotes;
      assert.strictEqual(first.length, 2);
      assert.isTrue(first.some((n) => n.includes("--headless=new")));
      assert.isTrue(first.some((n) => n.includes("--no-sandbox")));
      assert.deepStrictEqual(yield* alerts.pendingNotes, []);

      yield* facts.setGpuState({ _tag: "Missing" });
      yield* facts.update({ glMidSessionLoss: true });
      const glLoss = yield* alerts.pendingNotes;
      assert.strictEqual(glLoss.length, 1);
      assert.include(glLoss[0] ?? "", "LOST WebGL mid-session");
      assert.deepStrictEqual(yield* alerts.pendingNotes, []);

      yield* alerts.resetGlAlert;
      yield* facts.setGpuState({ _tag: "Missing" });
      const glLaunch = yield* alerts.pendingNotes;
      assert.strictEqual(glLaunch.length, 1);
      assert.include(glLaunch[0] ?? "", "has no WebGL");
    }).pipe(Effect.provide(makeAlertLayer())),
  );

  it.effect("discovers executable binary on real temp PATH without launching Chrome", () =>
    Effect.scoped(
      Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "obu-disc-test-"))),
        (dir) => removeTree(dir),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const platform = yield* HostProcess.Platform;
            yield* Effect.promise(async () => {
              const fake = NodePath.join(dir, "chromium");
              await NodeFSP.writeFile(fake, "#!/bin/sh\nexit 0\n");
              if (platform !== "win32") await NodeFSP.chmod(fake, 0o700);
              const found = discoverChromeWith({
                platform: platform === "win32" ? "linux" : platform,
                env: makeEnv({ PATH: dir }),
                hasNixStore: false,
              });
              assert.strictEqual(found, fake);
            });
          }),
        ),
      ),
    ),
  );
});
