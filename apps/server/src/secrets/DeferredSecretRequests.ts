import {
  CommandId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  SecretBrokerRpcError,
  ThreadId,
  TurnItemId,
  type DeferredSecretRequestListResult,
  type DeferredSecretRequestSummary,
  type SecretBrokerTier,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const DEFAULT_DEFERRED_TTL_MS = 16 * 60 * 60 * 1000;
const HostsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeHostsJson = Schema.encodeUnknownEffect(HostsJson);
const decodeHostsJson = Schema.decodeUnknownOption(HostsJson);

export interface DeferredSecretRecord {
  readonly requestId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly turnItemId: TurnItemId;
  readonly projectId: ProjectId;
  readonly label: string;
  readonly tier: SecretBrokerTier;
  readonly targetHosts: ReadonlyArray<string>;
  readonly brokerRequestId?: string | undefined;
  readonly signedDescriptorB64?: string | undefined;
  readonly status: "pending" | "approved" | "declined" | "expired";
  readonly expiresAt: IsoDateTime;
  readonly createdAt: IsoDateTime;
  readonly resolvedAt?: IsoDateTime | undefined;
}

export interface DeferSecretRequestInput {
  readonly requestId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly turnItemId: TurnItemId;
  readonly projectId: ProjectId;
  readonly label: string;
  readonly tier: SecretBrokerTier;
  readonly targetHosts: ReadonlyArray<string>;
  readonly brokerRequestId?: string | undefined;
  readonly signedDescriptorB64?: string | undefined;
  readonly ttlMs?: number | undefined;
}

export interface ResolveDeferredInput {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly outcome: "approved" | "declined";
  readonly grantId?: string | undefined;
  readonly hosts?: ReadonlyArray<string> | undefined;
  readonly envKeys?: ReadonlyArray<string> | undefined;
  readonly expiresAt?: number | undefined;
}

interface RawRow {
  readonly request_id: string;
  readonly thread_id: string;
  readonly run_id: string;
  readonly turn_item_id: string;
  readonly project_id: string;
  readonly label: string;
  readonly tier: string;
  readonly target_hosts_json: string;
  readonly broker_request_id: string | null;
  readonly signed_descriptor_b64: string | null;
  readonly status: string;
  readonly expires_at: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

function parseHosts(json: string): ReadonlyArray<string> {
  return Option.getOrElse(decodeHostsJson(json), () => []);
}

function rowToRecord(row: RawRow): DeferredSecretRecord {
  const tier: SecretBrokerTier = row.tier === "tier_a" ? "tier_a" : "tier_b";
  const status: DeferredSecretRecord["status"] =
    row.status === "approved" || row.status === "declined" || row.status === "expired"
      ? row.status
      : "pending";
  return {
    requestId: row.request_id,
    threadId: ThreadId.make(row.thread_id),
    runId: RunId.make(row.run_id),
    turnItemId: TurnItemId.make(row.turn_item_id),
    projectId: ProjectId.make(row.project_id),
    label: row.label,
    tier,
    targetHosts: parseHosts(row.target_hosts_json),
    ...(row.broker_request_id === null ? {} : { brokerRequestId: row.broker_request_id }),
    ...(row.signed_descriptor_b64 === null
      ? {}
      : { signedDescriptorB64: row.signed_descriptor_b64 }),
    status,
    expiresAt: IsoDateTime.make(row.expires_at),
    createdAt: IsoDateTime.make(row.created_at),
    ...(row.resolved_at === null ? {} : { resolvedAt: IsoDateTime.make(row.resolved_at) }),
  };
}

function recordToSummary(rec: DeferredSecretRecord): DeferredSecretRequestSummary {
  return {
    requestId: rec.requestId,
    threadId: rec.threadId,
    turnItemId: rec.turnItemId,
    label: rec.label,
    tier: rec.tier,
    targetHosts: [...rec.targetHosts],
    ...(rec.brokerRequestId === undefined ? {} : { brokerRequestId: rec.brokerRequestId }),
    ...(rec.signedDescriptorB64 === undefined
      ? {}
      : { signedDescriptorB64: rec.signedDescriptorB64 }),
    expiresAt: rec.expiresAt,
    createdAt: rec.createdAt,
  };
}

export class DeferredSecretRequests extends Context.Service<
  DeferredSecretRequests,
  {
    readonly defer: (
      input: DeferSecretRequestInput,
    ) => Effect.Effect<DeferredSecretRecord, SecretBrokerRpcError>;
    readonly listPending: Effect.Effect<DeferredSecretRequestListResult, SecretBrokerRpcError>;
    readonly findPendingByCard: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<DeferredSecretRecord>, SecretBrokerRpcError>;
    readonly resolveAndWake: (
      input: ResolveDeferredInput,
    ) => Effect.Effect<boolean, SecretBrokerRpcError>;
    readonly sweepExpired: Effect.Effect<number>;
  }
>()("onicode/secrets/DeferredSecretRequests") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;

  const mapSqlError = (op: string) => (cause: unknown) =>
    new SecretBrokerRpcError({
      code: "storage_error",
      detail: `Deferred secret request ${op} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    });

  const defer: DeferredSecretRequests["Service"]["defer"] = Effect.fn(
    "DeferredSecretRequests.defer",
  )(function* (input) {
    const now = yield* DateTime.now;
    const ttlMs = input.ttlMs ?? DEFAULT_DEFERRED_TTL_MS;
    const createdAt = IsoDateTime.make(DateTime.formatIso(now));
    const expiresAt = IsoDateTime.make(
      DateTime.formatIso(DateTime.addDuration(now, Duration.millis(ttlMs))),
    );
    const hostsJson = yield* encodeHostsJson(input.targetHosts).pipe(
      Effect.mapError(mapSqlError("encodeHosts")),
    );
    yield* sql`
      INSERT INTO deferred_secret_requests (
        request_id,
        thread_id,
        run_id,
        turn_item_id,
        project_id,
        label,
        tier,
        target_hosts_json,
        broker_request_id,
        signed_descriptor_b64,
        status,
        expires_at,
        created_at,
        resolved_at
      ) VALUES (
        ${input.requestId},
        ${input.threadId},
        ${input.runId},
        ${input.turnItemId},
        ${input.projectId},
        ${input.label},
        ${input.tier},
        ${hostsJson},
        ${input.brokerRequestId ?? null},
        ${input.signedDescriptorB64 ?? null},
        'pending',
        ${expiresAt},
        ${createdAt},
        NULL
      )
      ON CONFLICT(request_id) DO UPDATE SET
        broker_request_id = excluded.broker_request_id,
        signed_descriptor_b64 = excluded.signed_descriptor_b64,
        expires_at = excluded.expires_at
    `.pipe(Effect.mapError(mapSqlError("defer")));
    yield* Metrics.increment(Metrics.secretDeferredTotal, {
      outcome: "deferred",
      tier: input.tier,
    });
    return {
      requestId: input.requestId,
      threadId: input.threadId,
      runId: input.runId,
      turnItemId: input.turnItemId,
      projectId: input.projectId,
      label: input.label,
      tier: input.tier,
      targetHosts: [...input.targetHosts],
      ...(input.brokerRequestId === undefined ? {} : { brokerRequestId: input.brokerRequestId }),
      ...(input.signedDescriptorB64 === undefined
        ? {}
        : { signedDescriptorB64: input.signedDescriptorB64 }),
      status: "pending",
      expiresAt,
      createdAt,
    };
  });

  const listPending: DeferredSecretRequests["Service"]["listPending"] = Effect.gen(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<RawRow>`
      SELECT
        request_id,
        thread_id,
        run_id,
        turn_item_id,
        project_id,
        label,
        tier,
        target_hosts_json,
        broker_request_id,
        signed_descriptor_b64,
        status,
        expires_at,
        created_at,
        resolved_at
      FROM deferred_secret_requests
      WHERE status = 'pending' AND expires_at > ${nowIso}
      ORDER BY created_at ASC
    `.pipe(Effect.mapError(mapSqlError("listPending")));
    return { items: rows.map((row) => recordToSummary(rowToRecord(row))) };
  }).pipe(Effect.withSpan("DeferredSecretRequests.listPending"));

  const findPendingByCard: DeferredSecretRequests["Service"]["findPendingByCard"] = Effect.fn(
    "DeferredSecretRequests.findPendingByCard",
  )(function* (input) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<RawRow>`
      SELECT
        request_id,
        thread_id,
        run_id,
        turn_item_id,
        project_id,
        label,
        tier,
        target_hosts_json,
        broker_request_id,
        signed_descriptor_b64,
        status,
        expires_at,
        created_at,
        resolved_at
      FROM deferred_secret_requests
      WHERE thread_id = ${input.threadId}
        AND turn_item_id = ${input.turnItemId}
        AND status = 'pending'
        AND expires_at > ${nowIso}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("findPendingByCard")));
    const first = rows[0];
    return first === undefined ? Option.none() : Option.some(rowToRecord(first));
  });

  const resolveAndWake: DeferredSecretRequests["Service"]["resolveAndWake"] = Effect.fn(
    "DeferredSecretRequests.resolveAndWake",
  )(function* (input) {
    const existing = yield* findPendingByCard({
      threadId: input.threadId,
      turnItemId: input.turnItemId,
    });
    if (Option.isNone(existing)) return false;
    const record = existing.value;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE deferred_secret_requests
      SET status = ${input.outcome}, resolved_at = ${nowIso}
      WHERE request_id = ${record.requestId} AND status = 'pending'
    `.pipe(Effect.mapError(mapSqlError("resolveAndWake")));
    yield* Metrics.increment(Metrics.secretDeferredTotal, {
      outcome: input.outcome,
      tier: record.tier,
    });

    const hostsSummary =
      input.hosts && input.hosts.length > 0
        ? input.hosts.join(", ")
        : record.targetHosts.join(", ");
    const envKeysSummary =
      input.envKeys && input.envKeys.length > 0 ? input.envKeys.join(", ") : "(none)";
    const wakeText =
      input.outcome === "approved" && input.grantId !== undefined
        ? [
            `Deferred secret request "${record.label}" was approved by the user.`,
            `Grant ID: ${input.grantId}`,
            `Allowed hosts: ${hostsSummary || "(broker policy)"}`,
            `Placeholder env vars: ${envKeysSummary}`,
            `Run shell commands with: oni-secret run ${input.grantId} -- <command>`,
            `Or call oni.secrets.fetch({ grantId: "${input.grantId}", ... }) in run_code.`,
            `Re-check whether this task is still relevant before proceeding.`,
          ].join("\n")
        : `Deferred secret request "${record.label}" was declined by the user. Continue without it or explain what remains blocked.`;

    yield* threadManagement
      .sendToThread({
        projectId: record.projectId,
        commandId: CommandId.make(`secret-approval-wake:${record.turnItemId}`),
        threadId: record.threadId,
        messageId: MessageId.make(`msg:secret-wake:${record.turnItemId}`),
        text: wakeText,
        attachments: [],
        mode: "auto",
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not wake thread after deferred secret resolution", {
            threadId: record.threadId,
            requestId: record.requestId,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    return true;
  });

  const sweepExpired: DeferredSecretRequests["Service"]["sweepExpired"] = Effect.gen(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const expired = yield* sql<RawRow>`
      SELECT
        request_id,
        thread_id,
        run_id,
        turn_item_id,
        project_id,
        label,
        tier,
        target_hosts_json,
        broker_request_id,
        signed_descriptor_b64,
        status,
        expires_at,
        created_at,
        resolved_at
      FROM deferred_secret_requests
      WHERE status = 'pending' AND expires_at <= ${nowIso}
    `;
    if (expired.length === 0) return 0;
    yield* sql`
      UPDATE deferred_secret_requests
      SET status = 'expired', resolved_at = ${nowIso}
      WHERE status = 'pending' AND expires_at <= ${nowIso}
    `;
    yield* Metrics.increment(Metrics.secretDeferredTotal, { outcome: "expired" }, expired.length);
    return expired.length;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not sweep expired deferred secret requests", { cause }).pipe(
        Effect.as(0),
      ),
    ),
    Effect.withSpan("DeferredSecretRequests.sweepExpired"),
  );

  yield* sweepExpired;
  yield* sweepExpired.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return DeferredSecretRequests.of({
    defer,
    listPending,
    findPendingByCard,
    resolveAndWake,
    sweepExpired,
  });
});

export const layer = Layer.effect(DeferredSecretRequests, make);
