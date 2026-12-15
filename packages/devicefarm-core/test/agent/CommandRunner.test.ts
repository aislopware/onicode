import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@onicode/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CommandRunner from "../../src/agent/CommandRunner.ts";

const RealRunnerLayer = CommandRunner.layerReal.pipe(
  Layer.provide(
    NodeChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
    ),
  ),
  Layer.provide(Layer.succeed(HostProcess.Environment, {})),
);

describe("CommandRunner.layerReal captureOnTimeout", () => {
  it.live("captures collected stdout with status 0 when timeout stops a streaming command", () =>
    Effect.gen(function* () {
      const runner = yield* CommandRunner.CommandRunner;
      const out = yield* runner.run({
        program: "/bin/sh",
        args: ["-c", "echo line1; echo line2; sleep 30"],
        timeout: Duration.millis(350),
        captureOnTimeout: true,
      });
      expect(out.status).toBe(0);
      expect(CommandRunner.stdoutText(out)).toContain("line1\nline2\n");
    }).pipe(Effect.provide(RealRunnerLayer)),
  );

  it.live("preserves non-zero exit code when a captureOnTimeout command fails before timeout", () =>
    Effect.gen(function* () {
      const runner = yield* CommandRunner.CommandRunner;
      const out = yield* runner.run({
        program: "/bin/sh",
        args: ["-c", "echo boom >&2; exit 7"],
        timeout: Duration.seconds(5),
        captureOnTimeout: true,
      });
      expect(out.status).toBe(7);
      expect(CommandRunner.stderrText(out)).toContain("boom");
    }).pipe(Effect.provide(RealRunnerLayer)),
  );
});
