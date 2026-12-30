import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { writeFakeCli } from "@onicode/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ONICODE_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./onicode.ts";

const peer = `
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.CODEX_HOME;
const auth = join(home, "auth.json");
if (process.argv[2] === "login") {
  mkdirSync(home, { recursive: true });
  writeFileSync(auth, "{}");
  process.exit(0);
}
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.156.1");
  process.exit(0);
}
if (!existsSync(home)) {
  process.stderr.write("CODEX_HOME does not exist");
  process.exit(1);
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const signedIn = existsSync(auth);
  const result = method === "initialize" ? {
    userAgent: "codex/0.156.1", codexHome: home, platformFamily: "unix", platformOs: "linux",
  } : method === "account/read" ? {
    account: signedIn ? { type: "apiKey" } : null,
    requiresOpenaiAuth: true,
  } : method === "model/list" || method === "skills/list" ? { data: [] } : undefined;
  console.log(JSON.stringify(result === undefined
    ? { id, error: { code: -32601, message: "Method not found" } }
    : { id, result }));
}
`;

test(
  "Provider settings show a Codex CLI login after its home is created",
  WEB,
  async ({ onicode, app, screen }) => {
    await onicode.project("demo");
    const instanceId = ProviderInstanceId.make("codex-login-demo");
    const { binaryPath, binDir, homePath } = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = path.join(ONICODE_HOME, "fresh-codex-home");
        const previousHomePath = path.join(ONICODE_HOME, "previous-codex-home");
        const binDir = path.join(ONICODE_HOME, "bin");
        yield* fs.remove(homePath, { recursive: true, force: true });
        yield* fs.remove(previousHomePath, { recursive: true, force: true });
        const binaryPath = writeFakeCli({
          directory: binDir,
          name: "codex-login-demo",
          source: peer,
          env: { CODEX_HOME: homePath },
        });
        const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {
            backgroundActivity: {
              profile: "custom",
              baseProfile: "balanced",
              overrides: { providerHealthRefreshInterval: Duration.zero },
            },
          },
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              displayName: "Demo Codex",
              enabled: true,
              config: { setupMode: "existing", binaryPath, homePath },
            },
          },
        });
        return { binaryPath, binDir, homePath };
      }).pipe(Effect.scoped),
    );

    try {
      await onicode.open(`/settings/providers?instanceId=${instanceId}`);
      await screen.getByText("Unavailable", { exact: true }).first().waitFor();
      await runPromise(run(binaryPath, ["login"]));
      try {
        await expect(
          screen.getByText("Authenticated · OpenAI API Key", { exact: true }).first(),
        ).toBeVisible();
      } finally {
        await app.screenshot("codex-provider-status-after-terminal-login");
      }

      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = path.join(ONICODE_HOME, "fresh-codex-home");
          yield* fs.rename(home, path.join(ONICODE_HOME, "previous-codex-home"));
          yield* fs.makeDirectory(home);
        }),
      );
      const status = screen
        .getByText(/^(?:Authenticated · OpenAI API Key|Not authenticated)$/)
        .first();
      try {
        await expect.soft(status).toHaveText("Not authenticated");
      } finally {
        await app.screenshot("codex-provider-status-after-home-replacement");
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: { backgroundActivity: { profile: "balanced", overrides: {} } },
            providerInstanceMutation: { operation: "remove", instanceId },
          });
          yield* fs.remove(homePath, { recursive: true, force: true });
          yield* fs.remove(path.join(ONICODE_HOME, "previous-codex-home"), {
            recursive: true,
            force: true,
          });
          yield* fs.remove(binaryPath, { force: true });
          yield* fs.remove(path.join(binDir, "codex-login-demo-stub.mjs"), { force: true });
          yield* fs.remove(path.join(binDir, "codex-login-demo-env.json"), { force: true });
        }).pipe(Effect.scoped),
      );
    }
  },
);
