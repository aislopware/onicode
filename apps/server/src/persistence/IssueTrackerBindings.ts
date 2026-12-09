import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  IssueTrackerProjectBinding,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  ProjectId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type IssueTrackerBindingsRepositoryError,
} from "./Errors.ts";
import { RepoBindingRepository } from "./RepoBindings.ts";

/** Portable `repo-settings` representation of a project's issue tracker binding by account slug. */
export const PortableIssueTrackerRepoBinding = Schema.Struct({
  tracker: IssueTrackerKind,
  /** Added-account slug, or `null` for the tracker's default first account. */
  accountId: Schema.NullOr(IssueTrackerAccountId),
  scope: TrimmedNonEmptyString,
  additionalScopes: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES),
  ),
});
export type PortableIssueTrackerRepoBinding = typeof PortableIssueTrackerRepoBinding.Type;

export interface ExportedRepoIssueTrackerBinding {
  readonly repoScopeKey: string;
  readonly binding: PortableIssueTrackerRepoBinding;
  readonly projectIds: ReadonlyArray<ProjectId>;
  /** True when every bound local checkout of `repoScopeKey` shares the exact same binding. */
  readonly consistent: boolean;
}

export interface ApplySyncedRepoIssueTrackerBindingResult {
  readonly appliedProjectIds: ReadonlyArray<ProjectId>;
  readonly missingAccountSlug?: IssueTrackerAccountId;
}

export function toPortableIssueTrackerBinding(
  binding: IssueTrackerProjectBinding,
): PortableIssueTrackerRepoBinding {
  return {
    tracker: binding.tracker,
    accountId: binding.accountId ?? null,
    scope: binding.scope,
    additionalScopes: [...(binding.additionalScopes ?? [])],
  };
}

export function fromPortableIssueTrackerBinding(
  portable: PortableIssueTrackerRepoBinding,
): IssueTrackerProjectBinding {
  return {
    tracker: portable.tracker,
    ...(portable.accountId !== null ? { accountId: portable.accountId } : {}),
    scope: portable.scope,
    additionalScopes: [...portable.additionalScopes],
  };
}

export function portableIssueTrackerBindingsEqual(
  left: PortableIssueTrackerRepoBinding,
  right: PortableIssueTrackerRepoBinding,
): boolean {
  return (
    left.tracker === right.tracker &&
    left.accountId === right.accountId &&
    left.scope === right.scope &&
    left.additionalScopes.length === right.additionalScopes.length &&
    left.additionalScopes.every((scope, index) => scope === right.additionalScopes[index])
  );
}

const BindingRow = Schema.Struct({
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  accountId: Schema.NullOr(IssueTrackerAccountId),
  scope: Schema.String,
  additionalScopes: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const AccountRow = Schema.Struct({
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId,
});

/**
 * Which standalone issue tracker scopes each project reads beside its git host's own issues. A
 * project is bound to one tracker at most, and only while it has a row.
 */
export class IssueTrackerBindingsRepository extends Context.Service<
  IssueTrackerBindingsRepository,
  {
    readonly list: (
      projectId?: ProjectId,
    ) => Effect.Effect<
      ReadonlyMap<ProjectId, IssueTrackerProjectBinding>,
      IssueTrackerBindingsRepositoryError
    >;
    /** Null unbinds. A binding without `additionalScopes` keeps the stored ones on its tracker. */
    readonly set: (input: {
      readonly projectId: ProjectId;
      readonly binding: IssueTrackerProjectBinding | null;
      /** When the binding was saved, as an ISO instant. */
      readonly updatedAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /**
     * Unbinds every project that pointed at one account, when its credential is removed, and
     * forgets an added account. A null account is the tracker's first, which has no row.
     */
    readonly removeAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId | null;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /** The accounts added beside each tracker's first, oldest first. */
    readonly listAccounts: Effect.Effect<
      ReadonlyArray<{
        readonly tracker: IssueTrackerKind;
        readonly accountId: IssueTrackerAccountId;
      }>,
      IssueTrackerBindingsRepositoryError
    >;
    readonly addAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId;
      /** When the account was added, as an ISO instant. */
      readonly createdAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /** Exports portable bindings grouped by `repoScopeKey` for bound local projects. */
    readonly exportRepoBindings: (
      repoBindings: ReadonlyArray<{
        readonly projectId: ProjectId;
        readonly repoScopeKey: string | null;
      }>,
    ) => Effect.Effect<
      ReadonlyArray<ExportedRepoIssueTrackerBinding>,
      IssueTrackerBindingsRepositoryError
    >;
    /** Applies (or unbinds when `null`) a synced portable binding across bound local checkouts. */
    readonly applySyncedRepoBinding: (input: {
      readonly projectIds: ReadonlyArray<ProjectId>;
      readonly binding: PortableIssueTrackerRepoBinding | null;
      readonly updatedAt: string;
      /** When true, skips writing if a non-null `accountId` slug does not exist locally yet. */
      readonly requireAccount?: boolean;
    }) => Effect.Effect<
      ApplySyncedRepoIssueTrackerBindingResult,
      IssueTrackerBindingsRepositoryError
    >;
  }
>()("onicode/persistence/IssueTrackerBindings/IssueTrackerBindingsRepository") {}

const encodeAdditionalScopes = Schema.encodeEffect(BindingRow.fields.additionalScopes);

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): IssueTrackerBindingsRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const select = sql`
    SELECT project_id AS "projectId", tracker AS "tracker", account_id AS "accountId",
      scope AS "scope", additional_scopes AS "additionalScopes"
    FROM issue_tracker_bindings
  `;
  const listRows = SqlSchema.findAll({
    Request: Schema.UndefinedOr(ProjectId),
    Result: BindingRow,
    execute: (projectId) =>
      projectId === undefined ? select : sql`${select} WHERE project_id = ${projectId}`,
  });

  const listAccountRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AccountRow,
    execute: () =>
      sql`
        SELECT tracker AS "tracker", account_id AS "accountId"
        FROM issue_tracker_accounts
        ORDER BY created_at, account_id
      `,
  });

  const listBindings = Effect.fn("IssueTrackerBindingsRepository.list")((projectId?: ProjectId) =>
    listRows(projectId).pipe(
      Effect.map(
        (rows) =>
          new Map(
            rows.map(
              ({ projectId, accountId, additionalScopes, ...binding }) =>
                [
                  projectId,
                  {
                    ...binding,
                    ...(accountId === null ? {} : { accountId }),
                    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
                  },
                ] as const,
            ),
          ),
      ),
      Effect.mapError(toSqlOrDecodeError("listIssueTrackerBindings", "IssueTrackerBinding")),
    ),
  );

  const setBinding = Effect.fn("IssueTrackerBindingsRepository.set")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly binding: IssueTrackerProjectBinding | null;
      readonly updatedAt: string;
    }) {
      if (input.binding === null) {
        yield* sql`DELETE FROM issue_tracker_bindings WHERE project_id = ${input.projectId}`;
        return;
      }
      const additionalScopes = yield* encodeAdditionalScopes(input.binding.additionalScopes ?? []);
      const keepStoredScopes = input.binding.additionalScopes === undefined ? 1 : 0;
      yield* sql`
            INSERT INTO issue_tracker_bindings (project_id, tracker, account_id, scope, additional_scopes, updated_at)
            VALUES (
              ${input.projectId}, ${input.binding.tracker}, ${input.binding.accountId ?? null},
              ${input.binding.scope}, ${additionalScopes}, ${input.updatedAt}
            )
            ON CONFLICT (project_id)
            DO UPDATE SET tracker = excluded.tracker, account_id = excluded.account_id,
              scope = excluded.scope,
              additional_scopes = CASE
                WHEN ${keepStoredScopes} = 1 AND issue_tracker_bindings.tracker = excluded.tracker
                  AND issue_tracker_bindings.account_id IS excluded.account_id
                THEN (
                  SELECT json_group_array(value)
                  FROM json_each(issue_tracker_bindings.additional_scopes)
                  WHERE value <> ${input.binding.scope}
                )
                ELSE excluded.additional_scopes
              END,
              updated_at = excluded.updated_at
          `;
    },
    Effect.mapError(toSqlOrDecodeError("setIssueTrackerBinding", "IssueTrackerBinding")),
  );

  const listAccountsEffect = listAccountRows(undefined).pipe(
    Effect.mapError(toSqlOrDecodeError("listIssueTrackerAccounts", "IssueTrackerAccount")),
  );

  return IssueTrackerBindingsRepository.of({
    list: listBindings,
    set: setBinding,
    removeAccount: Effect.fn("IssueTrackerBindingsRepository.removeAccount")(
      function* ({ tracker, accountId }) {
        yield* sql.withTransaction(
          accountId === null
            ? sql`DELETE FROM issue_tracker_bindings WHERE tracker = ${tracker} AND account_id IS NULL`
            : Effect.andThen(
                sql`DELETE FROM issue_tracker_bindings WHERE tracker = ${tracker} AND account_id = ${accountId}`,
                sql`DELETE FROM issue_tracker_accounts WHERE tracker = ${tracker} AND account_id = ${accountId}`,
              ),
        );
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "removeIssueTrackerAccount", cause }),
      ),
    ),
    listAccounts: listAccountsEffect,
    addAccount: Effect.fn("IssueTrackerBindingsRepository.addAccount")(
      function* (input) {
        yield* sql`
          INSERT INTO issue_tracker_accounts (tracker, account_id, created_at)
          VALUES (${input.tracker}, ${input.accountId}, ${input.createdAt})
        `;
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "addIssueTrackerAccount", cause }),
      ),
    ),
    exportRepoBindings: Effect.fn("IssueTrackerBindingsRepository.exportRepoBindings")(
      function* (repoBindings) {
        const allBindings = yield* listBindings();
        const projectsByScope = new Map<string, Array<ProjectId>>();
        for (const entry of repoBindings) {
          if (entry.repoScopeKey === null) continue;
          const group = projectsByScope.get(entry.repoScopeKey) ?? [];
          group.push(entry.projectId);
          projectsByScope.set(entry.repoScopeKey, group);
        }

        const exported: Array<ExportedRepoIssueTrackerBinding> = [];
        for (const [repoScopeKey, projectIds] of [...projectsByScope.entries()].toSorted(
          ([a], [b]) => a.localeCompare(b),
        )) {
          const sortedIds = [...projectIds].toSorted();
          const boundPortables = sortedIds.flatMap((projectId) => {
            const found = allBindings.get(projectId);
            return found === undefined ? [] : [toPortableIssueTrackerBinding(found)];
          });
          const first = boundPortables[0];
          if (first === undefined) continue;
          const consistent =
            boundPortables.length === sortedIds.length &&
            boundPortables.every((candidate) =>
              portableIssueTrackerBindingsEqual(candidate, first),
            );
          exported.push({
            repoScopeKey,
            binding: first,
            projectIds: sortedIds,
            consistent,
          });
        }
        return exported;
      },
    ),
    applySyncedRepoBinding: Effect.fn("IssueTrackerBindingsRepository.applySyncedRepoBinding")(
      function* (input) {
        if (input.projectIds.length === 0) {
          return { appliedProjectIds: [] };
        }
        let missingAccountSlug: IssueTrackerAccountId | undefined;
        if (input.binding !== null && input.binding.accountId !== null) {
          const targetTracker = input.binding.tracker;
          const targetAccountId = input.binding.accountId;
          const accounts = yield* listAccountsEffect;
          const hasAccount = accounts.some(
            (account) => account.tracker === targetTracker && account.accountId === targetAccountId,
          );
          if (!hasAccount) {
            missingAccountSlug = targetAccountId;
            if (input.requireAccount === true) {
              return { appliedProjectIds: [], missingAccountSlug };
            }
          }
        }
        const localBinding =
          input.binding === null ? null : fromPortableIssueTrackerBinding(input.binding);
        yield* sql
          .withTransaction(
            Effect.forEach(
              input.projectIds,
              (projectId) =>
                setBinding({
                  projectId,
                  binding: localBinding,
                  updatedAt: input.updatedAt,
                }),
              { discard: true },
            ),
          )
          .pipe(
            Effect.mapError((cause) =>
              cause._tag === "PersistenceSqlError" || cause._tag === "PersistenceDecodeError"
                ? cause
                : new PersistenceSqlError({ operation: "applySyncedRepoBinding", cause }),
            ),
          );
        return {
          appliedProjectIds: [...input.projectIds],
          ...(missingAccountSlug !== undefined ? { missingAccountSlug } : {}),
        };
      },
    ),
  });
});

export const exportIssueTrackerBindingsByRepoScopeKey = Effect.fn(
  "IssueTrackerBindings.exportByRepoScopeKey",
)(function* () {
  const repoBindings = yield* RepoBindingRepository;
  const issueBindings = yield* IssueTrackerBindingsRepository;
  const rows = yield* repoBindings.list();
  return yield* issueBindings.exportRepoBindings(rows);
});

export const applySyncedIssueTrackerBindingForRepoScopeKey = Effect.fn(
  "IssueTrackerBindings.applySyncedForRepoScopeKey",
)(function* (input: {
  readonly repoScopeKey: string;
  readonly binding: PortableIssueTrackerRepoBinding | null;
  readonly updatedAt: string;
  readonly requireAccount?: boolean;
}) {
  const repoBindings = yield* RepoBindingRepository;
  const issueBindings = yield* IssueTrackerBindingsRepository;
  const bound = yield* repoBindings.listByRepoScopeKey(input.repoScopeKey);
  return yield* issueBindings.applySyncedRepoBinding({
    projectIds: bound.map((entry) => entry.projectId),
    binding: input.binding,
    updatedAt: input.updatedAt,
    ...(input.requireAccount !== undefined ? { requireAccount: input.requireAccount } : {}),
  });
});

export const layer = Layer.effect(IssueTrackerBindingsRepository, make);
