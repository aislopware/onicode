import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BrokerClient from "../secrets/BrokerClient.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { makeRuns, SECRET_OPS } from "./secretOps.ts";

const makeCtx = (threadId: string): ExecContext =>
  ({
    threadId,
    projectId: "project-1",
    environmentId: "env-1",
  }) as unknown as ExecContext;

describe("CodeMode secretOps", () => {
  it("marks every oni.secrets.* op as sensitive so results never spill to disk or persist to SQLite", () => {
    assert.strictEqual(SECRET_OPS.length, 3);
    for (const op of SECRET_OPS) {
      assert.isTrue(op.sensitive, `${op.op} must have sensitive: true`);
      assert.isDefined(
        CODE_MODE_OP_CATALOGUE.find((entry) => entry.op === op.op && entry.sensitive === true),
      );
    }
  });

  it.effect(
    "enforces thread isolation, forwards caller_token + thread_id, and preserves binary bodies as base64",
    () =>
      Effect.gen(function* () {
        const seenFetches: Array<BrokerClient.BrokerSealedFetchInput> = [];
        let responseContentType = "application/json";
        let responseBytes = Buffer.from('{"ok":true}', "utf8");

        const mockBroker = Layer.succeed(BrokerClient.BrokerClient, {
          listGrants: () =>
            Effect.succeed({
              grants: [
                {
                  grantId: "g_mine",
                  itemLabel: "Cloudflare",
                  threadId: "thread-a",
                  unattended: false,
                  hosts: ["api.cloudflare.com"],
                  fieldNames: ["CF_TOKEN"],
                  createdAt: 1700000000,
                  expiresAt: 1999999999,
                  requestsUsed: 0,
                  maxRequests: 20,
                },
                {
                  grantId: "g_other",
                  itemLabel: "Other Thread Secret",
                  threadId: "thread-b",
                  unattended: false,
                  hosts: ["api.stripe.com"],
                  fieldNames: ["STRIPE_KEY"],
                  createdAt: 1700000000,
                  expiresAt: 1999999999,
                  requestsUsed: 0,
                  maxRequests: 20,
                },
              ],
            }),
          fetchSealed: (input: BrokerClient.BrokerSealedFetchInput) => {
            seenFetches.push(input);
            return Effect.succeed({
              status: 200,
              headers: { "content-type": responseContentType },
              body_b64: responseBytes.toString("base64"),
              scrubbed: true,
            });
          },
        } as unknown as BrokerClient.BrokerClient["Service"]);

        const mockSecretRequests = Layer.succeed(SecretRequests.SecretRequests, {
          callerTokenForGrant: (input: { readonly grantId: string; readonly threadId: ThreadId }) =>
            Effect.succeed(
              input.grantId === "g_mine" && input.threadId === ThreadId.make("thread-a")
                ? Option.some("caller-secret-tok-1")
                : Option.none(),
            ),
        } as unknown as SecretRequests.SecretRequests["Service"]);

        const runs = yield* makeRuns.pipe(
          Effect.provide(Layer.merge(mockBroker, mockSecretRequests)),
        );

        // 1. List grants only returns grants authorized for thread-a.
        const grantsRes = (yield* runs["oni.secrets.grants"](makeCtx("thread-a"), {})) as {
          readonly grants: ReadonlyArray<{ readonly grantId: string }>;
        };
        assert.deepStrictEqual(
          grantsRes.grants.map((g) => g.grantId),
          ["g_mine"],
        );

        // 2. Fetching another thread's grant is denied before touching the broker fetch RPC.
        const denied = yield* runs["oni.secrets.fetch"](makeCtx("thread-a"), {
          grantId: "g_other",
          url: "https://api.stripe.com/v1/charges",
        }).pipe(Effect.flip);
        assert.strictEqual(denied.code, "permission_denied");
        assert.strictEqual(seenFetches.length, 0);

        // 3. Text response decodes UTF-8 and forwards thread_id + caller_token.
        const textRes = (yield* runs["oni.secrets.fetch"](makeCtx("thread-a"), {
          grantId: "g_mine",
          url: "https://api.cloudflare.com/client/v4/zones",
        })) as {
          readonly encoding: string;
          readonly body: string;
          readonly scrubbed: boolean;
        };
        assert.strictEqual(textRes.encoding, "utf8");
        assert.strictEqual(textRes.body, '{"ok":true}');
        assert.isTrue(textRes.scrubbed);
        assert.strictEqual(seenFetches[0]?.thread_id, "thread-a");
        assert.strictEqual(seenFetches[0]?.caller_token, "caller-secret-tok-1");

        // 4. Binary response preserves exact bytes in bodyBase64 without UTF-8 corruption.
        responseContentType = "application/octet-stream";
        responseBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
        const binRes = (yield* runs["oni.secrets.fetch"](makeCtx("thread-a"), {
          grantId: "g_mine",
          url: "https://api.cloudflare.com/export.bin",
        })) as {
          readonly encoding: string;
          readonly body: string;
          readonly bodyBase64?: string;
        };
        assert.strictEqual(binRes.encoding, "base64");
        assert.strictEqual(binRes.body, "");
        assert.strictEqual(binRes.bodyBase64, responseBytes.toString("base64"));

        // 5. Missing Content-Type with NUL bytes is treated conservatively as binary base64.
        responseContentType = "";
        const untypedBinRes = (yield* runs["oni.secrets.fetch"](makeCtx("thread-a"), {
          grantId: "g_mine",
          url: "https://api.cloudflare.com/raw",
        })) as {
          readonly encoding: string;
          readonly bodyBase64?: string;
        };
        assert.strictEqual(untypedBinRes.encoding, "base64");
        assert.strictEqual(untypedBinRes.bodyBase64, responseBytes.toString("base64"));
      }),
  );
});
