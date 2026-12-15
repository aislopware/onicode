import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import { SpawnExecutableResolution } from "@onicode/shared/shell";

import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const USER_HOME = "/oni-test-user-home";
const writeLoginLog = `echo 'I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=person@x.com, authMethod=consumer, quotaProject=' > "$2"`;

const makeProbeWith = Effect.fn("makeProbeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly unified?: boolean;
  readonly authMethod?: Parameters<typeof makeAntigravityUsageProbe>[0]["authMethod"];
  readonly environment?: NodeJS.ProcessEnv;
  readonly authStatus?: "authenticated" | "unauthenticated" | "unknown";
  readonly allowKeyringFallback?: boolean;
  readonly platform?: NodeJS.Platform;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      "instance-token",
    );
  }
  if (input.unified) {
    const token = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token-unified");
    yield* fs.writeFileString(token, JSON.stringify({ id_token_email: "active@example.com" }));
    yield* fs.writeFileString(`${token}-session`, "");
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const makeProbe = makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: input.authMethod ?? "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", ...input.environment },
    ...(input.authStatus ? { authStatus: Effect.succeed(input.authStatus) } : {}),
    ...(input.allowKeyringFallback === undefined
      ? {}
      : { allowKeyringFallback: input.allowKeyringFallback }),
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  const usage =
    input.platform === undefined
      ? yield* makeProbe
      : yield* makeProbe.pipe(Effect.provideService(HostProcess.Platform, input.platform));
  return { ...usage, profileDirectory };
});

const probeWith = Effect.fn("probeWith")(function* (input: Parameters<typeof makeProbeWith>[0]) {
  return yield* (yield* makeProbeWith(input)).probe;
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* makeProbeWith({
          script: [
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ] || exit 7`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            writeLoginLog,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(yield* usage.accountEmail).toBe("person@x.com");
        // Neither credential includes an email. Replacing it invalidates the CLI's last address.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "another-token",
        );
        expect(yield* usage.accountEmail).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("discards an in-flight reading when an email-less token is replaced", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* makeProbeWith({
          script: [
            'if grep -q instance-token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; then',
            '  echo replacement > "$(dirname "$0")/profile/antigravity-acp/antigravity-oauth-token"',
            `  printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            "else",
            "  echo 'Please sign in' >&2; exit 1",
            "fi",
          ].join("\n"),
        });
        const result = yield* usage.probe;
        expect(result.windows).toEqual([]);
        expect(result.unavailable?.message).toContain("Sign in");
      }).pipe(Effect.scoped),
    );

    it.effect("reads the CLI's own sign-in from the user's home without a profile token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* makeProbeWith({
          signedIn: false,
          environment: { HOME: USER_HOME },
          script: [
            `[ "$HOME" = ${USER_HOME} ] || { echo 'Error: Please sign in to view account usage.' >&2; exit 1; }`,
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            writeLoginLog,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
        expect(yield* usage.accountEmail).toBe("person@x.com");
        yield* usage.clear;
        expect(yield* usage.accountEmail).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("uses the active unified sign-in even when the old account is still on disk", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* makeProbeWith({
          unified: true,
          version: "1.5.30",
          script: [
            `token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ] || exit 1`,
            `[ -f "$token-unified-session" ] && [ ! -e "$token" ] || exit 1`,
            `grep -q 'active@example.com' "$token-unified" || exit 1`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect((yield* usage.probe).windows).toHaveLength(3);
        expect(yield* usage.accountEmail).toBe("active@example.com");
      }).pipe(Effect.scoped),
    );
    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const usage = yield* makeProbeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        const limits = yield* usage.probe;
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Session"],
          ["gemini-weekly", "Weekly"],
          ["3p-5h", "Claude and GPT session"],
          ["3p-weekly", "Claude and GPT weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* makeProbeWith({
          script,
          ...(version === undefined ? {} : { version }),
        });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );

    it.effect("reads OS keyring limits with the real home when no profile token file exists", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          signedIn: false,
          environment: {
            HOME: "/real/user/home",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
            SSH_CONNECTION: "10.0.0.1 12345 10.0.0.2 22",
          },
          script: [
            `[ "$HOME" = "/real/user/home" ] || exit 6`,
            `[ -z "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" ] || exit 7`,
            `[ -z "$SSH_CONNECTION" ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "does not run agy when explicitly signed out or unauthenticated on headless Linux",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const signedOut = yield* probeWith({
            signedIn: false,
            authStatus: "unauthenticated",
            script: "exit 99",
          });
          expect(signedOut.unavailable).toEqual({
            reason: "unsupported",
            message: "Sign in with Google to see Antigravity limits.",
          });

          const linuxUnknown = yield* probeWith({
            signedIn: false,
            authStatus: "unknown",
            platform: "linux",
            script: "exit 99",
          });
          expect(linuxUnknown.unavailable).toEqual({
            reason: "unsupported",
            message: "Sign in with Google to see Antigravity limits.",
          });

          const linuxAuthenticated = yield* probeWith({
            signedIn: false,
            authStatus: "authenticated",
            platform: "linux",
            environment: { HOME: "/real/linux/home", SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" },
            script: [
              `[ "$HOME" = "/real/linux/home" ] || exit 6`,
              `[ -z "$SSH_CONNECTION" ] || exit 8`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
          });
          expect(linuxAuthenticated.unavailable).toBeUndefined();
          expect(linuxAuthenticated.windows).toHaveLength(3);
        }).pipe(Effect.scoped),
    );

    it.effect("falls back to OS keyring when a leftover profile token file is stale", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          signedIn: true,
          authStatus: "authenticated",
          environment: { HOME: "/real/user/home", SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" },
          script: [
            `if [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ]; then`,
            `  echo 'Error: Please sign in to view account usage.' >&2`,
            `  exit 1`,
            `fi`,
            `[ "$HOME" = "/real/user/home" ] || exit 6`,
            `[ -z "$SSH_CONNECTION" ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("asks for sign-in when keyring probe reports signed out", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          signedIn: false,
          script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        });
        expect(limits.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("does not probe the personal OS keyring for Gemini Enterprise sign-ins", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          signedIn: false,
          authMethod: "oauth-business",
          script: "exit 99",
        });
        expect(limits.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect(
      "omits disabled buckets such as 5-hour windows superseded by an exhausted weekly cap",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const payload = {
            ...USAGE_OUTPUT,
            command: {
              ...USAGE_OUTPUT.command,
              data: {
                groups: [
                  {
                    name: "Claude and GPT models",
                    buckets: [
                      {
                        id: "3p-weekly",
                        name: "Weekly Limit Remaining",
                        window: "weekly",
                        disabled: null,
                        remaining_fraction: 0,
                        reset_time: "2026-12-10T09:08:33Z",
                      },
                      {
                        id: "3p-5h",
                        name: "Five Hour Limit Remaining",
                        window: "5h",
                        disabled: true,
                        remaining_fraction: 1,
                      },
                    ],
                  },
                ],
              },
            },
          };
          const limits = yield* probeWith({
            script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
          });
          expect(limits.unavailable).toBeUndefined();
          expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
            ["3p-weekly", 100],
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect("tightens usageHome to 0700 and usageTokenPath to 0600 on POSIX", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-usage-mode-" });
        const profileDirectory = path.join(root, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "instance-token",
        );
        const modeReport = path.join(root, "modes.txt");
        const executablePath = path.join(root, "agy");
        yield* fs.writeFileString(
          executablePath,
          [
            "#!/bin/sh",
            `node -e 'const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(modeReport)}, [(fs.statSync(process.env.HOME).mode&0o777).toString(8), (fs.statSync(process.env.HOME+"/.gemini/antigravity-cli/antigravity-oauth-token").mode&0o777).toString(8)].join(","))'`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n") + "\n",
        );
        yield* fs.chmod(executablePath, 0o755);
        const legacyUsageToken = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        yield* fs.makeDirectory(path.dirname(legacyUsageToken), { recursive: true });
        yield* fs.writeFileString(legacyUsageToken, "stale-copy");
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          environment: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
          executable: Effect.succeed({ executablePath, version: "1.5.22" }),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(yield* fs.readFileString(modeReport)).toBe("700,600");
        expect(yield* fs.exists(legacyUsageToken)).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect("resolves a .cmd shim on win32 without calling POSIX chmod", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-usage-win32-" });
        const profileDirectory = path.join(root, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "instance-token",
        );

        const captured: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly shell: boolean | string | undefined;
        }> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const child = command as unknown as {
            readonly command: string;
            readonly args: ReadonlyArray<string>;
            readonly options: { readonly shell?: boolean | string | undefined };
          };
          captured.push({
            command: child.command,
            args: child.args,
            shell: child.options.shell,
          });
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({
                _tag: "Exited" as const,
                code: ChildProcessSpawner.ExitCode(0),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(new TextEncoder().encode(JSON.stringify(USAGE_OUTPUT))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const limits = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          environment: { PATH: "C:\\fake\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
          executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
        }).pipe(
          Effect.flatMap((usage) => usage.probe),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            chmod: () => Effect.die("chmod must not run on win32"),
          }),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, {
                PATH: "C:\\Windows\\System32",
                PATHEXT: ".COM;.EXE;.BAT;.CMD",
              }),
              Layer.succeed(SpawnExecutableResolution, (command, platform, env) =>
                command === "agy" && platform === "win32" && env.PATH === "C:\\fake\\bin"
                  ? "C:\\fake\\bin\\agy.cmd"
                  : undefined,
              ),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );

        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.args).toEqual([]);
        expect(captured[0]?.shell).toBe(true);
        expect(captured[0]?.command).toMatch(
          /^\^"C:\\fake\\bin\\agy\.cmd\^" \^"--log-file\^" \^".+usage\.log\^" \^"usage\^" \^"--json\^"$/,
        );
      }).pipe(Effect.scoped),
    );

    it.effect("serializes concurrent probe and clear on accessGate", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-usage-race-" });
        const profileDirectory = path.join(root, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "instance-token",
        );
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );

        const spawnStarted = yield* Deferred.make<void>();
        const allowExit = yield* Deferred.make<void>();
        let clearRanWhileProbeRunning = false;

        const spawner = ChildProcessSpawner.make(() =>
          Deferred.succeed(spawnStarted, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(allowExit).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
                exitStatus: Deferred.await(allowExit).pipe(
                  Effect.as({
                    _tag: "Exited" as const,
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                ),
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.make(new TextEncoder().encode(JSON.stringify(USAGE_OUTPUT))),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
        );

        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          environment: { PATH: "/usr/bin:/bin" },
          executable: Effect.succeed({ executablePath: "/fake/agy", version: "1.5.22" }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              Effect.gen(function* () {
                if (
                  target === usageTokenPath &&
                  (yield* Deferred.isDone(spawnStarted)) &&
                  !(yield* Deferred.isDone(allowExit))
                ) {
                  clearRanWhileProbeRunning = true;
                }
                return yield* fs.remove(target, options);
              }),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const probeFiber = yield* Effect.forkChild(usage.probe);
        yield* Deferred.await(spawnStarted);
        const clearFiber = yield* Effect.forkChild(usage.clear, { startImmediately: true });
        yield* Deferred.succeed(allowExit, undefined);

        const limits = yield* Fiber.join(probeFiber);
        yield* Fiber.join(clearFiber);

        expect(clearRanWhileProbeRunning).toBe(false);
        expect(limits.unavailable).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect(
      "skips macOS Keychain fallback without spawning when the login keychain is locked",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-usage-locked-" });
          let spawned = 0;
          const spawner = ChildProcessSpawner.make(() => {
            spawned += 1;
            return Effect.die("must not spawn agy usage while macOS keychain is locked");
          });
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory: root,
            authMethod: "oauth-personal",
            environment: { PATH: "/usr/bin:/bin" },
            executable: Effect.succeed({ executablePath: "/fake/agy", version: "1.5.27" }),
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provide(MacOsKeychain.layerConstant("locked")),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const limits = yield* usage.probe;
          expect(spawned).toBe(0);
          expect(limits.unavailable?.reason).toBe("probeFailed");
          expect(limits.unavailable?.message).toContain("keychain is locked");
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "the token file's account",
        token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing without a token file", token: undefined, expected: undefined },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
      {
        name: "nothing for an empty email",
        token: JSON.stringify({ id_token_email: "" }),
        expected: undefined,
      },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-email-" });
        if (token !== undefined) {
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            token,
          );
        }
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: authMethod ?? "oauth-personal",
          environment: { PATH: "/usr/bin:/bin" },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "drops the stale profile token email after falling back to the OS keyring until the file changes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-stale-email-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(
            tokenPath,
            JSON.stringify({ token: { access_token: "old" }, id_token_email: "old@example.com" }),
          );
          const executablePath = path.join(root, "agy");
          yield* fs.writeFileString(
            executablePath,
            `#!/bin/sh\nif [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ]; then echo "Please sign in" >&2; exit 1; fi\nprintf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}\n`,
          );
          yield* fs.chmod(executablePath, 0o755);

          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: { PATH: "/usr/bin:/bin", HOME: path.join(root, "real-home") },
            executable: Effect.succeed({ executablePath, version: "1.5.27" }),
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provide(MacOsKeychain.layerConstant("unlocked")),
          );

          expect(yield* usage.accountEmail).toBe("old@example.com");
          const limits = yield* usage.probe;
          expect(limits.windows.map((window) => window.id)).toEqual([
            "gemini-5h",
            "gemini-weekly",
            "3p-5h",
          ]);
          expect(yield* usage.accountEmail).toBeUndefined();

          yield* fs.writeFileString(
            tokenPath,
            JSON.stringify({ token: { access_token: "new" }, id_token_email: "new@example.com" }),
          );
          expect(yield* usage.accountEmail).toBe("new@example.com");
        }).pipe(Effect.scoped),
    );

    it.effect(
      "never falls back to OS keyring when allowKeyringFallback is false (non-default accounts)",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-no-keyring-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const executablePath = path.join(root, "agy");
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(
            executablePath,
            [
              "#!/bin/sh",
              `if [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ]; then`,
              `  echo "Please sign in" >&2`,
              `  exit 1`,
              `fi`,
              `echo '${JSON.stringify({
                status: "SUCCESS",
                command: {
                  name: "usage",
                  data: {
                    groups: [
                      {
                        name: "Gemini Models",
                        buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9 }],
                      },
                    ],
                  },
                },
              })}'`,
            ].join("\n"),
          );
          yield* fs.chmod(executablePath, 0o755);

          // Case 1: no profile token file yet -> must NOT read shared OS keyring
          const usageWithoutToken = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            allowKeyringFallback: false,
            environment: { PATH: "/usr/bin:/bin", HOME: path.join(root, "real-home") },
            executable: Effect.succeed({ executablePath, version: "1.5.27" }),
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provide(MacOsKeychain.layerConstant("unlocked")),
          );
          const noTokenLimits = yield* usageWithoutToken.probe;
          expect(noTokenLimits.windows).toEqual([]);
          expect(noTokenLimits.unavailable?.reason).toBe("unsupported");

          // Case 2: stale profile token -> must NOT fall back to shared OS keyring
          yield* fs.writeFileString(
            tokenPath,
            JSON.stringify({
              token: { access_token: "stale" },
              id_token_email: "acct2@example.com",
            }),
          );
          const staleLimits = yield* usageWithoutToken.probe;
          expect(staleLimits.windows).toEqual([]);
          expect(staleLimits.unavailable?.reason).toBe("unsupported");
        }).pipe(Effect.scoped),
    );
  });
});
