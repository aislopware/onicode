import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ONICODE_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./onicode.ts";

test(
  "Usage counts Pi history in a session directory ending in an escaped space",
  WEB,
  async ({ onicode, app, screen }) => {
    const project = await onicode.project("demo");
    const piInstanceId = ProviderInstanceId.make("pi");
    const originalPi = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
        const { settings } = yield* client["server.getConfig"]({});
        return settings.providerInstances[piInstanceId];
      }).pipe(Effect.scoped),
    );
    try {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sessionDir = path.join(ONICODE_HOME, "pi-history ");
          const controlDir = path.join(ONICODE_HOME, "pi-terminal-history");
          const timestamp = DateTime.formatIso(yield* DateTime.now);
          for (const [dir, model] of [
            [sessionDir, "claude-sonnet-4-5"],
            [controlDir, "claude-opus-4-5"],
          ] as const) {
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              path.join(dir, "session.jsonl"),
              [
                { type: "session", version: 3, id: model, timestamp, cwd: project },
                {
                  type: "message",
                  id: model,
                  parentId: null,
                  timestamp,
                  message: {
                    role: "assistant",
                    provider: "anthropic",
                    model,
                    usage: { input: 42, cost: { total: 0.01 } },
                  },
                },
              ]
                .map((entry) => JSON.stringify(entry))
                .join("\n") + "\n",
            );
          }
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: piInstanceId,
              instance: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
                usageAccess: "allowed",
                config: {
                  binaryPath: path.join(ONICODE_HOME, "bin", "no-model"),
                  launchArgs: "--session-dir " + sessionDir.replaceAll(" ", "\\ "),
                },
                environment: [
                  { name: "PI_CODING_AGENT_SESSION_DIR", value: controlDir, sensitive: false },
                ],
              },
            },
          });
        }).pipe(Effect.scoped),
      );

      await onicode.open("/");
      await screen.getByRole("button", "Usage", { exact: true }).tap();
      const usage = screen.getByRole("dialog", "Usage");
      await usage.getByRole("button", "Tokens", { exact: true }).tap();
      await usage.getByRole("button", "anthropic/claude-opus-4-5").waitFor();
      await app.screenshot("pi-usage");
      await expect(usage.getByRole("button", "anthropic/claude-sonnet-4-5")).toBeVisible();
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: originalPi
              ? { operation: "upsert", instanceId: piInstanceId, instance: originalPi }
              : { operation: "remove", instanceId: piInstanceId },
          }).pipe(Effect.ignore);
          for (const dir of [
            path.join(ONICODE_HOME, "pi-history "),
            path.join(ONICODE_HOME, "pi-terminal-history"),
          ]) {
            yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
          }
        }).pipe(Effect.scoped),
      );
    }
  },
);
