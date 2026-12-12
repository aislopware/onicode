// oxlint-disable effecttsgo/node-builtin-import -- runs the generated wrapper commands with spawnSync to observe real process trees
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it, vi } from "@effect/vitest";
import type { ProcessTableRow } from "@onicode/provider-core/server/processDescendants";
import * as HostProcess from "@onicode/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";

const identity = (
  pid: number,
  ppid: number,
  pgid: number,
  sid: number,
  startTime = String(pid),
  state = "S",
): AcpSessionRuntime.AcpPosixProcessIdentity => ({
  executable: `/proc/${pid}/exe`,
  pgid,
  pid,
  ppid,
  sid,
  startTime,
  state,
});

function makeController(input: {
  readonly processes: ReadonlyArray<AcpSessionRuntime.AcpPosixProcessIdentity>;
  readonly onProcess?: (
    processes: Map<number, AcpSessionRuntime.AcpPosixProcessIdentity>,
    pid: number,
    signal: NodeJS.Signals,
  ) => void;
}) {
  const processes = new Map(input.processes.map((process) => [process.pid, process]));
  const signals: Array<string> = [];
  const controller: AcpSessionRuntime.AcpPosixProcessTreeController = {
    childPidsOf: (pid) =>
      [...processes.values()]
        .filter((process) => process.ppid === pid)
        .map((process) => process.pid),
    childrenOf: (pid) => [...processes.values()].filter((process) => process.ppid === pid),
    identity: (pid) => processes.get(pid),
    snapshot: () => [...processes.values()],
    signalProcess: (pid, signal) => {
      signals.push(`process:${pid}:${signal}`);
      if (input.onProcess) return input.onProcess(processes, pid, signal);
      processes.delete(pid);
    },
  };
  return { controller, processes, signals };
}

const server = () => identity(process.pid, 1, process.pid, process.pid, "server");

describe("terminatePosixOwnedProcessTree", () => {
  it("contains a packaged-runtime command without requiring cgroup delegation", () => {
    if (HostProcess.Platform.defaultValue() !== "linux") return;
    const scratchRoot = NodePath.join(process.cwd(), "tmp");
    NodeFS.mkdirSync(scratchRoot, { recursive: true });
    const scratch = NodeFS.mkdtempSync(NodePath.join(scratchRoot, "acp-cgroup-wrapper-fake-"));
    const leasePath = NodePath.join(scratch, "lease with spaces");
    const outputPath = NodePath.join(scratch, "argv output");
    NodeFS.mkdirSync(leasePath);
    NodeFS.writeFileSync(NodePath.join(leasePath, "cgroup.procs"), "");
    const relativePath = AcpSessionRuntime.parseUnifiedCgroupPath(
      NodeFS.readFileSync("/proc/self/cgroup", "utf8"),
    );
    expect(relativePath).toBeDefined();
    const lease: AcpSessionRuntime.AcpLinuxCgroupLease = {
      contains: () => false,
      exists: () => true,
      path: leasePath,
      relativePath: relativePath!,
      kill: () => undefined,
      populated: () => false,
      remove: () => undefined,
    };
    const packagedExecPath = vi.spyOn(process, "execPath", "get").mockReturnValue("/bin/sh");
    try {
      const wrapped = AcpSessionRuntime.wrapCommandForLinuxCgroup(lease, "/bin/sh", [
        "-c",
        'printf "%s\\n" "$0" "$1" "$2" "$3" "${ELECTRON_RUN_AS_NODE-}" "${ONICODE_ACP_CGROUP_WRAPPER-}" > "$4"',
        "packaged-target",
        "space value",
        "single'quote",
        'double"quote',
        outputPath,
      ]);
      const result = NodeChildProcess.spawnSync(wrapped.command, wrapped.args, {
        encoding: "utf8",
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          ONICODE_ACP_CGROUP_WRAPPER: "1",
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(NodeFS.readFileSync(outputPath, "utf8")).toBe(
        "packaged-target\nspace value\nsingle'quote\ndouble\"quote\n\n\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(leasePath, "cgroup.procs"), "utf8")).toMatch(
        /^\d+\n$/,
      );

      const mismatch = AcpSessionRuntime.wrapCommandForLinuxCgroup(
        { ...lease, relativePath: "/not-the-current-cgroup" },
        "/bin/sh",
        ["-c", 'printf executed > "$0"', outputPath],
      );
      NodeFS.rmSync(outputPath);
      const mismatchResult = NodeChildProcess.spawnSync(mismatch.command, mismatch.args, {
        encoding: "utf8",
      });
      expect(mismatchResult.status, mismatchResult.stderr).toBe(126);
      expect(NodeFS.existsSync(outputPath)).toBe(false);

      const missingTarget = AcpSessionRuntime.wrapCommandForLinuxCgroup(
        lease,
        "/nonexistent-oni-probe",
        [],
      );
      const missingTargetResult = NodeChildProcess.spawnSync(
        missingTarget.command,
        missingTarget.args,
        {
          encoding: "utf8",
        },
      );
      expect(missingTargetResult.status, missingTargetResult.stderr).toBe(125);
      // dash runs EXIT traps after failed exec; bash does not, so exercise both.
      const missingTargetBash = NodeChildProcess.spawnSync("bash", missingTarget.args, {
        encoding: "utf8",
      });
      if ((missingTargetBash.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        expect(missingTargetBash.status, missingTargetBash.stderr).toBe(125);
        expect(missingTargetBash.stderr).toContain("/nonexistent-oni-probe");
      }
    } finally {
      packagedExecPath.mockRestore();
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("sends TERM only to the exact captured root while it remains in the child cgroup", () => {
    const fixture = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "owned")],
    });
    const ownedRoot: AcpSessionRuntime.AcpOwnedPosixProcess = {
      ...identity(100, process.pid, 100, 100, "owned"),
      parentExecutable: server().executable,
      parentStartTime: server().startTime,
    };
    const root: AcpSessionRuntime.AcpPosixOwnershipRoot = {
      captureAttempted: true,
      value: ownedRoot,
    };
    const lease: AcpSessionRuntime.AcpLinuxCgroupLease = {
      contains: () => true,
      exists: () => true,
      path: "/test/oni-acp-root",
      relativePath: "/test/oni-acp-root",
      kill: () => undefined,
      populated: () => true,
      remove: () => undefined,
    };
    AcpSessionRuntime.signalLinuxCgroupRootTerm({ controller: fixture.controller, lease, root });
    expect(fixture.signals).toEqual(["process:100:SIGTERM"]);

    const reused = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "reused")],
    });
    AcpSessionRuntime.signalLinuxCgroupRootTerm({ controller: reused.controller, lease, root });
    expect(reused.signals).toEqual([]);

    const migrated = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "owned")],
    });
    AcpSessionRuntime.signalLinuxCgroupRootTerm({
      controller: migrated.controller,
      lease: { ...lease, contains: () => false },
      root,
    });
    expect(migrated.signals).toEqual([]);
  });

  it.live("terminates nested owned groups bottom-up and catches a TERM fork race", () =>
    Effect.gen(function* () {
      let forked = false;
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(115, 110, 115, 110),
          identity(120, 110, 120, 120),
          identity(121, 120, 120, 120),
        ],
        onProcess: (processes, pid, signal) => {
          if (signal === "SIGTERM" && pid === 121 && !forked) {
            forked = true;
            processes.set(122, identity(122, 110, 122, 122));
          }
          processes.delete(pid);
        },
      });

      yield* AcpSessionRuntime.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });

      expect(fixture.processes.has(100)).toBe(false);
      expect(fixture.processes.has(122)).toBe(false);
      expect(fixture.signals.indexOf("process:121:SIGTERM")).toBeLessThan(
        fixture.signals.indexOf("process:120:SIGTERM"),
      );
      expect(fixture.signals.indexOf("process:115:SIGTERM")).toBeLessThan(
        fixture.signals.indexOf("process:110:SIGTERM"),
      );
    }),
  );

  it.live(
    "re-admits a still-owned child after PID reuse and never signals the Onicode session",
    () =>
      Effect.gen(function* () {
        const reused = identity(110, 100, 110, 110, "reused");
        const fixture = makeController({
          processes: [
            server(),
            identity(100, process.pid, 100, 100),
            identity(110, 100, 110, 110, "owned"),
            identity(120, 100, 120, process.pid),
          ],
          onProcess: (processes, pid) => {
            if (pid === 110) processes.set(110, reused);
            else processes.delete(pid);
          },
        });

        const result = yield* Effect.exit(
          AcpSessionRuntime.terminatePosixOwnedProcessTree({
            controller: fixture.controller,
            grace: 0,
            rootPid: 100,
          }),
        );

        expect(Exit.isFailure(result)).toBe(true);
        expect(fixture.processes.get(110)).toEqual(reused);
        expect(
          fixture.signals.filter((entry) => entry.startsWith("process:110:")).length,
        ).toBeGreaterThan(0);
        expect(fixture.signals.some((entry) => entry.includes(":120:"))).toBe(false);
      }),
  );

  it.live("does not treat zombie residual entries as teardown survivors", () =>
    Effect.gen(function* () {
      expect(AcpSessionRuntime.posixProcessIsZombie({ ...identity(1, 0, 1, 1), state: "Z" })).toBe(
        true,
      );
      expect(AcpSessionRuntime.posixProcessIsZombie({ ...identity(1, 0, 1, 1), state: "S" })).toBe(
        false,
      );
      const withoutState: AcpSessionRuntime.AcpPosixProcessIdentity = {
        executable: "/proc/1/exe",
        pgid: 1,
        pid: 1,
        ppid: 0,
        sid: 1,
        startTime: "1",
      };
      expect(AcpSessionRuntime.posixProcessIsZombie(withoutState)).toBe(false);

      const root = identity(100, process.pid, 100, 100);
      const zombieChild = identity(110, 100, 110, 110, "110", "Z");
      const fixture = makeController({
        processes: [server(), root, zombieChild],
        onProcess: (processes, pid) => {
          // Kill leaves a zombie with the same pid/starttime until reaped.
          const current = processes.get(pid);
          if (current === undefined) return;
          processes.set(pid, { ...current, state: "Z" });
        },
      });
      yield* AcpSessionRuntime.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });
      expect(fixture.processes.get(100)?.state).toBe("Z");
      expect(fixture.processes.get(110)?.state).toBe("Z");
    }),
  );
});

const makeFakeDarwinAcpChild = Effect.fn("AcpSessionRuntimeProcessTreeTest.makeFakeDarwinAcpChild")(
  function* (input: {
    readonly pid: number;
    readonly onPrompt?: () => Effect.Effect<void>;
    readonly notifier?: { notify?: (update: unknown) => Effect.Effect<void> };
  }) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    let running = true;
    let stdinBuffer = "";

    const reply = (id: unknown, result: unknown) =>
      Queue.offer(
        stdoutQueue,
        encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`),
      ).pipe(Effect.asVoid);

    if (input.notifier !== undefined) {
      input.notifier.notify = (update) =>
        Queue.offer(
          stdoutQueue,
          encoder.encode(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: `session-${input.pid}`, update },
            })}\n`,
          ),
        ).pipe(Effect.asVoid);
    }

    const handleLine = (line: string) =>
      Effect.gen(function* () {
        if (line.trim().length === 0) return;
        const message = JSON.parse(line) as { readonly id?: unknown; readonly method?: string };
        if (message.id === undefined) return;
        if (message.method === "initialize") {
          yield* reply(message.id, { protocolVersion: 1, agentCapabilities: {} });
        } else if (message.method === "session/new") {
          yield* reply(message.id, { sessionId: `session-${input.pid}` });
        } else if (message.method === "session/prompt") {
          if (input.onPrompt !== undefined) {
            yield* input.onPrompt();
          }
          yield* reply(message.id, { stopReason: "end_turn" });
        }
      });

    const stdin = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
      Effect.gen(function* () {
        stdinBuffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const newline = stdinBuffer.indexOf("\n");
          if (newline < 0) break;
          const line = stdinBuffer.slice(0, newline);
          stdinBuffer = stdinBuffer.slice(newline + 1);
          yield* handleLine(line);
        }
      }),
    );

    const stopChild = Effect.suspend(() => {
      running = false;
      return Queue.end(stdoutQueue).pipe(
        Effect.andThen(Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(0))),
        Effect.asVoid,
      );
    });

    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(input.pid),
      exitCode: Deferred.await(exitCode),
      exitStatus: Effect.map(Deferred.await(exitCode), (code) => ({
        _tag: "Exited",
        code,
      })),
      isRunning: Effect.sync(() => running),
      kill: () => stopChild,
      stdin,
      stdout: Stream.fromQueue(stdoutQueue),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  },
);

describe("AcpSessionRuntime session activation", () => {
  it.effect("names session/load when the agent can neither load nor resume a session", () =>
    Effect.gen(function* () {
      const fakeChild = yield* makeFakeDarwinAcpChild({ pid: 78700 });
      const runtime = yield* AcpSessionRuntime.make({
        spawn: { command: "agent", args: ["acp"], shell: false },
        cwd: process.cwd(),
        clientInfo: { name: "oni-test", version: "0.0.0" },
        resumeSessionId: "session-before-restart",
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(fakeChild)),
        ),
      );
      const error = yield* runtime.start().pipe(Effect.flip);
      expect(error._tag === "AcpRequestError" ? error.method : undefined).toBe("session/load");
    }).pipe(Effect.provide(NodeCrypto.layer), Effect.scoped),
  );
});

describe("AcpSessionRuntime darwin descendant ownership", () => {
  it.effect(
    "kills a recorded job that left its process group when the runtime closes and polls only while the agent works",
    () =>
      Effect.gen(function* () {
        const promptStarted = yield* Deferred.make<void>();
        const finishPrompt = yield* Deferred.make<void>();
        const reparentedSleep: ProcessTableRow = {
          pid: 81100,
          ppid: 1,
          pgid: 81100,
          startTimeSeconds: 5,
        };
        const reusedUnrelated: ProcessTableRow = {
          pid: 81105,
          ppid: 1,
          pgid: 81105,
          startTimeSeconds: 9,
        };
        let table: ReadonlyArray<ProcessTableRow> = [
          { pid: 78661, ppid: process.pid, pgid: 78661, startTimeSeconds: 0 },
          { pid: 78662, ppid: 78661, pgid: 78661, startTimeSeconds: 1 },
          { pid: 81100, ppid: 78661, pgid: 81100, startTimeSeconds: 5 },
          { pid: 81105, ppid: 78661, pgid: 81105, startTimeSeconds: 6 },
        ];
        let reads = 0;
        const reader = Effect.sync(() => {
          reads += 1;
          return table;
        });
        const signals: Array<readonly [number, NodeJS.Signals]> = [];
        const signal = (pid: number, sig: NodeJS.Signals) => {
          signals.push([pid, sig]);
          if (pid === -78661 && sig === "SIGKILL") {
            table = [reparentedSleep, reusedUnrelated];
          }
        };
        const notifier: { notify?: (update: unknown) => Effect.Effect<void> } = {};
        const fakeChild = yield* makeFakeDarwinAcpChild({
          pid: 78661,
          notifier,
          onPrompt: () =>
            Deferred.succeed(promptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishPrompt)),
            ),
        });
        const runtimeScope = yield* Scope.make();
        const runtime = yield* AcpSessionRuntime.make({
          spawn: { command: "agy", args: ["acp"], shell: false },
          cwd: process.cwd(),
          clientInfo: { name: "oni-test", version: "0.0.0" },
          ownDetachedProcessGroup: true,
          ownDescendantProcessGroups: true,
          processGroupPlatform: "darwin",
          processGroupTerminationGrace: 0,
          darwinDescendantProcessTableReader: reader,
          darwinDescendantSignal: signal,
        }).pipe(
          Effect.provideService(Scope.Scope, runtimeScope),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(fakeChild)),
          ),
        );

        // Session setup starts the agent's MCP servers, so it reads the tree once and then idles.
        yield* runtime.start();
        const readsAfterStart = reads;
        expect(readsAfterStart).toBeGreaterThan(0);
        yield* TestClock.adjust("1 minute");
        expect(reads).toBe(readsAfterStart);

        const promptFiber = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "sleep 417 &" }] })
          .pipe(Effect.forkChild);
        yield* Deferred.await(promptStarted);
        yield* TestClock.adjust("1 second");
        expect(reads).toBeGreaterThan(0);

        yield* Deferred.succeed(finishPrompt, undefined);
        yield* Fiber.join(promptFiber);
        const readsAfterSettle = reads;
        yield* TestClock.adjust("1 minute");
        expect(reads).toBe(readsAfterSettle);

        // A tool the agent runs with no prompt open, such as after a job wakes it, polls again.
        const toolSeen = yield* runtime.getEvents().pipe(
          Stream.filter((event) => event._tag === "ToolCallUpdated"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* notifier.notify!({
          sessionUpdate: "tool_call",
          toolCallId: "wake-tool",
          title: "sleep 5",
          kind: "execute",
          status: "in_progress",
        });
        yield* Fiber.join(toolSeen);
        yield* TestClock.adjust("1 second");
        expect(reads).toBeGreaterThan(readsAfterSettle);

        yield* Scope.close(runtimeScope, Exit.void);
        expect(signals).toEqual([
          [-78661, "SIGKILL"],
          [-81100, "SIGKILL"],
        ]);
      }).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HostProcess.Platform, "darwin"),
      ),
  );

  it.effect("shares one process-table read per poll across concurrent darwin ACP runtimes", () =>
    Effect.gen(function* () {
      const startedFirst = yield* Deferred.make<void>();
      const startedSecond = yield* Deferred.make<void>();
      const finishFirst = yield* Deferred.make<void>();
      const finishSecond = yield* Deferred.make<void>();
      let table: ReadonlyArray<ProcessTableRow> = [
        { pid: 78661, ppid: process.pid, pgid: 78661, startTimeSeconds: 0 },
        { pid: 81100, ppid: 78661, pgid: 81100, startTimeSeconds: 5 },
        { pid: 78662, ppid: process.pid, pgid: 78662, startTimeSeconds: 0 },
        { pid: 82100, ppid: 78662, pgid: 82100, startTimeSeconds: 6 },
      ];
      let reads = 0;
      const reader = Effect.sync(() => {
        reads += 1;
        return table;
      });
      const signals: Array<readonly [number, NodeJS.Signals]> = [];
      const signal = (pid: number, sig: NodeJS.Signals) => {
        signals.push([pid, sig]);
        if (pid === -78661 && sig === "SIGKILL") {
          table = table
            .filter((row) => row.pid !== 78661)
            .map((row) => (row.pid === 81100 ? { ...row, ppid: 1 } : row));
        } else if (pid === -78662 && sig === "SIGKILL") {
          table = table
            .filter((row) => row.pid !== 78662)
            .map((row) => (row.pid === 82100 ? { ...row, ppid: 1 } : row));
        }
      };

      const makeRuntime = (
        pid: number,
        started: Deferred.Deferred<void>,
        finish: Deferred.Deferred<void>,
      ) =>
        Effect.gen(function* () {
          const fakeChild = yield* makeFakeDarwinAcpChild({
            pid,
            onPrompt: () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          });
          const runtimeScope = yield* Scope.make();
          const runtime = yield* AcpSessionRuntime.make({
            spawn: { command: "agy", args: ["acp"], shell: false },
            cwd: process.cwd(),
            clientInfo: { name: "oni-test", version: "0.0.0" },
            ownDetachedProcessGroup: true,
            ownDescendantProcessGroups: true,
            processGroupPlatform: "darwin",
            processGroupTerminationGrace: 0,
            darwinDescendantProcessTableReader: reader,
            darwinDescendantSignal: signal,
          }).pipe(
            Effect.provideService(Scope.Scope, runtimeScope),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.succeed(fakeChild)),
            ),
          );
          yield* runtime.start();
          return { runtime, runtimeScope };
        });

      const first = yield* makeRuntime(78661, startedFirst, finishFirst);
      const second = yield* makeRuntime(78662, startedSecond, finishSecond);

      const promptFirst = yield* first.runtime
        .prompt({ prompt: [{ type: "text", text: "job 1" }] })
        .pipe(Effect.forkChild);
      const promptSecond = yield* second.runtime
        .prompt({ prompt: [{ type: "text", text: "job 2" }] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(startedFirst);
      yield* Deferred.await(startedSecond);

      yield* TestClock.adjust("1 second");
      const readsBefore = reads;
      yield* TestClock.adjust("1 second");
      expect(reads).toBe(readsBefore + 1);

      yield* Deferred.succeed(finishFirst, undefined);
      yield* Deferred.succeed(finishSecond, undefined);
      yield* Fiber.join(promptFirst);
      yield* Fiber.join(promptSecond);
      yield* Scope.close(first.runtimeScope, Exit.void);
      yield* Scope.close(second.runtimeScope, Exit.void);

      expect(signals).toEqual([
        [-78661, "SIGKILL"],
        [-81100, "SIGKILL"],
        [-78662, "SIGKILL"],
        [-82100, "SIGKILL"],
      ]);
    }).pipe(
      Effect.provide(NodeCrypto.layer),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );
});
