import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(oniHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(oniHome)) {
    return Option.none();
  }
  const trimmed = oniHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly oniHome: Option.Option<string>;
}): string {
  const configured = normalizeConfiguredBaseDir(input.oniHome);
  if (Option.isNone(configured)) return input.joinPath(input.homeDirectory, ".onicode");
  const baseDir = configured.value;
  // Same rule as the server's resolveBaseDir, or the two would keep their state in different folders.
  if (baseDir === "~") return input.homeDirectory;
  if (baseDir.startsWith("~/") || baseDir.startsWith("~\\")) {
    return input.joinPath(input.homeDirectory, baseDir.slice(2));
  }
  return baseDir;
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly oniHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.oniHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
