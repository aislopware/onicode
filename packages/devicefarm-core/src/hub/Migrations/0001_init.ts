import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE devices (
      id          TEXT PRIMARY KEY,
      platform    TEXT NOT NULL,
      kind        TEXT NOT NULL,
      serial      TEXT NOT NULL,
      model       TEXT NOT NULL,
      name        TEXT NOT NULL,
      os_version  TEXT NOT NULL,
      agent_id    TEXT NOT NULL,
      adb_port    INTEGER UNIQUE,
      disabled    INTEGER NOT NULL DEFAULT 0,
      note        TEXT,
      first_seen  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE leases (
      id                 TEXT PRIMARY KEY,
      device_id          TEXT NOT NULL REFERENCES devices(id),
      principal          TEXT NOT NULL,
      principal_kind     TEXT NOT NULL,
      node_id            TEXT,
      node_name          TEXT,
      bound_ip           TEXT,
      purpose            TEXT,
      options            TEXT NOT NULL DEFAULT '{}',
      agent_device_token TEXT,
      sticky_hit         INTEGER NOT NULL DEFAULT 0,
      created_at         INTEGER NOT NULL,
      expires_at         INTEGER NOT NULL,
      ended_at           INTEGER,
      end_reason         TEXT
    )
  `;
  yield* sql`CREATE INDEX leases_active ON leases(device_id) WHERE ended_at IS NULL`;
  yield* sql`CREATE INDEX leases_principal ON leases(principal, created_at)`;

  yield* sql`
    CREATE TABLE affinity (
      principal  TEXT NOT NULL,
      device_id  TEXT NOT NULL,
      last_used  INTEGER NOT NULL,
      uses       INTEGER NOT NULL DEFAULT 0,
      seconds    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (principal, device_id)
    )
  `;

  yield* sql`
    CREATE TABLE audit (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         INTEGER NOT NULL,
      principal  TEXT NOT NULL,
      node       TEXT,
      src_ip     TEXT,
      action     TEXT NOT NULL,
      device_id  TEXT,
      lease_id   TEXT,
      detail     TEXT
    )
  `;
  yield* sql`CREATE INDEX audit_ts ON audit(ts)`;
  yield* sql`CREATE INDEX audit_device ON audit(device_id, ts)`;
  yield* sql`CREATE INDEX audit_principal ON audit(principal, ts)`;
});
