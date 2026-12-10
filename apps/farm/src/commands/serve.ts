import { Agent, AgentConfig, CommandRunner } from "@onicode/devicefarm-core/agent";
import { ConfigStore, LocalDaemon, ServiceInstall, Url } from "@onicode/devicefarm-core/client";
import { Hub, HubConfig, HubServer } from "@onicode/devicefarm-core/hub";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { FarmCliError, printJson, printStderr, printStdout } from "../format.ts";
import { FarmProcessInfo, makeResolvedClient, readStdinTrimmed } from "../runtime.ts";
import { FARM_GIT_SHA, FARM_VERSION } from "../version.ts";
import { runDrainAgent, runUndrainAgent } from "./admin.ts";
import { runCurrentHub, runJoinHub, runLeaveHub, runListHubs, runUseHub } from "./config.ts";
import { renderAgentsTable } from "./fleet.ts";
import { GlobalFlags } from "./rootFlags.ts";

const decodeAgentConfig = Schema.decodeUnknownEffect(AgentConfig.AgentConfig);

const formatTomlTokenStanza = (opts: {
  readonly name: string;
  readonly sha256: string;
  readonly admin: boolean;
  readonly role?: string | undefined;
  readonly maxLeases?: number | undefined;
  readonly maxMinutes?: number | undefined;
}): string =>
  [
    "[[token]]",
    `name = ${JSON.stringify(opts.name)}`,
    `sha256 = ${JSON.stringify(opts.sha256)}`,
    ...(opts.admin ? ["admin = true"] : []),
    ...(opts.role !== undefined ? [`role = ${JSON.stringify(opts.role)}`] : []),
    ...(opts.maxLeases !== undefined ? [`max_leases = ${opts.maxLeases}`] : []),
    ...(opts.maxMinutes !== undefined ? [`max_minutes = ${opts.maxMinutes}`] : []),
  ].join("\n");

const runHubServe = Effect.fn("Serve.hub")(function* (opts: {
  readonly configPath: string;
  readonly listen?: string | undefined;
  readonly db?: string | undefined;
}) {
  const loaded = yield* HubConfig.load(opts.configPath, { version: FARM_VERSION });
  const cfg: HubConfig.HubConfig["Service"] = {
    ...loaded,
    ...(opts.listen !== undefined ? { listen: opts.listen } : {}),
    ...(opts.db !== undefined ? { db: opts.db } : {}),
  };

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(Hub.liveLayer.pipe(Layer.provide(HubConfig.layerValue(cfg))));
      const server = Context.get(ctx, HubServer.HubServer);
      const parts = [
        `listen=${server.listenAddress.host}:${server.listenAddress.port}`,
        ...(server.proxyAddress !== undefined
          ? [`proxy=${server.proxyAddress.host}:${server.proxyAddress.port}`]
          : []),
        ...(server.metricsAddress !== undefined
          ? [`metrics=${server.metricsAddress.host}:${server.metricsAddress.port}`]
          : []),
      ];
      yield* printStderr(`farm hub v${FARM_VERSION} (${FARM_GIT_SHA}) ready (${parts.join(", ")})`);
      return yield* Effect.never;
    }),
  );
});

const hubServeCommand = Command.make(
  "serve",
  {
    config: Flag.String("config").pipe(
      Flag.withAlias("c"),
      Flag.withDefault("/etc/farm/hub.toml"),
      Flag.withDescription("Path to hub.toml"),
    ),
    listen: Flag.String("listen").pipe(
      Flag.optional,
      Flag.withDescription("Override listen address (host:port)"),
    ),
    db: Flag.String("db").pipe(
      Flag.optional,
      Flag.withDescription("Override SQLite database path"),
    ),
  },
  Effect.fn("Command.hub.serve")(function* (opts) {
    return yield* runHubServe({
      configPath: opts.config,
      listen: Option.getOrUndefined(opts.listen),
      db: Option.getOrUndefined(opts.db),
    });
  }),
).pipe(Command.withDescription("Run the farm hub server"));

const hubInitCommand = Command.make(
  "init",
  {
    out: Flag.String("out").pipe(
      Flag.withAlias("o"),
      Flag.withDefault("hub.toml"),
      Flag.withDescription("Output path for generated hub.toml"),
    ),
    listen: Flag.String("listen").pipe(
      Flag.withDefault(HubConfig.DEFAULT_LISTEN),
      Flag.withDescription("Hub listen address (host:port)"),
    ),
    db: Flag.String("db").pipe(
      Flag.withDefault(HubConfig.DEFAULT_DB),
      Flag.withDescription("SQLite database path"),
    ),
    publicUrl: Flag.String("public-url").pipe(
      Flag.optional,
      Flag.withDescription("Public URL clients use to reach this hub"),
    ),
    tailnetOnly: Flag.Boolean("tailnet-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Restrict traffic to Tailscale CGNAT/loopback peers"),
    ),
    admin: Flag.String("admin").pipe(
      Flag.optional,
      Flag.withDescription("Initial admin Tailscale login or principal"),
    ),
    agentId: Flag.String("agent-id").pipe(
      Flag.optional,
      Flag.withDescription("Optional initial agent ID to include in hub.toml"),
    ),
  },
  Effect.fn("Command.hub.init")(function* (opts) {
    const flags = yield* GlobalFlags;
    const agentId = Option.getOrUndefined(opts.agentId);
    const agentToken = agentId !== undefined ? LocalDaemon.generateRandomToken() : undefined;
    const content = ServiceInstall.renderHubConfigToml({
      listen: opts.listen,
      db: opts.db,
      publicUrl: Option.getOrUndefined(opts.publicUrl),
      tailnetOnly: opts.tailnetOnly,
      adminUser: Option.getOrUndefined(opts.admin),
      initialAgentId: agentId,
      initialAgentTokenSha256:
        agentToken !== undefined ? LocalDaemon.sha256Hex(agentToken) : undefined,
    });
    yield* ConfigStore.writeFileAtomic(opts.out, content, { mode: 0o600 });
    if (flags.json) {
      yield* printJson({
        path: opts.out,
        listen: opts.listen,
        db: opts.db,
        ...(agentId !== undefined && agentToken !== undefined
          ? { agent_id: agentId, agent_token: agentToken }
          : {}),
      });
      return;
    }
    yield* printStdout(`wrote ${opts.out}`);
    if (agentId !== undefined && agentToken !== undefined) {
      yield* printStdout(`initial agent '${agentId}' token (save once): ${agentToken}`);
    }
  }),
).pipe(Command.withDescription("Generate a starter hub.toml configuration file"));

const hubTokenCreateCommand = Command.make(
  "create",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Token name")),
    admin: Flag.Boolean("admin").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Grant admin privileges to this token"),
    ),
    role: Flag.String("role").pipe(
      Flag.optional,
      Flag.withDescription("Optional token role (e.g. ci, user, admin)"),
    ),
    maxLeases: Flag.Int("max-leases").pipe(
      Flag.optional,
      Flag.withDescription("Optional concurrent lease cap for this token"),
    ),
    maxMinutes: Flag.Int("max-minutes").pipe(
      Flag.optional,
      Flag.withDescription("Optional max lease duration in minutes"),
    ),
  },
  Effect.fn("Command.hub.token.create")(function* (opts) {
    const flags = yield* GlobalFlags;
    const token = LocalDaemon.generateRandomToken();
    const sha256 = LocalDaemon.sha256Hex(token);
    const role = Option.getOrUndefined(opts.role);
    const maxLeases = Option.getOrUndefined(opts.maxLeases);
    const maxMinutes = Option.getOrUndefined(opts.maxMinutes);

    const snippet = formatTomlTokenStanza({
      name: opts.name,
      sha256,
      admin: opts.admin,
      role,
      maxLeases,
      maxMinutes,
    });

    if (flags.json) {
      yield* printJson({
        name: opts.name,
        token,
        sha256,
        admin: opts.admin,
        ...(role !== undefined ? { role } : {}),
        ...(maxLeases !== undefined ? { max_leases: maxLeases } : {}),
        ...(maxMinutes !== undefined ? { max_minutes: maxMinutes } : {}),
        toml: snippet,
      });
      return;
    }
    yield* printStdout(`token (keep secret): ${token}\n\n# Add to hub.toml:\n${snippet}`);
  }),
).pipe(Command.withDescription("Generate a bearer token and hub.toml [[token]] stanza"));

const hubTokenCommand = Command.make("token").pipe(
  Command.withDescription("Generate tokens for hub.toml"),
  Command.withSubcommands([hubTokenCreateCommand]),
);

const hubJoinCommand = Command.make(
  "join",
  {
    url: Argument.String("url").pipe(Argument.withDescription("Hub URL (http:// or https://)")),
    name: Flag.String("name").pipe(Flag.optional, Flag.withDescription("Profile name")),
    tokenStdin: Flag.Boolean("token-stdin").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Read bearer token from stdin"),
    ),
    tokenFile: Flag.String("token-file").pipe(
      Flag.optional,
      Flag.withDescription("Path to bearer token file"),
    ),
    tokenCommand: Flag.String("token-command").pipe(
      Flag.atLeast(0),
      Flag.withDescription("Command argv element printing bearer token"),
    ),
    label: Flag.String("label").pipe(Flag.optional, Flag.withDescription("Profile label")),
    noUse: Flag.Boolean("no-use").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not switch current hub to this profile"),
    ),
  },
  Effect.fn("Command.hub.join")(function* (opts) {
    const flags = yield* GlobalFlags;
    yield* runJoinHub(flags, {
      url: opts.url,
      name: Option.getOrUndefined(opts.name),
      tokenStdin: opts.tokenStdin,
      tokenFile: Option.getOrUndefined(opts.tokenFile),
      tokenCommand: opts.tokenCommand,
      label: Option.getOrUndefined(opts.label),
      noUse: opts.noUse,
      asAgent: false,
      install: false,
    });
  }),
).pipe(Command.withAlias("add"), Command.withDescription("Save a remote hub profile"));

const hubUseCommand = Command.make(
  "use",
  { target: Argument.String("target").pipe(Argument.withDescription("Profile name or 'local'")) },
  Effect.fn("Command.hub.use")(function* ({ target }) {
    const flags = yield* GlobalFlags;
    yield* runUseHub(flags, target);
  }),
).pipe(Command.withDescription("Switch the active hub profile"));

const hubLeaveCommand = Command.make(
  "leave",
  {
    name: Argument.String("name").pipe(
      Argument.optional,
      Argument.withDescription("Profile name to remove when --remove is set"),
    ),
    remove: Flag.Boolean("remove").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Delete the hub profile"),
    ),
  },
  Effect.fn("Command.hub.leave")(function* ({ name, remove }) {
    const flags = yield* GlobalFlags;
    yield* runLeaveHub(flags, {
      name: Option.getOrUndefined(name),
      remove,
      agent: false,
    });
  }),
).pipe(Command.withDescription("Switch back to local or remove a hub profile"));

const hubLsCommand = Command.make(
  "ls",
  {},
  Effect.fn("Command.hub.ls")(function* () {
    const flags = yield* GlobalFlags;
    yield* runListHubs(flags);
  }),
).pipe(Command.withAlias("list"), Command.withDescription("List configured hub profiles"));

const hubCurrentCommand = Command.make(
  "current",
  {},
  Effect.fn("Command.hub.current")(function* () {
    const flags = yield* GlobalFlags;
    yield* runCurrentHub(flags);
  }),
).pipe(Command.withDescription("Show the resolved active hub target"));

const hubAgentsCommand = Command.make(
  "agents",
  {},
  Effect.fn("Command.hub.agents")(function* () {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const st = yield* client.status();
    if (flags.json) {
      yield* printJson(st.agents);
      return;
    }
    yield* printStdout(renderAgentsTable(st.agents));
  }),
).pipe(Command.withDescription("List host agents connected to the hub"));

const hubDrainCommand = Command.make(
  "drain",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("Agent ID to drain")),
    note: Flag.String("note").pipe(Flag.optional, Flag.withDescription("Drain reason")),
  },
  Effect.fn("Command.hub.drain")(function* ({ agent, note }) {
    const flags = yield* GlobalFlags;
    yield* runDrainAgent(flags, agent, Option.getOrUndefined(note));
  }),
).pipe(Command.withDescription("Drain a host agent (admin)"));

const hubUndrainCommand = Command.make(
  "undrain",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("Agent ID to undrain")),
  },
  Effect.fn("Command.hub.undrain")(function* ({ agent }) {
    const flags = yield* GlobalFlags;
    yield* runUndrainAgent(flags, agent);
  }),
).pipe(Command.withDescription("Undrain a host agent (admin)"));

export const hubCommand = Command.make(
  "hub",
  {
    config: Flag.String("config").pipe(
      Flag.withAlias("c"),
      Flag.optional,
      Flag.withDescription("Path to hub.toml (shortcut for 'farm hub serve --config <path>')"),
    ),
  },
  Effect.fn("Command.hub")(function* ({ config }) {
    if (Option.isSome(config)) {
      return yield* runHubServe({ configPath: config.value });
    }
    return yield* new FarmCliError({
      code: "USAGE_ERROR",
      reason:
        "expected a hub subcommand (serve, init, join, use, leave, ls, current, token, agents, drain, undrain)",
      exitCode: 2,
      hint: "run 'farm hub --help' for usage",
    });
  }),
).pipe(
  Command.withDescription("Run the hub server or manage hub profiles and agents"),
  Command.withSubcommands([
    hubServeCommand,
    hubInitCommand,
    hubJoinCommand,
    hubUseCommand,
    hubLeaveCommand,
    hubLsCommand,
    hubCurrentCommand,
    hubTokenCommand,
    hubAgentsCommand,
    hubDrainCommand,
    hubUndrainCommand,
  ]),
);

const runAgentServe = Effect.fn("Serve.agent")(function* (configPath: string) {
  yield* printStderr(`farm agent v${FARM_VERSION} starting (config=${configPath})`);
  yield* Agent.run(configPath, { version: FARM_VERSION });
});

const agentServeCommand = Command.make(
  "serve",
  {
    config: Flag.String("config").pipe(
      Flag.withAlias("c"),
      Flag.withDefault("/etc/farm/agent.toml"),
      Flag.withDescription("Path to agent.toml"),
    ),
  },
  Effect.fn("Command.agent.serve")(function* ({ config }) {
    yield* runAgentServe(config);
  }),
).pipe(Command.withAlias("run"), Command.withDescription("Run the host device agent"));

const agentJoinCommand = Command.make(
  "join",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("Hub URL (ws://, wss://, http://, or https://)"),
    ),
    id: Flag.String("id").pipe(
      Flag.optional,
      Flag.withDescription("Agent ID (defaults to hostname)"),
    ),
    tokenStdin: Flag.Boolean("token-stdin").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Read agent bearer token from stdin"),
    ),
    tokenFile: Flag.String("token-file").pipe(
      Flag.optional,
      Flag.withDescription("Existing path to agent bearer token file"),
    ),
    tokenCommand: Flag.String("token-command").pipe(
      Flag.atLeast(0),
      Flag.withDescription("Command argv element printing the agent token"),
    ),
    configOut: Flag.String("config").pipe(
      Flag.optional,
      Flag.withDescription("Output path for agent.toml"),
    ),
    install: Flag.Boolean("install").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Install and start the launchd/systemd user service"),
    ),
    noAndroid: Flag.Boolean("no-android").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Disable physical Android USB driver"),
    ),
    noAndroidEmu: Flag.Boolean("no-android-emu").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Disable Android emulator driver"),
    ),
    noIos: Flag.Boolean("no-ios").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Disable physical iOS driver"),
    ),
    noIosSim: Flag.Boolean("no-ios-sim").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Disable iOS simulator driver"),
    ),
  },
  Effect.fn("Command.agent.join")(function* (opts) {
    const flags = yield* GlobalFlags;
    const info = yield* FarmProcessInfo;
    const stdinToken = opts.tokenStdin ? Url.nonEmptyTrimmed(yield* readStdinTrimmed()) : undefined;
    const token = Url.nonEmptyTrimmed(flags.token) ?? stdinToken;
    const agentId =
      Url.nonEmptyTrimmed(Option.getOrUndefined(opts.id)) ??
      Url.nonEmptyTrimmed(info.env.HOSTNAME) ??
      "host-agent";
    let tokenFile = Url.nonEmptyTrimmed(Option.getOrUndefined(opts.tokenFile));
    if (token !== undefined) {
      tokenFile = yield* ServiceInstall.writeAgentTokenFile(agentId, token);
    }
    const cfgPath =
      Url.nonEmptyTrimmed(Option.getOrUndefined(opts.configOut)) ??
      (yield* ServiceInstall.resolveAgentConfigPath());
    const isMac = info.platform === "darwin";
    const rendered = ServiceInstall.renderAgentConfigToml({
      hubWsUrl: opts.url,
      agentId,
      tokenFile,
      tokenCommand: opts.tokenCommand.length > 0 ? opts.tokenCommand : undefined,
      enableAndroid: !opts.noAndroid,
      enableAndroidEmu: !opts.noAndroidEmu,
      enableIos: isMac && !opts.noIos,
      enableIosSim: isMac && !opts.noIosSim,
    });
    yield* ConfigStore.writeFileAtomic(cfgPath, rendered, { mode: 0o600 });
    let servicePath: string | undefined;
    if (opts.install) {
      servicePath = yield* ServiceInstall.installAgentService(cfgPath, {
        command: info.selfCommand,
      });
    }
    if (flags.json) {
      yield* printJson({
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
  }),
).pipe(Command.withDescription("Configure this machine as a farm host agent"));

const agentInstallCommand = Command.make(
  "install",
  {
    config: Flag.String("config").pipe(
      Flag.withAlias("c"),
      Flag.optional,
      Flag.withDescription("Path to agent.toml (defaults to ~/.config/farm/agent.toml)"),
    ),
  },
  Effect.fn("Command.agent.install")(function* ({ config }) {
    const flags = yield* GlobalFlags;
    const info = yield* FarmProcessInfo;
    const cfgPath =
      Option.getOrUndefined(config) ?? (yield* ServiceInstall.resolveAgentConfigPath());
    const servicePath = yield* ServiceInstall.installAgentService(cfgPath, {
      command: info.selfCommand,
    });
    if (flags.json) {
      yield* printJson({ installed: true, service_path: servicePath, config_path: cfgPath });
      return;
    }
    yield* printStdout(`installed agent service: ${servicePath}`);
  }),
).pipe(Command.withDescription("Install and start the host agent OS user service"));

const agentUninstallCommand = Command.make(
  "uninstall",
  {},
  Effect.fn("Command.agent.uninstall")(function* () {
    const flags = yield* GlobalFlags;
    const removed = yield* ServiceInstall.uninstallAgentService();
    if (flags.json) {
      yield* printJson({ uninstalled: removed });
      return;
    }
    yield* printStdout(removed ? "uninstalled agent service" : "agent service was not installed");
  }),
).pipe(Command.withDescription("Stop and remove the host agent OS user service"));

const agentLeaveCommand = Command.make(
  "leave",
  {},
  Effect.fn("Command.agent.leave")(function* () {
    const flags = yield* GlobalFlags;
    yield* runLeaveHub(flags, { remove: false, agent: true });
  }),
).pipe(Command.withDescription("Uninstall the host agent service"));

const agentStatusCommand = Command.make(
  "status",
  {},
  Effect.fn("Command.agent.status")(function* () {
    const flags = yield* GlobalFlags;
    const st = yield* ServiceInstall.getAgentServiceStatus();
    if (flags.json) {
      yield* printJson(st);
      return;
    }
    yield* printStdout(
      [
        `installed: ${st.installed ? "yes" : "no"}`,
        `running:   ${st.running ? "yes" : "no"}${st.pid !== undefined ? ` (pid ${st.pid})` : ""}`,
        ...(st.service_path !== undefined ? [`service:   ${st.service_path}`] : []),
        ...(st.config_path !== undefined ? [`config:    ${st.config_path}`] : []),
        ...(st.log_file !== undefined ? [`log:       ${st.log_file}`] : []),
      ].join("\n"),
    );
  }),
).pipe(Command.withDescription("Show host agent service status"));

export const agentCommand = Command.make(
  "agent",
  {
    config: Flag.String("config").pipe(
      Flag.withAlias("c"),
      Flag.optional,
      Flag.withDescription("Path to agent.toml (shortcut for 'farm agent serve --config <path>')"),
    ),
  },
  Effect.fn("Command.agent")(function* ({ config }) {
    if (Option.isSome(config)) {
      yield* runAgentServe(config.value);
      return;
    }
    return yield* new FarmCliError({
      code: "USAGE_ERROR",
      reason: "expected an agent subcommand (serve, join, leave, status, install, uninstall)",
      exitCode: 2,
      hint: "run 'farm agent --help' for usage",
    });
  }),
).pipe(
  Command.withDescription("Run or manage the host device agent"),
  Command.withSubcommands([
    agentServeCommand,
    agentJoinCommand,
    agentLeaveCommand,
    agentStatusCommand,
    agentInstallCommand,
    agentUninstallCommand,
  ]),
);

const probeAgentDeviceBin = Effect.fnUntraced(function* () {
  const runner = yield* CommandRunner.CommandRunner;
  const res = yield* runner
    .run({ program: "agent-device", args: ["--version"], timeout: Duration.seconds(3) })
    .pipe(Effect.option);
  if (Option.isSome(res) && CommandRunner.succeeded(res.value)) {
    return "agent-device";
  }
  return undefined;
});

const toEmbeddedHubConfig = (
  hub: LocalDaemon.LocalHubConfigShape,
  publicUrl: string | undefined,
): HubConfig.HubConfig["Service"] => ({
  version: FARM_VERSION,
  listen: hub.listen,
  db: hub.db,
  adbPortBase: hub.adb_port_base,
  tailscaleSocket: undefined,
  publicUrl,
  admins: hub.admins,
  allowUsers: hub.allow_users,
  allowTags: hub.allow_tags,
  defaultMinutes: hub.default_minutes,
  maxMinutesUser: hub.max_minutes_user,
  maxMinutesCi: hub.max_minutes_ci,
  maxLeasesUser: hub.max_leases_user,
  maxLeasesCi: hub.max_leases_ci,
  stickyDays: hub.sticky_days,
  expireEverySecs: hub.expire_every_secs,
  agents: hub.agents.map((a) => ({ id: a.id, tokenSha256: a.token_sha256 })),
  tokens: hub.tokens.map((t) => ({
    name: t.name,
    sha256: t.sha256,
    admin: t.admin,
    role: t.role,
    maxLeases: t.max_leases,
    maxMinutes: t.max_minutes,
  })),
  proxyListen: undefined,
  metricsListen: undefined,
  tailnetOnly: hub.tailnet_only,
  victorialogs: undefined,
  releases: undefined,
});

const toRawAgentConfigObject = (
  agent: LocalDaemon.LocalAgentConfigShape,
  wsUrl: string,
): Record<string, unknown> => ({
  hub: wsUrl,
  id: agent.id,
  token: agent.token,
  android: { enabled: agent.android.enabled },
  android_emu: {
    enabled: agent.android_emu.enabled,
    ...(agent.android_emu.avd_home !== undefined ? { avd_home: agent.android_emu.avd_home } : {}),
    crash_db_dir: agent.android_emu.crash_db_dir,
  },
  ...(agent.ios !== undefined ? { ios: agent.ios } : {}),
  ...(agent.ios_sim !== undefined
    ? {
        ios_sim: {
          enabled: agent.ios_sim.enabled,
          device_set: agent.ios_sim.device_set,
          baselines_dir: agent.ios_sim.baselines_dir,
        },
      }
    : {}),
  ...(agent.agent_device !== undefined ? { agent_device: agent.agent_device } : {}),
  tags: agent.tags,
});

const daemonServeCommand = Command.make(
  "serve",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory (default ~/.farm)"),
    ),
    port: Flag.Int("port").pipe(
      Flag.optional,
      Flag.withDescription("Fixed loopback TCP port (default: ephemeral OS port)"),
    ),
  },
  Effect.fn("Command.daemon.serve")(function* (opts) {
    const fs = yield* FileSystem.FileSystem;
    const pathApi = yield* Path.Path;
    const info = yield* FarmProcessInfo;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(opts.dataDir));

    yield* fs.makeDirectory(paths.root, { recursive: true });
    yield* fs.chmod(paths.root, 0o700).pipe(Effect.ignore);

    const existingToken = yield* fs.readFileString(paths.tokenFile).pipe(
      Effect.map((raw) => Url.nonEmptyTrimmed(raw)),
      Effect.orElseSucceed(() => undefined),
    );
    const adminToken = existingToken ?? LocalDaemon.generateRandomToken();
    if (existingToken === undefined) {
      yield* LocalDaemon.writeLocalToken(paths, adminToken);
    }
    const agentToken = LocalDaemon.generateRandomToken();
    const agentDeviceBin = yield* probeAgentDeviceBin();
    const requestedPort = Option.getOrUndefined(opts.port);

    const bundle = LocalDaemon.localDaemonHubConfig({
      paths,
      port: requestedPort ?? 0,
      adminToken,
      agentToken,
      platform: info.platform,
      env: info.env,
      agentDeviceBin,
      pathApi,
    });
    const hubCfg = toEmbeddedHubConfig(
      bundle.hub,
      requestedPort !== undefined && requestedPort > 0 ? bundle.hubUrl : undefined,
    );

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const hubCtx = yield* Layer.build(
          Hub.liveLayer.pipe(Layer.provide(HubConfig.layerValue(hubCfg))),
        );
        const server = Context.get(hubCtx, HubServer.HubServer);
        const boundPort = server.listenAddress.port;
        const actualHubUrl = `http://127.0.0.1:${boundPort}`;
        const actualWsUrl = `ws://127.0.0.1:${boundPort}`;

        yield* ConfigStore.writeFileAtomic(paths.pidFile, `${info.pid}\n`, { mode: 0o600 });
        yield* ConfigStore.writeFileAtomic(paths.urlFile, `${actualHubUrl}\n`, { mode: 0o600 });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* fs.remove(paths.pidFile, { force: true }).pipe(Effect.ignore);
            yield* fs.remove(paths.urlFile, { force: true }).pipe(Effect.ignore);
          }),
        );

        const agentCfg = yield* decodeAgentConfig(
          toRawAgentConfigObject(bundle.agent, actualWsUrl),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new FarmCliError({
                code: "CONFIG_ERROR",
                reason: `failed to build embedded agent config: ${cause.message}`,
                exitCode: 1,
              }),
          ),
        );

        yield* printStderr(
          `farm daemon v${FARM_VERSION} listening on ${actualHubUrl} (data: ${paths.root})`,
        );
        yield* Agent.runConfig(agentCfg, { version: FARM_VERSION });
      }),
    );
  }),
).pipe(
  Command.withDescription("Run the embedded loopback hub and local host agent in one process"),
);

const daemonStartCommand = Command.make(
  "start",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory"),
    ),
  },
  Effect.fn("Command.daemon.start")(function* ({ dataDir }) {
    const flags = yield* GlobalFlags;
    const info = yield* FarmProcessInfo;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(dataDir));
    const started = yield* localDaemon.ensureStarted(paths, {
      spawnCommand: info.selfCommand,
    });
    const status = yield* localDaemon.status(paths);
    if (flags.json) {
      yield* printJson({
        running: true,
        hub_url: started.hubUrl,
        pid: status.pid ?? null,
        data_dir: paths.root,
        log_file: paths.logFile,
      });
      return;
    }
    yield* printStdout(
      `local daemon running at ${started.hubUrl}${status.pid !== undefined ? ` (pid ${status.pid})` : ""}`,
    );
  }),
).pipe(Command.withDescription("Start the background local daemon if not already running"));

const daemonStopCommand = Command.make(
  "stop",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory"),
    ),
  },
  Effect.fn("Command.daemon.stop")(function* ({ dataDir }) {
    const flags = yield* GlobalFlags;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(dataDir));
    const stopped = yield* localDaemon.stop(paths);
    if (flags.json) {
      yield* printJson({ stopped, data_dir: paths.root });
      return;
    }
    yield* printStdout(stopped ? "stopped local daemon" : "local daemon was not running");
  }),
).pipe(Command.withDescription("Stop the running local daemon"));

const daemonRestartCommand = Command.make(
  "restart",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory"),
    ),
  },
  Effect.fn("Command.daemon.restart")(function* ({ dataDir }) {
    const flags = yield* GlobalFlags;
    const info = yield* FarmProcessInfo;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(dataDir));
    yield* localDaemon.stop(paths);
    const started = yield* localDaemon.ensureStarted(paths, {
      spawnCommand: info.selfCommand,
    });
    const status = yield* localDaemon.status(paths);
    if (flags.json) {
      yield* printJson({
        restarted: true,
        hub_url: started.hubUrl,
        pid: status.pid ?? null,
        data_dir: paths.root,
      });
      return;
    }
    yield* printStdout(
      `restarted local daemon at ${started.hubUrl}${status.pid !== undefined ? ` (pid ${status.pid})` : ""}`,
    );
  }),
).pipe(Command.withDescription("Restart the local daemon"));

const daemonStatusCommand = Command.make(
  "status",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory"),
    ),
  },
  Effect.fn("Command.daemon.status")(function* ({ dataDir }) {
    const flags = yield* GlobalFlags;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(dataDir));
    const status = yield* localDaemon.status(paths);
    const service = yield* ServiceInstall.getDaemonServiceStatus(paths);
    if (flags.json) {
      yield* printJson({ ...status, service });
      return;
    }
    yield* printStdout(
      [
        `running:   ${status.running ? "yes" : "no"}${status.pid !== undefined ? ` (pid ${status.pid})` : ""}`,
        `hub_url:   ${status.hub_url ?? "-"}`,
        `data_dir:  ${status.data_dir}`,
        `log_file:  ${status.log_file}`,
        `service:   ${service.installed ? `installed (${service.service_path ?? ""})` : "not installed"}`,
      ].join("\n"),
    );
  }),
).pipe(Command.withDescription("Show local daemon status and service state"));

const daemonLogsCommand = Command.make(
  "logs",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory"),
    ),
    lines: Flag.Int("lines").pipe(
      Flag.withAlias("n"),
      Flag.withDefault(100),
      Flag.withDescription("Number of trailing log lines to print"),
    ),
  },
  Effect.fn("Command.daemon.logs")(function* ({ dataDir, lines }) {
    const flags = yield* GlobalFlags;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(dataDir));
    const text = yield* localDaemon.readLogs(paths, lines);
    if (flags.json) {
      yield* printJson({ log_file: paths.logFile, logs: text });
      return;
    }
    if (text.length > 0) {
      yield* printStdout(text);
    }
  }),
).pipe(Command.withDescription("Show trailing lines from the local daemon log"));

const daemonInstallCommand = Command.make(
  "install",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.optional,
      Flag.withDescription("Override local daemon data directory"),
    ),
  },
  Effect.fn("Command.daemon.install")(function* ({ dataDir }) {
    const flags = yield* GlobalFlags;
    const info = yield* FarmProcessInfo;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths(Option.getOrUndefined(dataDir));
    const servicePath = yield* ServiceInstall.installDaemonService(paths, {
      command: info.selfCommand,
    });
    if (flags.json) {
      yield* printJson({ installed: true, service_path: servicePath, data_dir: paths.root });
      return;
    }
    yield* printStdout(`installed local daemon service: ${servicePath}`);
  }),
).pipe(Command.withDescription("Install and start the local daemon OS user service"));

const daemonUninstallCommand = Command.make(
  "uninstall",
  {},
  Effect.fn("Command.daemon.uninstall")(function* () {
    const flags = yield* GlobalFlags;
    const removed = yield* ServiceInstall.uninstallDaemonService();
    if (flags.json) {
      yield* printJson({ uninstalled: removed });
      return;
    }
    yield* printStdout(
      removed ? "uninstalled local daemon service" : "local daemon service was not installed",
    );
  }),
).pipe(Command.withDescription("Stop and remove the local daemon OS user service"));

export const daemonCommand = Command.make("daemon").pipe(
  Command.withDescription("Manage the local embedded hub + agent daemon"),
  Command.withSubcommands([
    daemonServeCommand,
    daemonStartCommand,
    daemonStopCommand,
    daemonRestartCommand,
    daemonStatusCommand,
    daemonLogsCommand,
    daemonInstallCommand,
    daemonUninstallCommand,
  ]),
);
