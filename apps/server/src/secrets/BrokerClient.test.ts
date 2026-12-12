import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as BrokerClient from "./BrokerClient.ts";

function startMockBrokerServer(
  socketPath: string,
  handler: (
    method: string,
    params: Record<string, unknown>,
  ) => { ok?: unknown; err?: { code: string; message: string } },
): Promise<NodeNet.Server> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer((conn) => {
      let buf = Buffer.alloc(0);
      conn.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.byteLength < 4) return;
        const len = buf.readUInt32BE(0);
        if (buf.byteLength < 4 + len) return;
        const req = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as {
          id: number;
          method: string;
          params: Record<string, unknown>;
        };
        const res = handler(req.method, req.params);
        const body = Buffer.from(JSON.stringify({ v: 1, id: req.id, ...res }), "utf8");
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

describe("BrokerClient", () => {
  it.effect("returns available: false when no broker socket exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-missing-" });
      const missingSock = path.join(dir, "control.sock");
      const st = yield* Effect.gen(function* () {
        const client = yield* BrokerClient.BrokerClient;
        return yield* client.status;
      }).pipe(Effect.provide(BrokerClient.layerForSocket(missingSock)));
      assert.isFalse(st.available);
      assert.strictEqual(st.activeLeaseCount, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "communicates over length-prefixed UDS JSON-RPC for status, descriptors, decisions, and sealed fetch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-test-" });
        const sock = path.join(dir, "control.sock");
        const seenMethods: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockBrokerServer(sock, (method, params) => {
              seenMethods.push(method);
              switch (method) {
                case "status":
                  return {
                    ok: {
                      version: "0.1.0",
                      devMode: true,
                      brokerId: "broker-test",
                      activeLeaseCount: 1,
                      overnightPassCount: 1,
                      overnightPassIds: ["pass_abc"],
                      unattendedSuspended: false,
                      approverCount: 1,
                      auditCount: 3,
                      auditHeadHex: "deadbeef",
                    },
                  };
                case "lease.list":
                  return {
                    ok: {
                      grants: [
                        {
                          grantId: "g_abc",
                          itemLabel: "env: Cloudflare",
                          threadId: "t-1",
                          unattended: false,
                          hosts: ["api.cloudflare.com"],
                          fieldNames: ["CF_USER_API_KEY"],
                          createdAt: 1700000000,
                          expiresAt: 1999999999,
                          requestsUsed: 2,
                          maxRequests: 20,
                        },
                      ],
                    },
                  };
                case "grant.request":
                  assert.isTrue(Array.isArray(params.items) && params.items.length === 1);
                  return {
                    ok: {
                      requestId: "req-1",
                      signedDescriptorB64: "c2lnbmVk",
                      descHashHex: "abcd",
                    },
                  };
                case "relay.push_decision":
                  return {
                    ok: {
                      status: "granted",
                      grantId: "g_abc",
                      expiresAt: 1999999999,
                      env: { CF_USER_API_KEY: "oni_sec_v1_placeholder" },
                    },
                  };
                case "fetch":
                  return {
                    ok: {
                      status: 200,
                      headers: { "content-type": "application/json" },
                      body_b64: Buffer.from(
                        `{"ok":true,"url":"${String(params.url)}"}`,
                        "utf8",
                      ).toString("base64"),
                      scrubbed: true,
                    },
                  };
                default:
                  return { err: { code: "unknown_method", message: `Unknown ${method}` } };
              }
            }),
          ),
          (srv) => Effect.sync(() => srv.close()),
        );
        assert.isDefined(server);

        yield* Effect.gen(function* () {
          const client = yield* BrokerClient.BrokerClient;
          const st = yield* client.status;
          assert.isTrue(st.available);
          assert.strictEqual(st.brokerId, "broker-test");
          assert.strictEqual(st.activeLeaseCount, 1);
          assert.deepStrictEqual(st.overnightPassIds, ["pass_abc"]);

          const listed = yield* client.listGrants;
          assert.strictEqual(listed.grants.length, 1);
          assert.strictEqual(listed.grants[0]?.grantId, "g_abc");
          assert.deepStrictEqual(listed.grants[0]?.hosts, ["api.cloudflare.com"]);

          const desc = yield* client.requestDescriptor({
            threadId: "t-1",
            runId: "r-1",
            itemLabel: "env: Cloudflare",
            reason: "Purge cache",
            fields: ["CF_USER_API_KEY"],
            targetHosts: ["api.cloudflare.com"],
            ttlSecs: 57600,
          });
          assert.strictEqual(desc.requestId, "req-1");

          const decided = yield* client.pushDecision({
            requestId: "req-1",
            signedDecisionB64: "ZGVjaXNpb24=",
          });
          assert.strictEqual(decided.status, "granted");
          assert.strictEqual(decided.grantId, "g_abc");

          const fetched = yield* client.fetchSealed({
            grant_id: "g_abc",
            method: "GET",
            url: "https://api.cloudflare.com/client/v4/zones",
          });
          assert.strictEqual(fetched.status, 200);
          assert.isTrue(fetched.scrubbed);
          assert.deepStrictEqual(seenMethods, [
            "status",
            "lease.list",
            "grant.request",
            "relay.push_decision",
            "fetch",
          ]);
        }).pipe(Effect.provide(BrokerClient.layerForSocket(sock)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects immediately when broker closes the UDS connection mid-request", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-broker-close-" });
      const sock = path.join(dir, "control.sock");
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeNet.Server>((resolve, reject) => {
              const srv = NodeNet.createServer((conn) => {
                conn.once("data", () => conn.destroy());
              });
              srv.on("error", reject);
              srv.listen(sock, () => resolve(srv));
            }),
        ),
        (srv) => Effect.sync(() => srv.close()),
      );
      assert.isDefined(server);
      const err = yield* Effect.gen(function* () {
        const client = yield* BrokerClient.BrokerClient;
        return yield* client.listGrants;
      }).pipe(Effect.provide(BrokerClient.layerForSocket(sock)), Effect.flip);
      assert.strictEqual(err.code, "broker_unavailable");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
