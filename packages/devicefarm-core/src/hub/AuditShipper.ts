// oxlint-disable effecttsgo/node-builtin-import -- Reads credential files and host name via node:fs and node:os.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import type { AuditEntry } from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { EventBus } from "./EventBus.ts";
import { FarmMetrics } from "./FarmMetrics.ts";
import { HubConfig, type VlogsConfig } from "./HubConfig.ts";
import { formatRfc3339, nowSeconds, sortedJson, urlEncode } from "./util.ts";

const SINK = "victorialogs";
const MIN_BATCH = 1;
const MAX_BATCH = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

export class AuditShipError extends Schema.TaggedError<AuditShipError>()("AuditShipError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Clamps the configured VictoriaLogs batch size to `1..=10_000` (fixing F13). */
export const clampBatch = (batch: number): number =>
  Math.min(Math.max(Math.trunc(batch), MIN_BATCH), MAX_BATCH);

/** One audit entry formatted as a VictoriaLogs JSON line; empty fields are omitted. */
export const toVlogsLine = (
  entry: AuditEntry,
  app: string,
  host: string,
): Record<string, string | number> => {
  const on = entry.device_id !== null && entry.device_id !== "" ? ` on ${entry.device_id}` : "";
  const out: Record<string, string | number> = {
    _time: formatRfc3339(entry.ts),
    _msg: `${entry.action} by ${entry.principal}${on}`,
    app,
    host,
    audit_id: entry.id,
    action: entry.action,
    principal: entry.principal,
  };
  const optional: ReadonlyArray<readonly [string, string | null]> = [
    ["node", entry.node],
    ["src_ip", entry.src_ip],
    ["device_id", entry.device_id],
    ["lease_id", entry.lease_id],
    ["detail", entry.detail],
  ];
  for (const [key, value] of optional) {
    if (value !== null && value !== "") out[key] = value;
  }
  return out;
};

/** VictoriaLogs JSON-line ingest URL with `app` and `host` stream fields. */
export const insertUrl = (base: string): string =>
  `${base.replace(/\/+$/, "")}/insert/jsonline?_stream_fields=app,host&_time_field=_time&_msg_field=_msg`;

/** Grafana Explore link targeting VictoriaLogs for `app`. */
export const exploreUrl = (grafana: string, app: string): string => {
  const left = sortedJson({
    datasource: "VictoriaLogs",
    queries: [
      {
        refId: "A",
        expr: `app:${app}`,
        datasource: { type: "victoriametrics-logs-datasource", uid: "VictoriaLogs" },
      },
    ],
    range: { from: "now-24h", to: "now" },
  });
  return `${grafana.replace(/\/+$/, "")}/explore?orgId=1&left=${urlEncode(left)}`;
};

const resolveHostname = (): string => {
  try {
    const fromEtc = NodeFS.readFileSync("/etc/hostname", "utf8").trim();
    if (fromEtc !== "") return fromEtc;
  } catch {}
  const osHost = NodeOS.hostname().trim();
  return osHost !== "" ? osHost : "farm-hub";
};

/** Ships audit rows out of the SQLite outbox to VictoriaLogs with durable cursor tracking. */
export class AuditShipper extends Context.Service<
  AuditShipper,
  {
    readonly backlog: Effect.Effect<number>;
    readonly shipOnce: (
      cfg: VlogsConfig,
      password: string,
      host: string,
    ) => Effect.Effect<number, AuditShipError>;
  }
>()("@onicode/devicefarm-core/hub/AuditShipper") {
  static readonly layer = Layer.effect(
    AuditShipper,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const metrics = yield* FarmMetrics;

      const cursor = Effect.fn("AuditShipper.cursor")(function* () {
        const rows = yield* sql<{ readonly last_id: number }>`
          SELECT last_id FROM ship_cursor WHERE sink = ${SINK}
        `.pipe(Effect.orDie);
        return Number(rows[0]?.last_id ?? 0);
      });

      const backlog = Effect.fn("AuditShipper.backlog")(function* () {
        const lastId = yield* cursor();
        const rows = yield* sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM audit WHERE id > ${lastId}
        `.pipe(Effect.orDie);
        return Number(rows[0]?.n ?? 0);
      });

      const shipOnce = Effect.fn("AuditShipper.shipOnce")(function* (
        cfg: VlogsConfig,
        password: string,
        host: string,
      ): Effect.fn.Return<number, AuditShipError> {
        const after = yield* cursor();
        const limit = clampBatch(cfg.batch);
        const rows = yield* sql<AuditEntry>`
          SELECT id, ts, principal, node, src_ip, action, device_id, lease_id, detail
          FROM audit WHERE id > ${after} ORDER BY id LIMIT ${limit}
        `.pipe(Effect.orDie);
        const last = rows[rows.length - 1]?.id;
        if (last === undefined) return 0;

        const body = `${rows.map((row) => sortedJson(toVlogsLine(row, cfg.app, host))).join("\n")}\n`;
        const authHeader = `Basic ${Buffer.from(`${cfg.user}:${password}`, "utf8").toString("base64")}`;

        const response = yield* Effect.tryPromise({
          try: () =>
            // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- AuditShipper keeps Hub.coreLayer free of HttpClient so tests run without an HTTP client layer.
            fetch(insertUrl(cfg.url), {
              method: "POST",
              headers: {
                authorization: authHeader,
                "content-type": "application/stream+json",
              },
              body,
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            }),
          catch: (cause) =>
            new AuditShipError({
              detail: `send: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });

        if (!response.ok) {
          const text = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () => "",
          }).pipe(Effect.orElseSucceed(() => ""));
          return yield* new AuditShipError({
            detail: `${response.status}: ${text.slice(0, 300)}`,
          });
        }

        yield* sql`
          INSERT INTO ship_cursor (sink, last_id) VALUES (${SINK}, ${last})
          ON CONFLICT(sink) DO UPDATE SET last_id = excluded.last_id
        `.pipe(Effect.orDie);
        yield* metrics.vlogsShipped(rows.length, yield* nowSeconds);
        return rows.length;
      });

      return AuditShipper.of({
        backlog: backlog(),
        shipOnce,
      });
    }),
  );

  /** Background shipper worker; kept as a separate layer so unit tests can drive `shipOnce`. */
  static readonly workerLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const cfg = config.victorialogs;
      if (cfg === undefined) return;
      const shipper = yield* AuditShipper;
      const events = yield* EventBus;
      const metrics = yield* FarmMetrics;

      const password = yield* Effect.try({
        try: () => NodeFS.readFileSync(cfg.passwordFile, "utf8").trim(),
        catch: (cause) =>
          new AuditShipError({
            detail: `read ${cfg.passwordFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logError(`victorialogs: ${error.detail}; audit shipping is off`),
            undefined,
          ),
        ),
      );
      if (password === undefined) return;

      const host = resolveHostname();
      const batchLimit = clampBatch(cfg.batch);
      yield* Effect.logInfo(`shipping audit to VictoriaLogs at ${cfg.url}`);

      yield* Effect.gen(function* () {
        let backoffSecs = 1;
        while (true) {
          const result = yield* Effect.result(shipper.shipOnce(cfg, password, host));
          if (result._tag === "Success") {
            backoffSecs = 1;
            if (result.success >= batchLimit) continue;
            yield* Effect.raceFirst(
              Effect.andThen(events.awaitAuditAdded, Effect.sleep(Duration.millis(500))),
              Effect.sleep(Duration.seconds(30)),
            );
          } else {
            yield* metrics.vlogsError;
            yield* Effect.logWarning(
              `victorialogs: ${result.failure.message}; retry in ${backoffSecs}s`,
            );
            yield* Effect.sleep(Duration.seconds(backoffSecs));
            backoffSecs = Math.min(backoffSecs * 2, 300);
          }
        }
      }).pipe(Effect.forkScoped);
    }),
  );
}
