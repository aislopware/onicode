import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@onicode/shared/Net";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { descriptorOf, servePeer } from "../peer/PeerLinks.testkit.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { mcpCommand } from "./mcp.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const runMcpCli = (args: ReadonlyArray<string>) =>
  Command.runWith(mcpCommand, { version: "0.0.0" })(args);

it.effect("prints local and public MCP URLs with and without --json", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-mcp-cli-" });
      const runtimeStatePath = path.join(baseDir, "userdata", "server-runtime.json");

      const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
        Effect.flatMap((ctx) =>
          servePeer(descriptorOf("environment-local", "Local"), Layer.empty).pipe(
            Effect.provideContext(ctx),
          ),
        ),
      );
      const port = Number(new URL(server.url).port);
      const baseState = yield* makePersistedServerRuntimeState({
        config: {
          host: "127.0.0.1",
          privateNetworkOnly: false,
          tailnetOnly: false,
          dev: false,
        },
        port,
      });
      yield* persistServerRuntimeState({ path: runtimeStatePath, state: baseState });

      // Without --json (must default to false, not fail with Missing required flag).
      yield* runMcpCli(["url", "--base-dir", baseDir]);
      const localStdout = yield* TestConsole.logLines;
      const localStderr = yield* TestConsole.errorLines;
      expect(localStdout).toContain(`${server.url}/mcp`);
      expect(
        localStderr.some(
          (line) =>
            typeof line === "string" &&
            line.includes("Only agents on this machine can reach this URL."),
        ),
      ).toBe(true);

      // With publicOrigin and --json.
      yield* persistServerRuntimeState({
        path: runtimeStatePath,
        state: { ...baseState, publicOrigin: "https://public.example.test" },
      });
      yield* runMcpCli(["url", "--base-dir", baseDir, "--json"]);
      const afterJson = yield* TestConsole.logLines;
      expect(JSON.parse(String(afterJson.at(-1)))).toEqual({
        url: "https://public.example.test/mcp",
        public: true,
      });
    }),
  ).pipe(Effect.provide(layerCliRuntime)),
);
