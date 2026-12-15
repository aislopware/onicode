import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerServerConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "oni-secret-store-test-" });

const layerServerSecretStore = () => Layer.provide(ServerSecretStore.layer, layerServerConfig());

const layerConcurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return {
      ...fileSystem,
      readFile: (path) =>
        /[\\/]session-signing-key\.bin$/.test(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem.readFile(path);
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: String(path),
                    description: "Secret file does not exist yet.",
                  });
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerConcurrentCreateSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentReadMissFileSystem),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerSecretStore.layer", (it) => {
  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      assert.deepEqual(Array.from(second), Array.from(first));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("refuses a name that would leave the secrets directory", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const value = new TextEncoder().encode("planted");
      for (const name of ["marker-x/../session-signing-key", "marker-x\\..\\session-signing-key"]) {
        for (const write of [secretStore.create, secretStore.set]) {
          assert.equal((yield* write(name, value).pipe(Effect.flip))._tag, "SecretStoreNameError");
        }
        assert.equal((yield* secretStore.get(name).pipe(Effect.flip))._tag, "SecretStoreNameError");
        assert.equal(
          (yield* secretStore.remove(name).pipe(Effect.flip))._tag,
          "SecretStoreNameError",
        );
      }
      assert.isTrue(Option.isNone(yield* secretStore.get("session-signing-key")));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("replaces an empty persisted secret with a fresh random one", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      yield* secretStore.set("session-signing-key", new Uint8Array());

      const secret = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const persisted = yield* secretStore.get("session-signing-key");

      assert.equal(secret.byteLength, 32);
      assert.deepEqual(Array.from(Option.getOrThrow(persisted)), Array.from(secret));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");
      const persistedBytes = Option.getOrThrow(persisted);

      assert.deepEqual(Array.from(first), Array.from(persistedBytes));
      assert.deepEqual(Array.from(second), Array.from(persistedBytes));
    }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
  );

  it.effect(
    "caches positive and negative reads in memory, returns defensive copies, and invalidates on write/remove",
    () =>
      Effect.gen(function* () {
        const readCountRef = yield* Ref.make(0);
        const countingFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const base = yield* FileSystem.FileSystem;
            return {
              ...base,
              readFile: (filePath) =>
                Ref.update(readCountRef, (n) => n + 1).pipe(
                  Effect.andThen(base.readFile(filePath)),
                ),
            } satisfies FileSystem.FileSystem;
          }),
        );
        const layer = ServerSecretStore.layer.pipe(
          Layer.provide(layerServerConfig()),
          Layer.provideMerge(countingFs),
        );

        yield* Effect.gen(function* () {
          const store = yield* ServerSecretStore.ServerSecretStore;
          // Negative read-through cache: only first miss touches disk.
          assert.isTrue(Option.isNone(yield* store.get("missing-key")));
          assert.isTrue(Option.isNone(yield* store.get("missing-key")));
          assert.equal(yield* Ref.get(readCountRef), 1);

          // Set warms cache and returns defensive copies.
          const original = new Uint8Array([1, 2, 3, 4]);
          yield* store.set("cached-key", original);
          original[0] = 99;
          const first = Option.getOrThrow(yield* store.get("cached-key"));
          assert.deepEqual(Array.from(first), [1, 2, 3, 4]);
          first[1] = 88;
          const second = Option.getOrThrow(yield* store.get("cached-key"));
          assert.deepEqual(Array.from(second), [1, 2, 3, 4]);
          assert.equal(yield* Ref.get(readCountRef), 1);

          // Remove invalidates cache into cached None without extra disk read.
          yield* store.remove("cached-key");
          assert.isTrue(Option.isNone(yield* store.get("cached-key")));
          assert.equal(yield* Ref.get(readCountRef), 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "does not let a concurrent read started during set poison the cache with stale bytes",
    () =>
      Effect.gen(function* () {
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        const interceptActive = yield* Ref.make(false);

        const raceFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const base = yield* FileSystem.FileSystem;
            return {
              ...base,
              rename: (oldPath, newPath) =>
                Effect.gen(function* () {
                  if (
                    (yield* Ref.get(interceptActive)) &&
                    /[\\/]race-key\.bin$/.test(String(newPath))
                  ) {
                    yield* Deferred.succeed(writeStarted, void 0);
                    yield* Deferred.await(releaseWrite);
                  }
                  return yield* base.rename(oldPath, newPath);
                }),
              readFile: (filePath) =>
                Effect.gen(function* () {
                  if (
                    (yield* Ref.get(interceptActive)) &&
                    /[\\/]race-key\.bin$/.test(String(filePath))
                  ) {
                    const staleBytes = yield* base.readFile(filePath);
                    yield* Deferred.succeed(readStarted, void 0);
                    yield* Deferred.await(releaseRead);
                    return staleBytes;
                  }
                  return yield* base.readFile(filePath);
                }),
            } satisfies FileSystem.FileSystem;
          }),
        );
        const layer = ServerSecretStore.layer.pipe(
          Layer.provide(layerServerConfig()),
          Layer.provideMerge(raceFs),
        );

        yield* Effect.gen(function* () {
          const store = yield* ServerSecretStore.ServerSecretStore;
          const oldVal = new TextEncoder().encode("old-secret");
          const newVal = new TextEncoder().encode("new-secret");
          yield* store.set("race-key", oldVal);

          yield* Ref.set(interceptActive, true);
          // Start set("race-key", newVal) and pause right before atomic rename.
          const setFiber = yield* Effect.forkChild(store.set("race-key", newVal));
          yield* Deferred.await(writeStarted);

          // Start get("race-key") while set is in flight: reads old bytes from disk, then pauses.
          const getFiber = yield* Effect.forkChild(store.get("race-key"));
          yield* Deferred.await(readStarted);

          // Let set finish first, populating cache with newVal.
          yield* Deferred.succeed(releaseWrite, void 0);
          yield* Fiber.join(setFiber);

          // Now let the delayed read finish; it must NOT overwrite cache with oldVal.
          yield* Deferred.succeed(releaseRead, void 0);
          yield* Fiber.join(getFiber);
          yield* Ref.set(interceptActive, false);

          const finalVal = Option.getOrThrow(yield* store.get("race-key"));
          assert.equal(new TextDecoder().decode(finalVal), "new-secret");
        }).pipe(Effect.provide(layer));
      }),
  );
});
