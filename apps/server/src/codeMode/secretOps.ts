import { oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as BrokerClient from "../secrets/BrokerClient.ts";
import type { OpMeta, OpRuns } from "./CodeModeRegistry.ts";

export const OniSecretsListInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
});
export type OniSecretsListInput = typeof OniSecretsListInput.Type;

export const OniSecretsGrantsInput = Schema.Struct({});
export type OniSecretsGrantsInput = typeof OniSecretsGrantsInput.Type;

export const OniSecretsFetchInput = Schema.Struct({
  grantId: Schema.String,
  url: Schema.String,
  method: Schema.optionalKey(Schema.String),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.String),
});
export type OniSecretsFetchInput = typeof OniSecretsFetchInput.Type;

export const SECRET_OPS: ReadonlyArray<OpMeta> = [
  {
    op: "oni.secrets.list",
    tool: "oni.secrets.list",
    server: "onicode",
    access: "read",
    directOnly: false,
    sensitive: true,
    inputSchema: OniSecretsListInput,
  },
  {
    op: "oni.secrets.grants",
    tool: "oni.secrets.grants",
    server: "onicode",
    access: "read",
    directOnly: false,
    sensitive: true,
    inputSchema: OniSecretsGrantsInput,
  },
  {
    op: "oni.secrets.fetch",
    tool: "oni.secrets.fetch",
    server: "onicode",
    access: "write",
    directOnly: false,
    sensitive: true,
    inputSchema: OniSecretsFetchInput,
  },
];

export const makeRuns = Effect.gen(function* () {
  const brokerOption = yield* Effect.serviceOption(BrokerClient.BrokerClient);

  const requireBroker = () =>
    Effect.fromOption(brokerOption).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("Secret broker unavailable in codeMode", { cause }),
      ),
      Effect.mapError(() =>
        oniError(
          "unavailable",
          "Onicode Zero-Exposure Secret Broker (_onicode-broker) is not configured on this server.",
          { reason: "broker_unavailable", tool: "oni.secrets" },
        ),
      ),
    );

  const mapBrokerError =
    (tool: string) => (error: { readonly code: string; readonly detail: string }) =>
      oniError(
        error.code === "broker_unavailable"
          ? "unavailable"
          : error.code === "policy_denied" || error.code === "host_not_granted"
            ? "permission_denied"
            : "internal",
        error.detail,
        { reason: error.code, tool },
      );

  return {
    "oni.secrets.list": Effect.fn("oni.secrets.list")(function* (_ctx, args) {
      const broker = yield* requireBroker();
      const input = args as OniSecretsListInput;
      return yield* broker
        .listCatalog(input.query)
        .pipe(Effect.mapError(mapBrokerError("oni.secrets.list")));
    }),
    "oni.secrets.grants": Effect.fn("oni.secrets.grants")(function* (ctx, _args) {
      const broker = yield* requireBroker();
      const all = yield* broker.listGrants.pipe(
        Effect.mapError(mapBrokerError("oni.secrets.grants")),
      );
      return {
        grants: all.grants.filter((g) => g.threadId === ctx.threadId || g.unattended),
      };
    }),
    "oni.secrets.fetch": Effect.fn("oni.secrets.fetch")(function* (ctx, args) {
      const broker = yield* requireBroker();
      const input = args as OniSecretsFetchInput;
      // Enforce thread isolation: only allow grants owned by this thread or unattended standing grants.
      const all = yield* broker.listGrants.pipe(
        Effect.mapError(mapBrokerError("oni.secrets.fetch")),
      );
      const allowed = all.grants.some(
        (g) => g.grantId === input.grantId && (g.threadId === ctx.threadId || g.unattended),
      );
      if (!allowed) {
        return yield* oniError(
          "permission_denied",
          `Grant ${input.grantId} is not authorized for this thread.`,
          { reason: "grant_thread_mismatch", tool: "oni.secrets.fetch" },
        );
      }
      const bodyB64 =
        input.body === undefined ? undefined : Buffer.from(input.body, "utf8").toString("base64");
      const res = yield* broker
        .fetchSealed({
          grant_id: input.grantId,
          method: (input.method ?? "GET").toUpperCase(),
          url: input.url,
          headers: input.headers,
          body_b64: bodyB64,
        })
        .pipe(Effect.mapError(mapBrokerError("oni.secrets.fetch")));
      const text = Buffer.from(res.body_b64, "base64").toString("utf8");
      return {
        status: res.status,
        headers: res.headers,
        body: text,
        scrubbed: res.scrubbed,
      };
    }),
  } satisfies OpRuns;
});
