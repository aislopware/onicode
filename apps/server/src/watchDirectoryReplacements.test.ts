import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { watchDirectoryEntry } from "./watchDirectoryReplacements.ts";

const silent = vi.hoisted(() => ({
  root: "/silent-watch",
  owns(path: unknown): path is string {
    return (
      typeof path === "string" &&
      (path === this.root || path.startsWith(`${this.root}/`) || path.startsWith(`${this.root}\\`))
    );
  },
  listeners: new Map<string, (event: string, filename: string | null) => void>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    const [path, listener] = args;
    if (!silent.owns(path)) return actual.watch(...args);
    const report = listener as (event: string, filename: string | null) => void;
    silent.listeners.set(path, report);
    return {
      on: () => undefined,
      close: () => silent.listeners.get(path) === report && silent.listeners.delete(path),
    };
  };
  return { ...actual, watch };
});

it.effect.each([
  { name: "a same-mode chmod", replace: false, expected: false },
  { name: "a replacement", replace: true, expected: true },
] as const)("reports a parent rename event for $name: $expected", ({ replace, expected }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    silent.root = yield* fs.makeTempDirectoryScoped();
    const entry = path.join(silent.root, "codex-home");
    yield* fs.makeDirectory(entry, { mode: 0o700 });
    const ready = yield* Deferred.make<void>();
    const pull = yield* Stream.toPull(watchDirectoryEntry(entry, ready));
    const next = yield* pull.pipe(Effect.timeoutOption("1 second"), Effect.forkScoped);
    yield* Deferred.await(ready);

    // Linux reports chmod on a directory as a "rename" of it in the parent watch.
    if (replace) {
      // Recreating in place can reuse the same inode; moving aside first also works on Windows.
      const displaced = path.join(silent.root, "codex-home.old");
      const replacement = path.join(silent.root, "codex-home.next");
      yield* fs.makeDirectory(replacement, { mode: 0o700 });
      yield* fs.rename(entry, displaced);
      yield* fs.rename(replacement, entry);
    } else {
      yield* fs.chmod(entry, 0o700);
    }
    const listener = silent.listeners.get(silent.root);
    assert.isDefined(listener);
    listener("rename", "codex-home");

    yield* TestClock.adjust("1 second");
    assert.equal(Option.isSome(yield* Fiber.join(next)), expected);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports symlink replacement even when the resolved target stays unchanged", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    silent.root = yield* fs.makeTempDirectoryScoped();
    const target = path.join(silent.root, "target");
    const hopA = path.join(silent.root, "hop-a");
    const hopB = path.join(silent.root, "hop-b");
    const entry = path.join(silent.root, "entry");
    yield* fs.makeDirectory(target);
    yield* fs.symlink(target, hopA);
    yield* fs.symlink(target, hopB);
    yield* fs.symlink(hopA, entry);

    const ready = yield* Deferred.make<void>();
    const pull = yield* Stream.toPull(watchDirectoryEntry(entry, ready));
    const next = yield* pull.pipe(Effect.timeoutOption("1 second"), Effect.forkScoped);
    yield* Deferred.await(ready);

    yield* fs.remove(entry);
    yield* fs.symlink(hopB, entry);
    const listener = silent.listeners.get(silent.root);
    assert.isDefined(listener);
    listener("rename", "entry");

    yield* TestClock.adjust("1 second");
    assert.isTrue(Option.isSome(yield* Fiber.join(next)));
  }).pipe(Effect.provide(NodeServices.layer)),
);
