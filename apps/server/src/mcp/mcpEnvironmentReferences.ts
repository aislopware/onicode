import type { McpServerVariable, ResolvedMcpServer } from "@onicode/contracts";
import type { McpLeftOutServer } from "@onicode/provider-core/server/mcpSession";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveMcpServerSecrets } from "../mcpServerSecrets.ts";
import { readLoginShellVariables } from "../os-jank.ts";

// `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's.
const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const serverValues = (server: ResolvedMcpServer): ReadonlyArray<string> =>
  server.transport.type === "stdio"
    ? [
        server.transport.command,
        ...server.transport.args,
        ...server.transport.env.map((v) => v.value),
      ]
    : [
        server.transport.url,
        ...server.transport.headers.map((v) => v.value),
        ...(server.transport.oauth === undefined
          ? []
          : [server.transport.oauth.clientId, server.transport.oauth.clientSecret?.value ?? ""]),
      ];

/** The environment variables the servers name, each once. */
function environmentReferenceNames(servers: ReadonlyArray<ResolvedMcpServer>) {
  const names = new Set<string>();
  for (const server of servers) {
    for (const value of serverValues(server)) {
      for (const match of value.matchAll(REFERENCE)) names.add(match[1]!);
    }
  }
  return [...names];
}

/**
 * The servers with each reference replaced by its variable's value. A server naming a variable
 * that isn't set, with no default, is left out: it would start without its credential.
 */
function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
): {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly leftOut: ReadonlyArray<McpLeftOutServer>;
} {
  const leftOut: McpLeftOutServer[] = [];
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (value: string) =>
      value.replace(REFERENCE, (_match, name: string, fallback: string | undefined) => {
        const variable = lookup(name);
        // As in a shell, a default also stands in for an empty variable.
        if (fallback !== undefined)
          return variable === undefined || variable === "" ? fallback : variable;
        if (variable === undefined) unset.add(name);
        return variable ?? "";
      });
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const transport =
      server.transport.type === "stdio"
        ? {
            ...server.transport,
            command: expand(server.transport.command),
            args: server.transport.args.map(expand),
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            url: expand(server.transport.url),
            headers: variables(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    ...server.transport.oauth,
                    clientId: expand(server.transport.oauth.clientId),
                    ...(server.transport.oauth.clientSecret === undefined
                      ? {}
                      : {
                          clientSecret: {
                            ...server.transport.oauth.clientSecret,
                            value: expand(server.transport.oauth.clientSecret.value),
                          },
                        }),
                  },
                }),
          };
    if (unset.size > 0) {
      leftOut.push({ name: server.name, missingVariables: [...unset] });
      return [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, leftOut };
}

/** Login-shell values already read in this pass, under {@link withLoginShellMemo}. */
const loginShellMemo = Context.Reference<Map<string, string | undefined> | null>(
  "onicode/mcp/loginShellMemo",
  { defaultValue: () => null },
);

/** Runs `effect` with each login-shell variable read at most once, for a pass over many threads. */
export const withLoginShellMemo = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => Effect.provideService(effect, loginShellMemo, new Map()));

const resolveSecretReferencesIfAvailable = Effect.fnUntraced(function* (
  servers: ReadonlyArray<ResolvedMcpServer>,
) {
  const resolverOpt = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  if (Option.isNone(resolverOpt)) return servers;
  return yield* resolveMcpServerSecrets(resolverOpt.value, servers);
});

/**
 * {@link expandEnvironmentReferences} from the environment Onicode runs in, then the login shell,
 * where a desktop launch never saw the user's exports. Read each time, so a rotated token counts.
 */
export const resolveEnvironmentReferences = Effect.fn("resolveEnvironmentReferences")(function* (
  servers: ReadonlyArray<ResolvedMcpServer>,
  spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
) {
  const names = environmentReferenceNames(servers);
  const none: ReadonlyArray<McpLeftOutServer> = [];
  if (names.length === 0) {
    return { servers: yield* resolveSecretReferencesIfAvailable(servers), leftOut: none };
  }
  const environment = yield* HostProcess.Environment;
  const memo = yield* loginShellMemo;
  const unread = names.filter((name) => environment[name] === undefined && !memo?.has(name));
  const shell: Partial<Record<string, string>> =
    unread.length === 0 || Option.isNone(spawner)
      ? {}
      : yield* readLoginShellVariables(unread).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
        );
  for (const name of unread) memo?.set(name, shell[name]);
  const expanded = expandEnvironmentReferences(
    servers,
    (name) => environment[name] ?? (memo === null ? shell[name] : memo.get(name)),
  );
  return {
    servers: yield* resolveSecretReferencesIfAvailable(expanded.servers),
    leftOut: expanded.leftOut,
  };
});

/**
 * Expands `${NAME}` references from Onicode's environment and the login shell, keeping a server
 * whose variable isn't set as written and recording its name in `leftOut`.
 */
export const resolveEnvironmentReferencesKeepUnset = Effect.fn(
  "resolveEnvironmentReferencesKeepUnset",
)(function* (
  servers: ReadonlyArray<ResolvedMcpServer>,
  spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
) {
  const leftOut = new Set<string>();
  const names = environmentReferenceNames(servers);
  if (names.length === 0) {
    return { servers: yield* resolveSecretReferencesIfAvailable(servers), leftOut };
  }
  const environment = yield* HostProcess.Environment;
  const memo = yield* loginShellMemo;
  const unread = names.filter((name) => environment[name] === undefined && !memo?.has(name));
  const shell: Partial<Record<string, string>> =
    unread.length === 0 || Option.isNone(spawner)
      ? {}
      : yield* readLoginShellVariables(unread).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
          Effect.orElseSucceed(() => ({})),
        );
  for (const name of unread) memo?.set(name, shell[name]);
  const lookup = (name: string) =>
    environment[name] ?? (memo === null ? shell[name] : memo.get(name));
  // One at a time, so each result lines up with its input even when names repeat.
  const expandedServers = servers.map((server) => {
    const [expandedServer] = expandEnvironmentReferences([server], lookup).servers;
    if (expandedServer === undefined) leftOut.add(server.name);
    return expandedServer ?? server;
  });
  return {
    servers: yield* resolveSecretReferencesIfAvailable(expandedServers),
    leftOut,
  };
});

const SHELL_PRESENCE_MS = 60_000;
// Listings only say whether a variable is set, which rarely changes; a login shell per read is slow.
const shellPresence = new Map<string, { readonly at: number; readonly set: boolean }>();

/** The servers {@link resolveEnvironmentReferences} leaves out, for listings that only show them. */
export const leftOutEnvironmentReferences = Effect.fn("leftOutEnvironmentReferences")(function* (
  servers: ReadonlyArray<ResolvedMcpServer>,
  spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
) {
  const names = environmentReferenceNames(servers);
  const none: ReadonlyArray<McpLeftOutServer> = [];
  if (names.length === 0) return none;
  const environment = yield* HostProcess.Environment;
  const now = yield* Clock.currentTimeMillis;
  const unknown = names.filter((name) => {
    const known = shellPresence.get(name);
    return (
      environment[name] === undefined && (known === undefined || now - known.at > SHELL_PRESENCE_MS)
    );
  });
  if (unknown.length > 0 && Option.isSome(spawner)) {
    const shell = yield* readLoginShellVariables(unknown).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
    );
    for (const name of unknown)
      shellPresence.set(name, { at: now, set: shell[name] !== undefined });
  }
  return expandEnvironmentReferences(
    servers,
    (name) => environment[name] ?? (shellPresence.get(name)?.set === true ? "" : undefined),
  ).leftOut;
});
