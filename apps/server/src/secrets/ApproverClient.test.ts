import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { type SecretRequestAnswerInput, ThreadId, TurnItemId } from "@onicode/contracts";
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
      pairing_sas: "482910",
      signed_registration_b64: "c2lnbmVkX3JlZw",
      approver_key_id_b64: "apprKeyId123",
    },
  }));
  process.exit(0);
}

if (cmd === "verify") {
  console.log(JSON.stringify({
    ok: true,
    data: {
      desc_hash_hex: "deadbeef",
      broker_mode: "managed",
      compact_reason: "Deploy",
      verified_items: ["Cloudflare"],
      verified_hosts: ["api.cloudflare.com"],
      exposure_label: "Sealed (header injection)",
      lifetime_label: "This thread",
      unverified_agent_note: "Purge cache",
      descriptor: {
        items: [{ cipher_id: [17,34,51,68,85,102,119,136,153,170,187,204,221,238,255,0] }],
      },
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
  const isPassword = Boolean(payload.auth?.Password?.email && payload.auth?.Password?.master_password);
  const isApiKey = Boolean(
    payload.auth?.ApiKey?.client_id &&
    payload.auth?.ApiKey?.client_secret &&
    payload.auth?.ApiKey?.master_password &&
    (payload.auth.ApiKey.email === undefined || typeof payload.auth.ApiKey.email === "string"),
  );
  if (!isPassword && !isApiKey) {
    console.log(JSON.stringify({ ok: false, code: "bad_auth", error: "expected externally tagged Password or ApiKey" }));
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
      publish_status: payload.publish_to_broker_id_hex ? "signed" : "skipped",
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
    "decodes Swift ApproverProbeResult, pairs (never leaking SAS in Isolated mode), previews bound descriptors, syncs with 2FA & enrollment check, and pre-validates cards before Touch ID",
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

        let brokerMode: "managed" | "isolated" = "managed";
        let approverEnrolled = false;
        let cardPending = true;
        let publishCatalogSaved = true;
        let pairConfirmCalls = 0;
        const publishedCatalogs: Array<string> = [];
        const answeredCards: Array<{
          readonly surface?: string;
          readonly answerType: string;
          readonly signedDecisionB64?: string;
        }> = [];

        const mockBroker = Layer.succeed(BrokerClient.BrokerClient, {
          ensureReady: Effect.void,
          status: Effect.sync(() => ({
            available: true,
            mode: brokerMode,
            brokerId: "aabbccdd",
            socketPath: "/var/db/onicode-broker/run/control.sock",
            activeLeaseCount: 0,
            overnightPassCount: 0,
            unattendedSuspended: false,
            approverCount: approverEnrolled ? 1 : 0,
            auditCount: 0,
          })),
          listApprovers: Effect.sync(() => ({
            approvers: approverEnrolled
              ? [
                  {
                    apprKeyIdB64: "apprKeyId123",
                    deviceLabel: "MacBook Pro",
                    lastCounter: 1,
                    revoked: false,
                    pairedAt: 1700000000,
                  },
                ]
              : [],
          })),
          pairStart: Effect.succeed({
            pairingId: "pair-99",
            uri: "onicode://broker-pair?v=1&broker=aabbccdd&pid=pair-99",
            expiresAt: 1999999999,
          }),
          pairSubmit: (input: { readonly pairingId: string }) =>
            Effect.succeed({
              pairingId: input.pairingId,
              apprKeyIdB64: "apprKeyId123",
              deviceLabel: "MacBook Pro",
              status: "awaiting_sas_confirmation",
            }),
          pairConfirm: () => {
            pairConfirmCalls += 1;
            return Effect.succeed({
              paired: true,
              apprKeyIdB64: "apprKeyId123",
              deviceLabel: "MacBook Pro",
            });
          },
          publishCatalogSigned: (b64: string) => {
            publishedCatalogs.push(b64);
            return Effect.succeed({
              saved: publishCatalogSaved,
              itemCount: 2,
              updatedAt: 1700000200,
            });
          },
          createOvernightPassSigned: () =>
            Effect.succeed({ passId: "pass_1", expiresAt: 1999999999 }),
          adminActionSigned: () => Effect.succeed({ action: "revoke_all" }),
        } as unknown as BrokerClient.BrokerClient["Service"]);

        const mockSecretRequests = Layer.succeed(SecretRequests.SecretRequests, {
          isCardPending: () => Effect.sync(() => cardPending),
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
          assert.strictEqual(probe.approverKeyIdB64, "apprKeyId123");

          // 2. Sync before enrollment syncs locally without failing on broker_not_pinned.
          const localOnlySync = yield* approver.syncVault({
            serverUrl: "https://vault.bitwarden.com",
            auth: { kind: "password", email: "alice@example.com", masterPassword: "good-password" },
            publishToBroker: true,
          });
          assert.isFalse(localOnlySync.published);
          assert.strictEqual(publishedCatalogs.length, 0);
          assert.isTrue(localOnlySync.warnings.length > 0);

          // 3. Pair auto-confirms first approver in Managed mode.
          const managedPair = yield* approver.pair({ deviceLabel: "MacBook Pro" });
          assert.isTrue(managedPair.paired);
          assert.isFalse(managedPair.requiresSudoConfirm);
          assert.strictEqual(managedPair.pairingSas, "482910");
          assert.strictEqual(pairConfirmCalls, 1);
          approverEnrolled = true;

          // 4. Pair in Isolated mode NEVER auto-confirms and NEVER relays `pairingSas`.
          brokerMode = "isolated";
          const isolatedPair = yield* approver.pair({});
          assert.isFalse(isolatedPair.paired);
          assert.isTrue(isolatedPair.requiresSudoConfirm);
          assert.isUndefined(isolatedPair.pairingSas);
          assert.strictEqual(pairConfirmCalls, 1);

          // 5. SyncVault propagates structured twoFactorProviders on SecretBrokerRpcError.
          const twoFaErr = yield* approver
            .syncVault({
              serverUrl: "https://vault.bitwarden.com",
              auth: { kind: "password", email: "alice@example.com", masterPassword: "trigger-2fa" },
            })
            .pipe(Effect.flip);
          assert.strictEqual(twoFaErr.code, "two_factor_required");
          assert.deepStrictEqual(twoFaErr.twoFactorProviders, [0, 1]);

          // 6. SyncVault publishes signed catalog once approver is enrolled on broker.
          const syncRes = yield* approver.syncVault({
            serverUrl: "https://vault.bitwarden.com",
            auth: { kind: "password", email: "alice@example.com", masterPassword: "good-password" },
            publishToBroker: true,
          });
          assert.strictEqual(syncRes.catalogItemCount, 2);
          assert.isTrue(syncRes.published);
          assert.strictEqual(syncRes.publishStatus, "published");
          assert.deepStrictEqual(publishedCatalogs, ["c2lnbmVkX2NhdA"]);

          // 6b. When broker declines to save the catalog, publishStatus reports "failed" with a warning.
          publishCatalogSaved = false;
          const failedPubRes = yield* approver.syncVault({
            serverUrl: "https://vault.bitwarden.com",
            auth: { kind: "password", email: "alice@example.com", masterPassword: "good-password" },
            publishToBroker: true,
          });
          assert.isFalse(failedPubRes.published);
          assert.strictEqual(failedPubRes.publishStatus, "failed");
          assert.isTrue(failedPubRes.warnings.length > 0);
          publishCatalogSaved = true;

          // 6c. SyncVault supports API Key auth without requiring a caller email.
          const apiKeySyncRes = yield* approver.syncVault({
            serverUrl: "https://vault.bitwarden.com",
            auth: {
              kind: "api_key",
              clientId: "user.1234",
              clientSecret: "sec-1234",
              masterPassword: "good-password",
            },
            publishToBroker: false,
          });
          assert.strictEqual(apiKeySyncRes.catalogItemCount, 2);
          assert.isFalse(apiKeySyncRes.published);

          // 7. Preview cryptographically decodes bound cipher_id so Desktop omits selectedCipherId.
          const previewRes = yield* approver.preview({ signedDescriptorB64: "ZGVzYw" });
          assert.isTrue(previewRes.hasBoundItems);
          assert.deepStrictEqual(previewRes.boundCipherIds, [
            "11223344-5566-7788-99aa-bbccddeeff00",
          ]);

          // 8. Approve refuses stale (non-pending) card BEFORE triggering Touch ID.
          cardPending = false;
          const staleErr = yield* approver
            .approve({
              threadId: ThreadId.make("thread-1"),
              turnItemId: TurnItemId.make("item-1"),
              brokerRequestId: "req-1",
              signedDescriptorB64: "ZGVzYw",
              verdict: 1,
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleErr.code, "already_answered");
          assert.strictEqual(answeredCards.length, 0);

          // 9. Approve submits signed decision through SecretRequests with desktop_touch_id surface.
          cardPending = true;
          const approveRes = yield* approver.approve({
            threadId: ThreadId.make("thread-1"),
            turnItemId: TurnItemId.make("item-1"),
            brokerRequestId: "req-1",
            signedDescriptorB64: "ZGVzYw",
            verdict: 1,
          });
          assert.strictEqual(approveRes.status, "granted");
          assert.strictEqual(approveRes.grantId, "g_touch_id_1");
          assert.strictEqual(answeredCards.length, 1);
          assert.strictEqual(answeredCards[0]?.surface, "desktop_touch_id");

          // 10. AuthorizePairing cryptographically binds pairingId + apprKeyIdB64 + sas.
          const authCbor = yield* approver.authorizePairing({
            pairingId: "pair-2nd",
            apprKeyIdB64: "phoneKey123",
            sas: "482910",
            deviceLabel: "iPhone",
          });
          assert.strictEqual(
            authCbor,
            "c2lnbmVkX2FkbWlu_authorize_pairing_pair-2nd:phoneKey123:482910",
          );
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
