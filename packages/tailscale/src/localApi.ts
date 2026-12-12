// oxlint-disable effecttsgo/node-builtin-import -- LocalAPI speaks raw HTTP over Unix sockets/TCP and probes host socket files without platform-node layers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const DEFAULT_LINUX_TAILSCALED_SOCKET = "/var/run/tailscale/tailscaled.sock";
export const DEFAULT_MACOS_TAILSCALED_SOCKET = "/var/run/tailscaled.socket";
const DEFAULT_MACOS_TAILSCALE_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const DEFAULT_LOCAL_API_TIMEOUT = Duration.seconds(2);
const DEFAULT_WHOIS_CACHE_CAPACITY = 4096;
const DEFAULT_WHOIS_POSITIVE_TTL = Duration.seconds(60);
const DEFAULT_WHOIS_NEGATIVE_TTL = Duration.seconds(10);

const LOCAL_API_HOST_HEADER = "local-tailscaled.sock";
const LOCAL_API_SEC_HEADER = "localapi";
const MACOS_GROUP_CONTAINER_SUFFIX = ".io.tailscale.ipn.macos";
const MAX_WHOIS_RESPONSE_BYTES = 1024 * 1024;

const IPV4_MAPPED_DOTTED_PATTERN = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/iu;
const IPV4_MAPPED_HEX_PATTERN = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/iu;
const SAME_USER_PROOF_PATTERN = /^sameuserproof-([1-9]\d{0,4})-([^/\\\0\r\n\u2028\u2029]+)$/u;
const CLI_NOT_FOUND_PATTERN = /no node found|not found|\b404\b/iu;

export const TailscaleWhoisUser = Schema.Struct({
  id: Schema.optional(Schema.Number),
  loginName: Schema.String,
  displayName: Schema.optional(Schema.String),
});
export type TailscaleWhoisUser = typeof TailscaleWhoisUser.Type;

export const TailscaleWhoisNode = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  dnsName: Schema.optional(Schema.String),
  os: Schema.optional(Schema.String),
  tags: Schema.Array(Schema.String),
});
export type TailscaleWhoisNode = typeof TailscaleWhoisNode.Type;

export const TailscaleWhoisResult = Schema.Struct({
  node: TailscaleWhoisNode,
  user: Schema.NullOr(TailscaleWhoisUser),
  capabilities: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
});
export type TailscaleWhoisResult = typeof TailscaleWhoisResult.Type;

export const TailscaleLocalApiUnixTransport = Schema.TaggedStruct("unix", {
  socketPath: Schema.String,
});
export type TailscaleLocalApiUnixTransport = typeof TailscaleLocalApiUnixTransport.Type;

export const TailscaleLocalApiTcpTransport = Schema.TaggedStruct("tcp", {
  host: Schema.String,
  port: Schema.Number,
  token: Schema.String,
});
export type TailscaleLocalApiTcpTransport = typeof TailscaleLocalApiTcpTransport.Type;

export const TailscaleLocalApiTransport = Schema.Union([
  TailscaleLocalApiUnixTransport,
  TailscaleLocalApiTcpTransport,
]);
export type TailscaleLocalApiTransport = typeof TailscaleLocalApiTransport.Type;

export const TailscaleLocalApiFailureReason = Schema.Literals([
  "unavailable",
  "timeout",
  "http-error",
  "invalid-response",
  "cli-failed",
  "transport-error",
]);
export type TailscaleLocalApiFailureReason = typeof TailscaleLocalApiFailureReason.Type;

export class TailscaleLocalApiError extends Schema.TaggedError<TailscaleLocalApiError>()(
  "TailscaleLocalApiError",
  {
    reason: TailscaleLocalApiFailureReason,
    statusCode: Schema.optional(Schema.Number),
    timeoutMs: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "timeout":
        return this.timeoutMs === undefined
          ? "Tailscale LocalAPI request timed out."
          : `Tailscale LocalAPI request timed out after ${this.timeoutMs}ms.`;
      case "http-error":
        return this.statusCode === undefined
          ? "Tailscale LocalAPI returned an error response."
          : `Tailscale LocalAPI returned HTTP ${this.statusCode}.`;
      case "invalid-response":
        return "Tailscale LocalAPI returned an invalid WhoIs payload.";
      case "unavailable":
        return "Tailscale LocalAPI is unavailable.";
      case "cli-failed":
        return "Tailscale CLI WhoIs fallback failed.";
      case "transport-error":
        return "Tailscale LocalAPI transport request failed.";
    }
  }
}

export const isTailscaleLocalApiError = Schema.is(TailscaleLocalApiError);

const RawTailscaleWhoisNode = Schema.Struct({
  StableID: Schema.optional(Schema.Unknown),
  ID: Schema.optional(Schema.Unknown),
  Name: Schema.optional(Schema.Unknown),
  ComputedName: Schema.optional(Schema.Unknown),
  Tags: Schema.optional(Schema.Unknown),
  Hostinfo: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        OS: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
});

const RawTailscaleWhoisUserProfile = Schema.Struct({
  ID: Schema.optional(Schema.Unknown),
  LoginName: Schema.optional(Schema.Unknown),
  DisplayName: Schema.optional(Schema.Unknown),
});

const RawTailscaleWhoisJson = Schema.Struct({
  Node: Schema.optional(Schema.NullOr(RawTailscaleWhoisNode)),
  UserProfile: Schema.optional(Schema.NullOr(RawTailscaleWhoisUserProfile)),
  CapMap: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});

const decodeRawWhoisJson = Schema.decodeEffect(Schema.fromJsonString(RawTailscaleWhoisJson));

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const normalizeDnsName = (value: unknown): string | undefined => {
  const raw = nonEmptyString(value)?.replace(/\.$/u, "");
  return raw !== undefined && raw.length > 0 ? raw : undefined;
};

const stringList = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.flatMap((entry) => nonEmptyString(entry) ?? []) : [];

export const normalizeWhoisIp = (rawIp: string): string => {
  let trimmed = rawIp.trim();
  for (;;) {
    let next = trimmed.trim();
    if (next.startsWith("[") && next.endsWith("]")) {
      next = next.slice(1, -1).trim();
    }
    const zoneIndex = next.indexOf("%");
    if (zoneIndex !== -1) {
      next = next.slice(0, zoneIndex).trim();
    }
    if (next.startsWith("[")) {
      next = next.slice(1).trim();
    }
    if (next.endsWith("]")) {
      next = next.slice(0, -1).trim();
    }
    if (next === trimmed) break;
    trimmed = next;
  }

  const dottedMapped = IPV4_MAPPED_DOTTED_PATTERN.exec(trimmed);
  if (dottedMapped !== null) {
    const candidate = dottedMapped[1];
    if (candidate !== undefined && NodeNet.isIPv4(candidate)) {
      return candidate;
    }
  }

  if (NodeNet.isIPv6(trimmed)) {
    const canonical = URL.canParse(`http://[${trimmed}]`)
      ? new URL(`http://[${trimmed}]`).hostname.slice(1, -1)
      : trimmed.toLowerCase();
    const hexMapped = IPV4_MAPPED_HEX_PATTERN.exec(canonical);
    if (hexMapped !== null) {
      const highHex = hexMapped[1];
      const lowHex = hexMapped[2];
      if (highHex !== undefined && lowHex !== undefined) {
        const high = Number.parseInt(highHex, 16);
        const low = Number.parseInt(lowHex, 16);
        return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
      }
    }
    return canonical;
  }

  return trimmed;
};

export const formatWhoisAddr = (rawIp: string): string => {
  const normalized = normalizeWhoisIp(rawIp);
  return normalized.includes(":") ? `[${normalized}]:1` : `${normalized}:1`;
};

export const parseSameUserProofFilename = (
  filename: string,
): { readonly port: number; readonly token: string } | undefined => {
  const match = SAME_USER_PROOF_PATTERN.exec(filename);
  if (match === null) {
    return undefined;
  }
  const [, portText, token] = match;
  if (portText === undefined || token === undefined || token.length === 0) {
    return undefined;
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return { port, token };
};

const defaultIsSocket = (socketPath: string): boolean => {
  try {
    return NodeFS.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
};

const defaultReadDir = (dirPath: string): ReadonlyArray<string> => {
  try {
    return NodeFS.readdirSync(dirPath);
  } catch {
    return [];
  }
};

const defaultMtimeMs = (filePath: string): number => {
  try {
    return NodeFS.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
};

const isMacosGroupContainer = (entry: string): boolean =>
  entry.endsWith(MACOS_GROUP_CONTAINER_SUFFIX) || entry === "io.tailscale.ipn.macos";

export interface DiscoverLocalApiTransportOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly linuxSocketPath?: string | undefined;
  readonly macosSocketPath?: string | undefined;
  readonly groupContainersDir?: string | undefined;
  readonly isSocket?: ((socketPath: string) => boolean) | undefined;
  readonly readDir?: ((dirPath: string) => ReadonlyArray<string>) | undefined;
  readonly getMtimeMs?: ((filePath: string) => number) | undefined;
}

export const discoverLocalApiTransport = (
  options: DiscoverLocalApiTransportOptions = {},
): TailscaleLocalApiTransport | undefined => {
  const env = options.env ?? process.env;
  const isSocket = options.isSocket ?? defaultIsSocket;

  const tsSocket = nonEmptyString(env.TS_SOCKET);
  if (tsSocket !== undefined && isSocket(tsSocket)) {
    return { _tag: "unix", socketPath: tsSocket };
  }

  const linuxSocketPath = options.linuxSocketPath ?? DEFAULT_LINUX_TAILSCALED_SOCKET;
  if (isSocket(linuxSocketPath)) {
    return { _tag: "unix", socketPath: linuxSocketPath };
  }

  const macosSocketPath = options.macosSocketPath ?? DEFAULT_MACOS_TAILSCALED_SOCKET;
  if (isSocket(macosSocketPath)) {
    return { _tag: "unix", socketPath: macosSocketPath };
  }

  const homeDir = options.homeDir ?? NodeOS.homedir();
  const groupContainersDir =
    options.groupContainersDir ?? NodePath.join(homeDir, "Library", "Group Containers");
  const readDir = options.readDir ?? defaultReadDir;
  const getMtimeMs = options.getMtimeMs ?? defaultMtimeMs;

  const containers = readDir(groupContainersDir).filter(isMacosGroupContainer).toSorted();
  let best:
    | {
        readonly port: number;
        readonly token: string;
        readonly mtimeMs: number;
        readonly sortKey: string;
      }
    | undefined;

  for (const container of containers) {
    const containerDir = NodePath.join(groupContainersDir, container);
    const entries = readDir(containerDir).toSorted();
    for (const entry of entries) {
      const parsed = parseSameUserProofFilename(entry);
      if (parsed === undefined) {
        continue;
      }
      const mtimeMs = getMtimeMs(NodePath.join(containerDir, entry));
      const sortKey = `${container}/${entry}`;
      if (
        best === undefined ||
        mtimeMs > best.mtimeMs ||
        (mtimeMs === best.mtimeMs && sortKey < best.sortKey)
      ) {
        best = { port: parsed.port, token: parsed.token, mtimeMs, sortKey };
      }
    }
  }

  if (best === undefined) {
    return undefined;
  }

  return {
    _tag: "tcp",
    host: "127.0.0.1",
    port: best.port,
    token: best.token,
  };
};

const parseTailscaleLocalApiWhois = Effect.fn("TailscaleLocalApi.parseWhois")(function* (
  rawJson: string,
): Effect.fn.Return<TailscaleWhoisResult, TailscaleLocalApiError> {
  const raw = yield* decodeRawWhoisJson(rawJson).pipe(
    Effect.mapError((cause) => new TailscaleLocalApiError({ reason: "invalid-response", cause })),
  );
  const rawNode = raw.Node;
  if (rawNode === undefined || rawNode === null) {
    return yield* new TailscaleLocalApiError({ reason: "invalid-response" });
  }
  const id =
    nonEmptyString(rawNode.StableID) ??
    (typeof rawNode.ID === "number" && Number.isFinite(rawNode.ID)
      ? String(rawNode.ID)
      : undefined);
  const dnsName = normalizeDnsName(rawNode.Name);
  const name = nonEmptyString(rawNode.ComputedName) ?? dnsName?.split(".")[0];
  if (id === undefined || name === undefined || name.length === 0) {
    return yield* new TailscaleLocalApiError({ reason: "invalid-response" });
  }
  const tags = stringList(rawNode.Tags);
  const os = nonEmptyString(rawNode.Hostinfo?.OS);
  const profile = raw.UserProfile;
  const loginName = nonEmptyString(profile?.LoginName);
  const displayName = nonEmptyString(profile?.DisplayName);
  const userId =
    typeof profile?.ID === "number" && Number.isFinite(profile.ID) ? profile.ID : undefined;
  // Tagged nodes carry Tailscale's "tagged-devices" pseudo-user rather than a person.
  const user: TailscaleWhoisUser | null =
    tags.length > 0 || loginName === undefined
      ? null
      : {
          ...(userId === undefined ? {} : { id: userId }),
          loginName,
          ...(displayName === undefined ? {} : { displayName }),
        };
  const capabilities: Record<string, ReadonlyArray<unknown>> = Object.fromEntries(
    Object.entries(raw.CapMap ?? {}).flatMap(([key, values]) =>
      Array.isArray(values) ? [[key, values]] : [],
    ),
  );
  return {
    node: {
      id,
      name,
      ...(dnsName === undefined ? {} : { dnsName }),
      ...(os === undefined ? {} : { os }),
      tags,
    },
    user,
    capabilities,
  };
});

interface LocalApiHttpResponse {
  readonly statusCode: number;
  readonly body: string;
}

const destroyRequest = (request: NodeHttp.ClientRequest): void => {
  try {
    request.destroy();
  } catch {}
};

const killChildProcess = (child: NodeChildProcess.ChildProcess): void => {
  try {
    child.kill("SIGKILL");
  } catch {}
};

const tryStartLocalApiRequest = (
  options: NodeHttp.RequestOptions,
  onResponse: (response: NodeHttp.IncomingMessage) => void,
) => {
  try {
    return { _tag: "Started" as const, request: NodeHttp.request(options, onResponse) };
  } catch (cause) {
    return { _tag: "Error" as const, cause };
  }
};

const trySpawnWhoisCli = (
  command: string,
  normalizedIp: string,
  env: NodeJS.ProcessEnv | undefined,
) => {
  try {
    const child = NodeChildProcess.spawn(command, ["whois", "--json", "--", normalizedIp], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(env === undefined ? {} : { env }),
    });
    return { _tag: "Spawned" as const, child };
  } catch (cause) {
    return { _tag: "Error" as const, cause };
  }
};

const buildLocalApiRequestOptions = (
  transport: TailscaleLocalApiTransport,
  addr: string,
): NodeHttp.RequestOptions => {
  const path = `/localapi/v0/whois?${new URLSearchParams({ addr }).toString()}`;
  const baseHeaders: NodeHttp.OutgoingHttpHeaders = {
    Host: LOCAL_API_HOST_HEADER,
    "Sec-Tailscale": LOCAL_API_SEC_HEADER,
    Accept: "application/json",
  };
  if (transport._tag === "unix") {
    return {
      method: "GET",
      path,
      socketPath: transport.socketPath,
      headers: baseHeaders,
      agent: false,
    };
  }
  return {
    method: "GET",
    path,
    hostname: transport.host,
    port: transport.port,
    headers: {
      ...baseHeaders,
      ...(transport.token.length > 0
        ? {
            Authorization: `Basic ${Buffer.from(`:${transport.token}`, "utf8").toString("base64")}`,
          }
        : {}),
    },
    agent: false,
  };
};

const httpWhoisRequest = (
  transport: TailscaleLocalApiTransport,
  addr: string,
): Effect.Effect<LocalApiHttpResponse, TailscaleLocalApiError> =>
  Effect.callback<LocalApiHttpResponse, TailscaleLocalApiError>((resume) => {
    let settled = false;
    const settle = (result: Effect.Effect<LocalApiHttpResponse, TailscaleLocalApiError>) => {
      if (settled) return;
      settled = true;
      resume(result);
    };

    let req: NodeHttp.ClientRequest | undefined;
    const started = tryStartLocalApiRequest(buildLocalApiRequestOptions(transport, addr), (res) => {
      const chunks: Array<Buffer> = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        totalBytes += buffer.byteLength;
        if (totalBytes > MAX_WHOIS_RESPONSE_BYTES) {
          res.destroy();
          if (req !== undefined) {
            destroyRequest(req);
          }
          settle(Effect.fail(new TailscaleLocalApiError({ reason: "invalid-response" })));
          return;
        }
        chunks.push(buffer);
      });

      res.once("error", (cause) => {
        settle(Effect.fail(new TailscaleLocalApiError({ reason: "transport-error", cause })));
      });

      res.once("aborted", () => {
        settle(Effect.fail(new TailscaleLocalApiError({ reason: "transport-error" })));
      });

      res.once("close", () => {
        if (!res.complete) {
          settle(Effect.fail(new TailscaleLocalApiError({ reason: "transport-error" })));
        }
      });

      res.once("end", () => {
        settle(
          Effect.succeed({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
    });

    if (started._tag === "Error") {
      settle(
        Effect.fail(
          new TailscaleLocalApiError({ reason: "transport-error", cause: started.cause }),
        ),
      );
      return;
    }

    req = started.request;
    const activeRequest = req;

    activeRequest.once("error", (cause) => {
      settle(Effect.fail(new TailscaleLocalApiError({ reason: "transport-error", cause })));
    });

    activeRequest.end();

    return Effect.sync(() => {
      settled = true;
      destroyRequest(activeRequest);
    });
  });

const whoisOverTransport = Effect.fn("TailscaleLocalApi.whoisOverTransport")(
  function* (transport: TailscaleLocalApiTransport, addr: string, _timeout: Duration.Duration) {
    const response = yield* httpWhoisRequest(transport, addr);
    if (response.statusCode === 404) {
      return Option.none<TailscaleWhoisResult>();
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return yield* new TailscaleLocalApiError({
        reason: "http-error",
        statusCode: response.statusCode,
      });
    }
    const parsed = yield* parseTailscaleLocalApiWhois(response.body);
    return Option.some(parsed);
  },
  (effect, _transport, _addr, timeout) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new TailscaleLocalApiError({
              reason: "timeout",
              timeoutMs: Duration.toMillis(timeout),
            }),
          ),
      }),
    ),
);

export interface TailscaleCliInvocation {
  readonly command: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

const DEFAULT_TAILSCALE_CLI_INVOCATIONS: ReadonlyArray<TailscaleCliInvocation> = [
  { command: "tailscale" },
  { command: DEFAULT_MACOS_TAILSCALE_CLI, env: { TAILSCALE_BE_CLI: "1" } },
];

const extendCliEnv = (
  extra: Readonly<Record<string, string>> | undefined,
  baseEnv: Readonly<Record<string, string | undefined>> | undefined,
): NodeJS.ProcessEnv | undefined => {
  if (extra === undefined && baseEnv === undefined) {
    return undefined;
  }
  return { ...(baseEnv ?? process.env), ...extra };
};

type CliSpawnOutcome =
  | { readonly _tag: "SpawnError"; readonly cause: unknown }
  | {
      readonly _tag: "Exited";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    };

const spawnCliOnce = (
  invocation: TailscaleCliInvocation,
  normalizedIp: string,
  baseEnv: Readonly<Record<string, string | undefined>> | undefined,
): Effect.Effect<CliSpawnOutcome, TailscaleLocalApiError> =>
  Effect.callback<CliSpawnOutcome, TailscaleLocalApiError>((resume) => {
    let settled = false;
    let exited = false;
    const settle = (result: Effect.Effect<CliSpawnOutcome, TailscaleLocalApiError>) => {
      if (settled) return;
      settled = true;
      resume(result);
    };

    const env = extendCliEnv(invocation.env, baseEnv);
    const spawned = trySpawnWhoisCli(invocation.command, normalizedIp, env);
    if (spawned._tag === "Error") {
      exited = true;
      settle(Effect.succeed({ _tag: "SpawnError", cause: spawned.cause }));
      return;
    }
    const child = spawned.child;

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    child.stdout.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      stdoutBytes += buffer.byteLength;
      if (stdoutBytes > MAX_WHOIS_RESPONSE_BYTES) {
        killChildProcess(child);
        settle(Effect.fail(new TailscaleLocalApiError({ reason: "invalid-response" })));
        return;
      }
      stdoutChunks.push(buffer);
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (stderrBytes < MAX_WHOIS_RESPONSE_BYTES) {
        stderrBytes += buffer.byteLength;
        stderrChunks.push(buffer);
      }
    });

    child.once("error", (cause) => {
      exited = true;
      settle(Effect.succeed({ _tag: "SpawnError", cause }));
    });

    child.once("close", (code) => {
      exited = true;
      settle(
        Effect.succeed({
          _tag: "Exited",
          exitCode: code ?? -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        }),
      );
    });

    return Effect.sync(() => {
      settled = true;
      if (!exited) {
        killChildProcess(child);
      }
    });
  });

const whoisViaCli = Effect.fn("TailscaleLocalApi.whoisViaCli")(
  function* (
    normalizedIp: string,
    invocations: ReadonlyArray<TailscaleCliInvocation>,
    baseEnv: Readonly<Record<string, string | undefined>> | undefined,
    _timeout: Duration.Duration,
  ) {
    if (NodeNet.isIP(normalizedIp) === 0) {
      return Option.none<TailscaleWhoisResult>();
    }
    let lastSpawnCause: unknown;
    for (const invocation of invocations) {
      const outcome = yield* spawnCliOnce(invocation, normalizedIp, baseEnv);
      if (outcome._tag === "SpawnError") {
        lastSpawnCause = outcome.cause;
        continue;
      }
      if (outcome.exitCode !== 0) {
        if (CLI_NOT_FOUND_PATTERN.test(outcome.stderr)) {
          return Option.none<TailscaleWhoisResult>();
        }
        return yield* new TailscaleLocalApiError({ reason: "cli-failed" });
      }
      const parsed = yield* parseTailscaleLocalApiWhois(outcome.stdout);
      return Option.some(parsed);
    }
    return yield* new TailscaleLocalApiError({
      reason: "unavailable",
      ...(lastSpawnCause === undefined ? {} : { cause: lastSpawnCause }),
    });
  },
  (effect, _normalizedIp, _invocations, _baseEnv, timeout) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new TailscaleLocalApiError({
              reason: "timeout",
              timeoutMs: Duration.toMillis(timeout),
            }),
          ),
      }),
    ),
);

export interface TailscaleLocalApiOptions {
  readonly transport?: TailscaleLocalApiTransport | undefined;
  readonly discoverOptions?: DiscoverLocalApiTransportOptions | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly cliInvocations?: ReadonlyArray<TailscaleCliInvocation> | undefined;
  readonly cliEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly disableCliFallback?: boolean | undefined;
}

export class TailscaleLocalApi extends Context.Service<
  TailscaleLocalApi,
  {
    readonly discoverTransport: () => Effect.Effect<Option.Option<TailscaleLocalApiTransport>>;
    readonly whois: (
      ip: string,
    ) => Effect.Effect<Option.Option<TailscaleWhoisResult>, TailscaleLocalApiError>;
  }
>()("@onicode/tailscale/localApi/TailscaleLocalApi") {}

export const makeLocalApi = (
  options: TailscaleLocalApiOptions = {},
): TailscaleLocalApi["Service"] => {
  const timeout = Duration.fromInputUnsafe(options.timeout ?? DEFAULT_LOCAL_API_TIMEOUT);
  const cliInvocations = options.cliInvocations ?? DEFAULT_TAILSCALE_CLI_INVOCATIONS;

  const discoverTransport = Effect.fn("TailscaleLocalApi.discoverTransport")(function* () {
    const transport =
      options.transport ??
      (yield* Effect.sync(() => discoverLocalApiTransport(options.discoverOptions)));
    return Option.fromUndefinedOr(transport);
  });

  const whois = Effect.fn("TailscaleLocalApi.whois")(function* (ip: string) {
    const normalizedIp = normalizeWhoisIp(ip);
    if (NodeNet.isIP(normalizedIp) === 0) {
      return Option.none<TailscaleWhoisResult>();
    }
    const transport =
      options.transport ??
      (yield* Effect.sync(() => discoverLocalApiTransport(options.discoverOptions)));

    if (transport !== undefined) {
      return yield* whoisOverTransport(transport, formatWhoisAddr(normalizedIp), timeout);
    }

    if (options.disableCliFallback === true) {
      return yield* new TailscaleLocalApiError({ reason: "unavailable" });
    }

    return yield* whoisViaCli(normalizedIp, cliInvocations, options.cliEnv, timeout);
  });

  return TailscaleLocalApi.of({
    discoverTransport,
    whois,
  });
};

export interface TailscaleWhoisCacheOptions {
  readonly capacity?: number | undefined;
  readonly positiveTtl?: Duration.Input | undefined;
  readonly negativeTtl?: Duration.Input | undefined;
}

export class TailscaleWhoisCache extends Context.Service<
  TailscaleWhoisCache,
  {
    readonly whois: (
      ip: string,
    ) => Effect.Effect<Option.Option<TailscaleWhoisResult>, TailscaleLocalApiError>;
    readonly invalidate: (ip: string) => Effect.Effect<void>;
    readonly invalidateAll: Effect.Effect<void>;
  }
>()("@onicode/tailscale/localApi/TailscaleWhoisCache") {}

export const makeWhoisCache = Effect.fn("TailscaleWhoisCache.make")(function* (
  options: TailscaleWhoisCacheOptions = {},
): Effect.fn.Return<TailscaleWhoisCache["Service"], never, TailscaleLocalApi> {
  const localApi = yield* TailscaleLocalApi;
  const capacity = options.capacity ?? DEFAULT_WHOIS_CACHE_CAPACITY;
  const positiveTtl = options.positiveTtl ?? DEFAULT_WHOIS_POSITIVE_TTL;
  const negativeTtl = options.negativeTtl ?? DEFAULT_WHOIS_NEGATIVE_TTL;

  const cache = yield* Cache.makeWith((normalizedIp: string) => localApi.whois(normalizedIp), {
    capacity,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && Option.isSome(exit.value) ? positiveTtl : negativeTtl,
  });

  return TailscaleWhoisCache.of({
    whois: Effect.fn("TailscaleWhoisCache.whois")(function* (ip: string) {
      const normalizedIp = normalizeWhoisIp(ip);
      if (NodeNet.isIP(normalizedIp) === 0) {
        return Option.none<TailscaleWhoisResult>();
      }
      return yield* Cache.get(cache, normalizedIp);
    }),
    invalidate: Effect.fn("TailscaleWhoisCache.invalidate")(function* (ip: string) {
      const normalizedIp = normalizeWhoisIp(ip);
      if (NodeNet.isIP(normalizedIp) === 0) return;
      yield* Cache.invalidate(cache, normalizedIp);
    }),
    invalidateAll: Cache.invalidateAll(cache),
  });
});

export const layerWhoisCache = Layer.effect(TailscaleWhoisCache, makeWhoisCache());
