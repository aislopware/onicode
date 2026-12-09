import {
  isCommandMissingCause,
  spawnAndCollect,
} from "@onicode/provider-core/server/snapshotProbe";
import {
  defineSecretProviderDriver,
  SecretProviderOperationError,
  type SecretProviderItemSummary,
  type SecretProviderStatus,
} from "@onicode/secret-provider-core/server/driver";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";

import { definition, type OnePasswordAccount } from "../shared/definition.ts";

const ONE_PASSWORD_BINARY = "op";
// Bounds a read long enough to reach for a fingerprint reader, short enough not to wedge a rebuild.
const READ_TIMEOUT = Duration.seconds(45);
const STATUS_TIMEOUT = Duration.seconds(15);
const MAX_SEARCH_RESULTS = 200;

const OnePasswordWhoami = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.optionalKey(Schema.NullOr(Schema.String)),
    email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeWhoami = Schema.decodeUnknownOption(OnePasswordWhoami);

const OnePasswordItemList = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.optionalKey(Schema.NullOr(Schema.String)),
      category: Schema.optionalKey(Schema.NullOr(Schema.String)),
      additional_information: Schema.optionalKey(Schema.NullOr(Schema.String)),
      vault: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            id: Schema.optionalKey(Schema.NullOr(Schema.String)),
            name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
      fields: Schema.optionalKey(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              id: Schema.optionalKey(Schema.NullOr(Schema.String)),
              label: Schema.optionalKey(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      ),
    }),
  ),
);
const decodeItemList = Schema.decodeUnknownOption(OnePasswordItemList);

// `--cache=false` skips the `op daemon`, which hangs on prompts a background server cannot show.
const runOnePassword = Effect.fn("OnePasswordDriver.runOnePassword")(function* (
  args: ReadonlyArray<string>,
) {
  const spawnCommand = yield* resolveSpawnCommand(ONE_PASSWORD_BINARY, ["--cache=false", ...args]);
  return yield* spawnAndCollect(
    ONE_PASSWORD_BINARY,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, { shell: spawnCommand.shell }),
  );
});

// A secret is passed on verbatim; surrounding whitespace can be part of it.
const nonEmpty = (value: string) => (value.trim().length > 0 ? value : undefined);

function classifyFailure(stderr: string): "unauthenticated" | "locked" | "error" {
  const lower = stderr.toLowerCase();
  if (
    lower.includes("not signed in") ||
    lower.includes("no account") ||
    lower.includes("account is not") ||
    lower.includes("sign in")
  ) {
    return "unauthenticated";
  }
  if (
    lower.includes("locked") ||
    lower.includes("biometric") ||
    lower.includes("touch id") ||
    lower.includes("authentication required") ||
    lower.includes("canceled") ||
    lower.includes("cancelled")
  ) {
    return "locked";
  }
  return "error";
}

function defaultFieldsForCategory(category: string | undefined): ReadonlyArray<string> {
  switch (category?.toUpperCase()) {
    case "LOGIN":
      return ["username", "password"];
    case "API_CREDENTIAL":
      return ["credential"];
    case "PASSWORD":
      return ["password"];
    case "SECURE_NOTE":
      return ["notesPlain"];
    default:
      return [];
  }
}

const readOne = Effect.fn("OnePasswordDriver.readOne")(function* (
  account: OnePasswordAccount,
  reference: string,
) {
  const result = yield* runOnePassword(["read", `--account=${account}`, "--no-newline", reference]);
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not read secret from 1Password", {
      stage: "read",
      exitCode: result.code,
    });
    return undefined;
  }
  return nonEmpty(result.stdout);
});

// One `op inject` costs one unlock for every reference in the template. `op` ignores piped stdin
// from Node, so the template goes through a temp file. A random separator after every reference
// keeps one secret from shifting the others, and leaves any trailing newline outside the values.
const readTogether = Effect.fn("OnePasswordDriver.readTogether")(function* (
  account: OnePasswordAccount,
  references: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const separator = `__oni-secret-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}__`;
  const templatePath = yield* fileSystem.makeTempFileScoped({ prefix: "onicode-op-inject-" });
  yield* fileSystem.writeFileString(
    templatePath,
    references.map((reference) => `{{ ${reference} }}${separator}`).join(""),
  );
  const result = yield* runOnePassword(["inject", `--account=${account}`, "-i", templatePath]);
  const values = result.stdout.split(separator);
  const trailing = values.pop();
  if (
    result.code !== 0 ||
    values.length !== references.length ||
    trailing === undefined ||
    trailing.trim().length > 0
  ) {
    yield* Effect.logWarning("Could not batch-read secrets from 1Password", {
      stage: "inject",
      exitCode: result.code,
      references: references.length,
    });
    return undefined;
  }
  return values.map(nonEmpty);
}, Effect.scoped);

const recover = <A, E extends { readonly _tag: string }, R>(
  stage: "read" | "inject",
  effect: Effect.Effect<A | undefined, E, R>,
) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not run 1Password", { stage, error: error._tag }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  read: Effect.fn("OnePasswordDriver.read")(function* ({ account }, references) {
    // One deadline covers the batch and the fallback; a reference not read by then is unreadable.
    const values: Array<string | undefined> = references.map(() => undefined);
    const outcome = yield* Effect.gen(function* () {
      if (references.length > 1) {
        const together = yield* recover("inject", readTogether(account, references));
        if (together !== undefined) return together;
      }
      yield* Effect.forEach(
        references,
        (reference, index) =>
          recover("read", readOne(account, reference)).pipe(
            Effect.map((value) => {
              values[index] = value;
            }),
          ),
        { discard: true },
      );
      return values;
    }).pipe(Effect.timeoutOption(READ_TIMEOUT));
    if (Option.isSome(outcome)) return outcome.value;
    yield* Effect.logWarning("1Password did not answer in time", {
      references: references.length,
    });
    return values;
  }),

  status: Effect.fn("OnePasswordDriver.status")(function* ({ account }) {
    const outcome = yield* runOnePassword(["whoami", `--account=${account}`, "--format=json"]).pipe(
      Effect.map((result): { readonly kind: "ran"; readonly result: typeof result } => ({
        kind: "ran",
        result,
      })),
      Effect.catch((error) =>
        Effect.succeed(
          isCommandMissingCause(error)
            ? ({ kind: "missing" } as const)
            : ({ kind: "error" } as const),
        ),
      ),
      Effect.timeoutOption(STATUS_TIMEOUT),
    );
    if (Option.isNone(outcome)) {
      return {
        state: "error",
        account,
        message: "1Password did not answer in time.",
      } satisfies SecretProviderStatus;
    }
    if (outcome.value.kind === "missing") {
      return {
        state: "cli_missing",
        message: "1Password CLI (op) was not found on PATH.",
      } satisfies SecretProviderStatus;
    }
    if (outcome.value.kind === "error") {
      return {
        state: "error",
        account,
        message: "Could not run 1Password CLI.",
      } satisfies SecretProviderStatus;
    }
    const { result } = outcome.value;
    if (result.code === 0) {
      const parsed = Option.getOrUndefined(decodeWhoami(result.stdout));
      const resolvedAccount = parsed?.email?.trim() || account;
      const serverUrl = parsed?.url?.trim();
      return {
        state: "ready",
        account: resolvedAccount,
        ...(serverUrl ? { serverUrl } : {}),
      } satisfies SecretProviderStatus;
    }
    const state = classifyFailure(result.stderr);
    return {
      state,
      account,
      message:
        state === "unauthenticated"
          ? "Sign in to this 1Password account in the 1Password app or CLI."
          : state === "locked"
            ? "Unlock 1Password to read secrets."
            : "Could not check 1Password account status.",
    } satisfies SecretProviderStatus;
  }),

  searchItems: Effect.fn("OnePasswordDriver.searchItems")(function* ({ account }, query, ctx) {
    // Filter matches in TypeScript instead of interpolating user input into CLI flags.
    const outcome = yield* runOnePassword([
      "item",
      "list",
      `--account=${account}`,
      "--format=json",
    ]).pipe(
      Effect.mapError(
        (error) =>
          new SecretProviderOperationError({
            providerId: ctx.providerId,
            operation: "searchItems",
            reason: isCommandMissingCause(error) ? "cli_missing" : "failed",
            detail: isCommandMissingCause(error)
              ? "1Password CLI (op) was not found on PATH."
              : "Could not list 1Password items.",
            cause: error,
          }),
      ),
      Effect.timeoutOption(READ_TIMEOUT),
    );
    if (Option.isNone(outcome)) {
      return yield* new SecretProviderOperationError({
        providerId: ctx.providerId,
        operation: "searchItems",
        reason: "timeout",
        detail: "1Password did not answer in time.",
      });
    }
    const result = outcome.value;
    if (result.code !== 0) {
      const kind = classifyFailure(result.stderr);
      return yield* new SecretProviderOperationError({
        providerId: ctx.providerId,
        operation: "searchItems",
        reason: kind === "error" ? "failed" : kind,
        detail:
          kind === "unauthenticated"
            ? "Sign in to this 1Password account in the 1Password app or CLI."
            : kind === "locked"
              ? "Unlock 1Password to search items."
              : "Could not list 1Password items.",
      });
    }
    const decoded = decodeItemList(result.stdout);
    if (Option.isNone(decoded)) {
      return yield* new SecretProviderOperationError({
        providerId: ctx.providerId,
        operation: "searchItems",
        reason: "failed",
        detail: "1Password returned an unreadable item list.",
      });
    }
    const needle = query.trim().toLowerCase();
    const matches: Array<SecretProviderItemSummary> = [];
    for (const item of decoded.value) {
      const name = item.title?.trim() || item.id;
      const username = item.additional_information?.trim() || undefined;
      const vaultName = item.vault?.name?.trim() || undefined;
      if (
        needle.length > 0 &&
        !name.toLowerCase().includes(needle) &&
        !item.id.toLowerCase().includes(needle) &&
        !(username?.toLowerCase().includes(needle) ?? false) &&
        !(vaultName?.toLowerCase().includes(needle) ?? false)
      ) {
        continue;
      }
      const declaredFields =
        item.fields === undefined || item.fields === null
          ? []
          : Array.from(
              new Set(
                item.fields
                  .map((field) => field.label?.trim() || field.id?.trim() || "")
                  .filter((label) => label.length > 0),
              ),
            );
      const fields =
        declaredFields.length > 0
          ? declaredFields
          : defaultFieldsForCategory(item.category ?? undefined);
      matches.push({
        id: item.id,
        name,
        ...(username === undefined ? {} : { username }),
        fields,
      });
      if (matches.length >= MAX_SEARCH_RESULTS) break;
    }
    return matches;
  }),
});
