import { imageMimeTypeFromBytes } from "@onicode/shared/image";

export function fileHeaderMimeType(bytes: Uint8Array): string | undefined {
  const imageMimeType = imageMimeTypeFromBytes(bytes);
  if (imageMimeType) return imageMimeType;
  const startsWith = (signature: readonly number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0x50, 0x4b, 0x03, 0x04]) || startsWith([0x50, 0x4b, 0x05, 0x06]))
    return "application/zip";
  const header = new TextDecoder().decode(bytes);
  if (header.startsWith("%PDF-")) return "application/pdf";
  if (header.startsWith("SQLite format 3\0")) return "application/vnd.sqlite3";
  const shebang = /^#![ \t]*([^ \t\n]+)([^\n]*)/.exec(header);
  if (!shebang) return undefined;
  const [, command = "", args = ""] = shebang;
  const executable = basename(command);
  const interpreter = executable === "env" ? envCommand(args) : executable;
  if (/\bpython[\d.]*\b/.test(interpreter)) return "text/x-python";
  if (/\b(?:node|nodejs)\b/.test(interpreter)) return "text/javascript";
  if (/\bruby\b/.test(interpreter)) return "text/x-ruby";
  if (/\b(?:sh|bash|zsh|fish)\b/.test(interpreter)) return "text/x-shellscript";
  return undefined;
}

const basename = (command: string) => command.slice(command.lastIndexOf("/") + 1);

// A short-option group such as `-iu` takes the next word when its last option does.
const takesArgument = (word: string) =>
  /^-[iv0]*[uCPa]$/.test(word) || word === "--unset" || word === "--chdir" || word === "--argv0";

// `env` runs the first word that is neither an option nor a `NAME=value` assignment; `-S` splits
// its argument into more words.
function envCommand(args: string): string {
  // `-S`/`--split-string=` values hold more words, split at unquoted whitespace.
  const words = (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/["']/g, ""),
  );
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word === "--") return basename(words[index + 1] ?? "");
    const splitString = /^(?:-S|--split-string=)(.+)$/.exec(word)?.[1];
    if (splitString) {
      words[index--] = splitString;
      continue;
    }
    if (takesArgument(word)) index++;
    else if (!word.startsWith("-") && !/^[^=]+=/.test(word)) return basename(word);
  }
  return "";
}
