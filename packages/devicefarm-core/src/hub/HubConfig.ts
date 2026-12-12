// oxlint-disable effecttsgo/node-builtin-import -- Reads hub.toml with node:fs, which Node and Bun both provide.
import * as NodeFS from "node:fs";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Toml from "smol-toml";

import { credentialPath } from "./util.ts";

export class HubConfigError extends Schema.TaggedError<HubConfigError>()("HubConfigError", {
  stage: Schema.Literals(["read", "parse", "decode"]),
  path: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const where = this.path === undefined ? "hub config" : `hub config ${this.path}`;
    return `Failed to ${this.stage} ${where}.`;
  }
}

export interface AgentCred {
  readonly id: string;
  readonly tokenSha256: string;
}

export interface TokenCred {
  readonly name: string;
  readonly sha256: string;
  readonly admin: boolean;
  readonly role: string | undefined;
  readonly maxLeases: number | undefined;
  readonly maxMinutes: number | undefined;
}

export interface VlogsConfig {
  readonly url: string;
  readonly user: string;
  readonly passwordFile: string;
  readonly app: string;
  readonly grafana: string | undefined;
  readonly batch: number;
}

export interface ReleasesConfig {
  readonly baseUrl: string;
  readonly user: string | undefined;
  readonly tokenFile: string | undefined;
}

export class HubConfig extends Context.Service<
  HubConfig,
  {
    readonly version: string;
    readonly listen: string;
    readonly db: string;
    readonly adbPortBase: number;
    /** Explicit tailscaled LocalAPI socket; discovered when unset. */
    readonly tailscaleSocket: string | undefined;
    readonly publicUrl: string | undefined;
    readonly admins: ReadonlyArray<string>;
    readonly allowUsers: ReadonlyArray<string>;
    readonly allowTags: ReadonlyArray<string>;
    readonly defaultMinutes: number;
    readonly maxMinutesUser: number;
    readonly maxMinutesCi: number;
    readonly maxLeasesUser: number;
    readonly maxLeasesCi: number;
    readonly stickyDays: number;
    readonly expireEverySecs: number;
    readonly agents: ReadonlyArray<AgentCred>;
    readonly tokens: ReadonlyArray<TokenCred>;
    readonly proxyListen: string | undefined;
    readonly metricsListen: string | undefined;
    readonly tailnetOnly: boolean;
    readonly victorialogs: VlogsConfig | undefined;
    readonly releases: ReleasesConfig | undefined;
  }
>()("@onicode/devicefarm-core/hub/HubConfig") {}

const Int = Schema.Int;
const NonNegativeInt = Int.check(Schema.isGreaterThanOrEqualTo(0));
const Port = Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }));

const RawAgent = Schema.Struct({ id: Schema.String, token_sha256: Schema.String });

const RawToken = Schema.Struct({
  name: Schema.String,
  sha256: Schema.String,
  admin: Schema.optionalKey(Schema.Boolean),
  role: Schema.optionalKey(Schema.String),
  max_leases: Schema.optionalKey(NonNegativeInt),
  max_minutes: Schema.optionalKey(NonNegativeInt),
});

const RawVlogs = Schema.Struct({
  url: Schema.String,
  user: Schema.String,
  password_file: Schema.String,
  app: Schema.optionalKey(Schema.String),
  grafana: Schema.optionalKey(Schema.String),
  batch: Schema.optionalKey(Int),
});

const RawReleases = Schema.Struct({
  base_url: Schema.optionalKey(Schema.String),
  package_url: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  token_file: Schema.optionalKey(Schema.String),
});

const RawHubConfig = Schema.Struct({
  listen: Schema.optionalKey(Schema.String),
  db: Schema.optionalKey(Schema.String),
  adb_port_base: Schema.optionalKey(Port),
  tailscale_socket: Schema.optionalKey(Schema.String),
  public_url: Schema.optionalKey(Schema.String),
  admins: Schema.optionalKey(Schema.Array(Schema.String)),
  allow_users: Schema.optionalKey(Schema.Array(Schema.String)),
  allow_tags: Schema.optionalKey(Schema.Array(Schema.String)),
  default_minutes: Schema.optionalKey(NonNegativeInt),
  max_minutes_user: Schema.optionalKey(NonNegativeInt),
  max_minutes_ci: Schema.optionalKey(NonNegativeInt),
  max_leases_user: Schema.optionalKey(NonNegativeInt),
  max_leases_ci: Schema.optionalKey(NonNegativeInt),
  sticky_days: Schema.optionalKey(NonNegativeInt),
  expire_every_secs: Schema.optionalKey(NonNegativeInt),
  agent: Schema.optionalKey(Schema.Array(RawAgent)),
  token: Schema.optionalKey(Schema.Array(RawToken)),
  proxy_listen: Schema.optionalKey(Schema.String),
  metrics_listen: Schema.optionalKey(Schema.String),
  tailnet_only: Schema.optionalKey(Schema.Boolean),
  victorialogs: Schema.optionalKey(RawVlogs),
  releases: Schema.optionalKey(RawReleases),
});
type RawHubConfig = typeof RawHubConfig.Type;

const decodeRaw = Schema.decodeUnknownEffect(RawHubConfig);

export const DEFAULT_LISTEN = "0.0.0.0:8780";
export const DEFAULT_DB = "/var/lib/farm/farm.db";

const fromRaw = (
  raw: RawHubConfig,
  version: string,
  env: Readonly<Record<string, string | undefined>>,
): HubConfig["Service"] => {
  const releasesBase = raw.releases?.base_url ?? raw.releases?.package_url;
  return {
    version,
    listen: raw.listen ?? DEFAULT_LISTEN,
    db: raw.db ?? DEFAULT_DB,
    adbPortBase: raw.adb_port_base ?? 15001,
    tailscaleSocket:
      raw.tailscale_socket === undefined || raw.tailscale_socket.trim() === ""
        ? undefined
        : raw.tailscale_socket,
    publicUrl: raw.public_url,
    admins: raw.admins ?? [],
    allowUsers: raw.allow_users ?? [],
    allowTags: raw.allow_tags ?? [],
    defaultMinutes: raw.default_minutes ?? 60,
    maxMinutesUser: raw.max_minutes_user ?? 480,
    maxMinutesCi: raw.max_minutes_ci ?? 180,
    maxLeasesUser: raw.max_leases_user ?? 2,
    maxLeasesCi: raw.max_leases_ci ?? 10,
    stickyDays: raw.sticky_days ?? 14,
    expireEverySecs: raw.expire_every_secs ?? 10,
    agents: (raw.agent ?? []).map((agent) => ({ id: agent.id, tokenSha256: agent.token_sha256 })),
    tokens: (raw.token ?? []).map((token) => ({
      name: token.name,
      sha256: token.sha256,
      admin: token.admin ?? false,
      role: token.role,
      maxLeases: token.max_leases,
      maxMinutes: token.max_minutes,
    })),
    proxyListen: raw.proxy_listen,
    metricsListen: raw.metrics_listen,
    tailnetOnly: raw.tailnet_only ?? false,
    victorialogs:
      raw.victorialogs === undefined
        ? undefined
        : {
            url: raw.victorialogs.url,
            user: raw.victorialogs.user,
            passwordFile: credentialPath(raw.victorialogs.password_file, env),
            app: raw.victorialogs.app ?? "devicefarm",
            grafana: raw.victorialogs.grafana,
            batch: raw.victorialogs.batch ?? 500,
          },
    releases:
      raw.releases === undefined || releasesBase === undefined
        ? undefined
        : {
            baseUrl: releasesBase,
            user: raw.releases.user,
            tokenFile:
              raw.releases.token_file === undefined
                ? undefined
                : credentialPath(raw.releases.token_file, env),
          },
  };
};

export interface ParseOptions {
  readonly version: string;
  readonly path?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export const parse = Effect.fn("HubConfig.parse")(function* (text: string, options: ParseOptions) {
  const document = yield* Effect.try({
    try: () => Toml.parse(text),
    catch: (cause) => new HubConfigError({ stage: "parse", path: options.path, cause }),
  });
  const raw = yield* decodeRaw(document).pipe(
    Effect.mapError((cause) => new HubConfigError({ stage: "decode", path: options.path, cause })),
  );
  return fromRaw(raw, options.version, options.env ?? process.env);
});

export const load = Effect.fn("HubConfig.load")(function* (
  path: string,
  options: Omit<ParseOptions, "path">,
) {
  const text = yield* Effect.try({
    try: () => NodeFS.readFileSync(path, "utf8"),
    catch: (cause) => new HubConfigError({ stage: "read", path, cause }),
  });
  return yield* parse(text, { ...options, path });
});

/** The config every field at its default, for tests and the embedded local daemon. */
export const defaults = (version: string): HubConfig["Service"] => fromRaw({}, version, {});

export const layerFile = (path: string, options: Omit<ParseOptions, "path">) =>
  Layer.effect(HubConfig, load(path, options));

export const layerValue = (config: HubConfig["Service"]) => Layer.succeed(HubConfig, config);
