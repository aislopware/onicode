#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Standalone relay processes outside any Effect runtime.
/**
 * `mcp <url>`: agy's plugin MCP server, relaying stdio JSON-RPC to the runner's stub over HTTP.
 * `zsh <url> ...argv`: agy runs commands as `zsh -c`; the runner answers the agent's commands and
 * passes agy's own housekeeping to the real zsh.
 * `exec <url> <name> ...argv`: a run_code script's shim for a simulated command (`git`, `gh`, …);
 * the runner answers the command line from the simulated machine.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

const post = async (url: string, body: string) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body,
  });
  return response.text();
};

const relayMcp = (url: string) => {
  const lines = NodeReadline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    void post(url, line).then((text) => {
      if (text.trim() !== "") process.stdout.write(`${text.trim()}\n`);
    });
  });
};

const runShell = async (url: string, argv: ReadonlyArray<string>) => {
  const at = argv.indexOf("-c");
  const command = at === -1 ? undefined : argv[at + 1];
  const reply =
    command === undefined
      ? { passthrough: true }
      : (JSON.parse(await post(url, JSON.stringify({ command, cwd: process.cwd() }))) as {
          readonly passthrough?: boolean;
          readonly stdout?: string;
          readonly code?: number;
        });
  if (reply.passthrough === true) {
    const real = NodeChildProcess.spawnSync("/bin/zsh", argv, { stdio: "inherit" });
    process.exit(real.status ?? 1);
  }
  process.stdout.write(reply.stdout ?? "");
  process.exit(reply.code ?? 0);
};

const quote = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

const runExec = async (url: string, argv: ReadonlyArray<string>) => {
  const reply = JSON.parse(
    await post(url, JSON.stringify({ command: argv.map(quote).join(" "), cwd: process.cwd() })),
  ) as { readonly stdout?: string; readonly code?: number };
  process.stdout.write(reply.stdout ?? "");
  process.exit(reply.code ?? 0);
};

const [mode, url, ...rest] = process.argv.slice(2);
if (mode === "mcp" && url !== undefined) relayMcp(url);
else if (mode === "zsh" && url !== undefined) void runShell(url, rest);
else if (mode === "exec" && url !== undefined && rest.length > 0) void runExec(url, rest);
else {
  process.stderr.write("usage: cliBridges.ts mcp <url> | zsh <url> [argv...] | exec <url> <name> [argv...]\n");
  process.exit(2);
}
