import {
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

const LINE_EDIT = /(?:\u001b\0*\[|\u009b)(?:[\d;\0]*[@CDGKXZ`ab]|\0*[su])|\u001b\0*[78]|\u0008/u;

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  if (!LINE_EDIT.test(text)) return terminalOutputCollapseRedraws(stripControls(text));

  // Replay horizontal edits, including cursor restores within a line. Keep each line
  // independent so a saved stream cannot overwrite previous rows.
  const lines = text.split(/(\r?\n)/u);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index]!;
    lines[index] = LINE_EDIT.test(line)
      ? (terminalOutputReplayLineEdits(line) ?? stripControls(line))
      : stripControls(line);
  }
  return terminalOutputCollapseRedraws(lines.join(""));
}

function notebookStream(output: unknown) {
  if (
    !output ||
    typeof output !== "object" ||
    !("output_type" in output) ||
    output.output_type !== "stream" ||
    !("name" in output) ||
    (output.name !== "stdout" && output.name !== "stderr") ||
    !("text" in output) ||
    (typeof output.text !== "string" && !Array.isArray(output.text)) ||
    "data" in output
  ) {
    return undefined;
  }
  return { name: output.name, text: output.text };
}

// A stream run longer than maxStreamLength ends the groups: it is yielded as read so far, longer
// than the limit, for the caller to reject.
export function* notebookOutputGroups(
  outputs: readonly unknown[],
  readText: (value: unknown) => string,
  maxStreamLength = Infinity,
) {
  let streamName: string | undefined;
  let chunks: string[] = [];
  let length = 0;
  for (const output of outputs) {
    const stream = notebookStream(output);
    if (streamName !== undefined && streamName !== stream?.name) {
      yield { kind: "stream" as const, text: chunks.join("") };
      chunks = [];
      length = 0;
    }
    streamName = stream?.name;
    if (!stream) yield { kind: "output" as const, output };
    else {
      const text = readText(stream.text);
      chunks.push(text);
      length += text.length;
      if (length > maxStreamLength) {
        yield { kind: "stream" as const, text: chunks.join("") };
        return;
      }
    }
  }
  if (streamName !== undefined) yield { kind: "stream" as const, text: chunks.join("") };
}
