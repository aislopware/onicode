#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");

const checkApp = (app: string) =>
  new Promise<{ app: string; status: number; output: string }>((resolve) => {
    // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["node_modules/gt/bin/main.js", "generate", "--check"],
      { cwd: NodePath.join(root, app), stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", (err) => {
      resolve({ app, status: 1, output: `${output}${err.message}\n` });
    });
    child.on("close", (code) => {
      resolve({ app, status: code ?? 1, output });
    });
  });

const results = await Promise.all(APPS.map(checkApp));
let failed = false;
for (const { app, status, output } of results) {
  if (status !== 0) {
    failed = true;
    console.error(`${app}: catalogs are out of date\n${output}`);
  }
}

if (failed) {
  console.error(
    "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
