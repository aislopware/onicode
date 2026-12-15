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
                      mode: "managed",
                      devMode: false,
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
                          threadId: String(params.threadId ?? "t-1"),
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
                case "approver.list":
                  return {
                    ok: {
                      approvers: [
                        {
                          apprKeyIdB64: "appr-key-1",
                          deviceLabel: "MacBook Pro",
                          lastCounter: 4,
                          revoked: false,
                          pairedAt: 1700000000,
                        },
                      ],
                    },
                  };
                case "approver.pair_start":
                  return {
                    ok: {
                      pairingId: "pair-1",
                      uri: "onicode://broker-pair?v=1",
                      expiresAt: 1999999999,
                    },
                  };
                case "approver.pair_submit":
                  return {
                    ok: {
                      pairingId: String(params.pairingId),
                      apprKeyIdB64: "appr-key-1",
                      deviceLabel: "MacBook Pro",
                      status: "awaiting_confirmation",
                    },
                  };
                case "approver.pair_confirm":
                  return {
                    ok: {
                      paired: true,
                      apprKeyIdB64: "appr-key-1",
                      deviceLabel: "MacBook Pro",
                    },
                  };
                case "catalog.publish_signed":
                  return { ok: { saved: true, itemCount: 2, updatedAt: 1700000100 } };
                case "overnight.create_pass_signed":
                  return { ok: { passId: "pass_signed_1", expiresAt: 1999999999 } };
                case "admin.action_signed":
                  return { ok: { action: "revoke_all", result: { revoked: 1 } } };
                case "grant.request": {
                  assert.isTrue(Array.isArray(params.items) && params.items.length === 1);
                  const firstItem = (params.items as ReadonlyArray<Record<string, unknown>>)[0];
                  assert.deepStrictEqual(
                    firstItem?.cipher_id,
                    [
                      0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
                      0xee, 0xff, 0x00,
                    ],
                  );
                  assert.deepStrictEqual(firstItem?.fields, []);
                  return {
                    ok: {
                      requestId: "req-1",
                      signedDescriptorB64: "c2lnbmVk",
                      descHashHex: "abcd",
                    },
                  };
                }
                case "relay.push_decision":
                  return {
                    ok: {
                      status: "granted",
                      grantId: "g_abc",
                      callerToken: "tok_caller_123",
                      expiresAt: 1999999999,
                      env: { CF_USER_API_KEY: "oni_sec_v1_placeholder" },
                    },
                  };
                case "fetch":
                  assert.strictEqual(params.thread_id, "t-1");
                  assert.strictEqual(params.caller_token, "tok_caller_123");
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
          assert.strictEqual(st.mode, "managed");
          assert.strictEqual(st.brokerId, "broker-test");
          assert.strictEqual(st.activeLeaseCount, 1);
          assert.deepStrictEqual(st.overnightPassIds, ["pass_abc"]);

          const listed = yield* client.listGrants("t-1");
          assert.strictEqual(listed.grants.length, 1);
          assert.strictEqual(listed.grants[0]?.grantId, "g_abc");
          assert.deepStrictEqual(listed.grants[0]?.hosts, ["api.cloudflare.com"]);

          const approvers = yield* client.listApprovers;
          assert.strictEqual(approvers.approvers.length, 1);
          assert.strictEqual(approvers.approvers[0]?.deviceLabel, "MacBook Pro");

          const started = yield* client.pairStart;
          assert.strictEqual(started.pairingId, "pair-1");
          const submitted = yield* client.pairSubmit({
            pairingId: "pair-1",
            signedRegistrationB64: "cmVn",
          });
          assert.strictEqual(submitted.status, "awaiting_confirmation");
          const confirmed = yield* client.pairConfirm({
            pairingId: "pair-1",
            sas: "123456",
          });
          assert.isTrue(confirmed.paired);

          const published = yield* client.publishCatalogSigned("Y2F0YWxvZw");
          assert.isTrue(published.saved);
          assert.strictEqual(published.itemCount, 2);

          const signedPass = yield* client.createOvernightPassSigned("cGFzcw");
          assert.strictEqual(signedPass.passId, "pass_signed_1");

          const adminRes = yield* client.adminActionSigned("YWRtaW4");
          assert.strictEqual(adminRes.action, "revoke_all");

          const desc = yield* client.requestDescriptor({
            threadId: "t-1",
            runId: "r-1",
            itemId: "11223344-5566-7788-99aa-bbccddeeff00",
            itemLabel: "env: Cloudflare",
            reason: "Purge cache",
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
          assert.strictEqual(decided.callerToken, "tok_caller_123");

          const fetched = yield* client.fetchSealed({
            grant_id: "g_abc",
            method: "GET",
            url: "https://api.cloudflare.com/client/v4/zones",
            thread_id: "t-1",
            caller_token: "tok_caller_123",
          });
          assert.strictEqual(fetched.status, 200);
          assert.isTrue(fetched.scrubbed);
          assert.deepStrictEqual(seenMethods, [
            "status",
            "lease.list",
            "approver.list",
            "approver.pair_start",
            "approver.pair_submit",
            "approver.pair_confirm",
            "catalog.publish_signed",
            "overnight.create_pass_signed",
            "admin.action_signed",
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
        return yield* client.listGrants();
      }).pipe(Effect.provide(BrokerClient.layerForSocket(sock)), Effect.flip);
      assert.strictEqual(err.code, "broker_unavailable");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
