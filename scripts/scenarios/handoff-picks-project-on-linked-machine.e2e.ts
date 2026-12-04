import type { EnvironmentId } from "@onicode/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { run } from "./shell.ts";
import { test, WEB } from "./desktop.ts";
import { rpcClient, runPromise } from "./onicode.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

const SECOND_HOME = `${ONICODE_HOME}-second-environment`;

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

/** The primary server outlives the test, so the link and the beta go back to how they were. */
const unlinkEnvironment = Effect.fn("scenario.unlinkEnvironment")(function* (
  primaryOrigin: string,
  environmentId: EnvironmentId | undefined,
) {
  const primary = yield* rpcClient(ONICODE_HOME, primaryOrigin);
  yield* (
    environmentId === undefined ? Effect.void : primary["peerLinks.unlink"]({ environmentId })
  ).pipe(
    Effect.ensuring(
      primary["server.updateSettings"]({ patch: { linkedEnvironmentsEnabled: false } }).pipe(
        Effect.ignore,
      ),
    ),
  );
}, Effect.scoped);

const repository = {
  ".git/config": '[remote "origin"]\nurl = https://example.com/team/repo.git\n',
};

test(
  "A move can choose between projects on a linked machine",
  WEB,
  async ({ onicode, desktop, app, browser, screen }) => {
    const source = await onicode.project("Source checkout", repository);
    const origin = app.baseUrl ?? "";
    const remote = await startSecondEnvironment(SECOND_HOME);
    let linkedId: EnvironmentId | undefined;
    try {
      const { host } = remote;
      await remote.state.project("First checkout", repository);
      const second = await remote.state.project("Second checkout", repository);
      linkedId = await runPromise(
        Effect.gen(function* () {
          yield* run("git", ["fetch", "-u", source, "+main:main"], { cwd: second });
          const primary = yield* rpcClient(ONICODE_HOME, origin);
          const destination = yield* rpcClient(SECOND_HOME, host);
          for (const client of [primary, destination]) {
            yield* client["server.updateSettings"]({ patch: { linkedEnvironmentsEnabled: true } });
          }
          const pairing = yield* remote.cli(["auth", "pairing", "create", "--json"]);
          const { credential } = yield* decodePairing(pairing.stdout);
          const link = yield* primary["peerLinks.link"]({
            url: host,
            pairingCode: credential,
            access: "full-access",
          });
          return link.environmentId;
        }).pipe(Effect.scoped),
      );

      const thread = await onicode.thread({
        project: source,
        title: "Ready to move",
        messages: ["Start"],
      });
      await onicode.open(thread);
      // Thread actions is a native menu in the desktop app.
      await screen.getByRole("button", "Thread actions for Ready to move").tap();
      await expect.poll(() => desktop.contextMenu()).not.toBeNull();
      await desktop.chooseContextMenuItem("Continue on another machine…");
      await screen.getByText(/Several projects there have this repository/).waitFor();
      await app.screenshot("move-destination-project");
      await expect(screen.getByRole("combobox", "Choose a project")).toBeVisible();
      await screen.getByRole("combobox", "Choose a project").tap();
      await expect(screen.getByRole("option", /^First checkout/)).toBeVisible();
      await screen.getByRole("option", /^Second checkout/).tap();
      await screen.getByRole("button", /^Move to /).tap();
      // ThreadHandoffFollower replaces the route immediately once departed, so wait on the
      // destination shell stream and verify the UI follows to the moved thread.
      const movedThreadId = await runPromise(
        Effect.gen(function* () {
          const destination = yield* rpcClient(SECOND_HOME, host);
          const projects = new Map<string, string>();
          const found = yield* destination["orchestration.subscribeShell"]({}).pipe(
            Stream.map((item) => {
              if (item.kind === "snapshot") {
                for (const project of item.snapshot.projects) {
                  projects.set(project.id, project.workspaceRoot);
                }
                const moved = item.snapshot.threads.find(({ title }) => title === "Ready to move");
                return moved === undefined
                  ? undefined
                  : { threadId: moved.id, workspaceRoot: projects.get(moved.projectId) };
              }
              if (item.kind === "project.updated") {
                projects.set(item.project.id, item.project.workspaceRoot);
              }
              if (item.kind === "thread.updated" && item.thread.title === "Ready to move") {
                return {
                  threadId: item.thread.id,
                  workspaceRoot: projects.get(item.thread.projectId),
                };
              }
              return undefined;
            }),
            Stream.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined),
            Stream.runHead,
          );
          if (found._tag !== "Some") throw Error("Moved thread never arrived on destination");
          expect(found.value.workspaceRoot).toBe(second);
          return found.value.threadId;
        }).pipe(Effect.scoped, Effect.timeout("60 seconds")),
      );
      await expect
        .poll(async () => decodeURIComponent(new URL(await browser.url()).hash))
        .toContain(movedThreadId);
      await expect(screen.getByRole("button", /^Move to /)).toBeHidden();
    } finally {
      // Opening the moved thread pairs this app with the destination, and the desktop app keeps
      // paired environments between scenarios, so a later one pairing the same label would find two.
      try {
        await onicode.open("/settings/connections");
        // The map is the default view; its rows carry no actions menu.
        const list = screen.getByRole("button", "List", { exact: true });
        const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
        const appears = (locator: typeof list) =>
          locator.waitFor({ timeout: 15_000 }).then(
            () => true,
            () => false,
          );
        if (await appears(list)) await list.tap();
        if (await appears(moreActions)) {
          await moreActions.tap();
          await screen.getByRole("menuitem", "Remove from this device…").tap();
          await screen.getByRole("button", "Confirm").tap();
          await expect(moreActions).toBeHidden({ timeout: 30_000 });
        }
      } finally {
        try {
          await runPromise(unlinkEnvironment(origin, linkedId));
        } finally {
          await remote.stop();
        }
      }
    }
  },
);
