// oxlint-disable effecttsgo/node-builtin-import -- Paths are joined with the platform separator.
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as WorkerConfig from "./WorkerConfig.ts";

/** It becomes a directory on the way to per-session sockets, whose whole path stays short. */
export const SESSION_NAME_MAX = 32;

const SESSION_NAME = /^[A-Za-z0-9._-]+$/;

/** `undefined` when unset or blank, the name when it is one safe path component, else why not. */
export const parseSessionName = (
  raw: string | undefined,
): Result.Result<string | undefined, string> => {
  const name = raw?.trim() ?? "";
  if (name === "") return Result.succeed(undefined);
  if (!SESSION_NAME.test(name) || name.startsWith(".") || name.length > SESSION_NAME_MAX) {
    return Result.fail(
      `OBU_SESSION must be 1-${SESSION_NAME_MAX} characters of letters, digits, '-', '_' or '.', and not start with '.' (got '${name}')`,
    );
  }
  return Result.succeed(name);
};

export class InvalidSessionName extends Schema.TaggedError<InvalidSessionName>()(
  "InvalidSessionName",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Where the worker keeps its state, under `home`. Logins, knowledge and fingerprint are shared by every session. */
export class ObuPaths extends Context.Service<
  ObuPaths,
  {
    readonly root: string;
    /** This session's own state: its tab record. */
    readonly sessionDir: string;
    readonly artifacts: string;
    readonly downloads: string;
    readonly knowledge: string;
    readonly behaviorFile: string;
    readonly hostLaunchFile: string;
    readonly loginsFile: string;
    readonly fingerprintFile: string;
    readonly refs: string;
  }
>()("@onicode/obu-core/core/ObuPaths") {}

export const pathsUnder = (home: string, sessionName: string | undefined): ObuPaths["Service"] => {
  const root = NodePath.resolve(home);
  const knowledge = NodePath.join(root, "knowledge");
  return ObuPaths.of({
    root,
    sessionDir:
      sessionName === undefined ? root : NodePath.join(root, "agent-sessions", sessionName),
    artifacts: NodePath.join(root, "artifacts"),
    downloads: NodePath.join(root, "downloads"),
    knowledge,
    behaviorFile: NodePath.join(knowledge, "behavior.json"),
    hostLaunchFile: NodePath.join(knowledge, "host_launch.json"),
    loginsFile: NodePath.join(root, "logins.json"),
    fingerprintFile: NodePath.join(root, ".fingerprint.json"),
    refs: NodePath.join(root, "refs"),
  });
};

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const parsed = parseSessionName(config.sessionName);
  if (Result.isFailure(parsed)) return yield* new InvalidSessionName({ reason: parsed.failure });
  return pathsUnder(config.home, parsed.success);
});

export const layer = Layer.effect(ObuPaths, make);
