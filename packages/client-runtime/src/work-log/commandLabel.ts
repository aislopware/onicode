type CommandWrapper = "env" | "sudo";
type CommandProgramContext = "exec" | "shell";

// A null result allows alias lookup. An explicit generic label must survive outer shell wrappers.
const GENERIC_COMMAND = Symbol("generic command");
type CommandProgram = string | typeof GENERIC_COMMAND | null;

const MAX_COMMAND_SEGMENTS = 64;

const SHELL_PROGRAMS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"]);
const WINDOWS_SHELL_PROGRAMS = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
const SHELL_LONG_OPTIONS_WITH_VALUE = new Set(["--rcfile", "--init-file"]);
const FISH_LONG_OPTION_WITH_VALUE =
  /^--(?:init-command|debug(?:-stack-frames|-output)?|profile(?:-startup)?|features)$/;
const TIMEOUT_OPTION =
  /^(?:-(?:[fpv]+|[fpv]*[ks].+)|--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)=.+)$/u;
const SHELL_COMMAND_WRAPPERS = new Set(["builtin", "command", "exec"]);
const SHELL_PRECOMMAND_MODIFIERS = new Set(["nocorrect", "noglob", "time"]);
const POWERSHELL_SETUP_PROGRAMS = new Set(["pop-location", "push-location", "set-location"]);
// powershell.exe and pwsh accept any prefix of a parameter name that is at least
// as long as its shortest unambiguous form, plus a few extra aliases.
const POWERSHELL_PARAMETERS: ReadonlyArray<readonly [string, string, ...string[]]> = [
  ["command", "c"],
  ["commandwithargs", "commandwithargs", "cwa"],
  ["configurationname", "config"],
  ["configurationfile", "configurationfile"],
  ["custompipename", "cus"],
  ["encodedcommand", "e", "ec"],
  ["executionpolicy", "ex", "ep"],
  ["file", "f"],
  ["inputformat", "inp", "if"],
  ["mta", "mta"],
  ["nologo", "nol"],
  ["noninteractive", "noni"],
  ["noprofile", "nop"],
  ["outputformat", "o", "of"],
  ["settingsfile", "settings"],
  ["sta", "sta"],
  ["version", "v"],
  ["windowstyle", "w"],
  ["workingdirectory", "wo", "wd"],
];
const POWERSHELL_FLAGS = new Set(["mta", "nologo", "noninteractive", "noprofile", "sta"]);
const POWERSHELL_OPTIONS_WITH_VALUE = new Set([
  "configurationfile",
  "configurationname",
  "custompipename",
  "executionpolicy",
  "inputformat",
  "outputformat",
  "settingsfile",
  "version",
  "windowstyle",
  "workingdirectory",
]);

// pwsh prints its version and exits at -Version; Windows PowerShell reads a version value and runs.
function isPwshVersion(shell: string, parameter: string | null): boolean {
  return parameter === "version" && shell.startsWith("pwsh");
}

// pwsh 7.4+ also takes -CommandWithArgs, whose script reads the words after it as $args.
function isPowerShellCommand(shell: string, parameter: string | null): boolean {
  return parameter === "command" || (parameter === "commandwithargs" && shell.startsWith("pwsh"));
}

export function powerShellParameter(token: string): string | null {
  if (!token.startsWith("-")) return null;
  const key = token.slice(1).toLowerCase();
  for (const [name, shortest, ...aliases] of POWERSHELL_PARAMETERS) {
    if (aliases.includes(key)) return name;
    if (key.length >= shortest.length && name.startsWith(key)) return name;
  }
  return null;
}
const START_PROCESS_FLAGS = new Set([
  "-confirm",
  "-debug",
  "-loaduserprofile",
  "-nonewwindow",
  "-passthru",
  "-usenewenvironment",
  "-verbose",
  "-wait",
  "-whatif",
]);
const START_PROCESS_OPTIONS_WITH_VALUE = new Set([
  "-argumentlist",
  "-credential",
  "-environment",
  "-erroraction",
  "-errorvariable",
  "-informationaction",
  "-informationvariable",
  "-outbuffer",
  "-outvariable",
  "-pipelinevariable",
  "-progressaction",
  "-redirectstandarderror",
  "-redirectstandardinput",
  "-redirectstandardoutput",
  "-verb",
  "-warningaction",
  "-warningvariable",
  "-windowstyle",
  "-workingdirectory",
]);
const SKIPPABLE_SUDO_PROBES = new Set(["[", "[[", "test", "true"]);
const NON_PROGRAM_PREFIX_CHARACTERS = "<>(){}[];|&$`#!%@:";
const NON_PROGRAM_SUFFIX_CHARACTERS = "){]}`";

const NON_DESCRIPTIVE_SHELL_PROGRAMS = new Set([
  "!",
  "#",
  ".",
  ":",
  "[",
  "[[",
  "alias",
  "and",
  "autoload",
  "begin",
  "bg",
  "bind",
  "bindkey",
  "break",
  "builtin",
  "caller",
  "case",
  "catch",
  "cd",
  "command",
  "compgen",
  "complete",
  "compopt",
  "continue",
  "coproc",
  "declare",
  "dirs",
  "disown",
  "do",
  "done",
  "elif",
  "else",
  "enable",
  "end",
  "esac",
  "eval",
  "exec",
  "exit",
  "export",
  "false",
  "fc",
  "fg",
  "fi",
  "finally",
  "for",
  "foreach",
  "function",
  "getopts",
  "history",
  "if",
  "in",
  "jobs",
  "let",
  "local",
  "logout",
  "mapfile",
  "nocorrect",
  "noglob",
  "not",
  "or",
  "popd",
  "pushd",
  "read",
  "readarray",
  "readonly",
  "repeat",
  "return",
  "select",
  "set",
  "setopt",
  "shift",
  "shopt",
  "source",
  "switch",
  "suspend",
  "test",
  "then",
  "time",
  "times",
  "trap",
  "try",
  "true",
  "type",
  "typeset",
  "ulimit",
  "umask",
  "unalias",
  "until",
  "unset",
  "unsetopt",
  "wait",
  "while",
]);

const TERMINAL_SHELL_PROGRAMS = new Set([
  "and",
  "begin",
  "break",
  "case",
  "catch",
  "continue",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "end",
  "esac",
  "exec",
  "exit",
  "false",
  "fi",
  "finally",
  "for",
  "foreach",
  "function",
  "if",
  "in",
  "not",
  "or",
  "repeat",
  "return",
  "select",
  "switch",
  "then",
  "try",
  "until",
  "while",
]);

// Words a shell option takes. bash's `-O` names a shopt option; zsh's `-O` is CORRECT_ALL.
// zsh and ksh take an `-o` name attached (`-oextendedglob`); other shells read one word
// per o or O in a bundle (`-euo pipefail`).
export function shellOptionValues(program: string, flag: string): number {
  if (flag.startsWith("--")) {
    // zsh reads the emulation mode from the word after `--emulate`.
    if (program === "zsh") return flag === "--emulate" ? 1 : 0;
    return (program === "bash" || program === "sh") && SHELL_LONG_OPTIONS_WITH_VALUE.has(flag)
      ? 1
      : 0;
  }
  if (!/^[-+][a-zA-Z]+$/u.test(flag)) return 0;
  if (program === "zsh" || program === "ksh") return flag.indexOf("o") === flag.length - 1 ? 1 : 0;
  return flag.match(/[oO]/gu)?.length ?? 0;
}

function shellCommandArgument(
  shell: string,
  tokens: ReadonlyArray<string>,
  start: number,
): number | readonly [index: number, script: string] | null {
  // Bash reads every option before taking the script, so `-c` only marks command mode.
  let commandMode = false;
  for (let index = start; index < tokens.length; index += 1) {
    const option = tokens[index]!;
    if (option === "--" || option === "-") return commandMode ? index + 1 : null;
    if (!/^[-+]/.test(option)) return commandMode ? index : null;
    if (shell === "fish") {
      // fish takes the next token as the script even when it is `--`.
      if (option === "--command") return index + 1;
      if (option.startsWith("--command=")) return [index, option.slice("--command=".length)];
      // A short value option ends the bundle; its value is attached (`-dcomplete`) or the next token.
      const [, letter, attached] = /^-[hilnNPv]*([cCdDopf])(.*)$/s.exec(option) ?? [];
      if (letter === "c") return attached ? [index, attached] : index + 1;
      if ((letter && !attached) || FISH_LONG_OPTION_WITH_VALUE.test(option)) index += 1;
      continue;
    }
    // Option values come before the script, as in `bash -co pipefail 'ls'`.
    const values = shellOptionValues(shell, option);
    // zsh and ksh attach `-o` names (`-onoclobber`), which end the bundle.
    const flags = shell === "zsh" || shell === "ksh" ? option.split("o", 1)[0]! : option;
    // zsh honors `c` in `+` bundles too (`zsh +bc 'git status'`).
    const hasShortCommand = (
      shell === "zsh" ? /^[-+][a-zA-Z]*c[a-zA-Z]*$/ : /^-[a-zA-Z]*c[a-zA-Z]*$/
    ).test(flags);
    if (shell === "zsh" && /^[-+][a-zA-Z]*b[a-zA-Z]*$/.test(flags)) {
      return commandMode || hasShortCommand ? index + 1 + values : null;
    }
    if (hasShortCommand) {
      index += values;
      commandMode = true;
      continue;
    }
    if (values > 0) {
      index += values;
      continue;
    }
    if (option === "--command") {
      return index + (tokens[index + 1] === "--" ? 2 : 1);
    }
  }
  return commandMode ? tokens.length : null;
}

const COMMAND_WRAPPER_OPTIONS_WITH_VALUE: Record<CommandWrapper, ReadonlySet<string>> = {
  env: new Set(["-a", "--argv0", "-C", "--chdir", "-S", "--split-string", "-u", "--unset"]),
  sudo: new Set([
    "-C",
    "--close-from",
    "-D",
    "--chdir",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-R",
    "--chroot",
    "-r",
    "--role",
    "-T",
    "--command-timeout",
    "-t",
    "--type",
    "-u",
    "--user",
  ]),
};

const COMMAND_WRAPPER_FLAGS: Record<CommandWrapper, ReadonlySet<string>> = {
  env: new Set(["-", "-0", "--null", "-i", "--ignore-environment", "--debug", "-v"]),
  sudo: new Set([
    "-A",
    "--askpass",
    "-B",
    "--bell",
    "-b",
    "--background",
    "-E",
    "-H",
    "--set-home",
    "-i",
    "--login",
    "-k",
    "--reset-timestamp",
    "-N",
    "--no-update",
    "-n",
    "--non-interactive",
    "-P",
    "--preserve-groups",
    "-S",
    "--stdin",
    "-s",
    "--shell",
  ]),
};

const ANSI_C_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

const ANSI_C_ESCAPES: Record<string, string> = {
  a: "\u0007",
  b: "\b",
  e: "\u001b",
  E: "\u001b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

type ShellQuote = '"' | "'" | "$'";

const REDIRECTION_TOKEN_PREFIX = /^(?:(?:\d+|\*|\{[A-Za-z_][A-Za-z0-9_]*\})?[<>]*|&>?)$/u;

// Unlike PowerShell and fish, POSIX shells keep Unicode spaces such as U+00A0 in words.
let posixWordRules = false;
const hasWordSeparator = (text: string) => (posixWordRules ? /[\t\n\v\f\r ]/u : /\s/u).test(text);
// Only cmd and PowerShell treat `\` as a path separator; POSIX shells and fish
// read it as an escape. A bare command runs in the host's shell.
let payloadShell: "posix" | "fish" | "windows" | null = null;

function shellPayloadProgram(
  shell: "posix" | "fish" | "windows",
  script: string,
  depth: number,
  segments: number,
) {
  const previous = { posixWordRules, payloadShell };
  posixWordRules = shell === "posix";
  payloadShell = shell;
  try {
    return commandProgramNameInternal(script, depth + 1, "shell", segments);
  } finally {
    ({ posixWordRules, payloadShell } = previous);
  }
}

const QUOTED_DEFAULT_PARAM = /(?:[A-Za-z_]\w*(?:\[[^\]${]*\])?|\d+|[*@#?$!-]):?[-=+?]/uy;

function quotedParamFrame(text: string, braceIndex: number) {
  QUOTED_DEFAULT_PARAM.lastIndex = braceIndex + 1;
  return QUOTED_DEFAULT_PARAM.test(text) ? '"}' : "}";
}

type ShellSyntax = {
  redirections: Map<number, boolean>;
  tokenEnds?: number[];
  hasCommandSubstitution: boolean;
};

// Like bash, `$((`/`((` is arithmetic only when its first inner `)` is directly followed by `)`.
// Otherwise it is reread as a command substitution or subshell: in place when the arithmetic scan
// saw no `#` or `<<` (the only syntax read differently), else from that opening, skipping
// openings already settled inside it so every opening is decided once and the scan stays linear.
function quotedExpansionEnd(
  text: string,
  start: number,
  quote: ShellQuote | null,
  syntax?: ShellSyntax,
) {
  const open = quote === '"' && text[start] === "$" ? text[start + 1] : undefined;
  if (open !== "(" && open !== "{") return open === "$" ? start + 1 : start;
  const stack: string[] = [];
  const opens: number[] = [];
  const heredocFrames: Heredoc[][] = [];
  const arithmetic: { dirty: boolean }[] = [];
  const settledEnd = new Map<number, number>();
  const push = (frame: string, at = -1) => {
    if (syntax && frame === "$)") syntax.hasCommandSubstitution = true;
    stack.push(frame);
    opens.push(at);
    if (frame === "$)" || frame === "w)") heredocFrames.push([]);
  };
  const pushArithmetic = (at: number) => {
    push("A)", at);
    push("a)");
    arithmetic.push({ dirty: false });
  };
  if (open === "(" && text[start + 2] === "(") pushArithmetic(start);
  else push(open === "(" ? "$)" : quotedParamFrame(text, start + 1));
  for (let i = start + stack.length + 1, wordStart = true; i < text.length; i += 1) {
    const ch = text[i]!;
    const top = stack.at(-1)!;
    const inCommand = top === "$)" || top === ")" || top === "w)";
    const inArithmetic = top === "a)" || top === "A)";
    const allowSingle = inCommand || top === "}" || inArithmetic;
    const pair = ch === "$" && top !== "'" && top !== "$'" ? text[i + 1] : undefined;
    if (inArithmetic && (ch === "#" || (ch === "<" && text[i + 1] === "<"))) {
      arithmetic.at(-1)!.dirty = true;
    }
    if ((ch === "\\" && top !== "'") || pair === "$") i += 1;
    else if (ch === top.at(-1)) {
      stack.pop();
      const at = opens.pop()!;
      if (top === "$)" || top === "w)") heredocFrames.pop();
      if (top === "A)") arithmetic.pop();
      else if (at >= 0) settledEnd.set(at, i);
      if (top === "a)" && stack.at(-1) === "A)" && text[i + 1] !== ")") {
        const opening = opens.at(-1)!;
        const dollar = text[opening] === "$";
        stack.pop();
        opens.pop();
        push(dollar ? "$)" : ")", opening);
        if (arithmetic.pop()!.dirty) i = opening + (dollar ? 1 : 0);
        wordStart = true;
        continue;
      }
    } else if (pair === "(" || pair === "{" || (pair === "'" && allowSingle)) {
      const settled = settledEnd.get(i);
      if (settled !== undefined) {
        i = settled;
        wordStart = false;
        continue;
      }
      if (pair === "(" && text[i + 2] === "(") {
        pushArithmetic(i);
        i += 2;
      } else {
        push(
          pair === "("
            ? "$)"
            : pair === "{"
              ? top === '"' || top === '"}'
                ? quotedParamFrame(text, i + 1)
                : "}"
              : "$'",
        );
        i += 1;
      }
    } else if (ch === '"' && (allowSingle || top === '"}')) push(ch);
    else if (ch === "'" && allowSingle) push(ch);
    else if (ch === "(" && inCommand && wordStart && text[i + 1] === "(") {
      const settled = settledEnd.get(i);
      if (settled !== undefined) {
        i = settled;
        continue;
      }
      pushArithmetic(i);
      i += 1;
    } else if (ch === "(" && (inCommand || inArithmetic)) {
      push(inArithmetic ? "a)" : wordStart ? ")" : "w)");
    } else if (ch === "<" && text[i + 1] === "<" && inCommand) {
      if (text[i + 2] === "<") i += 2;
      else {
        const stripTabs = text[i + 2] === "-";
        const delimiter = readHeredocDelimiter(text, i + (stripTabs ? 3 : 2), stripTabs);
        if (delimiter !== null) {
          heredocFrames.at(-1)!.push(delimiter.heredoc);
          i = delimiter.end - 1;
        } else {
          i += 1;
        }
      }
    } else if (ch === "\n" && inCommand && heredocFrames.at(-1)!.length > 0) {
      const heredocs = heredocFrames.at(-1)!;
      const end = heredocBodyEnd(text, i + 1, heredocs);
      if (end === null) return text.length;
      heredocs.length = 0;
      i = end - 1;
    } else if (ch === "#" && inCommand && wordStart) {
      const newline = text.indexOf("\n", i + 1);
      if (newline === -1) return text.length;
      i = newline - 1;
    }
    if (stack.length === 0) return i;
    if (ch !== "#" && !(ch === "\\" && text[i] === "\n"))
      wordStart =
        pair === "(" ||
        (ch === ")" && top === ")") ||
        (inCommand && (hasWordSeparator(ch) || ";&|(".includes(ch)));
  }
  return text.length;
}

// `windows` follows Windows argument rules: backslashes are literal unless a run of them
// ends at a double quote.
function tokenizeShellCommand(
  command: string,
  windows = false,
  syntax?: ShellSyntax,
): string[] | null {
  const { redirections, tokenEnds } = syntax ?? {};
  const input = command.trim();
  const tokens: string[] = [];
  let current = "";
  let quote: ShellQuote | null = null;
  let escaping = false;
  let inBackticks = false;
  let substitutionDepth = 0;
  const parameterExpansionSubstitutionDepths: number[] = [];
  let tokenStarted = false;
  let tokenHasQuotes = false;
  const pushToken = (end: number) => {
    if (tokenHasQuotes && redirections?.has(tokens.length)) {
      redirections.set(tokens.length, true);
    }
    tokens.push(current);
    tokenEnds?.push(end);
  };

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;
    if (escaping) {
      current += character;
      escaping = false;
      tokenStarted = true;
      tokenHasQuotes = true;
      continue;
    }
    if (character === "\\" && quote === "$'") {
      const byteRun = /^(?:\\(?:x[\dA-Fa-f]{1,2}|[0-7]{1,3}))+/u.exec(input.slice(index));
      if (byteRun) {
        const bytes = Uint8Array.from(
          byteRun[0].matchAll(/\\(?:x([\dA-Fa-f]{1,2})|([0-7]{1,3}))/gu),
          (byte) => Number.parseInt(byte[1] ?? byte[2]!, byte[1] ? 16 : 8) & 0xff,
        );
        current += ANSI_C_UTF8.decode(bytes);
        index += byteRun[0].length - 1;
        continue;
      }
      const unicode = /^\\(?:u([\dA-Fa-f]{1,4})|U([\dA-Fa-f]{1,8}))/u.exec(input.slice(index));
      const codePoint = unicode ? Number.parseInt(unicode[1] ?? unicode[2]!, 16) : -1;
      // Surrogates and values past U+10FFFF have no character to show; keep them as written.
      if (unicode && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)) {
        current += String.fromCodePoint(codePoint);
        index += unicode[0].length - 1;
        continue;
      }
      const nextCharacter = input[index + 1];
      if (nextCharacter === undefined) return null;
      current += ANSI_C_ESCAPES[nextCharacter] ?? `\\${nextCharacter}`;
      index += 1;
      continue;
    }
    if (windows && character === "\\" && quote !== "'") {
      const run = /^\\+/u.exec(input.slice(index))![0];
      if (input[index + run.length] !== '"') {
        current += run;
        index += run.length - 1;
        tokenStarted = true;
        continue;
      }
    }
    // A program at a UNC path (\\server\share\tool.exe) keeps its backslashes.
    if (
      character === "\\" &&
      quote === null &&
      !tokenStarted &&
      tokens.length === 0 &&
      /^\\\\[^\\\s"'`$]+\\[^\\\s]/u.test(input.slice(index))
    ) {
      current += "\\\\";
      index += 1;
      tokenStarted = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      const nextCharacter = input[index + 1];
      const isWindowsPath =
        quote === null &&
        (payloadShell === "windows" ||
          /^(?:[A-Za-z]:|\.{1,2})(?:\\[^\s]*)?$/u.test(current) ||
          (tokens.length === 0 && /^\\\\[^\\\s]+(?:\\[^\s]*)?$/u.test(current)) ||
          // A launcher's arguments are its payload, but `\ ` stays a POSIX escape.
          (!hasWordSeparator(nextCharacter ?? " ") &&
            WINDOWS_SHELL_PROGRAMS.has(tokens[0]?.split(/[\\/]/u).at(-1)?.toLowerCase() ?? "")));
      if (
        (quote === '"' || isWindowsPath) &&
        nextCharacter !== undefined &&
        nextCharacter !== '"' &&
        nextCharacter !== "\\" &&
        nextCharacter !== "$" &&
        nextCharacter !== "`" &&
        nextCharacter !== "\n"
      ) {
        current += character;
        tokenStarted = true;
        continue;
      }
      escaping = true;
      tokenStarted = true;
      continue;
    }
    if (inBackticks) {
      current += character;
      if (character === "`") inBackticks = false;
      tokenStarted = true;
      continue;
    }
    if (syntax && character === "`" && (quote === null || quote === '"')) {
      syntax.hasCommandSubstitution = true;
    }
    if (quote !== null) {
      if (character === (quote === "$'" ? "'" : quote)) {
        quote = null;
      } else {
        const end = quotedExpansionEnd(input, index, quote, syntax);
        current += end === index ? character : input.slice(index, end + 1);
        index = end;
      }
      tokenStarted = true;
      continue;
    }
    if (character === "`") {
      current += character;
      inBackticks = true;
      tokenStarted = true;
      continue;
    }
    const inParameterWord = parameterExpansionSubstitutionDepths.at(-1) === substitutionDepth;
    if (character === "$" && input[index + 1] === "{") {
      current += "${";
      parameterExpansionSubstitutionDepths.push(substitutionDepth);
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (character === "{" && inParameterWord) {
      current += character;
      parameterExpansionSubstitutionDepths.push(substitutionDepth);
      tokenStarted = true;
      continue;
    }
    if (character === "}" && inParameterWord) {
      current += character;
      parameterExpansionSubstitutionDepths.pop();
      tokenStarted = true;
      continue;
    }
    if (
      (character === "$" || (inParameterWord && (character === "<" || character === ">"))) &&
      input[index + 1] === "("
    ) {
      if (syntax && character === "$" && input[index + 2] !== "(") {
        syntax.hasCommandSubstitution = true;
      }
      current += `${character}(`;
      substitutionDepth += 1;
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (character === "(" && !inParameterWord) {
      current += character;
      substitutionDepth += 1;
      tokenStarted = true;
      continue;
    }
    if (character === ")" && !inParameterWord && substitutionDepth > 0) {
      current += character;
      substitutionDepth -= 1;
      tokenStarted = true;
      continue;
    }
    if (character === "$" && input[index + 1] === "$") {
      current += "$$";
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (character === "$" && (input[index + 1] === "'" || input[index + 1] === '"')) {
      quote = input[index + 1] === "'" ? "$'" : '"';
      tokenStarted = true;
      tokenHasQuotes = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      tokenStarted = true;
      tokenHasQuotes = true;
      continue;
    }
    if (
      substitutionDepth === 0 &&
      parameterExpansionSubstitutionDepths.length === 0 &&
      tokenStarted &&
      (((character === "<" || character === ">") &&
        (tokenHasQuotes || !REDIRECTION_TOKEN_PREFIX.test(current))) ||
        (character === "&" && input[index + 1] === ">"))
    ) {
      pushToken(index);
      current = "";
      tokenHasQuotes = false;
    }
    if (
      redirections &&
      (character === "<" || character === ">") &&
      substitutionDepth === 0 &&
      parameterExpansionSubstitutionDepths.length === 0 &&
      !tokenHasQuotes &&
      REDIRECTION_TOKEN_PREFIX.test(current)
    ) {
      redirections.set(tokens.length, false);
    }
    if (hasWordSeparator(character)) {
      if (substitutionDepth > 0 || parameterExpansionSubstitutionDepths.length > 0) {
        current += character;
        tokenStarted = true;
        continue;
      }
      if (tokenStarted) {
        pushToken(index);
        current = "";
        tokenStarted = false;
        tokenHasQuotes = false;
      }
      continue;
    }
    current += character;
    tokenStarted = true;
  }

  if (
    quote !== null ||
    escaping ||
    inBackticks ||
    substitutionDepth > 0 ||
    parameterExpansionSubstitutionDepths.length > 0
  ) {
    return null;
  }
  if (tokenStarted) pushToken(input.length);
  return tokens;
}

type ShellCommandSplit = {
  readonly firstCommand: string;
  readonly remainingCommand: string | null;
  readonly separator: string | null;
  readonly adjacentToSeparator?: boolean;
};

type Heredoc = {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
};

type ShellSeparator = {
  readonly index: number;
  readonly length: number;
};

type ShellCommentRange = {
  readonly start: number;
  readonly end: number;
};

function commandWithoutShellComments(
  command: string,
  end: number,
  comments: ReadonlyArray<ShellCommentRange>,
): string {
  let result = "";
  let cursor = 0;
  for (const comment of comments) {
    if (comment.start >= end) break;
    result += command.slice(cursor, comment.start);
    cursor = Math.min(comment.end, end);
  }
  return result + command.slice(cursor, end);
}

const ANSI_C_QUOTED = /\$'(?:[^'\\]|\\[\s\S])*'/uy;

function readHeredocDelimiter(
  command: string,
  start: number,
  stripTabs: boolean,
): { readonly heredoc: Heredoc; readonly end: number } | null {
  let index = start;
  while (command[index] === " " || command[index] === "\t") index += 1;

  const wordStart = index;
  let delimiter = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;
  let quoted = false;
  for (; index < command.length; index += 1) {
    const character = command[index]!;
    if (escaping) {
      if (quote === '"' && !'$`"\\\n'.includes(character)) delimiter += "\\";
      delimiter += character;
      escaping = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaping = true;
      quoted = true;
      continue;
    }
    if (quote !== null) {
      if (character === quote) quote = null;
      else delimiter += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      quoted = true;
      continue;
    }
    if (character === "$" && command[index + 1] === "$") {
      delimiter += "$$";
      index += 1;
      continue;
    }
    if (character === "$" && command[index + 1] === "'") {
      ANSI_C_QUOTED.lastIndex = index;
      const span = ANSI_C_QUOTED.exec(command)?.[0];
      if (span === undefined) return null;
      delimiter += tokenizeShellCommand(span)?.[0] ?? "";
      quoted = true;
      index += span.length - 1;
      continue;
    }
    if (/\s/u.test(character) || ";&|<>()".includes(character)) break;
    delimiter += character;
  }

  if (index === wordStart || quote !== null || escaping) return null;
  return { heredoc: { delimiter, stripTabs, quoted }, end: index };
}

function heredocBodyEnd(
  command: string,
  start: number,
  heredocs: ReadonlyArray<Heredoc>,
): number | null {
  let cursor = start;
  for (const heredoc of heredocs) {
    let foundDelimiter = false;
    let continued = "";
    while (cursor <= command.length) {
      const newlineIndex = command.indexOf("\n", cursor);
      const lineEnd = newlineIndex === -1 ? command.length : newlineIndex;
      const rawLine = command.slice(cursor, lineEnd);
      // Shells drop a backslash-newline in an unquoted body, so a physical line alone
      // does not end it. bash and zsh match the joined line and dash does not, so a
      // delimiter formed across a continuation leaves the body end unknown.
      const line = continued + rawLine.replace(/\r$/u, "");
      const comparableLine = heredoc.stripTabs ? line.replace(/^\t+/u, "") : line;
      cursor = newlineIndex === -1 ? command.length : newlineIndex + 1;
      if (comparableLine === heredoc.delimiter) {
        if (continued !== "") return null;
        foundDelimiter = true;
        break;
      }
      continued = !heredoc.quoted && /(?<!\\)(?:\\\\)*\\$/u.test(rawLine) ? line.slice(0, -1) : "";
      if (newlineIndex === -1) break;
    }
    if (!foundDelimiter) return null;
  }

  return cursor;
}

function commandAfterHeredocs(
  command: string,
  start: number,
  heredocs: ReadonlyArray<Heredoc>,
): string | null {
  const cursor = heredocBodyEnd(command, start, heredocs);
  return cursor === null ? null : command.slice(cursor).trim() || null;
}

function splitFirstShellCommand(command: string): ShellCommandSplit {
  let quote: ShellQuote | null = null;
  let powerShellHereStringQuote: '"' | "'" | null = null;
  let escaping = false;
  let inBackticks = false;
  let inComment = false;
  let substitutionDepth = 0;
  const parameterExpansionSubstitutionDepths: number[] = [];
  const heredocs: Heredoc[] = [];
  const comments: ShellCommentRange[] = [];
  let commentStart = 0;
  let separatorBeforeHeredocs: ShellSeparator | null = null;

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (powerShellHereStringQuote !== null) {
      if (
        character === powerShellHereStringQuote &&
        command[index + 1] === "@" &&
        (index === 0 || command[index - 1] === "\n")
      ) {
        powerShellHereStringQuote = null;
        index += 1;
      }
      continue;
    }
    if (inComment) {
      if (character !== "\n") continue;
      inComment = false;
      comments.push({ start: commentStart, end: index });
    }
    if (escaping) {
      escaping = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (inBackticks) {
      if (character === "`") inBackticks = false;
      continue;
    }
    if (quote !== null) {
      index = quotedExpansionEnd(command, index, quote);
      if (character === (quote === "$'" ? "'" : quote)) quote = null;
      continue;
    }
    if (character === "$" && (command[index + 1] === "$" || command[index + 1] === "'")) {
      if (command[index + 1] === "'") quote = "$'";
      index += 1;
      continue;
    }
    if (
      character === "@" &&
      (command[index + 1] === '"' || command[index + 1] === "'") &&
      (command[index + 2] === "\n" || (command[index + 2] === "\r" && command[index + 3] === "\n"))
    ) {
      powerShellHereStringQuote = command[index + 1] as '"' | "'";
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "`") {
      inBackticks = true;
      continue;
    }
    const inParameterWord = parameterExpansionSubstitutionDepths.at(-1) === substitutionDepth;
    if (
      character === "#" &&
      !inParameterWord &&
      (index === 0 || hasWordSeparator(command[index - 1]!) || ";&|(".includes(command[index - 1]!))
    ) {
      inComment = true;
      commentStart = index;
      continue;
    }
    if (character === "$" && command[index + 1] === "{") {
      parameterExpansionSubstitutionDepths.push(substitutionDepth);
      index += 1;
      continue;
    }
    if (character === "{" && inParameterWord) {
      parameterExpansionSubstitutionDepths.push(substitutionDepth);
      continue;
    }
    if (character === "}" && inParameterWord) {
      parameterExpansionSubstitutionDepths.pop();
      continue;
    }
    if (
      (character === "$" || character === "<" || character === ">") &&
      command[index + 1] === "("
    ) {
      substitutionDepth += 1;
      index += 1;
      continue;
    }
    if (character === "(" && !inParameterWord) {
      substitutionDepth += 1;
      continue;
    }
    if (character === ")" && !inParameterWord && substitutionDepth > 0) {
      substitutionDepth -= 1;
      continue;
    }
    if (substitutionDepth > 0 || parameterExpansionSubstitutionDepths.length > 0) continue;

    if (character === "<" && command[index + 1] === "<") {
      if (command[index + 2] === "<") {
        index += 2;
        continue;
      }
      const stripTabs = command[index + 2] === "-";
      const delimiter = readHeredocDelimiter(command, index + (stripTabs ? 3 : 2), stripTabs);
      if (delimiter === null) {
        return { firstCommand: command.trim(), remainingCommand: null, separator: null };
      }
      heredocs.push(delimiter.heredoc);
      index = delimiter.end - 1;
      continue;
    }

    if (character === ">" && command[index + 1] === "|") {
      index += 1;
      continue;
    }

    const isDoubleOperator =
      (character === "&" && command[index + 1] === "&") ||
      (character === "|" && (command[index + 1] === "|" || command[index + 1] === "&"));
    const isRedirectionAmpersand =
      character === "&" &&
      (command[index - 1] === ">" || command[index - 1] === "<" || command[index + 1] === ">");
    if ((!isDoubleOperator && !";&|\n".includes(character)) || isRedirectionAmpersand) continue;

    if (character === "\n" && heredocs.length > 0) {
      const separator = separatorBeforeHeredocs;
      const firstCommand = commandWithoutShellComments(
        command,
        separator?.index ?? index,
        comments,
      ).trimStart();
      const commandBeforeHeredocs = separator
        ? command.slice(separator.index + separator.length, index).trim()
        : "";
      const commandFollowingHeredocs = commandAfterHeredocs(command, index + 1, heredocs);
      const remainingCommand = [commandBeforeHeredocs, commandFollowingHeredocs]
        .filter((part): part is string => Boolean(part))
        .join("\n");
      return {
        firstCommand,
        remainingCommand: remainingCommand || null,
        separator: separator
          ? command.slice(separator.index, separator.index + separator.length)
          : "\n",
        adjacentToSeparator:
          separator !== null &&
          commandBeforeHeredocs.length > 0 &&
          !/\s/u.test(command[separator.index + separator.length] ?? ""),
      };
    }
    if (heredocs.length > 0) {
      separatorBeforeHeredocs ??= {
        index,
        length: isDoubleOperator ? 2 : 1,
      };
      if (isDoubleOperator) index += 1;
      continue;
    }

    const firstCommand = commandWithoutShellComments(command, index, comments).trimStart();
    const separatorLength = isDoubleOperator ? 2 : 1;
    let nextCommandIndex = index + separatorLength;
    while (/\s/u.test(command[nextCommandIndex] ?? "")) nextCommandIndex += 1;
    const nextCommand = command.slice(nextCommandIndex).trim();
    return {
      firstCommand,
      remainingCommand: nextCommand || null,
      separator: isDoubleOperator ? command.slice(index, index + 2) : character,
      adjacentToSeparator: nextCommand.length > 0 && nextCommandIndex === index + separatorLength,
    };
  }

  if (inComment) comments.push({ start: commentStart, end: command.length });
  return {
    firstCommand: commandWithoutShellComments(command, command.length, comments).trim(),
    remainingCommand: null,
    separator: null,
  };
}

function commandWithoutLeadingShellComments(command: string): string | null {
  let remainingCommand = command.trimStart();
  while (remainingCommand.startsWith("#")) {
    const newlineIndex = remainingCommand.indexOf("\n");
    if (newlineIndex === -1) return null;
    remainingCommand = remainingCommand.slice(newlineIndex + 1).trimStart();
  }
  return remainingCommand || null;
}

// Bash keeps a backslash before CR, so only labels, not the displayed script,
// treat backslash-CRLF as a continuation.
function withoutShellLineContinuations(command: string, joinCrlf = true): string {
  let normalizedCommand = "";
  let quote: ShellQuote | null = null;
  let escaping = false;

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (escaping) {
      normalizedCommand += character;
      escaping = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      if (quote !== "$'" && command[index + 1] === "\n") {
        index += 1;
        continue;
      }
      if (
        joinCrlf &&
        quote !== "$'" &&
        command[index + 1] === "\r" &&
        command[index + 2] === "\n"
      ) {
        index += 2;
        continue;
      }
      normalizedCommand += character;
      escaping = true;
      continue;
    }
    if (quote !== null) {
      if (character === (quote === "$'" ? "'" : quote)) quote = null;
    } else if (character === "$" && (command[index + 1] === "$" || command[index + 1] === "'")) {
      if (command[index + 1] === "'") quote = "$'";
      normalizedCommand += command.slice(index, index + 2);
      index += 1;
      continue;
    } else if (character === '"' || character === "'") {
      quote = character;
    }
    normalizedCommand += character;
  }

  return normalizedCommand;
}

const SHELL_REDIRECTION_OPERATOR =
  /^((?:(?:\d+|\*|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<-|<<|<>|>>|>\||<&|>&|<|>))|&>>|&>)(.*)$/su;

function indexAfterShellRedirection(
  tokens: ReadonlyArray<string>,
  index: number,
  redirections: ReadonlyMap<number, boolean>,
): number | null {
  const hasQuotedOperand = redirections.get(index);
  if (hasQuotedOperand === undefined) return null;
  const token = tokens[index];
  if (!token || /^[<>]\(/u.test(token)) return null;
  const match = token.match(SHELL_REDIRECTION_OPERATOR);
  if (!match) return null;
  if (match[2] || hasQuotedOperand) return index + 1;
  return tokens[index + 1] === undefined ? tokens.length + 1 : index + 2;
}

function skipShellRedirections(
  tokens: ReadonlyArray<string>,
  from: number,
  redirections: ReadonlyMap<number, boolean>,
): number | null {
  let next = from;
  while (next < tokens.length) {
    const after = indexAfterShellRedirection(tokens, next, redirections);
    if (after === null) break;
    if (after > tokens.length) return null;
    next = after;
  }
  return next;
}

// env -S splits on whitespace and unquoted `\_`, honours quotes and backslashes, and ignores the
// rest after a `#` that starts a word; `;`, `|` and `&` stay literal.
function envSplitStringWords(payload: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (let index = 0; index < payload.length; index += 1) {
    const character = payload[index]!;
    if (quote === null && (/\s/u.test(character) || payload.startsWith("\\_", index))) {
      if (character === "\\") index += 1;
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (quote === null && word === null && character === "#") break;
    word ??= "";
    if (character === quote) {
      quote = null;
    } else if (quote === null && (character === '"' || character === "'")) {
      quote = character;
    } else if (character === "\\" && (quote !== "'" || /['\\]/u.test(payload[index + 1] ?? ""))) {
      index += 1;
      const escaped = payload[index];
      if (escaped === undefined) return null;
      word += escaped === "_" ? " " : escaped;
    } else {
      word += character;
    }
  }
  if (quote !== null) return null;
  if (word !== null) words.push(word);
  return words;
}

function quoteShellWord(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

// Redirection operators stay unquoted so re-tokenizing the result keeps them
// distinct from literal words such as a quoted '>out'.
function serializeShellTokens(
  tokens: ReadonlyArray<string>,
  start: number,
  redirections: ReadonlyMap<number, boolean>,
): string {
  return tokens
    .slice(start)
    .map((token, offset) => {
      const hasQuotedOperand = redirections.get(start + offset);
      const match =
        hasQuotedOperand === undefined || /^[<>]\(/u.test(token)
          ? null
          : token.match(SHELL_REDIRECTION_OPERATOR);
      if (!match) return quoteShellWord(token);
      const operand = match[2]!;
      return `${match[1]}${operand || hasQuotedOperand ? quoteShellWord(operand) : ""}`;
    })
    .join(" ");
}

// util-linux `script [file] -c CMD` (options may follow the file) runs CMD in the
// shell: returned as a string. BSD `script -q file command` returns the command's
// index; requiring an option before the file avoids guessing at `script file`.
function scriptWrappedCommand(
  tokens: ReadonlyArray<string>,
  index: number,
  redirections: ReadonlyMap<number, boolean>,
) {
  let fileIndex = 0;
  let sawOption = false;
  for (let i = index + 1; i < tokens.length;) {
    const nextIndex = skipShellRedirections(tokens, i, redirections);
    if (nextIndex === null) return null;
    i = nextIndex;
    const token = tokens[i];
    if (token === undefined) break;
    if (token.startsWith("--command=")) return token.slice("--command=".length);
    if (/^(?:-[adefkpqr]*c|--command)$/u.test(token)) {
      const commandIndex = skipShellRedirections(tokens, i + 1, redirections);
      return commandIndex === null ? null : (tokens[commandIndex] ?? null);
    }
    const attachedCommand = /^-[adefkpqr]*c(.+)$/su.exec(token);
    if (attachedCommand) return attachedCommand[1]!;
    if (/^(?:-[adefkpqr]+|--(?:append|flush|force|quiet|return))$/u.test(token)) {
      if (!fileIndex) sawOption = true;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) return null;
    if (fileIndex) return sawOption ? i : null;
    fileIndex = i;
    i += 1;
  }
  return null;
}

function transparentWrapperCommandIndex(
  wrapper: string,
  tokens: ReadonlyArray<string>,
  index: number,
  redirections: ReadonlyMap<number, boolean>,
): number | null {
  if (wrapper === "bundle") {
    const subcommandIndex = skipShellRedirections(tokens, index + 1, redirections);
    if (subcommandIndex === null || tokens[subcommandIndex] !== "exec") return null;
    const targetIndex = skipShellRedirections(tokens, subcommandIndex + 1, redirections);
    return targetIndex !== null && tokens[targetIndex] !== undefined ? targetIndex : null;
  }

  if (wrapper === "nohup") {
    let targetIndex = skipShellRedirections(tokens, index + 1, redirections);
    if (targetIndex === null) return null;
    if (tokens[targetIndex] === "--") {
      targetIndex = skipShellRedirections(tokens, targetIndex + 1, redirections);
      if (targetIndex === null) return null;
    }
    const target = tokens[targetIndex];
    return target && !target.startsWith("-") ? targetIndex : null;
  }

  if (wrapper === "nice") {
    let targetIndex = index + 1;
    while (true) {
      const nextIndex = skipShellRedirections(tokens, targetIndex, redirections);
      if (nextIndex === null) return null;
      targetIndex = nextIndex;
      const option = tokens[targetIndex];
      if (option === "--") {
        const afterDoubleDash = skipShellRedirections(tokens, targetIndex + 1, redirections);
        return afterDoubleDash !== null && tokens[afterDoubleDash] ? afterDoubleDash : null;
      }
      if (!option?.startsWith("-")) return option ? targetIndex : null;
      if (option === "-n" || option === "--adjustment") {
        const valueIndex = skipShellRedirections(tokens, targetIndex + 1, redirections);
        if (valueIndex === null || !/^[+-]?\d+$/u.test(tokens[valueIndex] ?? "")) return null;
        targetIndex = valueIndex + 1;
      } else if (/^(?:(?:-n|--adjustment=)[+-]?|--?)\d+$/u.test(option)) targetIndex += 1;
      else return null;
    }
  }

  if (wrapper === "script") {
    const target = scriptWrappedCommand(tokens, index, redirections);
    return typeof target === "number" ? target : null;
  }

  if (wrapper === "arch") {
    const firstIndex = skipShellRedirections(tokens, index + 1, redirections);
    if (firstIndex === null) return null;
    if (/^-(?:arm64|arm64e|i386|x86_64)$/u.test(tokens[firstIndex] ?? "")) {
      const targetIndex = skipShellRedirections(tokens, firstIndex + 1, redirections);
      return targetIndex !== null && tokens[targetIndex] !== undefined ? targetIndex : null;
    }
    if (tokens[firstIndex] === "-arch") {
      const archIndex = skipShellRedirections(tokens, firstIndex + 1, redirections);
      if (archIndex === null || tokens[archIndex] === undefined) return null;
      const targetIndex = skipShellRedirections(tokens, archIndex + 1, redirections);
      return targetIndex !== null && tokens[targetIndex] !== undefined ? targetIndex : null;
    }
    return null;
  }

  if (wrapper === "timeout" || wrapper === "gtimeout") {
    let targetIndex = index + 1;
    while (true) {
      const nextIndex = skipShellRedirections(tokens, targetIndex, redirections);
      if (nextIndex === null) return null;
      targetIndex = nextIndex;
      const option = tokens[targetIndex];
      if (option === "--") {
        const afterDoubleDash = skipShellRedirections(tokens, targetIndex + 1, redirections);
        if (afterDoubleDash === null) return null;
        targetIndex = afterDoubleDash;
        break;
      }
      if (!option?.startsWith("-")) break;
      if (/^(?:-[fpv]*[ks]|--(?:kill-after|signal))$/u.test(option)) {
        const valueIndex = skipShellRedirections(tokens, targetIndex + 1, redirections);
        if (valueIndex === null || tokens[valueIndex] === undefined) return null;
        targetIndex = valueIndex + 1;
      } else if (TIMEOUT_OPTION.test(option)) targetIndex += 1;
      else return null;
    }
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/u.test(tokens[targetIndex] ?? "")) return null;
    const commandIndex = skipShellRedirections(tokens, targetIndex + 1, redirections);
    return commandIndex !== null && tokens[commandIndex] !== undefined ? commandIndex : null;
  }

  return null;
}

function staticProgramName(value: string): string | null {
  const trimmedValue = value.trim();
  if (!trimmedValue || /^[A-Za-z][A-Za-z0-9+.-]*:(?![\\/])/u.test(trimmedValue)) return null;
  const program = trimmedValue.split(/[\\/]/u).at(-1);
  if (
    !program ||
    (/\s/u.test(program) && !/[\\/]/u.test(trimmedValue)) ||
    NON_PROGRAM_PREFIX_CHARACTERS.includes(program[0] ?? "") ||
    NON_PROGRAM_SUFFIX_CHARACTERS.includes(program.at(-1) ?? "")
  ) {
    return null;
  }
  return program;
}

function leadingPowerShellLiteral(command: string): string | null {
  const input = command.trimStart();
  const quote = input[0];
  if (quote !== '"' && quote !== "'") {
    const token = input.match(/^\S+/u)?.[0] ?? "";
    // Quotes (including PowerShell's typographic ones), escapes and subexpressions
    // can hide a delimiter, so only cut at a delimiter that comes before any of them.
    const stop = token.match(/[;|&'"`$({‘’‚‛“”„]/u);
    return staticProgramName(stop && /[;|&]/u.test(stop[0]) ? token.slice(0, stop.index) : token);
  }

  let value = "";
  for (let index = 1; index < input.length; index += 1) {
    const character = input[index]!;
    if (quote === '"' && character === "`" && input[index + 1] !== undefined) {
      value += input[index + 1];
      index += 1;
      continue;
    }
    if (character === quote) {
      if (quote === "'" && input[index + 1] === "'") {
        value += "'";
        index += 1;
        continue;
      }
      return staticProgramName(value);
    }
    value += character;
  }
  return null;
}

function powerShellCallOperatorProgramName(command: string): string | null | undefined {
  const match = command.match(/^\s*&(?:\s+|(?=["']))([\s\S]*)$/u);
  return match ? leadingPowerShellLiteral(match[1]!) : undefined;
}

type PowerShellAssignment = {
  readonly matched: boolean;
  readonly program: CommandProgram;
};

function powerShellAssignmentProgramName(
  command: string,
  depth: number,
  remainingCommand: string | null,
  segmentsRemaining: number,
): PowerShellAssignment {
  const assignment = command.match(
    /^\s*\$(?:(env|global|local|script):)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*([\s\S]*)$/iu,
  );
  if (!assignment) return { matched: false, program: null };

  if (assignment[1]?.toLowerCase() === "env") {
    return {
      matched: true,
      program: remainingCommand
        ? commandProgramNameInternal(remainingCommand, depth, "shell", segmentsRemaining - 1)
        : null,
    };
  }

  const value = assignment[2]!.trim();
  // The POSIX-oriented segment splitter does not balance PowerShell arrays or
  // hashtables. Do not mistake a key after an internal semicolon for a command.
  if (/^(?:\[ordered\]\s*)?@\s*[{(]/iu.test(value)) {
    return { matched: true, program: null };
  }
  const calledProgram = powerShellCallOperatorProgramName(value);
  if (calledProgram !== undefined) return { matched: true, program: calledProgram };

  const directCommand = value.match(/^(?:@?\(\s*)?([A-Za-z][A-Za-z0-9_.-]*)\b/u)?.[1];
  if (directCommand && !NON_DESCRIPTIVE_SHELL_PROGRAMS.has(directCommand.toLowerCase())) {
    const parsedCommand = commandProgramNameInternal(value, depth + 1, "shell", segmentsRemaining);
    return { matched: true, program: parsedCommand ?? directCommand };
  }

  return {
    matched: true,
    program: remainingCommand
      ? commandProgramNameInternal(remainingCommand, depth, "shell", segmentsRemaining - 1)
      : null,
  };
}

type WindowsShellPayload = {
  readonly matched: boolean;
  readonly program: CommandProgram;
};

// cmd reads the text after /c or /k itself. When that text opens with a doubled
// quote, cmd drops the first and the last quote and runs the rest, so the inner
// quotes still hold a spaced program path together. Returns that command line.
function cmdDoubleQuotedCommandLine(payload: string): string | null {
  const lastQuote = payload.lastIndexOf('"');
  return payload.startsWith('""') && lastQuote > 1
    ? payload.slice(1, lastQuote) + payload.slice(lastQuote + 1)
    : null;
}

function windowsShellPayloadProgramName(
  shell: string,
  tokens: ReadonlyArray<string>,
  redirections: ReadonlyMap<number, boolean>,
  textAfterToken: (index: number) => string,
  start: number,
  depth: number,
  remainingCommand: string | null,
  separator: string | null,
  segmentsRemaining: number,
): WindowsShellPayload {
  const parseScript = (script: string) =>
    shellPayloadProgram(
      "windows",
      remainingCommand && separator ? `${script} ${separator} ${remainingCommand}` : script,
      depth,
      segmentsRemaining,
    );
  const parsePayload = (startIndex: number, firstToken = tokens[startIndex]): CommandProgram => {
    if (!firstToken) return null;
    return parseScript(
      startIndex + 1 < tokens.length && !hasWordSeparator(firstToken)
        ? `${firstToken} ${serializeShellTokens(tokens, startIndex + 1, redirections)}`
        : firstToken,
    );
  };

  if (shell === "cmd" || shell === "cmd.exe") {
    for (let index = start; index < tokens.length; index += 1) {
      const option = tokens[index]!.toLowerCase();
      if (option.length > 2 && (option.startsWith("/c") || option.startsWith("/k"))) {
        const commandLine = cmdDoubleQuotedCommandLine(textAfterToken(index - 1).slice(2));
        return {
          matched: true,
          program:
            (commandLine === null ? null : parseScript(commandLine)) ??
            parsePayload(index, tokens[index]!.slice(2)),
        };
      }
      if (option !== "/c" && option !== "/k") continue;
      const commandLine = cmdDoubleQuotedCommandLine(textAfterToken(index));
      return {
        matched: true,
        program:
          (commandLine === null ? null : parseScript(commandLine)) ?? parsePayload(index + 1),
      };
    }
    return { matched: false, program: null };
  }

  for (let index = start; index < tokens.length; index += 1) {
    const option = tokens[index]!;
    const parameter = powerShellParameter(option);
    if (isPowerShellCommand(shell, parameter)) {
      return {
        matched: true,
        program: tokens[index + 1] === "-" ? null : parsePayload(index + 1),
      };
    }
    if (parameter === "file") {
      const file = tokens[index + 1] ?? "";
      return { matched: true, program: file === "-" ? null : staticProgramName(file) };
    }
    if (parameter === "encodedcommand") return { matched: true, program: null };
    // pwsh only prints its version, so the executable itself is the label.
    if (isPwshVersion(shell, parameter)) return { matched: false, program: null };
    if (parameter && POWERSHELL_OPTIONS_WITH_VALUE.has(parameter)) {
      index += 1;
      continue;
    }
    if (parameter && POWERSHELL_FLAGS.has(parameter)) continue;
    if (!option.startsWith("-")) {
      return { matched: true, program: staticProgramName(tokens[index]!) };
    }
  }
  return { matched: false, program: null };
}

function startProcessProgramName(tokens: ReadonlyArray<string>, start: number): string | null {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const option = token.toLowerCase();
    if (option === "-filepath") return staticProgramName(tokens[index + 1] ?? "");
    if (START_PROCESS_FLAGS.has(option)) continue;
    if (START_PROCESS_OPTIONS_WITH_VALUE.has(option)) {
      if (tokens[index + 1] === undefined) return null;
      index += 1;
      continue;
    }
    if (token.startsWith("-")) return null;
    return staticProgramName(token);
  }
  return null;
}

function literalAssignmentProgram(
  token: string,
): { readonly name: string; readonly program: string | null } | null {
  const assignment = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su);
  if (!assignment) return null;
  const name = assignment[1]!;
  let value = assignment[2]!.trim();
  if (!value || /[$`]/u.test(value)) return { name, program: null };

  if (value.startsWith("(") && value.endsWith(")")) {
    const arrayTokens = tokenizeShellCommand(value.slice(1, -1));
    value = arrayTokens?.[0] ?? "";
  } else if (/\s/u.test(value) && !/[\\/]/u.test(value)) {
    return { name, program: null };
  }

  return { name, program: staticProgramName(value) };
}

function referencedCommandAlias(token: string): string | null {
  const reference = token.match(
    /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?:\[@\])?\})$/u,
  );
  return reference?.[1] ?? reference?.[2] ?? null;
}

function programForSegment(
  program: CommandProgram,
  remainingCommand: string | null,
): CommandProgram {
  return program === "sleep" &&
    remainingCommand &&
    commandWithoutLeadingShellComments(remainingCommand)
    ? GENERIC_COMMAND
    : program;
}

function literalCommandAliasProgramName(command: string): CommandProgram {
  const aliases = new Map<string, string>();
  let remainingCommand: string | null = command;
  let controlFlowDepth = 0;

  for (let segmentCount = 0; remainingCommand && segmentCount < 64; segmentCount += 1) {
    const commandWithoutComments = commandWithoutLeadingShellComments(remainingCommand);
    if (commandWithoutComments === null) return null;
    const commandSplit = splitFirstShellCommand(commandWithoutComments);
    const redirections = new Map<number, boolean>();
    const firstCommand = withoutShellLineContinuations(commandSplit.firstCommand);
    const syntax = { redirections, hasCommandSubstitution: false };
    const tokens = tokenizeShellCommand(firstCommand, false, syntax);
    if (tokens === null) return null;

    let commandIndex = tokens[0] === "do" || tokens[0] === "then" ? 1 : 0;
    while (commandIndex < tokens.length) {
      const indexAfterRedirection = indexAfterShellRedirection(tokens, commandIndex, redirections);
      if (indexAfterRedirection !== null && indexAfterRedirection <= tokens.length) {
        commandIndex = indexAfterRedirection;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(tokens[commandIndex] ?? "")) {
        commandIndex += 1;
        continue;
      }
      break;
    }

    const aliasName = referencedCommandAlias(tokens[commandIndex] ?? "");
    const aliasedProgram = aliasName ? aliases.get(aliasName) : undefined;
    if (aliasedProgram) return programForSegment(aliasedProgram, commandSplit.remainingCommand);
    if (syntax.hasCommandSubstitution) return null;

    const leadingToken = tokens[0];
    if (leadingToken === "fi" || leadingToken === "done" || leadingToken === "esac") {
      controlFlowDepth = Math.max(0, controlFlowDepth - 1);
    }
    if (
      leadingToken === "if" ||
      leadingToken === "for" ||
      leadingToken === "while" ||
      leadingToken === "until" ||
      leadingToken === "select" ||
      leadingToken === "case"
    ) {
      controlFlowDepth += 1;
    }

    if (controlFlowDepth === 0 && leadingToken === "unset") {
      for (const name of tokens.slice(1)) aliases.delete(name);
    }

    const assignmentStart = tokens[0] === "export" ? 1 : 0;
    const assignments = tokens.slice(assignmentStart).map(literalAssignmentProgram);
    if (
      controlFlowDepth === 0 &&
      assignments.length > 0 &&
      assignments.every((assignment) => assignment !== null)
    ) {
      for (const assignment of assignments) {
        if (assignment.program) aliases.set(assignment.name, assignment.program);
        else aliases.delete(assignment.name);
      }
    }

    remainingCommand = commandSplit.remainingCommand;
  }

  return null;
}

/**
 * The program that runs once a guard that always succeeds (`true ||`) or fails (`false &&`) has
 * skipped `command`: everything up to a separator other than a pipe or the guard's own operator.
 */
function programAfterSkippedCommand(
  command: string | null,
  guard: "||" | "&&",
  depth: number,
  segmentsRemaining: number,
): CommandProgram {
  let rest = command;
  for (let segments = segmentsRemaining - 1; rest && segments > 0; segments -= 1) {
    const { firstCommand, remainingCommand, separator } = splitFirstShellCommand(rest);
    // A compound command's own separators do not end it, so what follows it is unknown.
    if (/^(?:\{|(?:if|while|until|for|case|select)(?:\s|$))/u.test(firstCommand)) return null;
    if (separator !== guard && separator !== "|" && separator !== "|&" && remainingCommand) {
      return commandProgramNameInternal(remainingCommand, depth, "shell", segments - 1);
    }
    rest = remainingCommand;
  }
  return null;
}

function isOrGuardExit(program: string, separator: string | null, afterOrGuard: boolean) {
  return (
    afterOrGuard && (program === "exit" || program === "return") && !separator?.startsWith("|")
  );
}

function wrappedShellCommandProgramName(
  wrapper: string,
  tokens: ReadonlyArray<string>,
  redirections: ReadonlyMap<number, boolean>,
  start: number,
  depth: number,
  remainingCommand: string | null,
  separator: string | null,
  segmentsRemaining: number,
  afterOrGuard: boolean,
): CommandProgram {
  let index = start;
  const skipRedirections = (from: number) => skipShellRedirections(tokens, from, redirections);

  if (wrapper === "command") {
    let isLookup = false;
    while (index < tokens.length) {
      const afterRedirections = skipRedirections(index);
      if (afterRedirections === null) return null;
      index = afterRedirections;
      const option = tokens[index];
      if (option === undefined) break;
      if (option === "--") {
        index += 1;
        break;
      }
      if (!option.startsWith("-") || option === "-") break;
      if (!/^-[pvV]+$/u.test(option)) return null;
      if (/[vV]/u.test(option)) isLookup = true;
      index += 1;
    }
    if (isLookup) {
      if (skipRedirections(index) === null) return null;
      return remainingCommand
        ? commandProgramNameInternal(
            remainingCommand,
            depth,
            "shell",
            segmentsRemaining - 1,
            separator === "||",
          )
        : null;
    }
  } else if (wrapper === "builtin") {
    const afterRedirections = skipRedirections(index);
    if (afterRedirections === null) return null;
    index = afterRedirections;
    if (tokens[index] === "--") index += 1;
    else if (tokens[index]?.startsWith("-")) return null;
  } else if (wrapper === "exec") {
    let needsName = false;
    while (index < tokens.length) {
      const indexAfterRedirection = indexAfterShellRedirection(tokens, index, redirections);
      if (indexAfterRedirection !== null) {
        if (indexAfterRedirection > tokens.length) return null;
        index = indexAfterRedirection;
        continue;
      }
      if (needsName) {
        needsName = false;
        index += 1;
        continue;
      }
      const option = tokens[index]!;
      if (option === "--") {
        index += 1;
        break;
      }
      if (/^-[cl]*a$/u.test(option)) {
        needsName = true;
        index += 1;
        continue;
      }
      if (/^-[cl]*a.+/u.test(option) || /^-[cl]+$/u.test(option)) {
        index += 1;
        continue;
      }
      if (option.startsWith("-") && option !== "-") return null;
      break;
    }
  }

  const targetIndex = skipRedirections(index);
  if (targetIndex === null) return null;
  const target = tokens[targetIndex];
  if (target === undefined) return null;
  if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(target)) return null;

  const wrappedProgram = commandProgramNameInternal(
    serializeShellTokens(tokens, targetIndex, redirections),
    depth + 1,
    wrapper === "exec" ? "exec" : "shell",
    segmentsRemaining,
  );
  if (wrappedProgram !== null) return programForSegment(wrappedProgram, remainingCommand);

  if (
    wrapper !== "exec" &&
    target &&
    target === target.toLowerCase() &&
    NON_DESCRIPTIVE_SHELL_PROGRAMS.has(target) &&
    (!TERMINAL_SHELL_PROGRAMS.has(target) || isOrGuardExit(target, separator, afterOrGuard)) &&
    remainingCommand
  ) {
    return (target === "true" || target === ":") && separator === "||"
      ? programAfterSkippedCommand(remainingCommand, "||", depth, segmentsRemaining)
      : commandProgramNameInternal(
          remainingCommand,
          depth,
          "shell",
          segmentsRemaining - 1,
          separator === "||",
        );
  }
  return null;
}

// Windows shells and Start-Process read their own arguments, so backslashes stay literal.
function windowsArgumentTokens(
  command: string,
  tokens: ReadonlyArray<string>,
  redirections: ReadonlyMap<number, boolean>,
  tokenEnds: ReadonlyArray<number>,
  index: number,
  program: string,
): {
  readonly tokens: ReadonlyArray<string>;
  readonly redirections: ReadonlyMap<number, boolean>;
  readonly tokenEnds: ReadonlyArray<number>;
} {
  const windowsRedirections = new Map<number, boolean>();
  const windowsTokenEnds: number[] = [];
  const windowsTokens = tokenizeShellCommand(command, true, {
    redirections: windowsRedirections,
    tokenEnds: windowsTokenEnds,
    hasCommandSubstitution: false,
  });
  const sameProgram = windowsTokens?.[index]?.split(/[\\/]/u).at(-1)?.toLowerCase() === program;
  return windowsTokens && sameProgram
    ? { tokens: windowsTokens, redirections: windowsRedirections, tokenEnds: windowsTokenEnds }
    : { tokens, redirections, tokenEnds };
}

function parseCommandProgramName(
  command: string,
  depth: number,
  context: CommandProgramContext,
  segmentsRemaining: number,
  afterOrGuard = false,
): CommandProgram {
  if (depth >= 8 || segmentsRemaining <= 0) return null;
  const commandWithoutComments = commandWithoutLeadingShellComments(command);
  if (commandWithoutComments === null) return null;
  if (
    /^(?:catch|finally|for|foreach|function|if|param|switch|try|while)\s*[{(]/iu.test(
      commandWithoutComments,
    )
  ) {
    return null;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/u.test(commandWithoutComments)) return null;
  // `&&` and `||` inside a `[[ ... ]]` expression are not top-level command
  // separators. Keep the label conservative instead of scanning the test body.
  if (commandWithoutComments.startsWith("[[")) return null;
  const commandSplit = splitFirstShellCommand(commandWithoutComments);
  // An unquoted leading `!` negates the pipeline, flipping which `&&`/`||` branch runs next,
  // so label only the negated command and never a later one.
  const negatedCommand = /^\s*!\s+(\S[\s\S]*)$/u.exec(commandSplit.firstCommand)?.[1];
  if (context === "shell" && negatedCommand) {
    return commandProgramNameInternal(negatedCommand, depth + 1, "shell", 1);
  }
  if (/^@["'](?:\r?\n)/u.test(commandSplit.firstCommand.trimStart())) {
    return commandSplit.remainingCommand
      ? commandProgramNameInternal(
          commandSplit.remainingCommand,
          depth,
          "shell",
          segmentsRemaining - 1,
        )
      : null;
  }
  const powerShellAssignment = powerShellAssignmentProgramName(
    commandSplit.firstCommand,
    depth,
    commandSplit.remainingCommand,
    segmentsRemaining,
  );
  if (powerShellAssignment.matched) return powerShellAssignment.program;
  const windowsPath =
    commandSplit.firstCommand.match(
      /^\s*((?:\.{1,2}|%[A-Za-z_][A-Za-z0-9_]*%|\$env:[A-Za-z_][A-Za-z0-9_]*)\\[^\s<>&|;]+)/iu,
    )?.[1] ??
    (payloadShell === "windows"
      ? commandSplit.firstCommand.match(/^\s*([\w.-]+(?:\\[\w.-]+)+)(?![^\s;|&<>])/u)?.[1]
      : undefined);
  if (windowsPath) return staticProgramName(windowsPath);
  const redirections = new Map<number, boolean>();
  const commandText = withoutShellLineContinuations(commandSplit.firstCommand).trim();
  const tokenEnds: number[] = [];
  const syntax = { redirections, tokenEnds, hasCommandSubstitution: false };
  const tokens = tokenizeShellCommand(commandText, false, syntax);
  if (tokens === null) return null;
  if (
    tokens.length === 1 &&
    /^\$?["']/u.test(commandSplit.firstCommand.trimStart()) &&
    (/[()=]/u.test(tokens[0] ?? "") || hasWordSeparator(tokens[0] ?? "")) &&
    !/[\\/]/u.test(tokens[0] ?? "")
  ) {
    return commandSplit.remainingCommand
      ? commandProgramNameInternal(
          commandSplit.remainingCommand,
          depth,
          context,
          segmentsRemaining - 1,
        )
      : null;
  }
  let index = 0;
  let wrapper: CommandWrapper | null = null;
  // After `--` the wrapper reads no more options, but it still runs what follows.
  let wrapperOptionsEnded = false;
  let executionContext = context;
  let sawAssignment = false;
  let sawRedirection = false;

  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) return null;
    const indexAfterRedirection = indexAfterShellRedirection(tokens, index, redirections);
    if (indexAfterRedirection !== null) {
      if (indexAfterRedirection > tokens.length) return null;
      sawRedirection = true;
      index = indexAfterRedirection;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(token)) {
      sawAssignment = true;
      index += 1;
      continue;
    }
    if (executionContext === "shell" && token === ":") {
      if (commandSplit.separator === "||") {
        return programAfterSkippedCommand(
          commandSplit.remainingCommand,
          "||",
          depth,
          segmentsRemaining,
        );
      }
      return commandSplit.remainingCommand
        ? commandProgramNameInternal(
            commandSplit.remainingCommand,
            depth,
            executionContext,
            segmentsRemaining - 1,
          )
        : null;
    }
    if (
      NON_PROGRAM_PREFIX_CHARACTERS.includes(token[0] ?? "") &&
      !(token.startsWith("$") && token.includes("/"))
    ) {
      const canSkipBracketProbe =
        (executionContext === "shell" && token.startsWith("[")) ||
        (wrapper === "sudo" &&
          SKIPPABLE_SUDO_PROBES.has(token) &&
          (token !== "[[" || tokens.slice(index + 1).includes("]]")));
      return canSkipBracketProbe && commandSplit.remainingCommand
        ? commandProgramNameInternal(
            commandSplit.remainingCommand,
            depth,
            "shell",
            segmentsRemaining - 1,
            commandSplit.separator === "||",
          )
        : null;
    }
    const tokenProgram = token.split(/[\\/]/).at(-1);
    const isUnqualifiedToken = token === tokenProgram;
    if (tokenProgram === "env" || tokenProgram === "sudo") {
      wrapper = tokenProgram;
      wrapperOptionsEnded = false;
      executionContext = "exec";
      index += 1;
      continue;
    }
    if (wrapper !== null && !wrapperOptionsEnded && token === "--") {
      wrapperOptionsEnded = true;
      index += 1;
      continue;
    }
    if (wrapper !== null && !wrapperOptionsEnded && token.startsWith("-")) {
      // env reads the -S payload as more env arguments, placed before the ones that follow it.
      const splitStringProgram = (payload: string | undefined, rest: number) => {
        const words = payload === undefined ? null : envSplitStringWords(payload);
        if (words === null) return null;
        const shiftedRedirections = new Map<number, boolean>();
        const offset = 1 + words.length - rest;
        for (const [redirectionIndex, hasQuotedOperand] of redirections) {
          if (redirectionIndex >= rest) {
            shiftedRedirections.set(redirectionIndex + offset, hasQuotedOperand);
          }
        }
        return commandProgramNameInternal(
          serializeShellTokens(["env", ...words, ...tokens.slice(rest)], 0, shiftedRedirections),
          depth + 1,
          executionContext,
          segmentsRemaining,
        );
      };
      if (wrapper === "env" && (token === "-S" || token === "--split-string")) {
        return splitStringProgram(tokens[index + 1], index + 2);
      }
      if (wrapper === "env" && token.startsWith("--split-string=")) {
        return splitStringProgram(token.slice("--split-string=".length), index + 1);
      }
      if (
        wrapper === "sudo" &&
        (token === "--preserve-env" || token.startsWith("--preserve-env="))
      ) {
        index += 1;
        continue;
      }
      if (COMMAND_WRAPPER_OPTIONS_WITH_VALUE[wrapper].has(token)) {
        if (tokens[index + 1] === undefined) return null;
        index += 2;
        continue;
      }
      if (COMMAND_WRAPPER_FLAGS[wrapper].has(token)) {
        index += 1;
        continue;
      }
      const equalsIndex = token.indexOf("=");
      if (token.startsWith("--") && equalsIndex > 2) {
        if (!COMMAND_WRAPPER_OPTIONS_WITH_VALUE[wrapper].has(token.slice(0, equalsIndex))) {
          return null;
        }
        index += 1;
        continue;
      }
      if (/^-[A-Za-z].+/.test(token) && !token.startsWith("--")) {
        let consumesNextToken = false;
        for (const [optionIndex, option] of token.slice(1).split("").entries()) {
          const shortOption = `-${option}`;
          if (wrapper === "env" && shortOption === "-S") {
            return optionIndex === token.length - 2
              ? splitStringProgram(tokens[index + 1], index + 2)
              : splitStringProgram(token.slice(optionIndex + 2), index + 1);
          }
          if (COMMAND_WRAPPER_OPTIONS_WITH_VALUE[wrapper].has(shortOption)) {
            consumesNextToken = optionIndex === token.length - 2;
            break;
          }
          if (!COMMAND_WRAPPER_FLAGS[wrapper].has(shortOption)) return null;
        }
        if (consumesNextToken && tokens[index + 1] === undefined) return null;
        index += consumesNextToken ? 2 : 1;
        continue;
      }
      return null;
    }
    const shellProgram = tokenProgram?.replace(/\.exe$/i, "").toLowerCase();
    if (shellProgram && SHELL_PROGRAMS.has(shellProgram)) {
      const argument = shellCommandArgument(shellProgram, tokens, index + 1);
      if (argument !== null) {
        const script = typeof argument === "number" ? tokens[argument] : argument[1];
        if (!script) return null;
        const program = shellPayloadProgram(
          shellProgram === "fish" ? "fish" : "posix",
          script,
          depth,
          segmentsRemaining,
        );
        return programForSegment(program, commandSplit.remainingCommand);
      }
    }
    const lowerTokenProgram = tokenProgram?.toLowerCase();
    if (lowerTokenProgram && WINDOWS_SHELL_PROGRAMS.has(lowerTokenProgram)) {
      const windowsArgs = windowsArgumentTokens(
        commandText,
        tokens,
        redirections,
        tokenEnds,
        index,
        lowerTokenProgram,
      );
      const payload = windowsShellPayloadProgramName(
        lowerTokenProgram,
        windowsArgs.tokens,
        windowsArgs.redirections,
        (tokenIndex) => commandText.slice(windowsArgs.tokenEnds[tokenIndex]).trim(),
        index + 1,
        depth,
        commandSplit.remainingCommand,
        commandSplit.separator,
        segmentsRemaining,
      );
      if (payload.matched) return payload.program;
    }
    if (lowerTokenProgram === "start-process") {
      const startedProgram = startProcessProgramName(
        windowsArgumentTokens(
          commandText,
          tokens,
          redirections,
          tokenEnds,
          index,
          lowerTokenProgram,
        ).tokens,
        index + 1,
      );
      if (startedProgram !== null) return startedProgram;
    }
    if (
      executionContext === "shell" &&
      isUnqualifiedToken &&
      tokenProgram &&
      SHELL_PRECOMMAND_MODIFIERS.has(tokenProgram)
    ) {
      index += 1;
      if (tokenProgram === "time" && tokens[index] === "-p") index += 1;
      if (tokenProgram === "time" && tokens[index] === "--") index += 1;
      if (tokens[index]?.startsWith("-")) return null;
      continue;
    }
    const scriptPayload =
      isUnqualifiedToken && tokenProgram === "script"
        ? scriptWrappedCommand(tokens, index, redirections)
        : null;
    if (typeof scriptPayload === "string") {
      const program = shellPayloadProgram("posix", scriptPayload, depth, segmentsRemaining);
      if (program !== null) return programForSegment(program, commandSplit.remainingCommand);
    }
    if (isUnqualifiedToken && tokenProgram) {
      const targetIndex = transparentWrapperCommandIndex(tokenProgram, tokens, index, redirections);
      if (targetIndex !== null) {
        const wrappedProgram = commandProgramNameInternal(
          serializeShellTokens(tokens, targetIndex, redirections),
          depth + 1,
          "exec",
          segmentsRemaining,
        );
        if (wrappedProgram !== null) {
          return programForSegment(wrappedProgram, commandSplit.remainingCommand);
        }
      }
    }
    if (isUnqualifiedToken && tokenProgram && SHELL_COMMAND_WRAPPERS.has(tokenProgram)) {
      return wrappedShellCommandProgramName(
        tokenProgram,
        tokens,
        redirections,
        index + 1,
        depth,
        commandSplit.remainingCommand,
        commandSplit.separator,
        segmentsRemaining,
        afterOrGuard,
      );
    }
    if (
      (executionContext === "shell" ||
        (wrapper === "sudo" && tokenProgram && SKIPPABLE_SUDO_PROBES.has(tokenProgram))) &&
      isUnqualifiedToken &&
      tokenProgram &&
      NON_DESCRIPTIVE_SHELL_PROGRAMS.has(tokenProgram) &&
      (!TERMINAL_SHELL_PROGRAMS.has(tokenProgram) ||
        tokenProgram === "false" ||
        isOrGuardExit(tokenProgram, commandSplit.separator, afterOrGuard)) &&
      commandSplit.remainingCommand
    ) {
      if (
        syntax.hasCommandSubstitution &&
        /^(?:declare|export|local|readonly|typeset)$/u.test(tokenProgram)
      ) {
        return GENERIC_COMMAND;
      }
      const guard =
        executionContext === "shell" && tokenProgram === "true"
          ? "||"
          : tokenProgram === "false"
            ? "&&"
            : null;
      return guard !== null && guard === commandSplit.separator
        ? programAfterSkippedCommand(commandSplit.remainingCommand, guard, depth, segmentsRemaining)
        : commandProgramNameInternal(
            commandSplit.remainingCommand,
            depth,
            "shell",
            segmentsRemaining - 1,
            tokenProgram !== "false" && commandSplit.separator === "||",
          );
    }
    if (
      executionContext === "shell" &&
      isUnqualifiedToken &&
      lowerTokenProgram &&
      POWERSHELL_SETUP_PROGRAMS.has(lowerTokenProgram) &&
      commandSplit.remainingCommand
    ) {
      return commandProgramNameInternal(
        commandSplit.remainingCommand,
        depth,
        "shell",
        segmentsRemaining - 1,
      );
    }
    if (
      !tokenProgram ||
      (isUnqualifiedToken && NON_DESCRIPTIVE_SHELL_PROGRAMS.has(tokenProgram)) ||
      NON_PROGRAM_PREFIX_CHARACTERS.includes(tokenProgram[0] ?? "") ||
      NON_PROGRAM_SUFFIX_CHARACTERS.includes(tokenProgram.at(-1) ?? "") ||
      tokenProgram.endsWith("()") ||
      /^[A-Za-z_][A-Za-z0-9_]*\(\)\{$/u.test(tokenProgram)
    ) {
      return null;
    }
    return programForSegment(tokenProgram, commandSplit.remainingCommand);
  }

  if ((sawAssignment || sawRedirection) && wrapper === null && commandSplit.remainingCommand) {
    if (sawAssignment && syntax.hasCommandSubstitution) return GENERIC_COMMAND;
    return commandProgramNameInternal(
      commandSplit.remainingCommand,
      depth,
      executionContext,
      segmentsRemaining - 1,
      executionContext === "shell" && commandSplit.separator === "||",
    );
  }
  return null;
}

function commandProgramNameInternal(
  command: string,
  depth: number,
  context: CommandProgramContext,
  segmentsRemaining = MAX_COMMAND_SEGMENTS,
  afterOrGuard = false,
): CommandProgram {
  if (segmentsRemaining <= 0) return null;
  const calledProgram = powerShellCallOperatorProgramName(command);
  if (calledProgram !== undefined) return calledProgram;
  return (
    parseCommandProgramName(command, depth, context, segmentsRemaining, afterOrGuard) ??
    (context === "shell" ? literalCommandAliasProgramName(command) : null)
  );
}

export function commandProgramName(command: string, windowsHost = false): string | null {
  const previous = payloadShell;
  payloadShell = windowsHost ? "windows" : null;
  try {
    const program = commandProgramNameInternal(command, 0, "shell", MAX_COMMAND_SEGMENTS);
    return program === GENERIC_COMMAND ? null : program;
  } finally {
    payloadShell = previous;
  }
}

// Escape bytes and other control characters render as invisible gaps; display
// shows them as Unicode control pictures (ESC becomes ␛) instead. Tab, newline
// and carriage return lay out as whitespace, so CRLF scripts stay unmarked.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

export function commandDisplayText(command: string): string {
  return withVisibleControlCharacters(withoutShellWrapper(command));
}

export function withVisibleControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, (character) =>
    character === "\u007f" ? "␡" : String.fromCharCode(0x2400 + character.charCodeAt(0)),
  );
}

// A wrapper whose quoting does not balance is kept: the script's end cannot be
// known, which happens when Codex's secret redaction removes the backslash of
// an escaped quote inside `-lc "…"`.
function withoutShellWrapper(command: string): string {
  const trimmed = command.trim();
  const split = splitFirstShellCommand(trimmed);
  if (split.remainingCommand !== null || split.separator !== null) return trimmed;
  const joined = trimmed.includes("\\\n") ? withoutShellLineContinuations(trimmed, false) : trimmed;
  let tokens = tokenizeShellCommand(joined);
  const executable = tokens?.[0]?.split(/[\\/]/u).at(-1)?.toLowerCase();
  const program = executable?.replace(/\.exe$/u, "");
  if (!tokens || !executable || !program) return trimmed;
  if (WINDOWS_SHELL_PROGRAMS.has(executable)) {
    tokens = tokenizeShellCommand(trimmed, true);
    if (!tokens || tokens[0]?.split(/[\\/]/u).at(-1)?.toLowerCase() !== executable) return trimmed;
  }
  if (program === "cmd") {
    const index = tokens.findIndex(
      (token, index) => index > 0 && (!token.startsWith("/") || /^\/c/iu.test(token)),
    );
    const option = tokens[index];
    if (option && /^\/c./iu.test(option)) {
      tokens = [...tokens.slice(0, index), "/c", option.slice(2), ...tokens.slice(index + 1)];
    }
  }
  const argument = SHELL_PROGRAMS.has(program)
    ? shellCommandArgument(program, tokens, 1)
    : WINDOWS_SHELL_PROGRAMS.has(executable)
      ? windowsShellScriptIndex(program, tokens)
      : null;
  const [index, script] =
    typeof argument === "number" ? ([argument, tokens[argument]] as const) : (argument ?? []);
  // Positional arguments can affect the script; keep those invocations intact.
  return index === tokens.length - 1 ? script?.trim() || trimmed : trimmed;
}

function windowsShellScriptIndex(shell: string, tokens: ReadonlyArray<string>): number | null {
  for (let index = 1; index < tokens.length; index += 1) {
    const option = tokens[index]!.toLowerCase();
    if (shell === "cmd") {
      if (option === "/c") return index + 1;
      if (!option.startsWith("/")) return null;
      continue;
    }
    const parameter = powerShellParameter(option);
    if (isPowerShellCommand(shell, parameter)) return tokens[index + 1] === "-" ? null : index + 1;
    if (isPwshVersion(shell, parameter)) return null;
    if (parameter && POWERSHELL_OPTIONS_WITH_VALUE.has(parameter)) {
      index += 1;
      continue;
    }
    if (!parameter || !POWERSHELL_FLAGS.has(parameter)) return null;
  }
  return null;
}

const POWERSHELL_PROGRAMS = new Set(["powershell", "pwsh"]);

const POWERSHELL_VERBS = new Set(
  `Add Approve Assert Backup Block Build Checkpoint Clear Close Compare Complete Compress Confirm Connect Convert ConvertFrom ConvertTo Copy Debug Deny Deploy Disable Disconnect Dismount Edit Enable Enter Exit Expand Export Find ForEach Format Get Grant Group Hide Import Initialize Install Invoke Join Limit Lock Measure Merge Mount Move New Open Optimize Out Ping Pop Protect Publish Push Read Receive Redo Register Remove Rename Repair Request Reset Resize Resolve Restart Restore Resume Revoke Save Search Select Send Set Show Skip Sort Split Start Step Stop Submit Suspend Switch Sync Tee Test Trace Unblock Undo Uninstall Unlock Unprotect Unpublish Unregister Update Use Wait Watch Where Write`.split(
    " ",
  ),
);

function isPowerShellCmdlet(word: string): boolean {
  const cmdlet = /^([A-Z][a-z]+(?:[A-Z][a-z]+)?)-[A-Z][A-Za-z]*$/u.exec(word);
  return cmdlet !== null && POWERSHELL_VERBS.has(cmdlet[1]!);
}

export function commandHighlightLanguage(command: string): "powershell" | "shellscript" {
  const program = /^(?:&\s*)?(?:"([^"]*)"|'([^']*)'|(\S+))/u.exec(command.trim());
  const name = (program?.[1] ?? program?.[2] ?? program?.[3] ?? "")
    .split(/[\\/]/u)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/u, "");
  if (name && POWERSHELL_PROGRAMS.has(name)) return "powershell";
  return isPowerShellScript(command) ? "powershell" : "shellscript";
}

function isPowerShellScript(command: string): boolean {
  const callOperator = /^&(?![>&])\s*\S/u;
  let rest: string | null = command.trim();
  if (callOperator.test(rest)) return true;
  for (let segment = 0; rest && segment < MAX_COMMAND_SEGMENTS; segment += 1) {
    const { firstCommand, remainingCommand, separator, adjacentToSeparator } =
      splitFirstShellCommand(rest);
    const statement = firstCommand.trim();
    if (
      /^\$(?:env|global|local|script):/iu.test(statement) ||
      /^\$[A-Za-z_]\w*\s+=/u.test(statement) ||
      isPowerShellCmdlet(statement.match(/^\S+/u)?.[0] ?? "")
    ) {
      return true;
    }
    if (
      remainingCommand &&
      callOperator.test(remainingCommand) &&
      // Bash case fallthrough `;&` / `;;&` leaves `&` directly after `;`.
      !(separator === ";" && adjacentToSeparator)
    ) {
      return true;
    }
    rest = remainingCommand;
  }
  return false;
}
