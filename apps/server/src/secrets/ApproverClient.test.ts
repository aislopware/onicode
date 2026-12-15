import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import {
  SecretBrokerRpcError,
  type SecretRequestAnswerInput,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ApproverClient from "./ApproverClient.ts";
import * as BrokerClient from "./BrokerClient.ts";
import * as SecretBrokerBinary from "./SecretBrokerBinary.ts";
import * as SecretRequests from "./SecretRequests.ts";

const MOCK_APPROVER_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const cmd = args[0];
const stdinText = cmd === "probe" || cmd === "list-scope" ? "" : fs.readFileSync(0, "utf8").trim();
const payload = stdinText ? JSON.parse(stdinText) : {};

if (cmd === "probe") {
  console.log(JSON.stringify({
    version: "0.2.0",
    abi_version: 1,
    availability: "touch_id",
    strict: false,
    key_protection: "secure_enclave",
    approver_key_id_b64: "apprKeyId123",
    pinned_brokers: [{ brokerIdHex: "aabbccdd", brokerEd25519PkB64: "pk", brokerKemPkB64: "kem", mode: "managed", pairedAt: 1700000000 }],
    has_synced_scope: true,
    scope_item_count: 2,
    server_url: "https://vault.bitwarden.com",
    last_synced_at: 1700000100,
  }));
  process.exit(0);
}

if (cmd === "pair") {
  if (!payload.uri) {
    console.log(JSON.stringify({ ok: false, code: "invalid_request", error: "missing uri" }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    data: {
      broker_id_hex: "aabbccdd",
      pairing_sas: "alpha-bravo-charlie-delta-echo-foxtrot",
      signed_registration_b64: "c2lnbmVkX3JlZw",
      approver_key_id_b64: "apprKeyId123",
    },
  }));
  process.exit(0);
}

if (cmd === "sync-vault") {
  if (payload.auth?.Password?.master_password === "trigger-2fa") {
    console.log(JSON.stringify({
      ok: false,
      code: "two_factor_required",
      error: "Two-factor authentication required",
      two_factor_providers: [0, 1],
    }));
    process.exit(1);
  }
  if (!payload.auth?.Password?.email || !payload.auth?.Password?.master_password) {
    console.log(JSON.stringify({ ok: false, code: "bad_auth", error: "expected externally tagged Password" }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    data: {
      server_url: payload.server_url,
      synced_at: 1700000200,
      catalog_items: [{ itemId: "1", name: "Cloudflare" }, { itemId: "2", name: "Stripe" }],
      warnings: [],
      signed_catalog_publish_b64: payload.publish_to_broker_id_hex ? "c2lnbmVkX2NhdA" : null,
      publish_status: "signed",
    },
  }));
  process.exit(0);
}

if (cmd === "approve") {
  console.log(JSON.stringify({
    ok: true,
    data: {
      verdict: payload.verdict,
      signed_decision_b64: "c2lnbmVkX2RlYw",
      resolved_item_name: "Cloudflare API",
    },
  }));
  process.exit(0);
}

if (cmd === "sign-admin") {
  console.log(JSON.stringify({
    ok: true,
    data: {
      broker_id_hex: payload.broker_id_hex || "aabbccdd",
      signed_cbor_b64: "c2lnbmVkX2FkbWlu_" + payload.action + "_" + (payload.target_id || ""),
      counter: 9,
      key_role: payload.use_revoke_key ? 1 : 0,
    },
  }));
  process.exit(0);
}

console.log(JSON.stringify({ ok: false, code: "unknown_cmd", error: "unknown " + cmd }));
process.exit(1);
`;

describe("ApproverClient", () => {
  it.live(
    "decodes Swift ApproverProbeResult, pairs (Managed & Isolated), syncs with 2FA handling, and approves via Touch ID",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-approver-client-" });
        const fakeApprover = path.join(dir, "onicode-approver");
        yield* fs.writeFileString(fakeApprover, MOCK_APPROVER_SCRIPT);
        yield* fs.chmod(fakeApprover, 0o755);

        let confirmMode: "managed" | "isolated" = "managed";
        const publishedCatalogs: Array<string> = [];
        const answeredCards: Array<{
          readonly surface?: string;
          readonly answerType: string;
          readonly signedDecisionB64?: string;
        }> = [];

        const mockBroker = Layer.succeed(BrokerClient.BrokerClient, {
          ensureReady: Effect.void,
          status: Effect.succeed({
            available: true,
            mode: confirmMode,
            brokerId: "aabbccdd",
            activeLeaseCount: 0,
            overnightPassCount: 0,
            unattendedSuspended: false,
            approverCount: 0,
            auditCount: 0,
          }),
          pairStart: Effect.succeed({
            pairingId: "pair-99",
            uri: "onicode://broker-pair?v=1&broker=aabbccdd",
            expiresAt: 1999999999,
          }),
          pairSubmit: (input: { readonly pairingId: string }) =>
            Effect.succeed({
              pairingId: input.pairingId,
              apprKeyIdB64: "apprKeyId123",
              deviceLabel: "MacBook Pro",
              status: "awaiting_confirmation",
            }),
          pairConfirm: () =>
            confirmMode === "isolated"
              ? Effect.fail(
                  new SecretBrokerRpcError({
                    code: "unauthorized",
                    detail: "sudo required in isolated mode",
                  }),
                )
              : Effect.succeed({
                  paired: true,
                  apprKeyIdB64: "apprKeyId123",
                  deviceLabel: "MacBook Pro",
                }),
          publishCatalogSigned: (b64: string) => {
            publishedCatalogs.push(b64);
            return Effect.succeed({ saved: true, itemCount: 2, updatedAt: 1700000200 });
          },
          createOvernightPassSigned: () =>
            Effect.succeed({ passId: "pass_1", expiresAt: 1999999999 }),
          adminActionSigned: () => Effect.succeed({ action: "revoke_all" }),
        } as unknown as BrokerClient.BrokerClient["Service"]);

        const mockSecretRequests = Layer.succeed(SecretRequests.SecretRequests, {
          answer: (
            input: SecretRequestAnswerInput,
            options?: { readonly surface?: "desktop_touch_id" | "mobile_biometric" | "deferred" },
          ) => {
            answeredCards.push({
              ...(options?.surface === undefined ? {} : { surface: options.surface }),
              answerType: input.answer.type,
              ...(input.answer.type === "sealed_lease"
                ? { signedDecisionB64: input.answer.signedDecisionB64 }
                : {}),
            });
            return Effect.void;
          },
          savedLease: () =>
            Effect.succeedSome({
              grantId: "g_touch_id_1",
              env: { CF_TOKEN: "oni_sec_v1_placeholder" },
              savedAtMs: 1_700_000_000_000,
            }),
        } as unknown as SecretRequests.SecretRequests["Service"]);

        const testLayer = ApproverClient.layer.pipe(
          Layer.provideMerge(mockBroker),
          Layer.provideMerge(mockSecretRequests),
          Layer.provideMerge(SecretBrokerBinary.layer),
          Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
          Layer.provideMerge(
            Layer.succeed(HostProcess.Environment, { ONICODE_APPROVER_PATH: fakeApprover }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const approver = yield* ApproverClient.ApproverClient;

          // 1. Probe matches real Swift ApproverProbeResult JSON layout.
          const probe = yield* approver.probe;
          assert.isTrue(probe.available);
          assert.isTrue(probe.biometryAvailable);
          assert.strictEqual(probe.biometryType, "touch_id");
          assert.isTrue(probe.secureEnclave);
          assert.deepStrictEqual(probe.pinnedBrokerIds, ["aabbccdd"]);
          assert.isTrue(probe.hasSyncedScope);
          assert.strictEqual(probe.scopeItemCount, 2);

          // 2. Pair auto-confirms in Managed mode.
          const managedPair = yield* approver.pair({ deviceLabel: "MacBook Pro" });
          assert.isTrue(managedPair.paired);
          assert.isFalse(managedPair.requiresSudoConfirm);
          assert.strictEqual(managedPair.pairingSas, "alpha-bravo-charlie-delta-echo-foxtrot");

          // 3. Pair returns requiresSudoConfirm in Isolated mode when broker returns unauthorized.
          confirmMode = "isolated";
          const isolatedPair = yield* approver.pair({});
          assert.isFalse(isolatedPair.paired);
          assert.isTrue(isolatedPair.requiresSudoConfirm);

          // 4. SyncVault propagates 2FA providers cleanly.
          const twoFaErr = yield* approver
            .syncVault({
              serverUrl: "https://vault.bitwarden.com",
              auth: { kind: "password", email: "alice@example.com", masterPassword: "trigger-2fa" },
            })
            .pipe(Effect.flip);
          assert.strictEqual(twoFaErr.code, "two_factor_required");
          assert.include(twoFaErr.detail, "[two_factor_providers=[0,1]]");

          // 5. SyncVault encodes externally-tagged BitwardenAuthPayload and auto-publishes catalog.
          const syncRes = yield* approver.syncVault({
            serverUrl: "https://vault.bitwarden.com",
            auth: { kind: "password", email: "alice@example.com", masterPassword: "good-password" },
            publishToBroker: true,
          });
          assert.strictEqual(syncRes.catalogItemCount, 2);
          assert.isTrue(syncRes.published);
          assert.deepStrictEqual(publishedCatalogs, ["c2lnbmVkX2NhdA"]);

          // 6. Approve submits signed decision through SecretRequests with desktop_touch_id surface.
          const approveRes = yield* approver.approve({
            threadId: ThreadId.make("thread-1"),
            turnItemId: TurnItemId.make("item-1"),
            brokerRequestId: "req-1",
            signedDescriptorB64: "ZGVzYw",
            verdict: 1,
          });
          assert.strictEqual(approveRes.status, "granted");
          assert.strictEqual(approveRes.grantId, "g_touch_id_1");
          assert.strictEqual(approveRes.resolvedItemName, "Cloudflare API");
          assert.strictEqual(answeredCards.length, 1);
          assert.strictEqual(answeredCards[0]?.surface, "desktop_touch_id");
          assert.strictEqual(answeredCards[0]?.signedDecisionB64, "c2lnbmVkX2RlYw");

          // 7. AuthorizePairing signs authorize_pairing admin envelope for 2nd-device pairing.
          const authCbor = yield* approver.authorizePairing("pair-2nd");
          assert.strictEqual(authCbor, "c2lnbmVkX2FkbWlu_authorize_pairing_pair-2nd");
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
