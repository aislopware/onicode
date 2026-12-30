import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MOBILE, MOBILE_ONI_HOME } from "../e2e.config.ts";
import { APP_ID, IOS, SCHEME, test } from "./oni-mobile.ts";
import { rpcClient, runPromise } from "./onicode.ts";

test("Mobile Usage formats costs in German", IOS, async ({ onicode, app, screen, device }) => {
  const project = await onicode.project("demo");
  // The Chats list shows threads, not projects, so a seeded thread marks the environment as synced.
  await onicode.thread({ project, title: "Usage work", messages: ["hello"] });
  const piInstanceId = ProviderInstanceId.make("pi");
  const serverOrigin = `http://127.0.0.1:${MOBILE.serverPort}`;
  let switchedLanguage = false;

  try {
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sessionDir = path.join(MOBILE_ONI_HOME, "pi-history");
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        yield* fs.makeDirectory(sessionDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(sessionDir, "session.jsonl"),
          [
            { type: "session", version: 3, id: "demo", timestamp, cwd: project },
            {
              type: "message",
              id: "reply",
              parentId: null,
              timestamp,
              message: {
                role: "assistant",
                provider: "anthropic",
                model: "claude-sonnet-4-5",
                usage: { input: 42, cost: { total: 0.02 } },
              },
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n",
        );
        const client = yield* rpcClient(MOBILE_ONI_HOME, serverOrigin);
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: piInstanceId,
            instance: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              usageAccess: "allowed",
              config: { binaryPath: path.join(MOBILE_ONI_HOME, "bin", "no-model") },
              environment: [
                { name: "PI_CODING_AGENT_SESSION_DIR", value: sessionDir, sensitive: false },
              ],
            },
          },
        });
      }).pipe(Effect.scoped),
    );

    await app.clearState().catch(() => {});
    await onicode.open();
    await screen.getByText("Usage work", { exact: false }).first().waitFor({ timeout: 120_000 });
    await device.openLink(`${SCHEME}://settings/language`, { app: APP_ID });
    await device.alert("accept").catch(() => {});
    switchedLanguage = true;
    await screen.getByLabel("Deutsch", { exact: true }).tap();
    await screen.getByText("Sprache", { exact: true }).first().waitFor();
    await device.openLink(`${SCHEME}://settings/usage?tab=usage`, { app: APP_ID });
    await device.alert("accept").catch(() => {});
    const cost = screen.getByText(/^(?:\$0\.02|0,02\s?\$)\*$/);
    await cost.waitFor();
    await app.screenshot("german-usage-cost");
    await expect(cost).toHaveText(/^0,02\s?\$\*$/);
  } finally {
    try {
      if (switchedLanguage) {
        await device.openLink(`${SCHEME}://settings/language`, { app: APP_ID });
        await device.alert("accept").catch(() => {});
        await screen.getByLabel("English", { exact: true }).tap();
        await screen.getByText("Language", { exact: true }).first().waitFor();
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const client = yield* rpcClient(MOBILE_ONI_HOME, serverOrigin);
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "remove", instanceId: piInstanceId },
          }).pipe(Effect.ignore);
          yield* fs
            .remove(path.join(MOBILE_ONI_HOME, "pi-history"), { recursive: true, force: true })
            .pipe(Effect.ignore);
        }).pipe(Effect.scoped, Effect.ignore),
      );
    }
  }
});
