// Answers stay in the secret store behind one-use refs; orchestration records only request status.
// Consuming tools keep values out of transcripts, projections, clients and model context.
// A `file` request instead moves its value to an owner-only file for the agent's own shell.
// A secret the user pasted in chat goes straight to such a file, with no card.
import {
  CommandId,
  SecretRef,
  SecretRequestError,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type SecretReference,
  type SecretRequestAnswerInput,
  type ThreadId,
} from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as KeyedLock from "@onicode/shared/KeyedLock";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BrokerClient from "./BrokerClient.ts";
import * as DeferredSecretRequests from "./DeferredSecretRequests.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, savedAt: Schema.Number }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
/** `undefined` names the value of a request without fields. */
type FieldName = string | undefined;
const fieldNames = (item: SecretRequestItem): ReadonlyArray<FieldName> =>
  item.fields?.map((field) => field.name) ?? [undefined];

const EnvJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const encodeEnvJson = Schema.encodeUnknownEffect(EnvJson);
const decodeEnvJson = Schema.decodeUnknownOption(EnvJson);

interface LeaseRow {
  readonly thread_id: string;
  readonly turn_item_id: string;
  readonly grant_id: string;
  readonly env_json: string;
  readonly expires_at: number | null;
  readonly saved_at_ms: number;
}

function isLeaseExpired(
  nowMs: number,
  expiresAtSecs: number | undefined | null,
  savedAtMs: number,
): boolean {
  if (typeof expiresAtSecs === "number" && Number.isFinite(expiresAtSecs)) {
    return expiresAtSecs * 1000 <= nowMs;
  }
  return nowMs - savedAtMs > SECRET_REF_TTL_MS;
}

export interface SavedLeaseSummary {
  readonly grantId: string;
  readonly callerToken?: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly expiresAt?: number | undefined;
  readonly savedAtMs: number;
}

/**
 * The answer's value per answered field, or undefined unless it answers every required field,
 * no unknown ones, and at least one.
 */
function answerValues(
  item: SecretRequestItem,
  answer: Exclude<
    SecretRequestAnswerInput["answer"],
    { readonly type: "decline" } | { readonly type: "sealed_lease" }
  >,
): ReadonlyArray<readonly [FieldName, string]> | undefined {
  if (item.fields === undefined)
    return "secret" in answer ? [[undefined, answer.secret]] : undefined;
  if (!("values" in answer)) return undefined;
  const { values } = answer;
  const entries: Array<readonly [string, string]> = [];
  for (const field of item.fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    if (value !== undefined) entries.push([field.name, value]);
    else if (field.optional !== true) return undefined;
  }
  return entries.length > 0 && entries.length === Object.keys(values).length ? entries : undefined;
}

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly answer: (
      input: SecretRequestAnswerInput,
      options?: { readonly surface?: "desktop_touch_id" | "mobile_biometric" | "deferred" },
    ) => Effect.Effect<void, SecretRequestError>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    readonly savedLease: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SavedLeaseSummary>>;
    readonly callerTokenForGrant: (input: {
      readonly grantId: string;
      readonly threadId: ThreadId;
    }) => Effect.Effect<Option.Option<string>>;
    readonly isCardPending: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<boolean>;
    readonly forgetGrant: (grantId: string) => Effect.Effect<void>;
    readonly forgetAllGrants: Effect.Effect<void>;
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<
      { readonly file: string } | { readonly files: { readonly [name: string]: string } },
      SecretRequestError
    >;
    /** Writes a secret the user pasted in chat to an owner-only file and returns its path. */
    readonly savePasted: (input: {
      readonly threadId: ThreadId;
      /** The provider session's namespace, so two sessions' keys never share a file. */
      readonly requestNamespace: string;
      readonly requestKey: string;
      readonly value: string;
    }) => Effect.Effect<string, SecretRequestError>;
  }
>()("onicode/secrets/SecretRequests") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const resolver = yield* SecretResolver.SecretResolver;
  const brokerClient = yield* Effect.serviceOption(BrokerClient.BrokerClient);
  const deferredRequests = yield* Effect.serviceOption(
    DeferredSecretRequests.DeferredSecretRequests,
  );
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  // RAM cache + SQLite durable table of non-secret broker lease metadata (opaque placeholders,
  // grantId, and callerToken — never real secret values).
  const leasesByCard = new Map<string, SavedLeaseSummary>();
  const callerTokensByGrant = new Map<
    string,
    { readonly threadId: string; readonly callerToken: string }
  >();

  const persistLeaseMetadata = Effect.fn("SecretRequests.persistLeaseMetadata")(
    function* (threadId: ThreadId, turnItemId: string, summary: SavedLeaseSummary) {
      if (Option.isSome(sqlOpt)) {
        const envJson = yield* encodeEnvJson(summary.env);
        yield* sqlOpt.value`
        INSERT INTO secret_request_leases (
          thread_id,
          turn_item_id,
          grant_id,
          env_json,
          expires_at,
          saved_at_ms
        ) VALUES (
          ${threadId},
          ${turnItemId},
          ${summary.grantId},
          ${envJson},
          ${summary.expiresAt ?? null},
          ${summary.savedAtMs}
        )
        ON CONFLICT(thread_id, turn_item_id) DO UPDATE SET
          grant_id = excluded.grant_id,
          env_json = excluded.env_json,
          expires_at = excluded.expires_at,
          saved_at_ms = excluded.saved_at_ms
      `;
      }
      leasesByCard.set(`${threadId}\u0000${turnItemId}`, summary);
      // Keep callerToken strictly in server RAM — never persist credentials to SQLite.
      if (summary.callerToken !== undefined) {
        callerTokensByGrant.set(summary.grantId, {
          threadId,
          callerToken: summary.callerToken,
        });
      }
    },
    Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
  );

  const deleteLeaseMetadata = Effect.fn("SecretRequests.deleteLeaseMetadata")(function* (
    threadId: ThreadId,
    turnItemId: string,
    grantId?: string,
  ) {
    leasesByCard.delete(`${threadId}\u0000${turnItemId}`);
    if (grantId !== undefined) callerTokensByGrant.delete(grantId);
    if (Option.isNone(sqlOpt)) return;
    yield* sqlOpt.value`
      DELETE FROM secret_request_leases
      WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
    `.pipe(Effect.ignore);
  });
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie)),
    ),
  ).pipe(Effect.orDie);
  const refFor = (threadId: ThreadId, turnItemId: string, field?: string) =>
    mac
      .sign(
        refKey,
        new TextEncoder().encode(
          field === undefined
            ? `${threadId}\u0000${turnItemId}`
            : `${threadId}\u0000${turnItemId}\u0000${field}`,
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tag) => SecretRef.make(`${SECRET_REF_PREFIX}${Hex.encode(tag).slice(0, 32)}`)),
      );
  const removeAnswered = (threadId: ThreadId, item: SecretRequestItem) =>
    Effect.forEach(fieldNames(item), (field) =>
      refFor(threadId, item.id, field).pipe(Effect.flatMap((ref) => removeLogged(storeName(ref)))),
    );

  const readReference = Effect.fn("SecretRequests.readReference")(function* (
    reference: SecretReference,
  ) {
    // The resolver keeps failed reads for the server's life; a retry after unlocking must re-read.
    yield* resolver.invalidate([reference]);
    const [value] = yield* resolver.read([reference]);
    if (value === undefined || value.trim() === "") {
      return yield* new SecretRequestError({
        reason: "reference_unreadable",
        provider: yield* resolver.label(reference.provider),
      });
    }
    return value;
  });

  // One answer per card at a time: fields are stored one by one, so two racing answers could
  // otherwise each keep some of their values on one card. Other cards never wait on it.
  const answerLocks = yield* KeyedLock.make<string>();
  const answer: SecretRequests["Service"]["answer"] = Effect.fn("SecretRequests.answer")(
    function* (input, options) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "secret_request.answer": input.answer.type,
      });
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, ["runs", "turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
      const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
        return yield* new SecretRequestError({ reason: "not_found" });
      }
      if (item.secretStatus !== "pending") {
        return yield* new SecretRequestError({ reason: "already_answered" });
      }
      const run = records.runs.find((candidate) => candidate.id === item.runId);
      const isRunTerminal =
        run === undefined || ThreadManagementService.isTerminalRunStatus(run.status);
      const pendingDeferred = Option.isSome(deferredRequests)
        ? yield* deferredRequests.value
            .findPendingByCard({ threadId: input.threadId, turnItemId: item.id })
            .pipe(Effect.orElseSucceed(Option.none))
        : Option.none();
      if (isRunTerminal && Option.isNone(pendingDeferred)) {
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
      // Wire-compat guard: a zero-exposure lease card only accepts sealed_lease or decline.
      // Reject legacy save/reference answers from old clients so plaintext never lands in ServerSecretStore.
      if (
        item.delivery === "lease" &&
        input.answer.type !== "sealed_lease" &&
        input.answer.type !== "decline"
      ) {
        return yield* new SecretRequestError({ reason: "fields_mismatch" });
      }
      if (input.answer.type === "sealed_lease") {
        if (
          item.delivery !== "lease" ||
          item.brokerRequestId === undefined ||
          input.answer.brokerRequestId !== item.brokerRequestId
        ) {
          return yield* new SecretRequestError({ reason: "fields_mismatch" });
        }
        if (Option.isNone(brokerClient)) {
          return yield* new SecretRequestError({ reason: "store_failed" });
        }
        const decision = yield* brokerClient.value
          .pushDecision({
            requestId: input.answer.brokerRequestId,
            signedDecisionB64: input.answer.signedDecisionB64,
            itemLabel: input.answer.itemLabel ?? item.label,
          })
          .pipe(
            Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
          );
        const secretStatus =
          decision.status === "granted" && decision.grantId !== undefined ? "saved" : "declined";
        const rollbackGrantId = decision.grantId;
        const rollbackLease =
          rollbackGrantId === undefined
            ? Effect.void
            : deleteLeaseMetadata(input.threadId, item.id, rollbackGrantId).pipe(
                Effect.andThen(() =>
                  brokerClient.value.revokeGrant(rollbackGrantId).pipe(Effect.ignore),
                ),
              );
        if (secretStatus === "saved" && decision.grantId !== undefined) {
          yield* persistLeaseMetadata(input.threadId, item.id, {
            grantId: decision.grantId,
            ...(decision.callerToken === undefined ? {} : { callerToken: decision.callerToken }),
            env: decision.env ?? {},
            ...(decision.expiresAt === undefined ? {} : { expiresAt: decision.expiresAt }),
            savedAtMs: yield* Clock.currentTimeMillis,
          }).pipe(Effect.tapError(() => rollbackLease));
        }
        yield* Metrics.increment(Metrics.secretLeasesTotal, {
          outcome: secretStatus === "saved" ? "granted" : "declined",
        });
        yield* FeatureMetrics.count(FeatureMetrics.vaultBrokerApprovals, {
          surface:
            options?.surface ?? (Option.isSome(pendingDeferred) ? "deferred" : "mobile_biometric"),
          verdict: secretStatus === "saved" ? "approve" : "decline",
          outcome: secretStatus === "saved" ? "granted" : "declined",
        });
        yield* threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: CommandId.make(`secret-request:${item.id}:${secretStatus}`),
            threadId: input.threadId,
            runId: item.runId,
            nodeId: item.nodeId,
            turnItemId: item.id,
            label: item.label,
            reason: item.reason,
            ...(item.url === undefined ? {} : { url: item.url }),
            ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
            ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
            ...(item.fields === undefined ? {} : { fields: item.fields }),
            ...(item.brokerRequestId === undefined
              ? {}
              : { brokerRequestId: item.brokerRequestId }),
            ...(item.signedDescriptorB64 === undefined
              ? {}
              : { signedDescriptorB64: item.signedDescriptorB64 }),
            ...(item.targetHosts === undefined ? {} : { targetHosts: item.targetHosts }),
            ...(item.deferredUntil === undefined ? {} : { deferredUntil: item.deferredUntil }),
            ...(decision.grantId === undefined ? {} : { grantId: decision.grantId }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
            Effect.tapError(() => rollbackLease),
          );
        // If a concurrent close/cancel beat us to recording, revoke the newly minted broker lease!
        if (secretStatus === "saved") {
          const postRecords = yield* threadManagement
            .getThreadRecords(input.threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(Effect.option);
          if (Option.isSome(postRecords)) {
            const card = postRecords.value.turnItems.find((candidate) => candidate.id === item.id);
            if (card?.type === "secret_request" && card.secretStatus !== "saved") {
              yield* rollbackLease;
              return yield* new SecretRequestError({ reason: "agent_stopped" });
            }
          }
        }
        if (Option.isSome(pendingDeferred) && Option.isSome(deferredRequests)) {
          yield* deferredRequests.value
            .resolveAndWake({
              threadId: input.threadId,
              turnItemId: item.id,
              outcome: secretStatus === "saved" ? "approved" : "declined",
              ...(decision.grantId === undefined ? {} : { grantId: decision.grantId }),
              ...(item.targetHosts === undefined ? {} : { hosts: item.targetHosts }),
              ...(decision.env === undefined ? {} : { envKeys: Object.keys(decision.env) }),
              ...(decision.expiresAt === undefined ? {} : { expiresAt: decision.expiresAt }),
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      // Store before recording so the card never shows saved before its values are stored. A pending
      // card's leftover values (a failed record whose cleanup also failed) are replaced, never kept.
      // Only builds from before fields cards answer one with a single value or a reference. They
      // cannot decode fields_mismatch, so they get a reason they know.
      if (
        item.fields !== undefined &&
        ("secret" in input.answer || input.answer.type === "reference")
      ) {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      const values =
        input.answer.type === "decline"
          ? undefined
          : input.answer.type === "reference" && item.fields === undefined
            ? [[undefined, yield* readReference(input.answer.reference)] as const]
            : (answerValues(item, input.answer) ??
              (yield* new SecretRequestError({ reason: "fields_mismatch" })));
      if (values !== undefined) {
        const savedAt = yield* Clock.currentTimeMillis;
        // Cleared when interrupted too, or a retry would keep these values beside its own.
        yield* Effect.forEach(values, ([field, value]) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStored({
              projectId: records.thread.projectId,
              value,
              savedAt,
            }).pipe(Effect.orDie);
            yield* store
              .set(
                storeName(yield* refFor(input.threadId, item.id, field)),
                new TextEncoder().encode(encoded),
              )
              .pipe(
                Effect.mapError(
                  (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
                ),
              );
          }),
        ).pipe(Effect.onError(() => removeAnswered(input.threadId, item)));
      }
      const secretStatus = values === undefined ? "declined" : "saved";
      yield* threadManagement
        .dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(`secret-request:${item.id}:${secretStatus}`),
          threadId: input.threadId,
          runId: item.runId,
          nodeId: item.nodeId,
          turnItemId: item.id,
          label: item.label,
          reason: item.reason,
          ...(item.url === undefined ? {} : { url: item.url }),
          ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
          ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
          ...(item.fields === undefined ? {} : { fields: item.fields }),
          ...(item.brokerRequestId === undefined ? {} : { brokerRequestId: item.brokerRequestId }),
          ...(item.signedDescriptorB64 === undefined
            ? {}
            : { signedDescriptorB64: item.signedDescriptorB64 }),
          ...(item.targetHosts === undefined ? {} : { targetHosts: item.targetHosts }),
          ...(item.deferredUntil === undefined ? {} : { deferredUntil: item.deferredUntil }),
          secretStatus,
        })
        .pipe(
          Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
          // Clear failed saves so the pending card can be answered again.
          Effect.tapError(() =>
            values !== undefined ? removeAnswered(input.threadId, item) : Effect.void,
          ),
        );
      if (values === undefined) {
        if (item.delivery === "lease") {
          yield* Metrics.increment(Metrics.secretLeasesTotal, { outcome: "declined" });
          yield* FeatureMetrics.count(FeatureMetrics.vaultBrokerApprovals, {
            surface:
              options?.surface ??
              (Option.isSome(pendingDeferred) ? "deferred" : "desktop_touch_id"),
            verdict: "decline",
            outcome: "declined",
          });
        }
        if (Option.isSome(pendingDeferred) && Option.isSome(deferredRequests)) {
          yield* deferredRequests.value
            .resolveAndWake({
              threadId: input.threadId,
              turnItemId: item.id,
              outcome: "declined",
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      // The wait may have closed the card; delete unrecorded answers because no one receives their values.
      const recorded = yield* threadManagement
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(
          // The save is recorded; an unread card keeps its values until they expire.
          Effect.tapError((cause) =>
            Effect.logWarning("Could not check a saved secret request", { cause }),
          ),
          Effect.option,
        );
      if (Option.isNone(recorded)) return;
      const card = recorded.value.turnItems.find((candidate) => candidate.id === item.id);
      if (card?.type === "secret_request" && card.secretStatus !== "saved") {
        yield* removeAnswered(input.threadId, item);
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
    },
    (effect, input) => answerLocks.withLock(`${input.threadId}\u0000${input.turnItemId}`, effect),
  );

  const savedLease: SecretRequests["Service"]["savedLease"] = Effect.fn(
    "SecretRequests.savedLease",
  )(function* (input) {
    const key = `${input.threadId}\u0000${input.turnItemId}`;
    const now = yield* Clock.currentTimeMillis;
    const cached = leasesByCard.get(key);
    if (cached !== undefined) {
      if (isLeaseExpired(now, cached.expiresAt, cached.savedAtMs)) {
        yield* deleteLeaseMetadata(input.threadId, input.turnItemId, cached.grantId);
        return Option.none();
      }
      return Option.some(cached);
    }
    if (Option.isNone(sqlOpt)) return Option.none();
    const rows = yield* sqlOpt.value<LeaseRow>`
      SELECT thread_id, turn_item_id, grant_id, env_json, expires_at, saved_at_ms
      FROM secret_request_leases
      WHERE thread_id = ${input.threadId} AND turn_item_id = ${input.turnItemId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LeaseRow>));
    const row = rows[0];
    if (row === undefined) return Option.none();
    if (isLeaseExpired(now, row.expires_at, row.saved_at_ms)) {
      yield* deleteLeaseMetadata(input.threadId, input.turnItemId, row.grant_id);
      return Option.none();
    }
    const cachedToken = callerTokensByGrant.get(row.grant_id);
    const summary: SavedLeaseSummary = {
      grantId: row.grant_id,
      ...(cachedToken !== undefined && cachedToken.threadId === input.threadId
        ? { callerToken: cachedToken.callerToken }
        : {}),
      env: Option.getOrElse(decodeEnvJson(row.env_json), () => ({})),
      ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
      savedAtMs: row.saved_at_ms,
    };
    leasesByCard.set(key, summary);
    return Option.some(summary);
  });

  const callerTokenForGrant: SecretRequests["Service"]["callerTokenForGrant"] = (input) =>
    Effect.sync(() => {
      const cached = callerTokensByGrant.get(input.grantId);
      if (cached !== undefined && cached.threadId === input.threadId) {
        return Option.some(cached.callerToken);
      }
      return Option.none();
    });

  const isCardPending: SecretRequests["Service"]["isCardPending"] = Effect.fn(
    "SecretRequests.isCardPending",
  )(function* (input) {
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.option);
    if (Option.isNone(records)) return false;
    const item = records.value.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (
      item?.type !== "secret_request" ||
      item.runId === null ||
      item.nodeId === null ||
      item.secretStatus !== "pending"
    ) {
      return false;
    }
    const run = records.value.runs.find((candidate) => candidate.id === item.runId);
    const isRunTerminal =
      run === undefined || ThreadManagementService.isTerminalRunStatus(run.status);
    if (!isRunTerminal) return true;
    const pendingDeferred = Option.isSome(deferredRequests)
      ? yield* deferredRequests.value
          .findPendingByCard({ threadId: input.threadId, turnItemId: item.id })
          .pipe(Effect.orElseSucceed(Option.none))
      : Option.none();
    return Option.isSome(pendingDeferred);
  });

  const forgetGrant: SecretRequests["Service"]["forgetGrant"] = Effect.fn(
    "SecretRequests.forgetGrant",
  )(function* (grantId) {
    callerTokensByGrant.delete(grantId);
    for (const [key, entry] of leasesByCard.entries()) {
      if (entry.grantId === grantId) {
        leasesByCard.delete(key);
      }
    }
    if (Option.isSome(sqlOpt)) {
      yield* sqlOpt.value`
        DELETE FROM secret_request_leases
        WHERE grant_id = ${grantId}
      `.pipe(Effect.ignore);
    }
  });

  const forgetAllGrants: SecretRequests["Service"]["forgetAllGrants"] = Effect.gen(function* () {
    leasesByCard.clear();
    callerTokensByGrant.clear();
    if (Option.isSome(sqlOpt)) {
      yield* sqlOpt.value`DELETE FROM secret_request_leases`.pipe(Effect.ignore);
    }
  }).pipe(Effect.withSpan("SecretRequests.forgetAllGrants"));

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const ref = yield* refFor(input.threadId, input.turnItemId);
      const stored = yield* store.get(storeName(ref)).pipe(Effect.orElseSucceed(Option.none));
      return Option.map(stored, () => ref);
    },
  );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  // Serialize get/remove so concurrent consumers cannot read the same one-use ref.
  const consumeLock = yield* Semaphore.make(1);
  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      consumeLock.withPermits(1),
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /** A live ref's value, left in the store. */
  const readRef = Effect.fn("SecretRequests.readRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    if (Option.isNone(decoded) || decoded.value.projectId !== input.projectId) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    if ((yield* Clock.currentTimeMillis) - decoded.value.savedAt > SECRET_REF_TTL_MS) {
      yield* removeLogged(storeName(input.ref));
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    const value = yield* readRef(input);
    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    return value;
  });

  const writeSecretFile = (dir: string, file: string, value: string) => {
    const partial = `${file}.partial`;
    return fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.chmod(dir, 0o700)),
      Effect.andThen(fileSystem.remove(partial, { force: true })),
      // `wx` never follows or replaces an existing path.
      Effect.andThen(
        fileSystem.writeFile(partial, new TextEncoder().encode(value), {
          flag: "wx",
          mode: 0o600,
        }),
      ),
      Effect.andThen(fileSystem.rename(partial, file)),
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
    );
  };

  const saveToFile: SecretRequests["Service"]["saveToFile"] = Effect.fn(
    "SecretRequests.saveToFile",
  )(function* (input) {
    const records = yield* threadManagement
      .getLiveThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    // Only a card that told the user the agent's commands can read the value may write it out.
    if (
      item?.type !== "secret_request" ||
      item.secretStatus !== "saved" ||
      item.delivery !== "file"
    ) {
      return yield* new SecretRequestError({ reason: "not_a_file_request" });
    }
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const projectId = records.thread.projectId;
    const deliver = Effect.fn("SecretRequests.deliverFile")(function* (field: FieldName) {
      const ref = yield* refFor(input.threadId, item.id, field);
      const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
      // One use: the file counts as delivered only once the stored copy is gone. A retry with the
      // same clientRequestId gets the file the first call wrote and finishes that removal.
      const removeStored = removeLogged(storeName(ref)).pipe(
        Effect.flatMap((removed) =>
          removed ? Effect.succeed(file) : new SecretRequestError({ reason: "consume_failed" }),
        ),
      );
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        return yield* removeStored;
      }
      // The stored value goes only after the file is complete, so a failed write can retry.
      const value = yield* readRef({ ref, projectId });
      yield* writeSecretFile(filesDir, file, value);
      return yield* removeStored;
    });
    const { fields } = item;
    return yield* Effect.gen(function* () {
      if (fields === undefined) return { file: yield* deliver(undefined) };
      const files: Record<string, string> = {};
      for (const field of fields) {
        const file = yield* deliver(field.name).pipe(
          // An optional field the user left empty was never stored.
          Effect.catchIf(
            (error) => field.optional === true && error.reason === "ref_unavailable",
            () => Effect.undefined,
          ),
        );
        if (file !== undefined) files[field.name] = file;
      }
      return { files };
    }).pipe(consumeLock.withPermits(1));
  });

  const savePasted: SecretRequests["Service"]["savePasted"] = Effect.fn(
    "SecretRequests.savePasted",
  )(function* (input) {
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const ref = yield* refFor(
      input.threadId,
      `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
    // A retry with the same clientRequestId gets the file the first call wrote, unchanged, so a
    // command already holding that path never reads another value.
    return yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) return file;
      yield* writeSecretFile(filesDir, file, input.value);
      return file;
    }).pipe(consumeLock.withPermits(1));
  });

  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    let removed = 0;
    for (const name of names) {
      const stored = yield* store.get(name).pipe(Effect.orElseSucceed(Option.none));
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isSome(decoded) && now - decoded.value.savedAt <= SECRET_REF_TTL_MS) continue;
      if (yield* removeLogged(name)) removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );
  const sweepExpiredFiles = Effect.gen(function* () {
    if (filesDir === undefined || !(yield* fileSystem.exists(filesDir))) return;
    const now = yield* Clock.currentTimeMillis;
    let removed = 0;
    for (const name of yield* fileSystem.readDirectory(filesDir)) {
      if (!FILE_NAME_PATTERN.test(name)) continue;
      const file = path.join(filesDir, name);
      const { mtime } = yield* fileSystem.stat(file);
      if (Option.exists(mtime, (time) => now - time.getTime() <= SECRET_REF_TTL_MS)) continue;
      yield* fileSystem.remove(file);
      removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_files_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret files", cause)),
    Effect.withSpan("SecretRequests.sweepExpiredFiles"),
  );
  const sweepExpiredLeases = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowSecs = Math.floor(nowMs / 1000);
    const cutoffMs = nowMs - SECRET_REF_TTL_MS;
    for (const [key, entry] of leasesByCard.entries()) {
      if (isLeaseExpired(nowMs, entry.expiresAt, entry.savedAtMs)) {
        leasesByCard.delete(key);
        callerTokensByGrant.delete(entry.grantId);
      }
    }
    if (Option.isSome(sqlOpt)) {
      yield* sqlOpt.value`
        DELETE FROM secret_request_leases
        WHERE (expires_at IS NOT NULL AND expires_at <= ${nowSecs})
           OR (expires_at IS NULL AND saved_at_ms <= ${cutoffMs})
      `.pipe(Effect.ignore);
    }
  }).pipe(Effect.withSpan("SecretRequests.sweepExpiredLeases"));
  const sweep = sweepExpired.pipe(
    Effect.andThen(sweepExpiredFiles),
    Effect.andThen(sweepExpiredLeases),
  );
  yield* sweep;
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return SecretRequests.of({
    answer,
    savedRef,
    savedLease,
    callerTokenForGrant,
    isCardPending,
    forgetGrant,
    forgetAllGrants,
    consume,
    saveToFile,
    savePasted,
  });
});

export const layer = Layer.effect(SecretRequests, make);
