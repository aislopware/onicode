import { EXTENSION_TO_FILE_FORMAT } from "@pierre/diffs";

/** Saved HTML outputs mounted beyond the visible ones, while fewer than this are mounted. */
export const NOTEBOOK_OUTPUT_PRELOAD_CAP = 16;

/**
 * The outputs to keep mounted: every visible one, then those already mounted inside the preload
 * margin, so an output at the viewport edge does not remount on every pass, then preloads.
 */
export function selectMountedNotebookOutputs<T>(
  inView: ReadonlySet<T>,
  nearby: ReadonlySet<T>,
  mounted: ReadonlySet<T>,
): Set<T> {
  const next = new Set(inView);
  for (const node of mounted) {
    if (nearby.has(node)) next.add(node);
  }
  for (const node of nearby) {
    if (next.size >= NOTEBOOK_OUTPUT_PRELOAD_CAP) break;
    next.add(node);
  }
  return next;
}

const FORMAT_TO_EXTENSION = new Map<string, string>();
for (const [extension, format] of Object.entries(EXTENSION_TO_FILE_FORMAT)) {
  if (format && !FORMAT_TO_EXTENSION.has(format)) FORMAT_TO_EXTENSION.set(format, extension);
}

// Jupyter kernel and language names that are not a highlighter format or file extension.
const NOTEBOOK_LANGUAGE_FORMATS = new Map([
  ["python2", "python"],
  ["python3", "python"],
  ["ipython", "python"],
  ["ipython2", "python"],
  ["ipython3", "python"],
  ["shell", "zsh"],
  ["golang", "go"],
  ["pwsh", "powershell"],
  ["fortran", "fortran-free-form"],
  ["latex", "tex"],
  ["octave", "matlab"],
  ["objective-c", "objective-cpp"],
  ["objective-c++", "objective-cpp"],
  ["objc", "objective-cpp"],
  ["c#", "csharp"],
  ["f#", "fsharp"],
]);

/** A file name whose extension selects the highlighter for a notebook cell. */
export function notebookCellFileName(kind: "code" | "raw", language: string) {
  if (kind !== "code") return "cell.txt";
  const normalized = language.toLowerCase();
  if (/^c\+\+[\da-z]*$/.test(normalized)) return "cell.cpp";
  const format = NOTEBOOK_LANGUAGE_FORMATS.get(normalized) ?? normalized;
  return `cell.${FORMAT_TO_EXTENSION.get(format) ?? format}`;
}
