import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const MODEL_MANIFEST_PATH = "apps/server/src/provider/model-manifest.json";

const decodeManifestMeta = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ updatedAt: Schema.optional(Schema.String) })),
);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

const runGit = Effect.fn("modelManifestCheck.git")(function* (
  root: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd: root }));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") };
    }),
  );
});

const checkModelManifestUpdatedAt = Effect.fn("modelManifestCheck.check")(function* (input: {
  readonly root: string;
  readonly base?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absManifest = path.join(input.root, MODEL_MANIFEST_PATH);
  if (!(yield* fs.exists(absManifest))) {
    return { ok: true, output: "" };
  }

  let baseRef = input.base;
  if (!baseRef) {
    const mergeBase = yield* runGit(input.root, ["merge-base", "origin/main", "HEAD"]);
    if (mergeBase.exitCode !== 0 || mergeBase.stdout.trim() === "") {
      return { ok: true, output: "" };
    }
    baseRef = mergeBase.stdout.trim();
  }

  const diff = yield* runGit(input.root, ["diff", "--quiet", baseRef, "--", MODEL_MANIFEST_PATH]);
  if (diff.exitCode === 0) {
    return { ok: true, output: "" };
  }

  const baseShow = yield* runGit(input.root, ["show", `${baseRef}:${MODEL_MANIFEST_PATH}`]);
  if (baseShow.exitCode !== 0) {
    return { ok: true, output: "" };
  }

  const baseJson = yield* decodeManifestMeta(baseShow.stdout).pipe(Effect.option);
  if (Option.isNone(baseJson) || !baseJson.value.updatedAt) {
    return { ok: true, output: "" };
  }

  const headRaw = yield* fs.readFileString(absManifest);
  const headJson = yield* decodeManifestMeta(headRaw);
  const baseMs = Date.parse(baseJson.value.updatedAt);
  const headMs = Date.parse(headJson.updatedAt ?? "");
  if (!Number.isFinite(headMs) || headMs <= baseMs) {
    return {
      ok: false,
      output: `${MODEL_MANIFEST_PATH}: bump "updatedAt" above ${baseJson.value.updatedAt} when editing the model manifest so clients prefer the newer snapshot.`,
    };
  }
  return { ok: true, output: "" };
});

const modelManifestCheckCommand = Command.make(
  "model-manifest-check",
  {
    base: Flag.String("base").pipe(
      Flag.withDescription("Git ref or SHA to compare model-manifest.json against."),
      Flag.optional,
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dirname, "..");
      const result = yield* checkModelManifestUpdatedAt({
        root,
        ...(Option.isSome(input.base) ? { base: input.base.value } : {}),
      }).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: String(error) })));
      if (result.ok) {
        yield* Console.log("model-manifest:check passed.");
        return;
      }
      yield* Console.error(result.output);
      process.exitCode = 1;
    }),
).pipe(
  Command.withDescription(
    "Verify apps/server/src/provider/model-manifest.json bumps updatedAt whenever edited.",
  ),
);

if (import.meta.main) {
  Command.run(modelManifestCheckCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
