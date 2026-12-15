import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as BrokerClient from "./BrokerClient.ts";
import * as BrokerSupervisor from "./BrokerSupervisor.ts";
import * as SecretBrokerBinary from "./SecretBrokerBinary.ts";

function startMockStatusBroker(
  socketPath: string,
  statusPayload: Record<string, unknown>,
): Promise<NodeNet.Server> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer((conn) => {
      let buf = Buffer.alloc(0);
      conn.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.byteLength < 4) return;
        const len = buf.readUInt32BE(0);
        if (buf.byteLength < 4 + len) return;
        const req = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as { id: number };
        const body = Buffer.from(JSON.stringify({ v: 1, id: req.id, ok: statusPayload }), "utf8");
        const frame = Buffer.allocUnsafe(4 + body.byteLength);
        frame.writeUInt32BE(body.byteLength, 0);
        body.copy(frame, 4);
        conn.end(frame);
      });
    });
    server.on("error", reject);
    server.listen(socketPath, () => resolve(server));
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Buffer.from(digest).toString("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("BrokerSupervisor", () => {
  it.effect(
    "adopts a running Tier B isolated broker and detects bundled binary SHA-256 drift",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-sup-iso-" });
        const isoSock = path.join(dir, "isolated.sock");
        const fakeBrokerBin = path.join(dir, "onicode-broker");
        const binBytes = Buffer.from("#!/bin/sh\nexit 0\n", "utf8");
        const bundledSha = yield* Effect.promise(() => sha256Hex(binBytes));
        yield* fs.writeFile(fakeBrokerBin, binBytes);
        yield* fs.chmod(fakeBrokerBin, 0o755);

        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockStatusBroker(isoSock, {
              version: "0.1.0",
              protocolVersion: 1,
              mode: "isolated",
              devMode: false,
              binarySha256: "0".repeat(64),
              brokerId: "iso-broker",
              activeLeaseCount: 0,
              overnightPassCount: 0,
              overnightPassIds: [],
              unattendedSuspended: false,
              approverCount: 1,
              auditCount: 1,
              auditHeadHex: "aa",
            }),
          ),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        assert.isDefined(server);

        const testLayer = BrokerClient.layer.pipe(
          Layer.provideMerge(
            BrokerSupervisor.layerWithOptions({
              autoStart: false,
              isolatedSocketCandidates: [isoSock],
            }),
          ),
          Layer.provideMerge(SecretBrokerBinary.layer),
          Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
          Layer.provideMerge(
            Layer.succeed(HostProcess.Environment, {
              ONICODE_BROKER_PATH: fakeBrokerBin,
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        const result = yield* Effect.gen(function* () {
          const supervisor = yield* BrokerSupervisor.BrokerSupervisor;
          const snap = yield* supervisor.ensureReady;
          const client = yield* BrokerClient.BrokerClient;
          const status = yield* client.status;
          return { snap, status };
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(result.snap.mode, "isolated");
        assert.strictEqual(result.snap.socketPath, isoSock);
        assert.strictEqual(result.snap.bundledBinarySha256, bundledSha);
        assert.isTrue(result.snap.upgradeRecommended);
        assert.isNull(result.snap.managedPid);
        assert.isTrue(result.status.available);
        assert.strictEqual(result.status.brokerId, "iso-broker");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never silently connects to a $TMPDIR dev broker socket unless ONICODE_BROKER_DEV=1",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        const devDir = path.join(NodeOS.tmpdir(), `onicode-broker-dev-${uid}`);
        const devSock = path.join(devDir, "control.sock");
        // Skip creating if another real dev broker is already listening on this host.
        if (yield* fs.exists(devSock).pipe(Effect.orElseSucceed(() => false))) return;

        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-nodev-" });
        yield* fs.makeDirectory(devDir, { recursive: true });
        yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockStatusBroker(devSock, {
              version: "0.1.0",
              devMode: true,
              brokerId: "dev-trap",
              activeLeaseCount: 0,
              overnightPassCount: 0,
              overnightPassIds: [],
              unattendedSuspended: false,
              approverCount: 0,
              auditCount: 0,
              auditHeadHex: "",
            }),
          ),
          (srv) =>
            Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))).pipe(
              Effect.ensuring(fs.remove(devSock, { force: true }).pipe(Effect.ignore)),
            ),
        );

        const withoutOptIn = yield* Effect.gen(function* () {
          const client = yield* BrokerClient.BrokerClient;
          return yield* client.status;
        }).pipe(
          Effect.provide(
            BrokerClient.layer.pipe(
              Layer.provide(
                BrokerSupervisor.layerWithOptions({
                  autoStart: false,
                  isolatedSocketCandidates: [path.join(dir, "missing.sock")],
                }),
              ),
              Layer.provide(SecretBrokerBinary.layer),
              Layer.provide(ServerConfig.layerTest(dir, dir)),
              Layer.provide(Layer.succeed(HostProcess.Environment, {})),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        // Should not pick up the dev-trap socket when ONICODE_BROKER_DEV is not set.
        assert.notStrictEqual(withoutOptIn.brokerId, "dev-trap");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "starts a real Rust managed broker, serves status over UDS, and stops cleanly on scope close",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoBrokerCandidates = [
          path.resolve(
            import.meta.dirname,
            "../../../../native/onicode-broker/target/release/onicode-broker",
          ),
          path.resolve(
            import.meta.dirname,
            "../../../../native/onicode-broker/target/debug/onicode-broker",
          ),
        ];
        let brokerBin: string | undefined;
        for (const candidate of repoBrokerCandidates) {
          if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
            brokerBin = candidate;
            break;
          }
        }
        if (brokerBin === undefined) {
          return;
        }

        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-live-managed-" });

        const supervisorScope = yield* Scope.make();
        let managedPid: number | null = null;
        try {
          const liveLayer = BrokerClient.layer.pipe(
            Layer.provideMerge(
              BrokerSupervisor.layerWithOptions({
                autoStart: false,
                isolatedSocketCandidates: [path.join(dir, "no-isolated.sock")],
              }),
            ),
            Layer.provideMerge(SecretBrokerBinary.layer),
            Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
            Layer.provideMerge(
              Layer.succeed(HostProcess.Environment, {
                ONICODE_BROKER_PATH: brokerBin,
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );

          const services = yield* Layer.buildWithScope(liveLayer, supervisorScope);
          const { snap, status } = yield* Effect.gen(function* () {
            const supervisor = yield* BrokerSupervisor.BrokerSupervisor;
            const snap = yield* supervisor.ensureReady;
            const client = yield* BrokerClient.BrokerClient;
            const status = yield* client.status;
            return { snap, status };
          }).pipe(Effect.provide(services));

          assert.strictEqual(snap.mode, "managed");
          assert.isNotNull(snap.socketPath);
          assert.isNotNull(snap.managedPid);
          managedPid = snap.managedPid;
          assert.isTrue(isPidAlive(managedPid!));
          assert.isTrue(status.available);
          assert.isFalse(status.devMode);
          assert.strictEqual(snap.runningProtocolVersion, 1);
        } finally {
          yield* Scope.close(supervisorScope, Exit.void);
        }

        // Verify SIGTERM teardown completes and leaves no orphan process behind.
        if (managedPid !== null) {
          const pidToCheck = managedPid;
          yield* Effect.promise(() =>
            expect.poll(() => isPidAlive(pidToCheck), { timeout: 2_000 }).toBe(false),
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "returns quickly when a managed broker binary exits immediately without blocking for the readiness timeout",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-fastfail-" });
        const failingBin = path.join(dir, "onicode-broker");
        yield* fs.writeFileString(failingBin, "#!/bin/sh\necho 'boom' >&2\nexit 42\n");
        yield* fs.chmod(failingBin, 0o755);

        const supervisorScope = yield* Scope.make();
        try {
          const failLayer = BrokerSupervisor.layerWithOptions({
            autoStart: false,
            isolatedSocketCandidates: [path.join(dir, "missing.sock")],
          }).pipe(
            Layer.provideMerge(SecretBrokerBinary.layer),
            Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
            Layer.provideMerge(
              Layer.succeed(HostProcess.Environment, { ONICODE_BROKER_PATH: failingBin }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
          const services = yield* Layer.buildWithScope(failLayer, supervisorScope);
          const snapOpt = yield* Effect.gen(function* () {
            const sup = yield* BrokerSupervisor.BrokerSupervisor;
            return yield* sup.ensureReady;
          }).pipe(Effect.provide(services), Effect.timeoutOption(Duration.millis(2_500)));

          assert.isTrue(Option.isSome(snapOpt));
          if (Option.isSome(snapOpt)) {
            assert.strictEqual(snapOpt.value.mode, "unavailable");
            assert.isTrue(snapOpt.value.lastError?.includes("boom") ?? false);
          }
        } finally {
          yield* Scope.close(supervisorScope, Exit.void);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "auto-starts by default on macOS/Linux when env is unset and respects ONICODE_SECRET_BROKER_ENABLED=0 opt-out",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-default-on-" });
        const markerFile = path.join(dir, "spawned.marker");
        const fakeBin = path.join(dir, "onicode-broker");
        yield* fs.writeFileString(fakeBin, `#!/bin/sh\necho started >> "${markerFile}"\nexit 1\n`);
        yield* fs.chmod(fakeBin, 0o755);

        // With ONICODE_SECRET_BROKER_ENABLED=0, neither layer init nor explicit ensureReady spawns.
        const optOutScope = yield* Scope.make();
        try {
          const optOutLayer = BrokerSupervisor.layerWithOptions({
            isolatedSocketCandidates: [path.join(dir, "missing.sock")],
          }).pipe(
            Layer.provideMerge(SecretBrokerBinary.layer),
            Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
            Layer.provideMerge(
              Layer.succeed(HostProcess.Environment, {
                ONICODE_BROKER_PATH: fakeBin,
                ONICODE_SECRET_BROKER_ENABLED: "0",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
          const optOutServices = yield* Layer.buildWithScope(optOutLayer, optOutScope);
          const optOutSnap = yield* Effect.gen(function* () {
            const sup = yield* BrokerSupervisor.BrokerSupervisor;
            return yield* sup.ensureReady;
          }).pipe(Effect.provide(optOutServices));
          assert.strictEqual(optOutSnap.mode, "unavailable");
          assert.isFalse(yield* fs.exists(markerFile).pipe(Effect.orElseSucceed(() => false)));
        } finally {
          yield* Scope.close(optOutScope, Exit.void);
        }

        // With default env (unset), layer initialization auto-starts in the background.
        const defaultScope = yield* Scope.make();
        try {
          const defaultLayer = BrokerSupervisor.layerWithOptions({
            isolatedSocketCandidates: [path.join(dir, "missing.sock")],
          }).pipe(
            Layer.provideMerge(SecretBrokerBinary.layer),
            Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
            Layer.provideMerge(
              Layer.succeed(HostProcess.Environment, {
                ONICODE_BROKER_PATH: fakeBin,
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
          yield* Layer.buildWithScope(defaultLayer, defaultScope);
          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  try {
                    const { existsSync } = await import("node:fs");
                    return existsSync(markerFile);
                  } catch {
                    return false;
                  }
                },
                { timeout: 2_000 },
              )
              .toBe(true),
          );
        } finally {
          yield* Scope.close(defaultScope, Exit.void);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "adopts a live managed broker socket owned by another server without unlinking it on re-probe or scope close",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({
          directory: "/tmp",
          prefix: "oni-adopt-",
        });
        const managedDir = path.join(dir, "userdata", "broker");
        const managedSock = path.join(managedDir, "control.sock");
        yield* fs.makeDirectory(managedDir, { recursive: true, mode: 0o700 });

        const fakeBin = path.join(dir, "onicode-broker");
        const spawnMarker = path.join(dir, "should-not-spawn.marker");
        yield* fs.writeFileString(fakeBin, `#!/bin/sh\necho spawned > "${spawnMarker}"\nexit 1\n`);
        yield* fs.chmod(fakeBin, 0o755);

        const externalServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockStatusBroker(managedSock, {
              version: "0.2.0",
              protocolVersion: 1,
              mode: "managed",
              devMode: false,
              brokerId: "other-server-broker",
              activeLeaseCount: 0,
              overnightPassCount: 0,
              overnightPassIds: [],
              unattendedSuspended: false,
              approverCount: 1,
              auditCount: 2,
              auditHeadHex: "bb",
            }),
          ),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        assert.isDefined(externalServer);

        const supervisorScope = yield* Scope.make();
        try {
          const testLayer = BrokerClient.layer.pipe(
            Layer.provideMerge(
              BrokerSupervisor.layerWithOptions({
                autoStart: false,
                isolatedSocketCandidates: [path.join(dir, "missing-isolated.sock")],
              }),
            ),
            Layer.provideMerge(SecretBrokerBinary.layer),
            Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
            Layer.provideMerge(
              Layer.succeed(HostProcess.Environment, { ONICODE_BROKER_PATH: fakeBin }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
          const services = yield* Layer.buildWithScope(testLayer, supervisorScope);
          yield* Effect.gen(function* () {
            const sup = yield* BrokerSupervisor.BrokerSupervisor;
            const first = yield* sup.ensureReady;
            assert.strictEqual(first.mode, "managed");
            assert.strictEqual(first.socketPath, managedSock);
            assert.isNull(first.managedPid);

            // Second ensureReady must re-probe and keep the external socket intact.
            const second = yield* sup.ensureReady;
            assert.strictEqual(second.mode, "managed");
            assert.strictEqual(second.socketPath, managedSock);
            assert.isNull(second.managedPid);

            const client = yield* BrokerClient.BrokerClient;
            const status = yield* client.status;
            assert.isTrue(status.available);
            assert.strictEqual(status.brokerId, "other-server-broker");
          }).pipe(Effect.provide(services));
        } finally {
          yield* Scope.close(supervisorScope, Exit.void);
        }

        // External server's live socket must still exist after this supervisor shuts down,
        // and our fake broker binary must never have been spawned.
        assert.isTrue(yield* fs.exists(managedSock).pipe(Effect.orElseSucceed(() => false)));
        assert.isFalse(yield* fs.exists(spawnMarker).pipe(Effect.orElseSucceed(() => false)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
