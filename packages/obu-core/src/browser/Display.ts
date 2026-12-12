// oxlint-disable effecttsgo/node-builtin-import -- Xvfb display management uses Node child_process, crypto, fs and /proc inspection.
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { acquireLock } from "../profile/locks.ts";
import * as ChromeDiscovery from "./ChromeDiscovery.ts";
import { type EnvLookup } from "./Flatpak.ts";
import { hasChildExited, killChildTree, pidHoldsSocket } from "./processTree.ts";

export const XVFB_SCREEN_WIDTH = 1920;
export const XVFB_SCREEN_HEIGHT = 1080;
export const XVFB_DPI = 96;

const XVFB_DISPLAY_MIN = 99;
const XVFB_DISPLAY_MAX = 199;
const isLinuxPlatform = (platform: NodeJS.Platform): boolean =>
  platform === "linux" || platform === "android";

export class DisplayError extends Schema.TaggedError<DisplayError>()("DisplayError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface VirtualDisplayHandle {
  readonly displayNum: number;
  readonly display: string;
  readonly authFile: string;
  readonly close: Effect.Effect<void>;
}

const hostEnv: EnvLookup = (key) => process.env[key];
const currentHostEnv = (): Readonly<Record<string, string | undefined>> => process.env;

const readTextSync = (path: string): string | undefined => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const spawnDetached = (
  command: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string | undefined>>,
): NodeChildProcess.ChildProcess | undefined => {
  try {
    return NodeChildProcess.spawn(command, args, {
      ...(env === undefined ? {} : { env }),
      stdio: "ignore",
      detached: true,
    });
  } catch {
    return undefined;
  }
};

/** Builds a binary Xauthority `FamilyLocal` + `MIT-MAGIC-COOKIE-1` record matching `xauth add`. */
export const buildXauthorityRecord = (
  hostname: string,
  displayNum: number,
  cookie: Uint8Array,
): Uint8Array => {
  const hostBytes = NodeBuffer.Buffer.from(hostname, "utf8");
  const dispBytes = NodeBuffer.Buffer.from(String(displayNum), "utf8");
  const nameBytes = NodeBuffer.Buffer.from("MIT-MAGIC-COOKIE-1", "ascii");
  const total =
    2 + 2 + hostBytes.length + 2 + dispBytes.length + 2 + nameBytes.length + 2 + cookie.length;
  const out = NodeBuffer.Buffer.allocUnsafe(total);
  let offset = 0;
  const writeU16 = (value: number) => {
    out.writeUInt16BE(value, offset);
    offset += 2;
  };
  const writeField = (bytes: Uint8Array) => {
    writeU16(bytes.length);
    out.set(bytes, offset);
    offset += bytes.length;
  };
  writeU16(256); // FamilyLocal
  writeField(hostBytes);
  writeField(dispBytes);
  writeField(nameBytes);
  writeField(cookie);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
};

/** Applies Xvfb DISPLAY/XAUTHORITY and strips Wayland variables so Chrome cannot escape onto the host screen. */
export const applyXvfbEnv = (
  env: Readonly<Record<string, string | undefined>>,
  display: Pick<VirtualDisplayHandle, "display" | "authFile">,
): Record<string, string | undefined> => {
  const next: Record<string, string | undefined> = {
    ...env,
    DISPLAY: display.display,
    XAUTHORITY: display.authFile,
  };
  delete next.WAYLAND_DISPLAY;
  delete next.XDG_SESSION_TYPE;
  return next;
};

interface UnixListeners {
  readonly pathInodes: ReadonlyArray<bigint>;
  readonly abstractInodes: ReadonlyArray<bigint>;
}

const parseProcNetUnix = (text: string, displayNum: number): UnixListeners => {
  const pathTarget = `/tmp/.X11-unix/X${displayNum}`;
  const abstractTarget = `@/tmp/.X11-unix/X${displayNum}`;
  const pathInodes: Array<bigint> = [];
  const abstractInodes: Array<bigint> = [];

  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/u);
    const state = fields[5];
    const inode = fields[6];
    const sockPath = fields[7];
    // State 01 = SS_UNCONNECTED (listening unix socket), Flags column includes ACCON (00010000).
    if (state !== "01" || inode === undefined || sockPath === undefined || !/^\d+$/u.test(inode)) {
      continue;
    }
    if (sockPath === pathTarget) pathInodes.push(BigInt(inode));
    else if (sockPath === abstractTarget) abstractInodes.push(BigInt(inode));
  }
  return { pathInodes, abstractInodes };
};

/**
 * Verifies `/tmp/.X11-unix/X<n>` (and its abstract twin if present) is owned by `childPid` via
 * `/proc/net/unix` + `/proc/<pid>/fd`, preventing co-user socket pre-placement in `/tmp/.X11-unix`.
 */
export const xvfbSocketOwnedBy = (childPid: number, displayNum: number): boolean => {
  if (
    !isLinuxPlatform(HostProcess.Platform.defaultValue()) ||
    !Number.isInteger(childPid) ||
    childPid <= 0
  ) {
    return false;
  }
  const text = readTextSync("/proc/net/unix");
  if (text === undefined) return false;
  const { pathInodes, abstractInodes } = parseProcNetUnix(text, displayNum);
  if (pathInodes.length === 0) return false;
  const pathOwned = pathInodes.some((inode) => pidHoldsSocket(childPid, inode));
  if (!pathOwned) return false;
  if (abstractInodes.length === 0) return true;
  return abstractInodes.every((inode) => pidHoldsSocket(childPid, inode));
};

export const findWindowManager = (env: EnvLookup = hostEnv): string | undefined => {
  if (!isLinuxPlatform(HostProcess.Platform.defaultValue())) return undefined;
  for (const candidate of ["/usr/bin/xfwm4", "/usr/local/bin/xfwm4"]) {
    if (ChromeDiscovery.isExecutable(candidate)) return candidate;
  }
  return ChromeDiscovery.findInPath("xfwm4", env);
};

const writeAuthFile = async (displayNum: number, nanos: bigint): Promise<string | undefined> => {
  const cookie = NodeCrypto.randomBytes(16);
  const host = NodeOS.hostname() || "localhost";
  const record = buildXauthorityRecord(host, displayNum, cookie);
  const path = `/tmp/.obu-x${displayNum}-xauth-${process.pid}-${nanos}`;
  try {
    const handle = await NodeFSP.open(path, "wx", 0o600);
    try {
      await handle.writeFile(record);
    } finally {
      await handle.close();
    }
    return path;
  } catch {
    return undefined;
  }
};

const runXprop = (
  args: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
): Effect.Effect<string | undefined> =>
  Effect.callback<string | undefined>((resume) => {
    const child = NodeChildProcess.execFile(
      "xprop",
      args,
      { encoding: "utf8", env, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        const result: string | undefined = error === null ? stdout : undefined;
        resume(Effect.succeed(result));
      },
    );
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  }).pipe(Effect.timeoutOption(Duration.millis(1_500)), Effect.map(Option.getOrUndefined));

const spawnWindowManager = Effect.fn("Display.spawnWindowManager")(function* (
  displayNum: number,
  authFile: string,
) {
  const wmPath = findWindowManager();
  if (wmPath === undefined) {
    const none: NodeChildProcess.ChildProcess | undefined = undefined;
    return none;
  }

  const wmEnv = applyXvfbEnv(currentHostEnv(), { display: `:${displayNum}`, authFile });
  const child = yield* Effect.sync(() =>
    spawnDetached(wmPath, ["--compositor=off", "--replace"], wmEnv),
  );

  if (child === undefined) {
    const none: NodeChildProcess.ChildProcess | undefined = undefined;
    return none;
  }

  let wmAlive = true;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (hasChildExited(child)) {
      wmAlive = false;
      break;
    }
    const out = yield* runXprop(["-root", "-notype", "_NET_SUPPORTING_WM_CHECK"], wmEnv);
    if (out === undefined) break;
    const trimmed = out.trim();
    if (trimmed.length > 0 && !trimmed.includes("no such atom")) break;
    yield* Effect.sleep(Duration.millis(50));
  }

  if (wmAlive) {
    const workArea = `0, 0, ${XVFB_SCREEN_WIDTH}, ${XVFB_SCREEN_HEIGHT - 40}`;
    yield* runXprop(
      [
        "-display",
        `:${displayNum}`,
        "-root",
        "-f",
        "_NET_WORKAREA",
        "32c",
        "-set",
        "_NET_WORKAREA",
        workArea,
      ],
      wmEnv,
    );
  }

  return child;
});

const removeBestEffort = (path: string): Effect.Effect<void> =>
  Effect.promise(() => NodeFSP.rm(path, { force: true }).catch(() => undefined));

export class Display extends Context.Service<
  Display,
  {
    readonly available: Effect.Effect<boolean>;
    readonly start: Effect.Effect<VirtualDisplayHandle | undefined, DisplayError, Scope.Scope>;
  }
>()("@onicode/obu-core/browser/Display") {}

const make = Effect.gen(function* () {
  const discovery = yield* ChromeDiscovery.ChromeDiscovery;

  const available = Effect.zipWith(
    HostProcess.Platform,
    discovery.findXvfb,
    (platform, path) => isLinuxPlatform(platform) && path !== undefined,
  );

  const claimFreeDisplay = Effect.fn("Display.claimFreeDisplay")(function* () {
    for (let n = XVFB_DISPLAY_MIN; n <= XVFB_DISPLAY_MAX; n += 1) {
      if (NodeFS.existsSync(`/tmp/.X${n}-lock`)) continue;
      const claimPath = `/tmp/.obu-x${n}-claim`;
      const lock = yield* acquireLock(claimPath, {
        attempts: 1,
        staleMs: null,
        unparseableStaleMs: 60_000,
        supersedeSelf: false,
      });
      if (lock !== undefined) return { displayNum: n, claimLock: lock };
    }
    const none:
      | {
          readonly displayNum: number;
          readonly claimLock: { readonly release: Effect.Effect<void> };
        }
      | undefined = undefined;
    return none;
  });

  const start = Effect.gen(function* () {
    if (!isLinuxPlatform(yield* HostProcess.Platform)) {
      const none: VirtualDisplayHandle | undefined = undefined;
      return none;
    }
    const xvfbPath = yield* discovery.findXvfb;
    if (xvfbPath === undefined) {
      const none: VirtualDisplayHandle | undefined = undefined;
      return none;
    }

    let lastErr = "no free display claim";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claimed = yield* claimFreeDisplay();
      if (claimed === undefined) {
        lastErr = "no free display claim";
        break;
      }
      const { displayNum, claimLock } = claimed;
      const nanos = yield* Clock.currentTimeNanos;
      const authFile = yield* Effect.promise(() => writeAuthFile(displayNum, nanos));
      if (authFile === undefined) {
        yield* claimLock.release;
        lastErr = "cannot write Xauthority file";
        continue;
      }

      const child = yield* Effect.sync(() =>
        spawnDetached(xvfbPath, [
          `:${displayNum}`,
          "-screen",
          "0",
          `${XVFB_SCREEN_WIDTH}x${XVFB_SCREEN_HEIGHT}x24`,
          "-dpi",
          String(XVFB_DPI),
          "-auth",
          authFile,
          "-nolisten",
          "tcp",
        ]),
      );

      if (child === undefined || child.pid === undefined) {
        yield* claimLock.release;
        yield* removeBestEffort(authFile);
        lastErr = "failed to spawn Xvfb";
        continue;
      }

      const xvfbPid = child.pid;
      let ready = false;
      for (let poll = 0; poll < 20; poll += 1) {
        if (hasChildExited(child)) {
          lastErr = `Xvfb :${displayNum} exited during startup`;
          break;
        }
        if (xvfbSocketOwnedBy(xvfbPid, displayNum)) {
          ready = true;
          break;
        }
        yield* Effect.sleep(Duration.millis(25));
      }

      if (!ready) {
        yield* killChildTree(child);
        yield* claimLock.release;
        yield* removeBestEffort(authFile);
        if (!lastErr.includes("exited")) {
          lastErr = `Xvfb :${displayNum} never served a socket owned by our process within 500ms`;
        }
        continue;
      }

      const wm = yield* spawnWindowManager(displayNum, authFile);
      yield* Effect.logInfo(`[obu] Xvfb virtual display on :${displayNum}`);

      let closed = false;
      const close = Effect.suspend(() => {
        if (closed) return Effect.void;
        closed = true;
        return Effect.gen(function* () {
          yield* killChildTree(child);
          if (wm !== undefined) yield* killChildTree(wm);
          yield* removeBestEffort(`/tmp/.X${displayNum}-lock`);
          yield* removeBestEffort(`/tmp/.X11-unix/X${displayNum}`);
          yield* removeBestEffort(authFile);
          yield* claimLock.release;
        });
      });

      yield* Effect.addFinalizer(() => close);
      const handle: VirtualDisplayHandle = {
        displayNum,
        display: `:${displayNum}`,
        authFile,
        close,
      };
      return handle;
    }

    return yield* new DisplayError({ reason: `Xvfb failed after 3 attempts: ${lastErr}` });
  }).pipe(Effect.withSpan("Display.start"));

  return Display.of({ available, start });
});

export const layer = Layer.effect(Display, make);
