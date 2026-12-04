import { writeFakeCli } from "@onicode/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { ONICODE_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./onicode.ts";

const HOST = "forgejo.scenario.invalid";
const REPOSITORY = "demo/release";
const forgejoCli = `
const args = process.argv.slice(2);
const host = "${HOST}";
const repository = "${REPOSITORY}";
const user = { login: "scenario-user" };
if (args[0] === "auth") {
  console.log(JSON.stringify([{ host: "https://" + host, user: user.login, active: true }]));
  process.exit(0);
}
if (args[0] !== "api") process.exit(0);
const url = new URL(args.at(-1));
const base = "/api/v1/repos/" + repository;
const repo = { full_name: repository, permissions: { push: true, admin: true } };
const branch = { ref: "main", sha: "a".repeat(40), repo };
const date = "2026-10-01T00:00:00Z";
const pull = {
  number: 1, title: "Document the release", body: "Release notes",
  html_url: "https://" + host + "/" + repository + "/pulls/1", user, state: "open", merged: false,
  head: { ...branch, ref: "release-notes" }, base: branch, created_at: date, updated_at: date,
  closed_at: null, merged_at: null, labels: [],
};
const other = { ...pull, number: 2, title: "Fix the parser", html_url: pull.html_url.replace(/1$/, "2") };
const reply = (value) => {
  console.error("HTTP/1.1 200");
  console.error("Link: <" + url.href + ">; rel=last");
  console.log(JSON.stringify(value));
};
switch (url.pathname) {
  case "/api/v1/user": reply(user); break;
  case base: reply(repo); break;
  case base + "/pulls": reply([pull, other]); break;
  default: reply([]);
}
`;

test(
  "Pasted -status:pending keeps matching pull requests on hosts with local search",
  WEB,
  async ({ onicode, app, screen }) => {
    const seed = await onicode.project("Search fixture");
    const repository = `${seed}/../release`;
    const fakeGt = writeFakeCli({
      directory: `${ONICODE_HOME}/bin`,
      name: "gt",
      source: forgejoCli,
    });
    try {
      await runPromise(run("git", ["clone", "--quiet", seed, repository]));
      await runPromise(
        run("git", ["remote", "set-url", "origin", `https://${HOST}/${REPOSITORY}.git`], {
          cwd: repository,
        }),
      );
      const added = await runPromise(makeState(ONICODE_HOME).cli(["project", "add", repository]));
      const id = /Added project (\S+) /.exec(added.stdout)?.[1];
      if (!id) throw new Error("The fixture project was not added.");
      onicode.trackProject(id);

      await onicode.open(`/pull-requests?host=${HOST}`);
      const pull = screen.getByText("Document the release", { exact: true });
      const other = screen.getByText("Fix the parser", { exact: true });
      await pull.waitFor();
      await other.waitFor();
      const search = screen.getByRole("searchbox", "Search pull requests");
      await search.fill("Document -status:pending");
      await search.press("Enter");
      await expect(other).toBeHidden();
      try {
        await expect(pull).toBeVisible();
      } finally {
        await app.screenshot("pull-requests-after-pasting-status");
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(fakeGt, { force: true });
          for (const file of ["gt-stub.mjs", "gt-env.json"]) {
            yield* fs.remove(`${ONICODE_HOME}/bin/${file}`, { force: true });
          }
          yield* fs.remove(repository, { force: true, recursive: true });
        }),
      );
    }
  },
);
