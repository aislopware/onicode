import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { type JsonObject, stringAt } from "../cdp/json.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";

export interface UaBrandVersion {
  readonly brand: string;
  readonly version: string;
}

export interface UaMetadata {
  readonly brands: ReadonlyArray<UaBrandVersion>;
  readonly fullVersionList: ReadonlyArray<UaBrandVersion>;
  readonly fullVersion: string;
  readonly platform: string;
  readonly platformVersion: string;
  readonly architecture: string;
  readonly model: string;
  readonly mobile: boolean;
  readonly bitness: string;
  readonly wow64: boolean;
}

export interface UaHintsCache {
  readonly get: (key: string) => UaMetadata | null | undefined;
  readonly set: (key: string, value: UaMetadata | null) => void;
}

export const makeUaHintsCache = (): UaHintsCache => {
  const entries = new Map<string, UaMetadata | null>();
  return {
    get: (key) => entries.get(key),
    set: (key, value) => {
      entries.set(key, value);
    },
  };
};

export const normalizeLocale = (raw: string | undefined): string => {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return "en-US";
  const cleaned = trimmed.split(".")[0]?.replaceAll("_", "-") ?? "en-US";
  return cleaned.length > 0 ? cleaned : "en-US";
};

export const acceptLanguageHeader = (locale: string | undefined): string => {
  const norm = normalizeLocale(locale);
  const base = norm.split("-")[0]?.toLowerCase() ?? "en";
  if (base === norm.toLowerCase()) return `${norm};q=0.9`;
  return `${norm},${base};q=0.9`;
};

const hostPlatformInfo = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  arch: NodeJS.Architecture = HostProcess.Architecture.defaultValue(),
): {
  readonly platform: string;
  readonly uaPlatform: string;
  readonly platformVersion: string;
  readonly architecture: string;
  readonly bitness: string;
} => {
  const architecture = arch === "arm64" || arch === "arm" ? "arm" : "x86";
  const bitness = arch === "ia32" || arch === "arm" ? "32" : "64";
  if (platform === "darwin") {
    return {
      platform: "macOS",
      uaPlatform: "MacIntel",
      platformVersion: "14.6.0",
      architecture,
      bitness,
    };
  }
  if (platform === "win32") {
    return {
      platform: "Windows",
      uaPlatform: "Win32",
      platformVersion: "15.0.0",
      architecture,
      bitness,
    };
  }
  return {
    platform: "Linux",
    uaPlatform: "Linux x86_64",
    platformVersion: "6.6.0",
    architecture,
    bitness,
  };
};

export const fallbackPlatform = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  arch: NodeJS.Architecture = HostProcess.Architecture.defaultValue(),
): string => hostPlatformInfo(platform, arch).uaPlatform;

export const fallbackUa = (
  chromeVersion = "131.0.0.0",
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  arch: NodeJS.Architecture = HostProcess.Architecture.defaultValue(),
): string => {
  const info = hostPlatformInfo(platform, arch);
  if (info.platform === "macOS") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  }
  if (info.platform === "Windows") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
};

const extractChromeFullVersion = (ua: string): string => {
  const match = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(ua);
  if (match?.[1] !== undefined) return match[1];
  const majorOnly = /Chrome\/(\d+)/.exec(ua);
  if (majorOnly?.[1] !== undefined) return `${majorOnly[1]}.0.0.0`;
  return "131.0.0.0";
};

const greaseBrand = (major: number): UaBrandVersion => {
  const forms = [
    "Not/A)Brand",
    "Not?A_Brand",
    "Not)A;Brand",
    "Not.A/Brand",
    "Not-A.Brand",
  ] as const;
  const brand = forms[major % forms.length] ?? "Not/A)Brand";
  const versions = ["8", "24", "99"] as const;
  const version = versions[major % versions.length] ?? "99";
  return { brand, version };
};

export const toUaMetadata = (
  userAgent: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  arch: NodeJS.Architecture = HostProcess.Architecture.defaultValue(),
): UaMetadata => {
  const fullVersion = extractChromeFullVersion(userAgent);
  const majorStr = fullVersion.split(".")[0] ?? "131";
  const majorNum = Number(majorStr);
  const grease = greaseBrand(Number.isFinite(majorNum) ? majorNum : 131);
  const info = hostPlatformInfo(platform, arch);

  const brands: ReadonlyArray<UaBrandVersion> = [
    { brand: "Google Chrome", version: majorStr },
    grease,
    { brand: "Chromium", version: majorStr },
  ];
  const fullVersionList: ReadonlyArray<UaBrandVersion> = [
    { brand: "Google Chrome", version: fullVersion },
    { brand: grease.brand, version: `${grease.version}.0.0.0` },
    { brand: "Chromium", version: fullVersion },
  ];

  return {
    brands,
    fullVersionList,
    fullVersion,
    platform: info.platform,
    platformVersion: info.platformVersion,
    architecture: info.architecture,
    model: "",
    mobile: false,
    bitness: info.bitness,
    wow64: false,
  };
};

const metadataToJson = (meta: UaMetadata): JsonObject => ({
  brands: meta.brands.map((entry) => ({ brand: entry.brand, version: entry.version })),
  fullVersionList: meta.fullVersionList.map((entry) => ({
    brand: entry.brand,
    version: entry.version,
  })),
  fullVersion: meta.fullVersion,
  platform: meta.platform,
  platformVersion: meta.platformVersion,
  architecture: meta.architecture,
  model: meta.model,
  mobile: meta.mobile,
  bitness: meta.bitness,
  wow64: meta.wow64,
});

export interface UaOverrideOptions {
  readonly probedUa?: string;
  readonly locale?: string;
  readonly cache?: UaHintsCache;
  readonly cacheKeyBase?: string;
}

/**
 * Strips `HeadlessChrome` from the user agent and installs matching Client Hints metadata via
 * `Emulation.setUserAgentOverride`. Records `uaOverrideFailed` in `LaunchFacts` if the CDP
 * command fails so downstream diagnostics stay honest.
 */
export const overrideHeadlessUa = Effect.fn("Page.overrideHeadlessUa")(function* (
  session: CdpSession,
  options?: UaOverrideOptions,
) {
  const facts = yield* LaunchFacts.LaunchFacts;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  let baseUa = options?.probedUa?.trim() ?? "";
  if (baseUa.length === 0) {
    const versionReply = yield* session
      .send("Browser.getVersion", undefined, 3_000)
      .pipe(Effect.orElseSucceed(() => undefined));
    baseUa = stringAt(versionReply, "userAgent") ?? fallbackUa(undefined, hostPlatform, hostArch);
  }

  const cleanUa = baseUa.replaceAll("HeadlessChrome/", "Chrome/");
  const isHeadless = baseUa.includes("HeadlessChrome");
  const acceptLanguage = acceptLanguageHeader(options?.locale);
  const platform = fallbackPlatform(hostPlatform, hostArch);

  const cacheKey = `${options?.cacheKeyBase ?? "default"} ${cleanUa}`;
  let metadata: UaMetadata | null | undefined = options?.cache?.get(cacheKey);
  if (metadata === undefined) {
    metadata = toUaMetadata(cleanUa, hostPlatform, hostArch);
    options?.cache?.set(cacheKey, metadata);
  }

  const params: JsonObject = {
    userAgent: cleanUa,
    acceptLanguage,
    platform,
    ...(metadata === null ? {} : { userAgentMetadata: metadataToJson(metadata) }),
  };

  const outcome = yield* Effect.result(
    session.send("Emulation.setUserAgentOverride", params, 5_000),
  );
  if (Result.isFailure(outcome)) {
    options?.cache?.set(cacheKey, null);
    if (isHeadless) {
      yield* facts.update({ uaOverrideFailed: true });
    }
    return { applied: false, userAgent: baseUa };
  }

  return { applied: true, userAgent: cleanUa };
});
