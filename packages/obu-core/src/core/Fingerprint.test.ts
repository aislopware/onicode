// oxlint-disable effecttsgo/node-builtin-import -- The test owns a temporary home directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OBU_WORKER_PROTOCOL } from "../rpc/schemas.ts";
import * as Fingerprint from "./Fingerprint.ts";
import * as ObuPaths from "./ObuPaths.ts";
import * as SecureFs from "./SecureFs.ts";
import * as WorkerConfig from "./WorkerConfig.ts";

const env = (proxy?: string, timezone?: string, locale?: string): Fingerprint.FingerprintEnv => ({
  proxy,
  timezone,
  locale,
});

describe("storedSeed", () => {
  it("keeps a stored seed as a 32-bit odd number", () => {
    assert.strictEqual(Fingerprint.storedSeed({ seed: 6 }), 7);
    assert.strictEqual(Fingerprint.storedSeed({ seed: 2 ** 32 }), 1);
    assert.strictEqual(Fingerprint.storedSeed({ seed: 2 ** 32 - 1 }), 2 ** 32 - 1);
  });

  it("rejects a seed that is not a non-negative integer", () => {
    for (const seed of [-1, 1.5, "7", null])
      assert.strictEqual(Fingerprint.storedSeed({ seed }), undefined);
    assert.strictEqual(Fingerprint.storedSeed({}), undefined);
  });
});

describe("updatedFingerprint", () => {
  it("keeps unset fields, drops empty ones and replaces set ones", () => {
    const stored = { seed: 7, proxy: "http://a:1", timezone: "Asia/Ho_Chi_Minh", locale: "vi-VN" };
    assert.deepStrictEqual(Fingerprint.updatedFingerprint(stored, 7, env(undefined, "", "en-US")), {
      seed: 7,
      proxy: "http://a:1",
      locale: "en-US",
    });
  });

  it("starts a fresh record without empty fields", () => {
    assert.deepStrictEqual(Fingerprint.freshFingerprint(9, env("", "UTC")), {
      seed: 9,
      timezone: "UTC",
    });
  });
});

describe("driftWarnings", () => {
  it("warns about a changed proxy without its credentials", () => {
    const warnings = Fingerprint.driftWarnings(
      { seed: 1, proxy: "http://olduser:oldpass@old.example:8080" },
      env("http://newuser:newpass@new.example:3128"),
    );
    assert.strictEqual(warnings.length, 1);
    const [warning = ""] = warnings;
    assert.include(warning, "old.example:8080");
    assert.include(warning, "new.example:3128");
    for (const secret of ["olduser", "oldpass", "newuser", "newpass"])
      assert.notInclude(warning, secret);
  });

  it("warns about timezone and locale only when they changed to a set value", () => {
    const stored = { seed: 1, timezone: "UTC", locale: "en-US" };
    assert.deepStrictEqual(Fingerprint.driftWarnings(stored, env(undefined, "UTC", "")), []);
    assert.strictEqual(
      Fingerprint.driftWarnings(stored, env(undefined, "Asia/Tokyo", "ja-JP")).length,
      2,
    );
  });
});

describe("Fingerprint", () => {
  const tempHome = Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "obu-fingerprint-"))),
    (home) => Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );

  const layerFor = (home: string, environment: Record<string, string>) =>
    Fingerprint.layer.pipe(
      Layer.provide(
        Layer.mergeAll(ObuPaths.layer, SecureFs.layer).pipe(
          Layer.provideMerge(
            WorkerConfig.layer(
              {
                protocol: OBU_WORKER_PROTOCOL,
                buildHash: "test",
                home,
                sessionName: "t1",
                target: "isolated",
                noActivate: true,
              },
              environment,
            ),
          ),
        ),
      ),
    );

  const seedIn = (home: string, environment: Record<string, string> = {}) =>
    Effect.gen(function* () {
      return (yield* Fingerprint.Fingerprint).seed;
    }).pipe(Effect.provide(layerFor(home, environment)));

  const readRecord = (file: string) =>
    Effect.promise(() => NodeFSP.readFile(file, "utf8")).pipe(
      Effect.map((text): unknown => JSON.parse(text)),
    );

  it.live("keeps the seed across sessions in a private file", () =>
    Effect.gen(function* () {
      const home = yield* tempHome;
      const file = NodePath.join(home, ".fingerprint.json");
      const seed = yield* seedIn(home, { OBU_TZ: "UTC" });
      assert.strictEqual(seed % 2, 1);
      assert.deepStrictEqual(yield* readRecord(file), { seed, timezone: "UTC" });
      if ((yield* HostProcess.Platform) !== "win32") {
        const mode = (yield* Effect.promise(() => NodeFSP.stat(file))).mode & 0o777;
        assert.strictEqual(mode, 0o600);
      }
      assert.strictEqual(yield* seedIn(home, { OBU_LOCALE: "vi-VN" }), seed);
      assert.deepStrictEqual(yield* readRecord(file), { seed, timezone: "UTC", locale: "vi-VN" });
    }),
  );

  it.live("regenerates a corrupt file", () =>
    Effect.gen(function* () {
      const home = yield* tempHome;
      const file = NodePath.join(home, ".fingerprint.json");
      yield* Effect.promise(() => NodeFSP.writeFile(file, "{not json", { mode: 0o600 }));
      const seed = yield* seedIn(home);
      assert.deepStrictEqual(yield* readRecord(file), { seed });
    }),
  );
});
