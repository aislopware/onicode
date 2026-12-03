import { expect } from "e2e";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { ONICODE_HOME } from "../e2e.config.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./onicode.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

test(
  "Automatic routing keeps a base branch just created on the destination machine",
  WEB,
  async ({ onicode, app, screen, browser }) => {
    const repository = {
      ".git/config": '[remote "origin"]\n\turl = https://github.com/scenario/demo.git\n',
      "onicode.json": JSON.stringify({ defaultThreadEnvMode: "worktree" }),
    };
    await onicode.project("demo", repository);
    const primaryBaseUrl = app.baseUrl ?? "";
    const previousPrimarySettings = await runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, primaryBaseUrl);
          const { settings } = yield* client["server.getConfig"]({});
          yield* client["server.updateSettings"]({
            patch: {
              newWorktreesStartFromOrigin: false,
              automaticGitFetchInterval: Duration.zero,
            },
          });
          return {
            newWorktreesStartFromOrigin: settings.newWorktreesStartFromOrigin,
            automaticGitFetchInterval: settings.automaticGitFetchInterval,
          };
        }),
      ),
    );
    const secondHome = `${ONICODE_HOME}-second-environment`;
    const second = await startSecondEnvironment(secondHome);
    const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
    let paired = false;
    let autoBalanceToggled = false;
    try {
      const { host, token } = second;
      await runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(secondHome, host);
            yield* client["server.updateSettings"]({
              patch: {
                newWorktreesStartFromOrigin: false,
                automaticGitFetchInterval: Duration.zero,
              },
            });
          }),
        ),
      );
      const destination = await second.state.project("demo", repository);
      const git = (...args: string[]) => runPromise(run("git", args, { cwd: destination }));
      await git("branch", "-m", "destination-base");
      await git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Destination diverged",
      );
      await runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(secondHome, host);
            const refs = yield* client["vcs.listRefs"]({ cwd: destination });
            if (!refs.refs.some((ref) => ref.name === "destination-base")) {
              throw new Error("The destination checkout was missing from the initial snapshot.");
            }
          }),
        ),
      );

      await onicode.open();
      await screen
        .getByRole("combobox", /^Branch: (From )?main/)
        .first()
        .waitFor({ timeout: 60_000 });
      const draftPath = new URL(await browser.url()).hash.slice(1) || "/";
      await app.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      // The map is the default view; its rows carry no actions menu.
      await screen.getByRole("button", "List", { exact: true }).tap();
      await expect(moreActions).toBeVisible({ timeout: 60_000 });
      paired = true;

      await screen.getByRole("switch", "Automatically balance load").tap();
      autoBalanceToggled = true;
      await screen.getByRole("button", /^Load balancing/).tap();
      const preferences = screen.getByRole("combobox", `${ENVIRONMENT_LABEL} load preference`);
      const setPreference = async (side: "first" | "last", value: string) => {
        await preferences[side]().tap();
        await screen.getByRole("option", value, { exact: true }).tap();
      };
      await setPreference("last", "Manual only");

      await app.open(draftPath);
      // Onicode's compact composer toolbar collapses its context labels to zero width.
      await screen
        .getByText("Auto balance", { exact: true })
        .first()
        .waitFor({ state: "attached", timeout: 60_000 });
      await screen
        .getByRole("combobox", /^Branch: (From )?main/)
        .first()
        .waitFor({ timeout: 60_000 });

      await app.open("/settings/connections");
      await screen.getByRole("button", /^Load balancing/).tap();
      await setPreference("last", "Normal");
      await setPreference("first", "Manual only");
      await git("branch", "main", "HEAD^");

      await app.open(draftPath);
      await screen
        .getByRole("combobox", /^Branch: (From )?main/)
        .first()
        .waitFor({ timeout: 60_000 });
      await expect(screen.getByRole("combobox", "Workspace", { exact: true })).toHaveText(
        "New worktree",
      );
      await screen.getByRole("textbox").fill("Plan the next change");
      await screen.getByRole("button", "Submit message").tap();
      await browser.locator('[data-message-role="user"]').first().waitFor({ timeout: 60_000 });
      await screen.getByRole("button", /^Changes vs /).waitFor({ timeout: 60_000 });
      await app.screenshot("worktree-after-automatic-routing");
      const { stdout } = await git("worktree", "list", "--porcelain", "-z");
      const worktree = stdout
        .split("\0")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length))
        .find((path) => path !== destination);
      if (!worktree) throw new Error("The destination did not create a worktree.");
      const head = await git("-C", worktree, "log", "-1", "--format=%s");
      expect(head.stdout.trim()).toBe("Initial commit");
    } finally {
      // The desktop app keeps paired environments and server settings between chained scenarios.
      try {
        if (autoBalanceToggled || paired) {
          await app.open("/settings/connections");
          if (autoBalanceToggled) {
            await screen
              .getByRole("switch", "Automatically balance load")
              .tap()
              .catch(() => {});
          }
          if (paired) {
            await screen.getByRole("button", "List", { exact: true }).tap();
            await moreActions.tap();
            await screen.getByRole("menuitem", "Remove from this device…").tap();
            await screen.getByRole("button", "Confirm").tap();
            await expect(moreActions).toBeHidden({ timeout: 30_000 });
          }
        }
      } finally {
        await runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* rpcClient(ONICODE_HOME, primaryBaseUrl);
              yield* client["server.updateSettings"]({ patch: previousPrimarySettings });
            }),
          ),
        ).catch(() => {});
        await second.stop();
      }
    }
  },
);
