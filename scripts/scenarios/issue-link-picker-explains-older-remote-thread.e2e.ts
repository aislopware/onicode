import { CommandId, ThreadId } from "@onicode/contracts/baseSchemas";
import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { stubIssueDetail } from "./issue-link-picker-fixture.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { environmentId, rpcClient, runPromise, test, WEB } from "./onicode.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

const SECOND_HOME = `${ONICODE_HOME}-second-environment`;
const olderTitle = "Older deployment notes";

test(
  "The issue link picker explains why an older thread on another environment cannot be linked",
  WEB,
  async ({ onicode, app, screen, browser }) => {
    const primary = app.baseUrl ?? "";
    const localProject = await onicode.project("demo");
    const localProjectId = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(ONICODE_HOME, primary);
        const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
        const id = projects.find((project) => project.workspaceRoot === localProject)?.id;
        if (id === undefined) throw new Error("The issue project was not found.");
        return id;
      }).pipe(Effect.scoped),
    );
    const localEnvironmentId = await runPromise(environmentId(primary));
    const remote = await startSecondEnvironment(SECOND_HOME);
    const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
    let paired = false;
    let restoreIssueDetail: (() => Promise<void>) | undefined;
    try {
      const { host, token } = remote;
      const remoteProject = await remote.state.project("remote-demo");
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(SECOND_HOME, host);
          const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
          const projectId = projects.find((project) => project.workspaceRoot === remoteProject)?.id;
          if (projectId === undefined) throw new Error("The remote project was not found.");
          // Settle the target first so the 25 newer threads push it out of the shell.
          for (let index = 0; index <= 25; index++) {
            const threadId = ThreadId.make(`scenario:remote-thread:${index}`);
            yield* client["orchestration.dispatchCommand"]({
              type: "thread.create",
              commandId: CommandId.make(`scenario:create:${index}`),
              threadId,
              projectId,
              title: index === 0 ? olderTitle : `Recent work ${index}`,
              createdBy: "user",
              creationSource: "web",
              modelSelection: {
                instanceId: ProviderInstanceId.make("devReplay"),
                model: "showcase",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* client["orchestration.dispatchCommand"]({
              type: "thread.settle",
              commandId: CommandId.make(`scenario:settle:${index}`),
              threadId,
            });
          }
          const shell = yield* client["orchestration.subscribeShell"]({
            omitOlderSettled: true,
          }).pipe(
            Stream.filter((event) => event.kind === "snapshot"),
            Stream.runHead,
          );
          if (
            Option.isNone(shell) ||
            !shell.value.snapshot.olderSettled?.counts.some(
              (entry) => entry.projectId === projectId,
            ) ||
            shell.value.snapshot.threads.some((thread) => thread.title === olderTitle)
          ) {
            throw new Error("The remote shell must omit the older thread.");
          }
        }).pipe(Effect.scoped),
      );

      restoreIssueDetail = await stubIssueDetail(browser);
      await onicode.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const pairing = screen.getByRole("dialog");
      await pairing.getByPlaceholder("backend.example.com").fill(host);
      await pairing.getByPlaceholder("PAIRCODE").fill(token);
      await pairing.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await expect(moreActions).toBeVisible({ timeout: 60_000 });
      paired = true;

      await onicode.open(
        `/issues?selectedEnvironmentId=${localEnvironmentId}&selectedProjectId=${localProjectId}&tracker=github&scope=example/demo&key=42`,
      );
      await screen.getByText("Publish the release notes", { exact: true }).waitFor();
      await screen.getByRole("button", "Link to thread", { exact: true }).tap();
      const picker = screen.getByRole("dialog", "Link issue to a thread");
      await picker.getByPlaceholder("Search threads or projects…").fill(olderTitle);
      try {
        await expect(
          picker.getByText(/Threads on other environments can't be linked here/),
        ).toBeVisible();
        await expect(picker.getByRole("option", olderTitle)).toHaveCount(0);
      } finally {
        await app.screenshot("older-remote-thread-link-picker");
      }
    } finally {
      try {
        await restoreIssueDetail?.();
      } finally {
        try {
          if (paired) {
            await app.open("/settings/connections");
            await screen.getByRole("button", "List", { exact: true }).tap();
            await moreActions.tap();
            await screen.getByRole("menuitem", "Remove from this device…").tap();
            await screen.getByRole("button", "Confirm").tap();
            await expect(moreActions).toBeHidden({ timeout: 30_000 });
          }
        } finally {
          await remote.stop();
        }
      }
    }
  },
);
