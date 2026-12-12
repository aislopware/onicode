// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise real filesystem locks, copy rules and orphan reaping in temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import { OBU_WORKER_PROTOCOL } from "../rpc/schemas.ts";
import {
  CLONE_EXTRA_SKIP,
  IMPORT_MARKER,
  MAX_COPY_DEPTH,
  copyProfile,
  readImportGeneration,
  removeTree,
  swapIntoTemplate,
} from "./copy.ts";
import { HTTP_CACHE_SLOTS, acquireHttpCacheSlot } from "./httpCacheSlots.ts";
import {
  DEFAULT_STALE_MS,
  acquireLock,
  acquireTemplateLock,
  isLockStale,
  parseLockContent,
} from "./locks.ts";
import * as OrphanReaper from "./OrphanReaper.ts";
import * as ProfileManager from "./ProfileManager.ts";

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "obu-profile-test-"))),
      (dir) => removeTree(dir),
    ).pipe(Effect.flatMap(use)),
  );

const makeProfileLayer = (home: string, env: Record<string, string> = {}) => {
  const configLayer = WorkerConfig.layer(
    {
      protocol: OBU_WORKER_PROTOCOL,
      buildHash: "test",
      home,
      sessionName: "s1",
      target: "isolated",
      noActivate: true,
    },
    env,
  );
  const pathsLayer = ObuPaths.layer.pipe(Layer.provide(configLayer));
  const baseDeps = Layer.mergeAll(configLayer, pathsLayer, SecureFs.layer);
  const reaperLayer = OrphanReaper.layer.pipe(Layer.provideMerge(baseDeps));
  return ProfileManager.layer.pipe(Layer.provideMerge(reaperLayer));
};

describe("profile O_EXCL locks", () => {
  it("parses lock content and computes staleness rules", () => {
    assert.deepStrictEqual(parseLockContent("12345 1700000000\n"), {
      pid: 12345,
      timestampSecs: 1700000000,
    });
    assert.deepStrictEqual(parseLockContent("42\n"), { pid: 42, timestampSecs: undefined });
    assert.strictEqual(parseLockContent("garbage"), undefined);

    assert.isTrue(
      isLockStale({
        content: "99999 1000\n",
        mtimeMs: 1_000_000,
        nowMs: 1_005_000,
        staleMs: DEFAULT_STALE_MS,
        unparseableStaleMs: DEFAULT_STALE_MS,
        supersedeSelf: false,
        selfPid: 100,
        pidAlive: () => false,
      }),
    );

    // Live PID never expires when staleMs is null (HTTP cache claims).
    assert.isFalse(
      isLockStale({
        content: "200 1000\n",
        mtimeMs: 1_000_000,
        nowMs: 9_999_999_000,
        staleMs: null,
        unparseableStaleMs: DEFAULT_STALE_MS,
        supersedeSelf: false,
        selfPid: 100,
        pidAlive: () => true,
      }),
    );

    // Live PID expires after TTL when staleMs is set.
    assert.isTrue(
      isLockStale({
        content: "200 1000\n",
        mtimeMs: 1_000_000,
        nowMs: 1_000_000 + DEFAULT_STALE_MS,
        staleMs: DEFAULT_STALE_MS,
        unparseableStaleMs: DEFAULT_STALE_MS,
        supersedeSelf: false,
        selfPid: 100,
        pidAlive: () => true,
      }),
    );
  });

  it.effect("enforces O_EXCL contention, reclaims dead PID, and releases on scope exit", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const lockPath = NodePath.join(dir, ".test.lock");
        const alive = new Set<number>([1001, 1002]);
        const pidAlive = (pid: number) => alive.has(pid);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* acquireLock(lockPath, { pid: 1001, pidAlive });
            assert.isDefined(first);

            // Second live holder is blocked while first is alive and fresh.
            const blocked = yield* acquireLock(lockPath, { pid: 1002, pidAlive });
            assert.isUndefined(blocked);

            // Simulate first holder dying; second holder reclaims the stale lock.
            alive.delete(1001);
            const reclaimed = yield* acquireLock(lockPath, { pid: 1002, pidAlive });
            assert.isDefined(reclaimed);
            assert.strictEqual(reclaimed.pid, 1002);
          }),
        );

        // Lock file removed on scope close.
        const exists = yield* Effect.promise(() =>
          NodeFSP.lstat(lockPath)
            .then(() => true)
            .catch(() => false),
        );
        assert.isFalse(exists);
      }),
    ),
  );

  it.effect("reclaims live-PID template lock once TTL expires via TestClock", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const alwaysAlive = () => true;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* acquireTemplateLock(dir, { pid: 2001, pidAlive: alwaysAlive });
            assert.isDefined(first);

            const contender = yield* acquireTemplateLock(dir, { pid: 2002, pidAlive: alwaysAlive });
            assert.isUndefined(contender);

            yield* TestClock.adjust(Duration.millis(DEFAULT_STALE_MS + 1_000));

            const reclaimed = yield* acquireTemplateLock(dir, { pid: 2002, pidAlive: alwaysAlive });
            assert.isDefined(reclaimed);
            assert.strictEqual(reclaimed.pid, 2002);
          }),
        );
      }),
    ),
  );
});

describe("profile copy rules", () => {
  it.effect(
    "enforces SKIP_ON_COPY, CLONE_EXTRA_SKIP, symlink skipping, MAX_COPY_DEPTH, and critical tracking",
    () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const fs = yield* SecureFs.SecureFs;
          const src = NodePath.join(dir, "src");
          const dst = NodePath.join(dir, "dst");
          yield* fs.createDirAll(NodePath.join(src, "Default"));
          yield* fs.createDirAll(NodePath.join(src, "Cache"));
          yield* fs.createDirAll(NodePath.join(src, "Sessions"));

          yield* fs.writeFile(NodePath.join(src, "Local State"), '{"profile":{}}');
          yield* fs.writeFile(NodePath.join(src, "Default", "Cookies"), "sqlite-bytes");
          yield* fs.writeFile(NodePath.join(src, "Default", "Preferences"), '{"ok":true}');
          yield* fs.writeFile(NodePath.join(src, "SingletonLock"), "host-123");
          yield* fs.writeFile(NodePath.join(src, "Cache", "entry"), "cached");
          yield* fs.writeFile(NodePath.join(src, "Sessions", "Session_1"), "tab");

          // Plant a symlink that must not be followed or copied.
          yield* Effect.promise(() =>
            NodeFSP.symlink(NodePath.join(src, "Local State"), NodePath.join(src, "linked-secret")),
          );

          // Build a directory chain deeper than MAX_COPY_DEPTH.
          let deep = src;
          for (let i = 0; i <= MAX_COPY_DEPTH + 1; i += 1) {
            deep = NodePath.join(deep, `d${i}`);
          }
          yield* fs.createDirAll(deep);
          yield* fs.writeFile(NodePath.join(deep, "too-deep.txt"), "nope");

          const report = yield* copyProfile(src, dst, fs, CLONE_EXTRA_SKIP);

          assert.isTrue(report.copiedCookies);
          assert.deepStrictEqual(report.failedCritical, []);
          assert.isAbove(report.truncatedDirs, 0);
          assert.isDefined(report.firstTruncated);

          assert.isDefined(yield* fs.lstat(NodePath.join(dst, "Local State")));
          assert.isDefined(yield* fs.lstat(NodePath.join(dst, "Default", "Cookies")));
          assert.isUndefined(yield* fs.lstat(NodePath.join(dst, "SingletonLock")));
          assert.isUndefined(yield* fs.lstat(NodePath.join(dst, "Cache")));
          assert.isUndefined(yield* fs.lstat(NodePath.join(dst, "Sessions")));
          assert.isUndefined(yield* fs.lstat(NodePath.join(dst, "linked-secret")));
        }).pipe(Effect.provide(SecureFs.layer)),
      ),
  );
});

describe("HTTP cache slots", () => {
  it.effect("assigns distinct slots up to capacity and reclaims dead-PID slots", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* SecureFs.SecureFs;
        const alive = new Set<number>([3001, 3002, 3003, 3004, 3005]);
        const pidAlive = (pid: number) => alive.has(pid);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const slots = [];
            for (let i = 0; i < HTTP_CACHE_SLOTS; i += 1) {
              const claimed = yield* acquireHttpCacheSlot(dir, fs, { pid: 3001 + i, pidAlive });
              assert.isDefined(claimed);
              slots.push(claimed);
            }
            assert.deepStrictEqual(
              slots.map((s) => s.slot),
              [0, 1, 2, 3],
            );

            // All 4 slots occupied by live PIDs.
            const exhausted = yield* acquireHttpCacheSlot(dir, fs, { pid: 3005, pidAlive });
            assert.isUndefined(exhausted);

            // Even after advancing clock past TTL, live PID claims do NOT expire.
            yield* TestClock.adjust(Duration.hours(24));
            const stillExhausted = yield* acquireHttpCacheSlot(dir, fs, { pid: 3005, pidAlive });
            assert.isUndefined(stillExhausted);

            // Kill slot 1 holder -> reclaimed immediately.
            alive.delete(3002);
            const reclaimed = yield* acquireHttpCacheSlot(dir, fs, { pid: 3005, pidAlive });
            assert.isDefined(reclaimed);
            assert.strictEqual(reclaimed.slot, 1);
          }),
        );
      }).pipe(Effect.provide(SecureFs.layer)),
    ),
  );
});

describe("OrphanReaper and ProfileManager", () => {
  it.effect("restores interrupted swaps and syncs back dead sess-<pid> directories", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* SecureFs.SecureFs;
        const reaper = yield* OrphanReaper.OrphanReaper;

        // 1. Interrupted swap: .profile.old exists while profile is missing.
        yield* fs.createDirAll(NodePath.join(dir, ".profile.old"));
        yield* fs.writeFile(NodePath.join(dir, ".profile.old", "Preferences"), '{"restored":true}');
        yield* fs.createDirAll(NodePath.join(dir, ".profile.sync"));
        yield* fs.writeFile(NodePath.join(dir, ".profile.sync", "junk"), "x");

        // 2. Dead orphan session with newer cookies.
        const deadSess = NodePath.join(dir, "profiles", "sess-999999");
        yield* fs.createDirAll(NodePath.join(deadSess, "Default"));
        yield* fs.writeFile(NodePath.join(deadSess, "Default", "Cookies"), "fresh-cookies");

        const reaped = yield* reaper.reapOrphansAt(dir, { pidAlive: () => false });
        assert.strictEqual(reaped, 1);

        // Orphan session removed and synced into template profile.
        assert.isUndefined(yield* fs.lstat(deadSess));
        assert.isUndefined(yield* fs.lstat(NodePath.join(dir, ".profile.old")));
        assert.isUndefined(yield* fs.lstat(NodePath.join(dir, ".profile.sync")));
        const syncedCookies = yield* fs.readFileNoFollow(
          NodePath.join(dir, "profile", "Default", "Cookies"),
        );
        assert.strictEqual(new TextDecoder().decode(syncedCookies), "fresh-cookies");
      }).pipe(Effect.provide(makeProfileLayer(dir))),
    ),
  );

  it.effect(
    "skips sync-back when template import generation changed, and supports warming claim",
    () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const fs = yield* SecureFs.SecureFs;
          const pm = yield* ProfileManager.ProfileManager;

          // Warming claim is O_EXCL one-shot until released.
          assert.isTrue(yield* pm.claimWarming);
          assert.isFalse(yield* pm.claimWarming);
          yield* pm.releaseWarming;
          assert.isTrue(yield* pm.claimWarming);

          // Create a real-browser clone root with gen-1 template.
          const realRoot = NodePath.join(dir, "realbrowser", "chrome_default");
          const templateDir = NodePath.join(realRoot, "template");
          yield* fs.createDirAll(templateDir);
          yield* fs.writeFile(NodePath.join(templateDir, IMPORT_MARKER), "gen-1\n");
          yield* fs.writeFile(NodePath.join(templateDir, "Preferences"), '{"gen":1}');

          yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* pm.createReal(realRoot);
              assert.strictEqual(pm.realRootOfSession(session.dir), realRoot);
              yield* fs.writeFile(
                NodePath.join(session.dir, "Preferences"),
                '{"gen":"session-edit"}',
              );

              // Simulate a fresh template re-import bumping generation to gen-2 while session is running.
              const tmp = NodePath.join(realRoot, "template.tmp");
              yield* fs.createDirAll(tmp);
              yield* fs.writeFile(NodePath.join(tmp, IMPORT_MARKER), "gen-2\n");
              yield* fs.writeFile(NodePath.join(tmp, "Preferences"), '{"gen":2}');
              const swapped = yield* swapIntoTemplate(
                tmp,
                templateDir,
                NodePath.join(realRoot, "template.old"),
                fs,
              );
              assert.isTrue(swapped);
            }),
          );

          // Template must retain gen-2 instead of being overwritten by stale gen-1 session.
          assert.strictEqual(yield* readImportGeneration(templateDir, fs), "gen-2");
          const prefs = new TextDecoder().decode(
            yield* fs.readFileNoFollow(NodePath.join(templateDir, "Preferences")),
          );
          assert.strictEqual(prefs, '{"gen":2}');
        }).pipe(Effect.provide(makeProfileLayer(dir))),
      ),
  );
});
