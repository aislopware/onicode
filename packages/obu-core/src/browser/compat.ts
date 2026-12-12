// oxlint-disable effecttsgo/node-builtin-import -- Raspberry Pi host compatibility reads /etc/os-release and device-tree model on Linux arm64.
import * as NodeFS from "node:fs";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CdpClient } from "../cdp/CdpClient.ts";
import { type JsonObject, isJsonObject, stringAt } from "../cdp/json.ts";

export interface ChromeVersion {
  readonly raw: string;
  readonly product: string;
  readonly major: number;
  readonly minor: number;
  readonly build: number;
  readonly patch: number;
}

export interface ChromeCapabilities {
  /** `--headless=new` supported cleanly (Chrome 112+). */
  readonly headlessNew: boolean;
  /** Chrome 139+ gates software WebGL behind `--enable-unsafe-swiftshader`. */
  readonly requiresUnsafeSwiftShader: boolean;
  /** Chrome 136+ refuses remote debugging on the default user-data-dir. */
  readonly refusesDefaultProfileDebug: boolean;
  /** Chrome 144+ supports `chrome://inspect#remote-debugging` live attach. */
  readonly inspectRemoteDebugging: boolean;
}

export class CompatError extends Schema.TaggedError<CompatError>()("CompatError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const VERSION_PATTERN = /([A-Za-z][A-Za-z0-9 _-]*?)[/\s]+(\d+)\.(\d+)\.(\d+)\.(\d+)/u;

/** Parses Chrome/Chromium version strings from `--version` or `/json/version` (`Browser` field). */
export const parseChromeVersion = (raw: string): ChromeVersion | undefined => {
  const trimmed = raw.trim();
  const match = VERSION_PATTERN.exec(trimmed);
  if (match === null) return undefined;
  const [, product, maj, min, bld, pat] = match;
  if (
    product === undefined ||
    maj === undefined ||
    min === undefined ||
    bld === undefined ||
    pat === undefined
  ) {
    return undefined;
  }
  return {
    raw: trimmed,
    product: product.trim(),
    major: Number(maj),
    minor: Number(min),
    build: Number(bld),
    patch: Number(pat),
  };
};

export const capabilitiesForVersion = (version: ChromeVersion): ChromeCapabilities => ({
  headlessNew: version.major >= 112,
  requiresUnsafeSwiftShader: version.major >= 139,
  refusesDefaultProfileDebug: version.major >= 136,
  inspectRemoteDebugging: version.major >= 144,
});

export const releaseValue = (release: string, key: string): string | undefined => {
  for (const line of release.split(/\r?\n/u)) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() !== key) continue;
    return line
      .slice(eq + 1)
      .trim()
      .replace(/^['"]|['"]$/gu, "");
  }
  return undefined;
};

/** Narrow host compatibility check for Raspberry Pi OS trixie on Linux aarch64. */
export const isAffectedPi = (os: string, arch: string, release: string, model: string): boolean => {
  const id = releaseValue(release, "ID");
  const normalizedArch = arch === "arm64" ? "aarch64" : arch;
  return (
    os === "linux" &&
    normalizedArch === "aarch64" &&
    (id === "debian" || id === "raspbian") &&
    releaseValue(release, "VERSION_CODENAME") === "trixie" &&
    model.replace(/\0+$/u, "").startsWith("Raspberry Pi ")
  );
};

/** Decides incognito compatibility from `OBU_INCOGNITO`, host detection, custom profile and raw flags. */
export const decideIncognito = (
  setting: string | undefined,
  affected: boolean,
  customProfile: boolean,
  extra: ReadonlyArray<string>,
): Result.Result<boolean, string> => {
  const trimmed = (setting ?? "").trim();
  let automatic: boolean;
  if (trimmed === "" || trimmed === "auto") {
    automatic = affected && !customProfile;
  } else if (trimmed === "0") {
    automatic = false;
  } else if (trimmed === "1") {
    automatic = true;
  } else {
    return Result.fail("OBU_INCOGNITO must be auto, 0 or 1");
  }
  return Result.succeed(automatic || extra.includes("--incognito"));
};

const readFileIfPresent = (path: string): string => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

export const incognitoPolicy = (options: {
  readonly incognitoEnv: string | undefined;
  readonly profileDirEnv: string | undefined;
  readonly extraFlags: ReadonlyArray<string>;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly osRelease?: string | undefined;
  readonly deviceModel?: string | undefined;
}): Result.Result<boolean, string> => {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const arch = options.arch ?? HostProcess.Architecture.defaultValue();
  let affected = false;
  if (platform === "linux" && (arch === "arm64" || arch === "aarch64")) {
    const release = options.osRelease ?? readFileIfPresent("/etc/os-release");
    const model =
      options.deviceModel ??
      (readFileIfPresent("/proc/device-tree/model") ||
        readFileIfPresent("/sys/firmware/devicetree/base/model"));
    affected = isAffectedPi(platform, arch, release, model);
  }
  const customProfile =
    options.profileDirEnv !== undefined && options.profileDirEnv.trim().length > 0;
  return decideIncognito(options.incognitoEnv, affected, customProfile, options.extraFlags);
};

/**
 * Creates a single managed off-the-record CDP browser context and moves initial tabs into it
 * so `Storage.getCookies` and new tabs stay addressable under `--incognito`.
 */
export const prepareIncognito = Effect.fn("compat.prepareIncognito")(function* (
  client: CdpClient,
  options?: { readonly noActivate?: boolean | undefined },
) {
  const old = yield* client
    .send("Target.getTargets")
    .pipe(
      Effect.mapError(
        (error) => new CompatError({ reason: `Target.getTargets: ${error.message}` }),
      ),
    );
  const context = yield* client
    .send("Target.createBrowserContext", { disposeOnDetach: false })
    .pipe(
      Effect.mapError(
        (error) => new CompatError({ reason: `Target.createBrowserContext: ${error.message}` }),
      ),
    );
  const browserContextId = stringAt(context, "browserContextId");
  if (browserContextId === undefined || browserContextId.length === 0) {
    return yield* new CompatError({
      reason: "incognito compatibility: Chrome returned no browserContextId",
    });
  }

  const createParams: JsonObject = {
    url: "about:blank",
    browserContextId,
    ...(options?.noActivate === true ? { background: true } : {}),
  };
  yield* client
    .send("Target.createTarget", createParams)
    .pipe(
      Effect.mapError(
        (error) => new CompatError({ reason: `Target.createTarget: ${error.message}` }),
      ),
    );

  const infos = old.targetInfos;
  if (Array.isArray(infos)) {
    for (const target of infos) {
      if (!isJsonObject(target) || target.type !== "page") continue;
      const targetId = stringAt(target, "targetId");
      if (targetId === undefined) continue;
      yield* client
        .send("Target.closeTarget", { targetId })
        .pipe(
          Effect.mapError(
            (error) => new CompatError({ reason: `Target.closeTarget: ${error.message}` }),
          ),
        );
    }
  }
});
