// oxlint-disable effecttsgo/node-builtin-import -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./onicode.ts";

const recording = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  {
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId: "<session-id>",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path, `<Button>`, `Promise<void>` and (a+b)**2 = 4.",
          },
        },
      },
    },
  },
  // An unanswered question keeps the turn, and so the live thought, on screen.
  {
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "demo-session",
        mode: "form",
        message: "Which glob should I use?",
        requestedSchema: {
          type: "object",
          properties: {
            glob: { type: "string", title: "Glob", enum: ["First", "Second"] },
          },
          required: ["glob"],
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "A live thought keeps the double asterisks of globs and exponents, and code in angle brackets",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const replayAgent = await NodeFSP.readFile(
      new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
      "utf8",
    );
    const project = await onicode.project("stars", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": recording,
    });
    const instanceId = ProviderInstanceId.make("scenario-stars-agent");
    const removeProvider = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "remove", instanceId },
          });
        }).pipe(Effect.scoped, Effect.ignore),
      );
    try {
      // Configure toolCallVisibility="zen" through Electron's desktop settings bridge before
      // opening the thread so the live thought preview renders without leaking an init script.
      await onicode.open("/");
      await browser.evaluate(async () => {
        const bridge = (
          window as unknown as {
            desktopBridge?: {
              readonly setClientSettings: (
                settings: Readonly<Record<string, unknown>>,
              ) => Promise<unknown>;
            };
          }
        ).desktopBridge;
        if (bridge) {
          await bridge.setClientSettings({ toolCallVisibility: "zen" });
        } else {
          localStorage.setItem(
            "onicode:client-settings:v1",
            JSON.stringify({ toolCallVisibility: "zen" }),
          );
        }
        return null;
      });
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "Stars fixture",
                enabled: true,
                config: {
                  source: "local",
                  commandPath: process.execPath,
                  commandArgs: [NodePath.join(project, "replay/dev-replay-agent.ts")],
                },
              },
            },
          });
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) => {
              const providers =
                event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses"
                    ? event.payload.providers
                    : [];
              return providers.some(
                (provider) =>
                  provider.instanceId === instanceId &&
                  provider.models.some((model) => model.slug === "showcase"),
              );
            }),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const { cli } = makeState(ONICODE_HOME);
      const started = await runPromise(
        cli(
          [
            "thread",
            "start",
            project,
            "Compare the globs.",
            "--title",
            "Compare globs",
            "--provider",
            instanceId,
            "--model",
            "showcase",
            "--wait",
            "--json",
          ],
          [2],
        ),
      );
      const { threadId } = JSON.parse(started.stdout) as { threadId: string };
      await onicode.open({ threadId });

      await screen.getByText("Which glob should I use?").waitFor();
      await app.screenshot("live-thought");
      // The working shimmer draws the line a second time over itself.
      await expect(
        screen
          .getByText(
            "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path, <Button>, Promise<void> and (a+b)**2 = 4.",
            { exact: true },
          )
          .first(),
      ).toBeVisible();
    } finally {
      await browser
        .evaluate(async () => {
          const bridge = (
            window as unknown as {
              desktopBridge?: {
                readonly setClientSettings: (
                  settings: Readonly<Record<string, unknown>>,
                ) => Promise<unknown>;
              };
            }
          ).desktopBridge;
          if (bridge) {
            await bridge.setClientSettings({});
          } else {
            localStorage.removeItem("onicode:client-settings:v1");
          }
          return null;
        })
        .catch(() => undefined);
      await removeProvider();
    }
  },
);
