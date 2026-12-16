import { isBinaryFormat } from "../vcs/binaryFormatDiff.ts";

export interface TurnDiffFileSummary {
  readonly path: string;
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
}

const RAW_RECORD_RE =
  /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+(?:\.\.\.)? [0-9a-f]+(?:\.\.\.)? ([A-Z]\d*)$/;

function isSymlinkOnlyModes(oldMode: string, newMode: string): boolean {
  return (
    (oldMode === "120000" || oldMode === "000000") &&
    (newMode === "120000" || newMode === "000000") &&
    (oldMode === "120000" || newMode === "120000")
  );
}

// Parses `--numstat -z`, optionally preceded by `--raw` records carrying file modes.
export function parseTurnDiffFilesFromNumstat(numstat: string): ReadonlyArray<TurnDiffFileSummary> {
  const records = numstat.split("\0");
  const symlinkPaths = new Set<string>();
  const nonSymlinkPaths = new Set<string>();
  const files: TurnDiffFileSummary[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const raw = RAW_RECORD_RE.exec(record);
    if (raw) {
      const oldMode = raw[1]!;
      const newMode = raw[2]!;
      const status = raw[3]!;
      const hasPreviousPath = status.startsWith("R") || status.startsWith("C");
      const rawPath = hasPreviousPath ? records[index + 2] : records[index + 1];
      index += hasPreviousPath ? 2 : 1;
      if (rawPath !== undefined && rawPath.length > 0) {
        if (isSymlinkOnlyModes(oldMode, newMode)) {
          symlinkPaths.add(rawPath);
        } else {
          nonSymlinkPaths.add(rawPath);
        }
      }
      continue;
    }

    const counts = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (!counts) continue;

    let path = record.slice(counts[0].length);
    let previousPath: string | undefined;
    if (path.length === 0) {
      previousPath = records[index + 1];
      path = records[index + 2] ?? "";
      index += 2;
    }
    if (path.length === 0) continue;

    // A symlink's content is its target path, whatever its name says.
    const symlink = symlinkPaths.has(path) && !nonSymlinkPaths.has(path);
    const binary = counts[1] === "-" || (!symlink && isBinaryFormat(path));
    files.push({
      path,
      ...(previousPath === undefined ? {} : { previousPath }),
      additions: binary ? 0 : Number(counts[1]),
      deletions: binary ? 0 : Number(counts[2]),
    });
  }

  return files.toSorted((left, right) => left.path.localeCompare(right.path));
}

export function isGitImport(
  file: TurnDiffFileSummary,
  authoredPaths: ReadonlySet<string> | null,
): boolean {
  return (
    authoredPaths !== null &&
    !authoredPaths.has(file.path) &&
    (file.previousPath === undefined || !authoredPaths.has(file.previousPath))
  );
}
