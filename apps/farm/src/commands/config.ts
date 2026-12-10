import {
  ConfigStore,
  FarmClient,
  LocalDaemon,
  ResolveTarget,
  ServiceInstall,
  Url,
} from "@onicode/devicefarm-core/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import type { GlobalCliFlags } from "../argv.ts";
import { FarmCliError, printJson, printStderr, printStdout, renderTable } from "../format.ts";
import { FarmProcessInfo, readStdinTrimmed } from "../runtime.ts";
import { GlobalFlags } from "./rootFlags.ts";

interface JoinHubCliOptions {
  readonly url: string;
  readonly name?: string | undefined;
  readonly tokenStdin: boolean;
  readonly tokenFile?: string | undefined;
  readonly tokenCommand: ReadonlyArray<string>;
  readonly label?: string | undefined;
  readonly noUse: boolean;
  readonly asAgent: boolean;
  readonly agentId?: string | undefined;
  readonly configOut?: string | undefined;
  readonly install: boolean;
}

export const runListHubs = Effect.fn("Config.listHubs")(function* (flags: GlobalCliFlags) {
  const store = yield* ConfigStore.ConfigStore;
  const localDaemon = yield* LocalDaemon.LocalDaemon;
  const cfg = yield* store.load;
  const paths = yield* localDaemon.paths();
  const localStatus = yield* localDaemon.status(paths);
  const active = ConfigStore.activeProfileName(cfg);

  const entries: Array<{
    readonly name: string;
    readonly url: string;
    readonly active: boolean;
    readonly auth: string;
    readonly label: string | undefined;
  }> = [
    {
      name: "local",
      url: localStatus.hub_url ?? "(auto-start loopback)",
      active: active === "local",
      auth: "local.token",
      label: localStatus.running ? "running" : "stopped",
    },
  ];

  for (const name of Object.keys(cfg.hubs).sort()) {
    const prof = cfg.hubs[name]!;
    const auth =
      prof.token !== undefined
        ? "token"
        : prof.token_file !== undefined
          ? `file:${prof.token_file}`
          : prof.token_command !== undefined && prof.token_command.length > 0
            ? "command"
            : "tailnet/none";
    entries.push({
      name,
      url: prof.url,
      active: active === name,
      auth,
      label: prof.label,
    });
  }

  if (flags.json) {
    yield* printJson({ current: active, hubs: entries });
    return;
  }

  const rows = entries.map((e) => [
    e.active ? `* ${e.name}` : `  ${e.name}`,
    e.url,
    e.auth,
    e.label ?? "",
  ]);
  yield* printStdout(renderTable(["HUB", "URL", "AUTH", "LABEL"], rows));
});

export const runJoinHub = Effect.fn("Config.joinHub")(function* (
  flags: GlobalCliFlags,
  opts: JoinHubCliOptions,
) {
  const info = yield* FarmProcessInfo;
  const tokenFromStdin = opts.tokenStdin
    ? Url.nonEmptyTrimmed(yield* readStdinTrimmed())
    : undefined;
  const token = Url.nonEmptyTrimmed(flags.token) ?? tokenFromStdin;

  if (opts.asAgent) {
    const agentId =
      Url.nonEmptyTrimmed(opts.agentId) ?? Url.nonEmptyTrimmed(info.env.HOSTNAME) ?? "host-agent";
    let tokenFile = Url.nonEmptyTrimmed(opts.tokenFile);
    if (token !== undefined) {
      tokenFile = yield* ServiceInstall.writeAgentTokenFile(agentId, token);
    }
    const cfgPath =
      Url.nonEmptyTrimmed(opts.configOut) ?? (yield* ServiceInstall.resolveAgentConfigPath());
    const isMac = info.platform === "darwin";
    const body = ServiceInstall.renderAgentConfigToml({
      hubWsUrl: opts.url,
      agentId,
      tokenFile,
      tokenCommand: opts.tokenCommand.length > 0 ? opts.tokenCommand : undefined,
      enableAndroid: true,
      enableAndroidEmu: true,
      enableIos: isMac,
      enableIosSim: isMac,
    });
    yield* ConfigStore.writeFileAtomic(cfgPath, body, { mode: 0o600 });
    let servicePath: string | undefined;
    if (opts.install) {
      servicePath = yield* ServiceInstall.installAgentService(cfgPath, {
        command: info.selfCommand,
      });
    }
    if (flags.json) {
      yield* printJson({
        mode: "agent",
        agent_id: agentId,
        hub: ServiceInstall.normalizeAgentWsBase(opts.url),
        config_path: cfgPath,
        ...(tokenFile !== undefined ? { token_file: tokenFile } : {}),
        ...(servicePath !== undefined ? { service_path: servicePath } : {}),
      });
      return;
    }
    yield* printStdout(`wrote agent config: ${cfgPath}`);
    if (tokenFile !== undefined) yield* printStdout(`wrote agent token:  ${tokenFile}`);
    if (servicePath !== undefined) yield* printStdout(`installed service:  ${servicePath}`);
    return;
  }

  const store = yield* ConfigStore.ConfigStore;
  const saved = yield* store.joinHub({
    url: opts.url,
    name: opts.name,
    token,
    token_file: opts.tokenFile,
    token_command: opts.tokenCommand.length > 0 ? opts.tokenCommand : undefined,
    label: opts.label,
    noUse: opts.noUse,
  });

  const savedProfile = saved.config.hubs[saved.name];
  let resolvedToken = token;
  if (resolvedToken === undefined && savedProfile !== undefined) {
    resolvedToken = yield* store.resolveProfileToken(savedProfile);
  }
  const probeUrl = savedProfile?.url ?? opts.url;
  const probe = yield* FarmClient.makeFarmClient({
    baseUrl: probeUrl,
    token: resolvedToken,
  }).pipe(
    Effect.flatMap((c) => c.whoami()),
    Effect.result,
  );

  if (flags.json) {
    yield* printJson({
      name: saved.name,
      url: probeUrl,
      current: ConfigStore.activeProfileName(saved.config),
      config_path: saved.path,
      ...(Result.isSuccess(probe)
        ? { reachable: true, whoami: probe.success }
        : { reachable: false, warning: probe.failure.message }),
    });
    return;
  }

  yield* printStdout(
    `saved hub '${saved.name}' (${probeUrl})${opts.noUse ? "" : " and set as current"}`,
  );
  if (Result.isSuccess(probe)) {
    yield* printStdout(
      `verified connection as ${probe.success.principal} (${probe.success.kind}, admin=${probe.success.admin})`,
    );
  } else {
    yield* printStderr(`warning: could not reach ${probeUrl}: ${probe.failure.message}`);
  }
});

export const runUseHub = Effect.fn("Config.useHub")(function* (
  flags: GlobalCliFlags,
  target: string,
) {
  const store = yield* ConfigStore.ConfigStore;
  const res = yield* store.useHub(target);
  if (flags.json) {
    yield* printJson({ current: res.target, config_path: res.path });
    return;
  }
  yield* printStdout(`switched current hub to '${res.target}'`);
});

export const runLeaveHub = Effect.fn("Config.leaveHub")(function* (
  flags: GlobalCliFlags,
  opts: { readonly name?: string | undefined; readonly remove: boolean; readonly agent: boolean },
) {
  if (opts.agent) {
    const removed = yield* ServiceInstall.uninstallAgentService();
    if (flags.json) {
      yield* printJson({ mode: "agent", uninstalled: removed });
      return;
    }
    yield* printStdout(removed ? "uninstalled agent service" : "agent service was not installed");
    return;
  }

  const store = yield* ConfigStore.ConfigStore;
  const res = yield* store.leaveHub({ name: opts.name, remove: opts.remove });
  if (flags.json) {
    yield* printJson({
      current: ConfigStore.activeProfileName(res.config),
      ...(res.removed !== undefined ? { removed: res.removed } : {}),
      config_path: res.path,
    });
    return;
  }
  if (res.removed !== undefined) {
    yield* printStdout(`removed hub profile '${res.removed}'`);
  } else {
    yield* printStdout("switched current hub to 'local'");
  }
});

export const runCurrentHub = Effect.fn("Config.currentHub")(function* (flags: GlobalCliFlags) {
  const target = yield* ResolveTarget.resolveTarget({
    hubFlag: flags.hub,
    profileFlag: flags.profile,
    tokenFlag: flags.token,
    localFlag: flags.local,
  });
  if (flags.json) {
    yield* printJson({
      name: target.name,
      url: target.url ?? null,
      source: target.source,
      use_local: target.useLocal,
    });
    return;
  }
  yield* printStdout(
    `${target.name}  ${target.url ?? "(local auto-start)"}  (source: ${target.source})`,
  );
});

export const hubsCommand = Command.make(
  "hubs",
  {},
  Effect.fn("Command.hubs")(function* () {
    const flags = yield* GlobalFlags;
    yield* runListHubs(flags);
  }),
).pipe(Command.withDescription("List configured hub profiles and the active target"));

export const joinCommand = Command.make(
  "join",
  {
    url: Argument.String("url").pipe(Argument.withDescription("Hub URL (http:// or https://)")),
    name: Flag.String("name").pipe(
      Flag.optional,
      Flag.withDescription("Profile name (defaults to hostname)"),
    ),
    tokenStdin: Flag.Boolean("token-stdin").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Read bearer token from stdin"),
    ),
    tokenFile: Flag.String("token-file").pipe(
      Flag.optional,
      Flag.withDescription("Path to a file containing the bearer token"),
    ),
    tokenCommand: Flag.String("token-command").pipe(
      Flag.atLeast(0),
      Flag.withDescription("Command argv element that prints the bearer token (repeatable)"),
    ),
    label: Flag.String("label").pipe(
      Flag.optional,
      Flag.withDescription("Optional descriptive label for this profile"),
    ),
    noUse: Flag.Boolean("no-use").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Save profile without making it the current hub"),
    ),
    asAgent: Flag.Boolean("as-agent").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Write an agent.toml configuration instead of a client profile"),
    ),
    agentId: Flag.String("agent-id").pipe(
      Flag.optional,
      Flag.withDescription("Agent ID when using --as-agent"),
    ),
    configOut: Flag.String("config").pipe(
      Flag.optional,
      Flag.withDescription("Output path for agent.toml when using --as-agent"),
    ),
    install: Flag.Boolean("install").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Install and start the agent OS service when using --as-agent"),
    ),
  },
  Effect.fn("Command.join")(function* (opts) {
    const flags = yield* GlobalFlags;
    yield* runJoinHub(flags, {
      url: opts.url,
      name: Option.getOrUndefined(opts.name),
      tokenStdin: opts.tokenStdin,
      tokenFile: Option.getOrUndefined(opts.tokenFile),
      tokenCommand: opts.tokenCommand,
      label: Option.getOrUndefined(opts.label),
      noUse: opts.noUse,
      asAgent: opts.asAgent,
      agentId: Option.getOrUndefined(opts.agentId),
      configOut: Option.getOrUndefined(opts.configOut),
      install: opts.install,
    });
  }),
).pipe(Command.withDescription("Save a remote hub profile or configure a host agent"));

export const useCommand = Command.make(
  "use",
  {
    target: Argument.String("target").pipe(Argument.withDescription("Profile name or 'local'")),
  },
  Effect.fn("Command.use")(function* ({ target }) {
    const flags = yield* GlobalFlags;
    yield* runUseHub(flags, target);
  }),
).pipe(Command.withDescription("Switch the active hub profile"));

export const leaveCommand = Command.make(
  "leave",
  {
    name: Argument.String("name").pipe(
      Argument.optional,
      Argument.withDescription("Optional profile name when removing with --remove"),
    ),
    remove: Flag.Boolean("remove").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Delete the hub profile from config.toml"),
    ),
    agent: Flag.Boolean("agent").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Uninstall the local host agent service"),
    ),
  },
  Effect.fn("Command.leave")(function* (opts) {
    const flags = yield* GlobalFlags;
    yield* runLeaveHub(flags, {
      name: Option.getOrUndefined(opts.name),
      remove: opts.remove,
      agent: opts.agent,
    });
  }),
).pipe(Command.withDescription("Switch back to local, remove a hub profile, or leave as agent"));

const configShowCommand = Command.make(
  "show",
  {},
  Effect.fn("Command.config.show")(function* () {
    const flags = yield* GlobalFlags;
    const store = yield* ConfigStore.ConfigStore;
    const cfg = yield* store.load;
    if (flags.json) {
      yield* printJson(ConfigStore.maskedConfigJson(cfg));
      return;
    }
    const rendered = ConfigStore.stringifyFarmConfig(ConfigStore.maskConfig(cfg));
    if (Result.isFailure(rendered)) {
      return yield* new FarmCliError({
        code: "CONFIG_ERROR",
        reason: rendered.failure,
        exitCode: 1,
      });
    }
    yield* printStdout(rendered.success.trimEnd() || "# empty config");
  }),
).pipe(Command.withDescription("Print config.toml with secrets masked"));

const configPathCommand = Command.make(
  "path",
  {},
  Effect.fn("Command.config.path")(function* () {
    const flags = yield* GlobalFlags;
    const store = yield* ConfigStore.ConfigStore;
    const filePath = yield* store.configPath;
    if (flags.json) {
      yield* printJson({ path: filePath });
      return;
    }
    yield* printStdout(filePath);
  }),
).pipe(Command.withDescription("Print the path to config.toml"));

const configGetCommand = Command.make(
  "get",
  {
    key: Argument.String("key").pipe(
      Argument.withDescription(`Config key (${ConfigStore.CONFIG_SETTING_KEYS.join(", ")})`),
    ),
  },
  Effect.fn("Command.config.get")(function* ({ key }) {
    const flags = yield* GlobalFlags;
    const store = yield* ConfigStore.ConfigStore;
    const cfg = yield* store.load;
    let value: string | number | undefined;
    switch (key) {
      case "theme":
        value = cfg.theme;
        break;
      case "refresh_secs":
        value = cfg.refresh_secs;
        break;
      case "default_minutes":
        value = cfg.default_minutes;
        break;
      case "current":
        value = ConfigStore.activeProfileName(cfg);
        break;
      default:
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: `unknown config key '${key}' (allowed: ${ConfigStore.CONFIG_SETTING_KEYS.join(", ")})`,
          exitCode: 2,
        });
    }
    if (flags.json) {
      yield* printJson({ key, value: value ?? null });
      return;
    }
    if (value !== undefined) {
      yield* printStdout(String(value));
    }
  }),
).pipe(Command.withDescription("Read a client configuration value"));

const configSetCommand = Command.make(
  "set",
  {
    key: Argument.String("key").pipe(
      Argument.withDescription(`Config key (${ConfigStore.CONFIG_SETTING_KEYS.join(", ")})`),
    ),
    value: Argument.String("value").pipe(Argument.withDescription("Value to assign")),
  },
  Effect.fn("Command.config.set")(function* ({ key, value }) {
    const flags = yield* GlobalFlags;
    const store = yield* ConfigStore.ConfigStore;
    const res = yield* store.set(key, value);
    if (flags.json) {
      yield* printJson({ key, value, path: res.path });
      return;
    }
    yield* printStdout(`set ${key} = ${value}`);
  }),
).pipe(Command.withDescription("Update a client configuration value"));

const configUnsetCommand = Command.make(
  "unset",
  {
    key: Argument.String("key").pipe(
      Argument.withDescription(`Config key (${ConfigStore.CONFIG_SETTING_KEYS.join(", ")})`),
    ),
  },
  Effect.fn("Command.config.unset")(function* ({ key }) {
    const flags = yield* GlobalFlags;
    const store = yield* ConfigStore.ConfigStore;
    const res = yield* store.unset(key);
    if (flags.json) {
      yield* printJson({ key, unset: true, path: res.path });
      return;
    }
    yield* printStdout(`unset ${key}`);
  }),
).pipe(Command.withDescription("Remove a client configuration value"));

export const configCommand = Command.make("config").pipe(
  Command.withDescription("Inspect and update ~/.config/farm/config.toml"),
  Command.withSubcommands([
    configShowCommand,
    configPathCommand,
    configGetCommand,
    configSetCommand,
    configUnsetCommand,
  ]),
);

export const hashTokenCommand = Command.make(
  "hash-token",
  {
    raw: Argument.String("token").pipe(
      Argument.optional,
      Argument.withDescription("Plaintext token (reads from stdin when omitted)"),
    ),
  },
  Effect.fn("Command.hashToken")(function* ({ raw }) {
    const flags = yield* GlobalFlags;
    const input =
      Option.getOrUndefined(raw) ??
      Url.nonEmptyTrimmed(flags.token) ??
      Url.nonEmptyTrimmed(yield* readStdinTrimmed());
    if (input === undefined) {
      return yield* new FarmCliError({
        code: "INVALID_REQUEST",
        reason: "no token provided (pass an argument, --token, or pipe via stdin)",
        exitCode: 2,
      });
    }
    const sha256 = LocalDaemon.sha256Hex(input);
    if (flags.json) {
      yield* printJson({ sha256 });
      return;
    }
    yield* printStdout(sha256);
  }),
).pipe(Command.withDescription("Compute a SHA-256 hex digest for hub.toml token entries"));
