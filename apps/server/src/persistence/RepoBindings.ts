import { IsoDateTime, ProjectId, type RepoBindingRecord, RepoBindingVia } from "@onicode/contracts";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export interface StoredRepoBinding extends RepoBindingRecord {
  readonly remoteUrlAtBind: string | null;
}

export type ActiveRepoBindingVia = Exclude<RepoBindingVia, "unlinked">;

export type RepoBindingRepositoryError = PersistenceSqlError | PersistenceDecodeError;

const RepoBindingRowSchema = Schema.Struct({
  project_id: ProjectId,
  repo_scope_key: Schema.String,
  bound_via: RepoBindingVia,
  bound_at: IsoDateTime,
  remote_url_at_bind: Schema.NullOr(Schema.String),
});

const decodeRepoBindingRow = Schema.decodeUnknownEffect(RepoBindingRowSchema);

function rowToStoredBinding(row: typeof RepoBindingRowSchema.Type): StoredRepoBinding {
  const scopeKey = row.repo_scope_key.trim();
  return {
    projectId: row.project_id,
    repoScopeKey: row.bound_via === "unlinked" || scopeKey.length === 0 ? null : scopeKey,
    boundVia: row.bound_via,
    boundAt: row.bound_at,
    remoteUrlAtBind: row.remote_url_at_bind,
  };
}

export class RepoBindingRepository extends Context.Service<
  RepoBindingRepository,
  {
    readonly get: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<StoredRepoBinding>, RepoBindingRepositoryError>;
    readonly list: () => Effect.Effect<
      ReadonlyArray<StoredRepoBinding>,
      RepoBindingRepositoryError
    >;
    readonly bind: (input: {
      readonly projectId: ProjectId;
      readonly repoScopeKey: string;
      readonly boundVia: ActiveRepoBindingVia;
      readonly boundAt?: string;
      readonly remoteUrlAtBind?: string | null;
    }) => Effect.Effect<StoredRepoBinding, RepoBindingRepositoryError>;
    readonly unlink: (input: {
      readonly projectId: ProjectId;
      readonly boundAt?: string;
    }) => Effect.Effect<StoredRepoBinding, RepoBindingRepositoryError>;
    readonly remove: (projectId: ProjectId) => Effect.Effect<void, RepoBindingRepositoryError>;
    readonly listByRepoScopeKey: (
      repoScopeKey: string,
    ) => Effect.Effect<ReadonlyArray<StoredRepoBinding>, RepoBindingRepositoryError>;
  }
>()("onicode/persistence/RepoBindings/RepoBindingRepository") {}

const toSqlOrDecodeError =
  (operation: string) =>
  (cause: unknown): RepoBindingRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError("RepoBinding", cause)
      : new PersistenceSqlError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  return RepoBindingRepository.of({
    get: Effect.fn("RepoBindingRepository.get")(
      function* (projectId) {
        const rows = yield* sql`
          SELECT project_id, repo_scope_key, bound_via, bound_at, remote_url_at_bind
          FROM repo_bindings
          WHERE project_id = ${projectId}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows[0] === undefined) return Option.none();
        const decoded = yield* decodeRepoBindingRow(rows[0]);
        return Option.some(rowToStoredBinding(decoded));
      },
      Effect.mapError(toSqlOrDecodeError("getRepoBinding")),
    ),

    list: Effect.fn("RepoBindingRepository.list")(
      function* () {
        const rows = yield* sql`
          SELECT project_id, repo_scope_key, bound_via, bound_at, remote_url_at_bind
          FROM repo_bindings
          ORDER BY bound_at, project_id
        `.pipe(NodeSqliteClient.readOnly);
        const decoded = yield* Effect.forEach(rows, (row) => decodeRepoBindingRow(row));
        return decoded.map(rowToStoredBinding);
      },
      Effect.mapError(toSqlOrDecodeError("listRepoBindings")),
    ),

    bind: Effect.fn("RepoBindingRepository.bind")(function* (input) {
      const normalizedScope = input.repoScopeKey.trim();
      const boundAt = input.boundAt ?? (yield* nowIso);
      const remoteUrlAtBind = input.remoteUrlAtBind ?? null;
      yield* sql`
        INSERT INTO repo_bindings (
          project_id, repo_scope_key, bound_via, bound_at, remote_url_at_bind
        )
        VALUES (
          ${input.projectId}, ${normalizedScope}, ${input.boundVia}, ${boundAt}, ${remoteUrlAtBind}
        )
        ON CONFLICT (project_id) DO UPDATE SET
          repo_scope_key = excluded.repo_scope_key,
          bound_via = excluded.bound_via,
          bound_at = excluded.bound_at,
          remote_url_at_bind = excluded.remote_url_at_bind
      `.pipe(Effect.mapError(toSqlOrDecodeError("bindRepo")));
      return {
        projectId: input.projectId,
        repoScopeKey: normalizedScope,
        boundVia: input.boundVia,
        boundAt,
        remoteUrlAtBind,
      };
    }),

    unlink: Effect.fn("RepoBindingRepository.unlink")(function* (input) {
      const boundAt = input.boundAt ?? (yield* nowIso);
      yield* sql`
        INSERT INTO repo_bindings (
          project_id, repo_scope_key, bound_via, bound_at, remote_url_at_bind
        )
        VALUES (${input.projectId}, '', 'unlinked', ${boundAt}, NULL)
        ON CONFLICT (project_id) DO UPDATE SET
          repo_scope_key = '',
          bound_via = 'unlinked',
          bound_at = excluded.bound_at,
          remote_url_at_bind = NULL
      `.pipe(Effect.mapError(toSqlOrDecodeError("unlinkRepo")));
      return {
        projectId: input.projectId,
        repoScopeKey: null,
        boundVia: "unlinked" as const,
        boundAt,
        remoteUrlAtBind: null,
      };
    }),

    remove: Effect.fn("RepoBindingRepository.remove")(function* (projectId) {
      yield* sql`DELETE FROM repo_bindings WHERE project_id = ${projectId}`.pipe(
        Effect.mapError(toSqlOrDecodeError("removeRepoBinding")),
      );
    }),

    listByRepoScopeKey: Effect.fn("RepoBindingRepository.listByRepoScopeKey")(
      function* (repoScopeKey) {
        const normalized = repoScopeKey.trim();
        if (normalized.length === 0) return [];
        const rows = yield* sql`
          SELECT project_id, repo_scope_key, bound_via, bound_at, remote_url_at_bind
          FROM repo_bindings
          WHERE repo_scope_key = ${normalized} AND bound_via <> 'unlinked'
          ORDER BY bound_at, project_id
        `.pipe(NodeSqliteClient.readOnly);
        const decoded = yield* Effect.forEach(rows, (row) => decodeRepoBindingRow(row));
        return decoded.map(rowToStoredBinding);
      },
      Effect.mapError(toSqlOrDecodeError("listRepoBindingsByScopeKey")),
    ),
  });
});

export const layer = Layer.effect(RepoBindingRepository, make);
