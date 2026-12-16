import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { writeTerminalBrowserCommand } from "./browserCommand.ts";

it.effect("writes a BROWSER script that reaches this server's own state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-browser-command-" });
    const write = (input: {
      readonly stateDir: string;
      readonly dev?: boolean;
      readonly platform?: NodeJS.Platform;
    }) =>
      writeTerminalBrowserCommand({
        baseDir: root,
        stateDir: path.join(root, input.stateDir),
        dev: input.dev ?? false,
      }).pipe(
        Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/Onicode/node"),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Arguments, ["/opt/Onicode/node", "/opt/onicode/bin.mjs"]),
      );
    const script = (scriptPath: string | undefined) =>
      scriptPath === undefined ? Effect.undefined : fs.readFileString(scriptPath);

    const userdata = yield* write({ stateDir: "userdata", dev: true });
    expect(userdata).toBe(path.join(root, "userdata", "bin", "oni-browser"));
    expect(yield* script(userdata)).toBe(
      `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/opt/Onicode/node' '/opt/onicode/bin.mjs' 'browser' 'open' '--base-dir' '${root}' "$@"\n`,
    );
    expect((yield* fs.stat(userdata!)).mode & 0o111).not.toBe(0);

    const dev = yield* write({ stateDir: "dev", dev: true });
    expect(yield* script(dev)).toBe(
      `#!/bin/sh\nunset ONICODE_HOME; ELECTRON_RUN_AS_NODE=1 exec '/opt/Onicode/node' '/opt/onicode/bin.mjs' 'browser' 'open' '--dev' "$@"\n`,
    );

    for (const platform of ["win32", "darwin"] as const) {
      expect(yield* write({ stateDir: "userdata", platform }), platform).toBeUndefined();
    }
    expect(yield* write({ stateDir: "user data" })).toBeUndefined();
    expect(yield* write({ stateDir: "o'connor" })).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
