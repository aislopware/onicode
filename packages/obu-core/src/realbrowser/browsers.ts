// oxlint-disable effecttsgo/node-builtin-import -- Real browser discovery inspects OS install paths and file execute permissions.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Result from "effect/Result";

import { type EnvLookup, flatpakInstallations } from "../browser/Flatpak.ts";

export type Brand =
  | "Chrome"
  | "Chromium"
  | "UngoogledChromium"
  | "Brave"
  | "Helium"
  | "Edge"
  | "Vivaldi"
  | "Opera"
  | "Arc"
  | "Thorium";

export interface BrowserSpec {
  readonly id: string;
  readonly name: string;
  readonly brand: Brand;
  readonly binary: string;
  readonly profileRoot: string;
}

export interface BrowserCandidate {
  readonly id: string;
  readonly name: string;
  readonly brand: Brand;
  readonly binaries: ReadonlyArray<string>;
  readonly profileRoots: ReadonlyArray<string>;
}

const hostEnv: EnvLookup = (key) => process.env[key];

export const brandDisplayName = (brand: Brand): string => {
  switch (brand) {
    case "Chrome":
      return "Chrome";
    case "Chromium":
      return "Chromium";
    case "UngoogledChromium":
      return "Ungoogled Chromium";
    case "Brave":
      return "Brave";
    case "Helium":
      return "Helium";
    case "Edge":
      return "Edge";
    case "Vivaldi":
      return "Vivaldi";
    case "Opera":
      return "Opera";
    case "Arc":
      return "Arc";
    case "Thorium":
      return "Thorium";
  }
};

/** Branded Google Chrome (M136+) refuses `--remote-debugging-*` on its default user-data-dir. */
export const requiresNonDefaultDir = (brand: Brand): boolean => brand === "Chrome";

export const brandFromVersion = (out: string): Brand | undefined => {
  const lower = out.toLowerCase();
  if (lower.includes("google chrome")) return "Chrome";
  if (lower.includes("brave")) return "Brave";
  if (lower.includes("microsoft edge") || lower.includes("msedge")) return "Edge";
  if (lower.includes("vivaldi")) return "Vivaldi";
  if (lower.includes("opera")) return "Opera";
  if (lower.includes("helium")) return "Helium";
  if (lower.includes("thorium")) return "Thorium";
  if (lower.includes("ungoogled")) return "UngoogledChromium";
  if (lower.includes("arc") && lower.includes("chrom")) return "Arc";
  if (lower.includes("chromium")) return "Chromium";
  return undefined;
};

export const brandFromBinaryPath = (binaryPath: string): Brand | undefined => {
  const raw = binaryPath.toLowerCase();
  const name = NodePath.posix.basename(raw.replaceAll("\\", "/"));
  if (
    name.includes("google-chrome") ||
    raw.includes("google chrome") ||
    raw.includes("google/chrome") ||
    raw.includes("google\\chrome")
  ) {
    return "Chrome";
  }
  if (name.includes("brave") || raw.includes("com.brave.browser")) return "Brave";
  if (
    name.includes("msedge") ||
    name.includes("microsoft-edge") ||
    raw.includes("microsoft edge") ||
    raw.includes("com.microsoft.edge")
  ) {
    return "Edge";
  }
  if (name.includes("vivaldi") || raw.includes("com.vivaldi.vivaldi")) return "Vivaldi";
  if (name.includes("opera")) return "Opera";
  if (name.includes("helium")) return "Helium";
  if (name.includes("thorium")) return "Thorium";
  if (name.includes("ungoogled")) return "UngoogledChromium";
  if (name === "arc" || name === "arc.exe" || raw.includes("arc.app")) return "Arc";
  if (name.includes("chromium") || name === "chrome" || name === "chrome.exe") return "Chromium";
  return undefined;
};

const pathBinsLinux = (names: ReadonlyArray<string>, env: EnvLookup): ReadonlyArray<string> => {
  const pathVar = env("PATH");
  if (pathVar === undefined || pathVar.length === 0) return [];
  const native: Array<string> = [];
  const snap: Array<string> = [];
  for (const name of names) {
    for (const dir of pathVar.split(":")) {
      if (dir.length === 0) continue;
      const full = NodePath.posix.join(dir, name);
      if (full.startsWith("/snap/") || full.startsWith("/var/lib/snapd/")) {
        snap.push(full);
      } else {
        native.push(full);
      }
    }
  }
  return [...native, ...snap];
};

const flatpakExportsLinux = (env: EnvLookup, appId: string): ReadonlyArray<string> => {
  const [user, system] = flatpakInstallations(env);
  const out: Array<string> = [];
  if (user !== undefined) out.push(NodePath.posix.join(user, "exports", "bin", appId));
  out.push(NodePath.posix.join(system, "exports", "bin", appId));
  return out;
};

export interface CandidateOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: EnvLookup | undefined;
  readonly homeDir?: string | undefined;
}

/** Platform-specific real Chromium-family browser tables matching Rust `realbrowser/browsers.rs`. */
export const browserCandidates = (options?: CandidateOptions): ReadonlyArray<BrowserCandidate> => {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const env = options?.env ?? hostEnv;
  const home = options?.homeDir ?? env("HOME") ?? NodeOS.homedir();

  if (platform === "linux" || platform === "android") {
    const rawXdg = env("XDG_CONFIG_HOME");
    const xdg =
      rawXdg !== undefined && NodePath.posix.isAbsolute(rawXdg)
        ? rawXdg
        : NodePath.posix.join(home, ".config");
    const rawHelium = env("HELIUM_CONFIG_HOME");
    const heliumConfig =
      rawHelium !== undefined && NodePath.posix.isAbsolute(rawHelium) ? rawHelium : xdg;

    const entry = (
      id: string,
      name: string,
      brand: Brand,
      fixedBins: ReadonlyArray<string>,
      pathNames: ReadonlyArray<string>,
      flatpakApp: string | undefined,
      profileRoots: ReadonlyArray<string>,
    ): BrowserCandidate => ({
      id,
      name,
      brand,
      binaries: [
        ...fixedBins,
        ...pathBinsLinux(pathNames, env),
        ...(flatpakApp === undefined ? [] : flatpakExportsLinux(env, flatpakApp)),
      ],
      profileRoots,
    });

    return [
      entry(
        "chromium",
        "Chromium",
        "Chromium",
        [
          "/usr/sbin/chromium",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/run/current-system/sw/bin/chromium",
        ],
        ["chromium", "chromium-browser"],
        "org.chromium.Chromium",
        [
          NodePath.posix.join(xdg, "chromium"),
          NodePath.posix.join(home, "snap/chromium/common/chromium"),
          NodePath.posix.join(home, ".var/app/org.chromium.Chromium/config/chromium"),
        ],
      ),
      entry(
        "chrome",
        "Google Chrome",
        "Chrome",
        [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/opt/google/chrome/chrome",
          "/run/current-system/sw/bin/google-chrome",
        ],
        ["google-chrome", "google-chrome-stable"],
        "com.google.Chrome",
        [
          NodePath.posix.join(xdg, "google-chrome"),
          NodePath.posix.join(home, ".var/app/com.google.Chrome/config/google-chrome"),
        ],
      ),
      entry(
        "chrome-beta",
        "Google Chrome Beta",
        "Chrome",
        ["/usr/bin/google-chrome-beta", "/opt/google/chrome-beta/chrome"],
        ["google-chrome-beta"],
        undefined,
        [NodePath.posix.join(xdg, "google-chrome-beta")],
      ),
      entry(
        "brave",
        "Brave",
        "Brave",
        ["/usr/bin/brave", "/usr/bin/brave-browser", "/opt/brave.com/brave/brave"],
        ["brave", "brave-browser"],
        "com.brave.Browser",
        [
          NodePath.posix.join(xdg, "BraveSoftware/Brave-Browser"),
          NodePath.posix.join(
            home,
            ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser",
          ),
        ],
      ),
      entry(
        "helium",
        "Helium",
        "Helium",
        [
          "/usr/bin/helium",
          "/usr/local/bin/helium",
          "/opt/helium/helium-wrapper",
          "/opt/helium/helium",
        ],
        ["helium"],
        undefined,
        [NodePath.posix.join(heliumConfig, "net.imput.helium")],
      ),
      entry(
        "edge",
        "Microsoft Edge",
        "Edge",
        [
          "/usr/bin/microsoft-edge",
          "/usr/bin/microsoft-edge-stable",
          "/opt/microsoft/msedge/msedge",
        ],
        ["microsoft-edge", "microsoft-edge-stable"],
        "com.microsoft.Edge",
        [
          NodePath.posix.join(xdg, "microsoft-edge"),
          NodePath.posix.join(home, ".var/app/com.microsoft.Edge/config/microsoft-edge"),
        ],
      ),
      entry(
        "vivaldi",
        "Vivaldi",
        "Vivaldi",
        ["/usr/bin/vivaldi", "/usr/bin/vivaldi-stable"],
        ["vivaldi", "vivaldi-stable"],
        "com.vivaldi.Vivaldi",
        [
          NodePath.posix.join(xdg, "vivaldi"),
          NodePath.posix.join(home, ".var/app/com.vivaldi.Vivaldi/config/vivaldi"),
        ],
      ),
      entry("opera", "Opera", "Opera", ["/usr/bin/opera"], ["opera"], undefined, [
        NodePath.posix.join(xdg, "opera"),
      ]),
      entry(
        "ungoogled-chromium",
        "Ungoogled Chromium",
        "UngoogledChromium",
        ["/usr/bin/ungoogled-chromium"],
        ["ungoogled-chromium"],
        "io.github.ungoogled_software.ungoogled_chromium",
        [
          NodePath.posix.join(
            home,
            ".var/app/io.github.ungoogled_software.ungoogled_chromium/config/chromium",
          ),
          NodePath.posix.join(xdg, "ungoogled-chromium"),
        ],
      ),
      entry(
        "thorium",
        "Thorium",
        "Thorium",
        ["/usr/bin/thorium-browser", "/opt/chromium.org/thorium/thorium-browser"],
        ["thorium-browser", "thorium"],
        undefined,
        [NodePath.posix.join(xdg, "thorium")],
      ),
    ];
  }

  if (platform === "darwin") {
    const apps = "/Applications";
    const userApps = NodePath.posix.join(home, "Applications");
    const sup = NodePath.posix.join(home, "Library/Application Support");
    const macApp = (rel: string) => [
      NodePath.posix.join(apps, rel),
      NodePath.posix.join(userApps, rel),
    ];

    return [
      {
        id: "chrome",
        name: "Google Chrome",
        brand: "Chrome",
        binaries: macApp("Google Chrome.app/Contents/MacOS/Google Chrome"),
        profileRoots: [NodePath.posix.join(sup, "Google/Chrome")],
      },
      {
        id: "chrome-beta",
        name: "Google Chrome Beta",
        brand: "Chrome",
        binaries: macApp("Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"),
        profileRoots: [NodePath.posix.join(sup, "Google/Chrome Beta")],
      },
      {
        id: "chrome-canary",
        name: "Google Chrome Canary",
        brand: "Chrome",
        binaries: macApp("Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
        profileRoots: [NodePath.posix.join(sup, "Google/Chrome Canary")],
      },
      {
        id: "chromium",
        name: "Chromium",
        brand: "Chromium",
        binaries: [
          ...macApp("Chromium.app/Contents/MacOS/Chromium"),
          "/opt/homebrew/bin/chromium",
          "/usr/local/bin/chromium",
        ],
        profileRoots: [NodePath.posix.join(sup, "Chromium")],
      },
      {
        id: "brave",
        name: "Brave",
        brand: "Brave",
        binaries: macApp("Brave Browser.app/Contents/MacOS/Brave Browser"),
        profileRoots: [NodePath.posix.join(sup, "BraveSoftware/Brave-Browser")],
      },
      {
        id: "helium",
        name: "Helium",
        brand: "Helium",
        binaries: macApp("Helium.app/Contents/MacOS/Helium"),
        profileRoots: [NodePath.posix.join(sup, "net.imput.helium")],
      },
      {
        id: "arc",
        name: "Arc",
        brand: "Arc",
        binaries: macApp("Arc.app/Contents/MacOS/Arc"),
        profileRoots: [NodePath.posix.join(sup, "Arc/User Data")],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        brand: "Edge",
        binaries: macApp("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        profileRoots: [NodePath.posix.join(sup, "Microsoft Edge")],
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        brand: "Vivaldi",
        binaries: macApp("Vivaldi.app/Contents/MacOS/Vivaldi"),
        profileRoots: [NodePath.posix.join(sup, "Vivaldi")],
      },
      {
        id: "opera",
        name: "Opera",
        brand: "Opera",
        binaries: macApp("Opera.app/Contents/MacOS/Opera"),
        profileRoots: [NodePath.posix.join(sup, "com.operasoftware.Opera")],
      },
      {
        id: "opera-gx",
        name: "Opera GX",
        brand: "Opera",
        binaries: macApp("Opera GX.app/Contents/MacOS/Opera"),
        profileRoots: [NodePath.posix.join(sup, "com.operasoftware.OperaGX")],
      },
      {
        id: "thorium",
        name: "Thorium",
        brand: "Thorium",
        binaries: macApp("Thorium.app/Contents/MacOS/Thorium"),
        profileRoots: [NodePath.posix.join(sup, "Thorium")],
      },
    ];
  }

  if (platform === "win32") {
    const nonEmpty = (key: string): string | undefined => {
      const value = env(key);
      return value !== undefined && value.length > 0 ? value : undefined;
    };
    const local = nonEmpty("LOCALAPPDATA");
    const roaming = nonEmpty("APPDATA");
    const pf = nonEmpty("PROGRAMFILES");
    const pf86 = nonEmpty("PROGRAMFILES(X86)");
    const joinOpt = (base: string | undefined, rel: string): string | undefined =>
      base === undefined ? undefined : NodePath.win32.join(base, rel);
    const keep = (items: ReadonlyArray<string | undefined>): ReadonlyArray<string> =>
      items.filter((item): item is string => item !== undefined);

    return [
      {
        id: "chrome",
        name: "Google Chrome",
        brand: "Chrome",
        binaries: keep([
          joinOpt(local, "Google\\Chrome\\Application\\chrome.exe"),
          joinOpt(pf, "Google\\Chrome\\Application\\chrome.exe"),
          joinOpt(pf86, "Google\\Chrome\\Application\\chrome.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "Google\\Chrome\\User Data")]),
      },
      {
        id: "chrome-beta",
        name: "Google Chrome Beta",
        brand: "Chrome",
        binaries: keep([
          joinOpt(local, "Google\\Chrome Beta\\Application\\chrome.exe"),
          joinOpt(pf, "Google\\Chrome Beta\\Application\\chrome.exe"),
          joinOpt(pf86, "Google\\Chrome Beta\\Application\\chrome.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "Google\\Chrome Beta\\User Data")]),
      },
      {
        id: "chrome-canary",
        name: "Google Chrome Canary",
        brand: "Chrome",
        binaries: keep([joinOpt(local, "Google\\Chrome SxS\\Application\\chrome.exe")]),
        profileRoots: keep([joinOpt(local, "Google\\Chrome SxS\\User Data")]),
      },
      {
        id: "chromium",
        name: "Chromium",
        brand: "Chromium",
        binaries: keep([
          joinOpt(local, "Chromium\\Application\\chrome.exe"),
          joinOpt(pf, "Chromium\\Application\\chrome.exe"),
          joinOpt(pf86, "Chromium\\Application\\chrome.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "Chromium\\User Data")]),
      },
      {
        id: "brave",
        name: "Brave",
        brand: "Brave",
        binaries: keep([
          joinOpt(local, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
          joinOpt(pf, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
          joinOpt(pf86, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "BraveSoftware\\Brave-Browser\\User Data")]),
      },
      {
        id: "helium",
        name: "Helium",
        brand: "Helium",
        binaries: keep([
          joinOpt(local, "imput\\Helium\\Application\\chrome.exe"),
          joinOpt(pf, "imput\\Helium\\Application\\chrome.exe"),
          joinOpt(pf86, "imput\\Helium\\Application\\chrome.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "imput\\Helium\\User Data")]),
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        brand: "Edge",
        binaries: keep([
          joinOpt(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
          joinOpt(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
          joinOpt(local, "Microsoft\\Edge\\Application\\msedge.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "Microsoft\\Edge\\User Data")]),
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        brand: "Vivaldi",
        binaries: keep([
          joinOpt(local, "Vivaldi\\Application\\vivaldi.exe"),
          joinOpt(pf, "Vivaldi\\Application\\vivaldi.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "Vivaldi\\User Data")]),
      },
      {
        id: "opera",
        name: "Opera",
        brand: "Opera",
        binaries: keep([
          joinOpt(local, "Programs\\Opera\\opera.exe"),
          joinOpt(pf, "Programs\\Opera\\opera.exe"),
        ]),
        profileRoots: keep([
          joinOpt(roaming, "Opera Software\\Opera Stable"),
          joinOpt(local, "Opera Software\\Opera Stable"),
        ]),
      },
      {
        id: "opera-gx",
        name: "Opera GX",
        brand: "Opera",
        binaries: keep([
          joinOpt(local, "Programs\\Opera GX\\opera.exe"),
          joinOpt(pf, "Programs\\Opera GX\\opera.exe"),
        ]),
        profileRoots: keep([
          joinOpt(roaming, "Opera Software\\Opera GX Stable"),
          joinOpt(local, "Opera Software\\Opera GX Stable"),
        ]),
      },
      {
        id: "thorium",
        name: "Thorium",
        brand: "Thorium",
        binaries: keep([
          joinOpt(local, "Thorium\\Application\\thorium.exe"),
          joinOpt(pf, "Thorium\\Application\\thorium.exe"),
        ]),
        profileRoots: keep([joinOpt(local, "Thorium\\User Data")]),
      },
    ];
  }

  return [];
};

/**
 * Validates a binary path while preserving symlinks (`resolve`, never `realpath`) so argv[0]-dispatch
 * wrappers like `/snap/bin/chromium` keep their name.
 */
export const validateBinaryOverride = (
  binaryPath: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Result.Result<string, string> => {
  try {
    const stat = NodeFS.statSync(binaryPath);
    if (!stat.isFile()) return Result.fail(`binary not found: ${binaryPath}`);
    if (platform !== "win32" && (stat.mode & 0o111) === 0) {
      return Result.fail(`binary is not executable: ${binaryPath}`);
    }
    return Result.succeed(NodePath.resolve(binaryPath));
  } catch {
    return Result.fail(`binary not found: ${binaryPath}`);
  }
};

const isDirSync = (dir: string): boolean => {
  try {
    return NodeFS.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

export interface DiscoverBrowsersOptions extends CandidateOptions {
  readonly checkBinary?: ((path: string) => string | undefined) | undefined;
  readonly checkDir?: ((path: string) => boolean) | undefined;
}

/** Discovers installed Chromium-family browsers (binary or profile root present) in table order. */
export const discoverBrowsers = (options?: DiscoverBrowsersOptions): ReadonlyArray<BrowserSpec> => {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const checkBinary =
    options?.checkBinary ??
    ((candidate: string) => {
      const checked = validateBinaryOverride(candidate, platform);
      return Result.isSuccess(checked) ? checked.success : undefined;
    });
  const checkDir = options?.checkDir ?? isDirSync;

  const found: Array<BrowserSpec> = [];
  for (const candidate of browserCandidates(options)) {
    let binary: string | undefined;
    for (const binPath of candidate.binaries) {
      const validated = checkBinary(binPath);
      if (validated !== undefined) {
        binary = validated;
        break;
      }
    }
    const existingRoot = candidate.profileRoots.find((root) => checkDir(root));
    if (existingRoot === undefined && binary === undefined) continue;
    const profileRoot = existingRoot ?? candidate.profileRoots[0] ?? "";
    found.push({
      id: candidate.id,
      name: candidate.name,
      brand: candidate.brand,
      binary: binary ?? "",
      profileRoot,
    });
  }
  return found;
};

export const findBrowser = (
  id: string,
  options?: DiscoverBrowsersOptions,
): BrowserSpec | undefined => discoverBrowsers(options).find((spec) => spec.id === id);
