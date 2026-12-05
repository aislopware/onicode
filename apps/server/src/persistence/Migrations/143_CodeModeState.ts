import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Code-mode script state: saved values, declarations, call records and the npm lock, per thread.
// Every row carries the run its exec ran under (rollback) and a per-thread commit order (head).
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE code_mode_values (
      thread_id TEXT NOT NULL,
      exec_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      commit_seq INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('final', 'overwritten', 'deleted')),
      blob_sha256 TEXT,
      blob_bytes INTEGER NOT NULL DEFAULT 0,
      value_type TEXT NOT NULL,
      preview TEXT NOT NULL,
      line INTEGER,
      col INTEGER,
      size_bytes INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      used_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, exec_id, seq)
    )
  `;
  yield* sql`CREATE INDEX code_mode_values_head_idx ON code_mode_values(thread_id, name, commit_seq, seq)`;
  yield* sql`CREATE INDEX code_mode_values_run_idx ON code_mode_values(thread_id, run_id)`;
  yield* sql`CREATE INDEX code_mode_values_blob_idx ON code_mode_values(blob_sha256) WHERE blob_sha256 IS NOT NULL`;
  yield* sql`
    CREATE TABLE code_mode_decls (
      thread_id TEXT NOT NULL,
      exec_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      commit_seq INTEGER NOT NULL,
      name TEXT NOT NULL,
      decl_kind TEXT NOT NULL CHECK (decl_kind IN ('function', 'class')),
      source TEXT NOT NULL,
      source_sha256 TEXT NOT NULL,
      uses_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, exec_id, name)
    )
  `;
  yield* sql`CREATE INDEX code_mode_decls_head_idx ON code_mode_decls(thread_id, name, commit_seq)`;
  yield* sql`CREATE INDEX code_mode_decls_run_idx ON code_mode_decls(thread_id, run_id)`;
  yield* sql`
    CREATE TABLE code_mode_calls (
      thread_id TEXT NOT NULL,
      exec_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      commit_seq INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      op TEXT NOT NULL,
      status TEXT NOT NULL,
      result_blob_sha256 TEXT,
      blob_bytes INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, exec_id, seq)
    )
  `;
  yield* sql`CREATE INDEX code_mode_calls_run_idx ON code_mode_calls(thread_id, run_id)`;
  yield* sql`CREATE INDEX code_mode_calls_blob_idx ON code_mode_calls(result_blob_sha256) WHERE result_blob_sha256 IS NOT NULL`;
  yield* sql`
    CREATE TABLE code_mode_packages (
      thread_id TEXT NOT NULL,
      exec_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      commit_seq INTEGER NOT NULL,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      integrity TEXT NOT NULL,
      resolved_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, exec_id, name)
    )
  `;
  yield* sql`CREATE INDEX code_mode_packages_head_idx ON code_mode_packages(thread_id, name, commit_seq)`;
  yield* sql`CREATE INDEX code_mode_packages_run_idx ON code_mode_packages(thread_id, run_id)`;
  // A forked thread whose source state was copied; a later clear must not copy it again.
  yield* sql`
    CREATE TABLE code_mode_forks (
      thread_id TEXT PRIMARY KEY,
      copied_at TEXT NOT NULL
    )
  `;
  // The last commit order handed out: rollback and clear delete rows, but a base taken before
  // them must still see every later commit as newer.
  yield* sql`
    CREATE TABLE code_mode_commit_seqs (
      thread_id TEXT PRIMARY KEY,
      commit_seq INTEGER NOT NULL
    )
  `;
});
