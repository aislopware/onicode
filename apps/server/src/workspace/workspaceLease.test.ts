import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import {
  findProjectInsideWorkspaceTargets,
  sameWorkspacePath,
  withProjectRegistrationReservation,
  withWorkspaceLease,
  withWorkspaceRemovalReservation,
} from "./workspaceLease.ts";

it.effect("a checkout named through a symlink shares the lease of its real path", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-lease-" });
    const real = path.join(tmp, "worktrees", "feature");
    yield* fileSystem.makeDirectory(real, { recursive: true });
    yield* fileSystem.symlink(path.join(tmp, "worktrees"), path.join(tmp, "alias"));
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const calls: string[] = [];

    const holder = yield* withWorkspaceLease(
      fileSystem,
      path,
      path.join(tmp, "alias", "feature"),
      Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(held);
    // Resolved up front, so a synchronous realPath leaves the contender waiting by the assertion.
    const contender = yield* withWorkspaceLease(
      FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
      path,
      yield* fileSystem.realPath(real),
      Effect.sync(() => calls.push("git action")),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    assert.deepEqual(calls, []);

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(contender);
    assert.deepEqual(calls, ["git action"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "project registration in a descendant subdirectory and worktree removal mutually exclude each other",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-boundary-" });
      const worktreeRoot = path.join(tmp, "wt");
      const subDir = path.join(worktreeRoot, "packages", "app");
      const externalTarget = path.join(tmp, "external-source");
      const linkEntry = path.join(worktreeRoot, "linked-source");
      yield* fileSystem.makeDirectory(subDir, { recursive: true });
      yield* fileSystem.makeDirectory(externalTarget, { recursive: true });
      yield* fileSystem.symlink(externalTarget, linkEntry);

      // 1) Removal on the root holds out registration on a descendant subdirectory.
      const removalHeld = yield* Deferred.make<void>();
      const releaseRemoval = yield* Deferred.make<void>();
      const events: string[] = [];
      const removal = yield* withWorkspaceRemovalReservation(
        fileSystem,
        path,
        [{ path: worktreeRoot, followLeafSymlink: true }],
        Effect.sync(() => events.push("removal-start")).pipe(
          Effect.andThen(Deferred.succeed(removalHeld, undefined)),
          Effect.andThen(Deferred.await(releaseRemoval)),
          Effect.andThen(Effect.sync(() => events.push("removal-end"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(removalHeld);

      const syncFs = FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) });
      const realSubDir = yield* fileSystem.realPath(subDir);
      const registration = yield* withProjectRegistrationReservation(
        syncFs,
        path,
        realSubDir,
        Effect.sync(() => events.push("registration")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      assert.deepEqual(events, ["removal-start"]);

      yield* Deferred.succeed(releaseRemoval, undefined);
      yield* Fiber.join(removal);
      yield* Fiber.join(registration);
      assert.deepEqual(events, ["removal-start", "removal-end", "registration"]);

      // 2) Registration on a descendant subdirectory holds out removal on the parent root,
      // while a second concurrent overlapping registration is not blocked.
      const regHeld = yield* Deferred.make<void>();
      const releaseReg = yield* Deferred.make<void>();
      const events2: string[] = [];
      const firstReg = yield* withProjectRegistrationReservation(
        fileSystem,
        path,
        subDir,
        Effect.sync(() => events2.push("reg-1-start")).pipe(
          Effect.andThen(Deferred.succeed(regHeld, undefined)),
          Effect.andThen(Deferred.await(releaseReg)),
          Effect.andThen(Effect.sync(() => events2.push("reg-1-end"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(regHeld);

      yield* withProjectRegistrationReservation(
        fileSystem,
        path,
        subDir,
        Effect.sync(() => events2.push("reg-2")),
      );
      assert.deepEqual(events2, ["reg-1-start", "reg-2"]);

      const realRoot = yield* fileSystem.realPath(worktreeRoot);
      const blockedRemoval = yield* withWorkspaceRemovalReservation(
        syncFs,
        path,
        [{ path: realRoot, followLeafSymlink: true }],
        Effect.sync(() => events2.push("removal-after-reg")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      assert.deepEqual(events2, ["reg-1-start", "reg-2"]);

      yield* Deferred.succeed(releaseReg, undefined);
      yield* Fiber.join(firstReg);
      yield* Fiber.join(blockedRemoval);
      assert.deepEqual(events2, ["reg-1-start", "reg-2", "reg-1-end", "removal-after-reg"]);

      // 3) Unlinking a non-followed symlink entry does not block registering its external target.
      const linkHeld = yield* Deferred.make<void>();
      const releaseLink = yield* Deferred.make<void>();
      const linkRemoval = yield* withWorkspaceRemovalReservation(
        fileSystem,
        path,
        [{ path: linkEntry, followLeafSymlink: false }],
        Deferred.succeed(linkHeld, undefined).pipe(Effect.andThen(Deferred.await(releaseLink))),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(linkHeld);

      let externalRegistered = false;
      yield* withProjectRegistrationReservation(
        fileSystem,
        path,
        externalTarget,
        Effect.sync(() => {
          externalRegistered = true;
        }),
      );
      assert.isTrue(externalRegistered);

      yield* Deferred.succeed(releaseLink, undefined);
      yield* Fiber.join(linkRemoval);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const stubInfo = (type: FileSystem.File.Type, dev: bigint, ino: bigint): FileSystem.File.Info => ({
  type,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev,
  ino: Option.some(ino),
  mode: 0o755,
  nlink: Option.some(1n),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  blksize: Option.none(),
  blocks: Option.none(),
});

const stubNotFound = (method: string, target: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method,
      pathOrDescriptor: target,
    }),
  );

it.effect(
  "findProjectInsideWorkspaceTargets and sameWorkspacePath handle whitespace, case-insensitive dev:ino, case-sensitive volumes, and non-followed symlinks",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const inodes = new Map<string, FileSystem.File.Info>([
        ["/", stubInfo("Directory", 1n, 1n)],
        ["/tmp", stubInfo("Directory", 1n, 2n)],
        // Case-insensitive volume pair: same dev:ino across differing case.
        ["/tmp/CaseWorktree", stubInfo("Directory", 1n, 100n)],
        ["/tmp/caseworktree", stubInfo("Directory", 1n, 100n)],
        ["/tmp/caseworktree/sub", stubInfo("Directory", 1n, 101n)],
        // Case-sensitive volume pair: distinct dev:ino across differing case.
        ["/tmp/SensWorktree", stubInfo("Directory", 2n, 200n)],
        ["/tmp/sensworktree", stubInfo("Directory", 2n, 201n)],
        ["/tmp/sensworktree/sub", stubInfo("Directory", 2n, 202n)],
        // Trailing-space directory vs distinct trimmed sibling.
        ["/tmp/feature ", stubInfo("Directory", 1n, 300n)],
        ["/tmp/feature /sub", stubInfo("Directory", 1n, 301n)],
        ["/tmp/feature", stubInfo("Directory", 1n, 302n)],
        ["/tmp/feature/sub", stubInfo("Directory", 1n, 303n)],
        // Symlink entry vs external target and multi-hop alias traversing the link.
        ["/tmp/wt", stubInfo("Directory", 1n, 400n)],
        ["/tmp/wt/link", stubInfo("SymbolicLink", 1n, 401n)],
        ["/tmp/WT/LINK", stubInfo("SymbolicLink", 1n, 401n)],
        ["/tmp/other", stubInfo("Directory", 1n, 403n)],
        ["/tmp/other/alias", stubInfo("SymbolicLink", 1n, 404n)],
        ["/tmp/external", stubInfo("Directory", 1n, 402n)],
      ]);
      const links = new Map<string, string>([
        ["/tmp/wt/link", "/tmp/external"],
        ["/tmp/WT/LINK", "/tmp/external"],
        ["/tmp/other/alias", "/tmp/wt/link"],
      ]);
      const resolveChain = (target: string) => {
        let current = target;
        while (links.has(current)) current = links.get(current)!;
        return current;
      };
      const stubFs = FileSystem.makeNoop({
        realPath: (target) => Effect.succeed(resolveChain(target)),
        readLink: (target) => {
          const linked = links.get(target);
          return linked === undefined ? stubNotFound("readLink", target) : Effect.succeed(linked);
        },
        lstat: (target) => {
          const info = inodes.get(target);
          return info === undefined ? stubNotFound("lstat", target) : Effect.succeed(info);
        },
        stat: (target) => {
          const resolved = resolveChain(target);
          const info = inodes.get(resolved);
          return info === undefined ? stubNotFound("stat", target) : Effect.succeed(info);
        },
      });

      // 1) Trailing whitespace is preserved: "/tmp/feature " contains "/tmp/feature /sub" but not "/tmp/feature/sub".
      assert.equal(
        (yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/feature ", followLeafSymlink: true }],
          [{ title: "spaced", workspaceRoot: "/tmp/feature /sub" }],
          "linux",
        ))?.title,
        "spaced",
      );
      assert.isNull(
        yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/feature ", followLeafSymlink: true }],
          [{ title: "sibling", workspaceRoot: "/tmp/feature/sub" }],
          "linux",
        ),
      );

      // 2) Case-insensitive volume matches via dev:ino even when realPath preserves input casing.
      assert.equal(
        (yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/CaseWorktree", followLeafSymlink: true }],
          [{ title: "lower", workspaceRoot: "/tmp/caseworktree/sub" }],
          "darwin",
        ))?.title,
        "lower",
      );

      // 3) Case-sensitive volume on darwin does NOT false-match distinct dev:ino directories.
      assert.isNull(
        yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/SensWorktree", followLeafSymlink: true }],
          [{ title: "distinct", workspaceRoot: "/tmp/sensworktree/sub" }],
          "darwin",
        ),
      );

      // 4) Non-followed leaf symlink ignores its external referent, matches the link entry itself
      // (even across case), and protects a multi-hop alias traversing through that link.
      assert.isNull(
        yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/wt/link", followLeafSymlink: false }],
          [{ title: "external", workspaceRoot: "/tmp/external" }],
          "darwin",
        ),
      );
      assert.equal(
        (yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/wt/link", followLeafSymlink: false }],
          [{ title: "link-alias", workspaceRoot: "/tmp/WT/LINK" }],
          "darwin",
        ))?.title,
        "link-alias",
      );
      assert.equal(
        (yield* findProjectInsideWorkspaceTargets(
          stubFs,
          path,
          [{ path: "/tmp/wt/link", followLeafSymlink: false }],
          [{ title: "multi-hop", workspaceRoot: "/tmp/other/alias" }],
          "darwin",
        ))?.title,
        "multi-hop",
      );

      // 5) sameWorkspacePath matches same dev:ino across differing case, rejects distinct dev:ino
      // on darwin and case-sensitive win32, and respects followRightLeafSymlink: false.
      assert.isTrue(
        yield* sameWorkspacePath(stubFs, path, "/tmp/CaseWorktree", "/tmp/caseworktree", "darwin"),
      );
      assert.isFalse(
        yield* sameWorkspacePath(stubFs, path, "/tmp/SensWorktree", "/tmp/sensworktree", "darwin"),
      );
      assert.isTrue(
        yield* sameWorkspacePath(stubFs, path, "/tmp/CaseWorktree", "/tmp/caseworktree", "win32"),
      );
      assert.isFalse(
        yield* sameWorkspacePath(stubFs, path, "/tmp/SensWorktree", "/tmp/sensworktree", "win32"),
      );
      assert.isFalse(
        yield* sameWorkspacePath(stubFs, path, "/tmp/external", "/tmp/wt/link", "darwin", {
          followRightLeafSymlink: false,
        }),
      );
      assert.isTrue(
        yield* sameWorkspacePath(stubFs, path, "/tmp/WT/LINK", "/tmp/wt/link", "darwin", {
          followRightLeafSymlink: false,
        }),
      );
    }).pipe(Effect.provide(NodePath.layerPosix)),
);
