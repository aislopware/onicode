import * as HostProcess from "@onicode/shared/HostProcess";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../service/bootService.ts";
import { compareExactServiceVersions } from "../service/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { resolveHostCliCommand, resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";
import { createUpdateProgress } from "./updateProgress.ts";

/** How other devices reach this machine now. */
interface Setup {
  readonly service: BootService.BootServiceStatus;
  readonly lan: boolean;
  /** An installed service with no ONICODE_LAN or ONICODE_HOST keeps the old default: on. */
  readonly lanFromOldDefault: boolean;
  /** Only tailnet devices reach the port; this wins over `lan`. */
  readonly tailnetOnly: boolean;
  readonly host: string | undefined;
}

/** Who other than this machine can reach the server. */
type Access = "off" | "tailnet" | "lan";

const accessOf = (setup: { readonly lan: boolean; readonly tailnetOnly: boolean }): Access =>
  setup.tailnetOnly ? "tailnet" : setup.lan ? "lan" : "off";

/** The service.env entries for `access`; tailnet-only is left out unless chosen. */
const accessEnv = (access: Access) => ({
  ONICODE_LAN: String(access === "lan"),
  ONICODE_TAILNET_ONLY: access === "tailnet" ? "true" : undefined,
});

const readSetup = Effect.fn("cli.up.read_setup")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* (yield* BootService.BootService).status;
  const { entries } = yield* CliService.readServiceEnv(baseDir);
  // Parsed as the server parses it.
  const lan = yield* Config.Boolean("ONICODE_LAN")
    .pipe(Config.option)
    .parse(ConfigProvider.fromEnv({ env: entries }));
  const tailnetOnly = yield* Config.Boolean("ONICODE_TAILNET_ONLY")
    .pipe(Config.withDefault(false))
    .parse(ConfigProvider.fromEnv({ env: entries }));
  // Another home's service doesn't read this home's service.env.
  const servesThisHome = service.installed && service.otherBaseDir === undefined;
  return {
    service,
    lan: Option.getOrElse(lan, () => servesThisHome),
    lanFromOldDefault:
      Option.isNone(lan) && servesThisHome && !tailnetOnly && entries.ONICODE_HOST === undefined,
    tailnetOnly,
    host: entries.ONICODE_HOST,
  } satisfies Setup;
});

/** The access `onicode up` applies: the flags, or what is set now. */
const planAccess = (
  setup: { readonly lan: boolean; readonly tailnetOnly: boolean },
  flags: { readonly lan: Option.Option<boolean>; readonly tailnetOnly: Option.Option<boolean> },
): { readonly access: Access; readonly ask: boolean } => {
  if (Option.getOrElse(flags.tailnetOnly, () => false)) return { access: "tailnet", ask: false };
  if (Option.isSome(flags.lan)) return { access: flags.lan.value ? "lan" : "off", ask: false };
  if (Option.isSome(flags.tailnetOnly)) return { access: "off", ask: false };
  return { access: accessOf(setup), ask: true };
};

/** The commands hints name, run with the caller's --base-dir and launcher. */
const resolveHints = Effect.fn("cli.up.resolve_hints")(function* (baseDir: Option.Option<string>) {
  return {
    run: yield* resolveHostCliHint("", baseDir),
    pair: yield* resolveHostCliHint("pair", baseDir),
    up: yield* resolveHostCliHint("up", baseDir),
    upNoLan: yield* resolveHostCliHint("up", baseDir, ["--no-lan"]),
  };
});
type Hints = Effect.Success<ReturnType<typeof resolveHints>>;

const formatSetup = (setup: Setup, hints: Hints) => {
  const { service } = setup;
  // This home's access settings reach no service, so only the service is shown.
  if (service.otherBaseDir !== undefined) {
    return [
      `  ${"Service".padEnd(15)}installed for another Onicode home · ${service.otherBaseDir}`,
      "",
      `Pass \`${BootService.formatBootServiceBaseDirOption(service.otherBaseDir)}\` to manage it.`,
    ].join("\n");
  }
  const rows: ReadonlyArray<readonly [string, string]> = [
    [
      "Service",
      !service.supported
        ? "unavailable"
        : service.installed
          ? `installed · onicode@${service.installedVersion ?? packageJson.version}`
          : "not installed",
    ],
    [
      "Local network",
      setup.host !== undefined
        ? `overridden · ONICODE_HOST=${setup.host}`
        : setup.lanFromOldDefault
          ? "on · kept from an older install"
          : setup.tailnetOnly
            ? "off · tailnet only"
            : setup.lan
              ? "on · pairing code only"
              : "off",
    ],
  ];
  const notes = [
    ...(setup.host === undefined && accessOf(setup) === "lan"
      ? ["Anyone on your LAN or tailnet can reach the port. A pairing code is the only lock."]
      : []),
    ...(setup.host === undefined && setup.tailnetOnly
      ? [
          "Devices on your tailnet can reach the port with a pairing code, or with Tailscale sign-in if it is on.",
        ]
      : []),
    ...(setup.lanFromOldDefault
      ? [`Older installs keep LAN access on. Turn it off: \`${hints.upNoLan}\`.`]
      : []),
  ];
  return [
    ...rows.map(([label, value]) => `  ${label.padEnd(15)}${value}`),
    ...(notes.length === 0 ? [] : ["", ...notes]),
  ].join("\n");
};

const formatNextSteps = (access: Access, serviceInstalled: boolean, hints: Hints) =>
  access !== "off"
    ? `Run \`${hints.pair}\`. Use the code on your other device.`
    : serviceInstalled
      ? "Remote access is off. Onicode still runs here in the background."
      : `Remote access is off. Run \`${hints.run}\` to use Onicode here.`;

const interactiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const setUp = Effect.fn("cli.up")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly lan: Option.Option<boolean>;
  readonly tailnetOnly: Option.Option<boolean>;
  readonly yes: boolean;
}) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* BootService.BootService;
  const baseDirArgs = Option.match(flags.baseDir, {
    onNone: () => [],
    onSome: (dir) => ["--base-dir", dir],
  });
  const hints = yield* resolveHints(flags.baseDir);
  const before = yield* readSetup();
  // Before any question or write: install would refuse only after both.
  if (before.service.otherBaseDir !== undefined) {
    return yield* new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: before.service.otherBaseDir,
      baseDir,
    });
  }
  const current = accessOf(before);
  const plan = planAccess(before, flags);
  const interactive = !flags.yes && interactiveTerminal();
  let access = plan.access;
  if (plan.ask && interactive) {
    if (before.service.installed)
      yield* Console.log(`Current setup\n${formatSetup(before, hints)}\n`);
    const choices: ReadonlyArray<{ value: Access; title: string; description: string }> = [
      { value: "off", title: "Off", description: "Only this machine" },
      {
        value: "tailnet",
        title: "Tailnet only",
        description: "Devices on your tailnet, with a pairing code or Tailscale sign-in",
      },
      {
        value: "lan",
        title: "LAN and tailnet",
        description: "Devices on your local network or tailnet, with a pairing code",
      },
    ];
    const picked = yield* Prompt.run(
      Prompt.Select({
        message: "Which devices may connect?",
        choices: choices.map((choice) => ({ ...choice, selected: choice.value === plan.access })),
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(null) }));
    if (picked === null) return yield* Console.log("Nothing changed.");
    access = picked;
  } else if (plan.ask && !flags.yes && !before.service.installed) {
    return yield* new CliError.UserError({
      cause: "routes",
      userMessage:
        "No terminal. Choose access with --lan, --tailnet-only or --no-lan, or use --yes for the default. See `onicode up --help`.",
    });
  }
  if (access !== "off" && current === "off") {
    const policy = yield* ManagedPolicy.ManagedPolicy;
    if (!ManagedLimits.allowsRemoteClients(policy)) {
      return yield* ManagedLimits.refuseRemoteClients(policy);
    }
  }
  // Nothing to run in the background, but a route left on still gets turned off.
  if (!before.service.installed && access === "off") {
    if (current !== "off") yield* CliService.writeServiceEnv(baseDir, accessEnv("off"));
    return yield* Console.log(formatNextSteps(access, false, hints));
  }
  const { installedVersion } = before.service;
  const newer =
    installedVersion !== undefined &&
    compareExactServiceVersions(installedVersion, packageJson.version) > 0;
  // Asked before anything changes, so a declined restart leaves service.env
  // matching what the running service read when it started.
  // A stopped service of this version is not current, so reconcile starts it;
  // a newer one is left alone and needs this restart to start.
  const stopped = before.service.problems?.includes("service-stopped") === true;
  const restart =
    before.service.installed &&
    (before.service.current || newer) &&
    (access !== current || stopped);
  // An older or broken service is reinstalled, which restarts it too.
  const update = before.service.installed && !before.service.current && !newer && !stopped;
  if ((restart || update) && interactive && !stopped) {
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: update
          ? "Update and restart Onicode? Running agent turns will stop."
          : "Apply changes and restart? Running agent turns will stop.",
        initial: true,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) return yield* Console.log("Nothing changed.");
  }

  const previous = (yield* CliService.readServiceEnv(baseDir)).entries;
  // Also with no service manager: the file records the choice that `onicode status` shows.
  yield* CliService.writeServiceEnv(baseDir, accessEnv(access));
  // When the service step fails, an installed service still runs with the old
  // value, so the file goes back to match it.
  const restoreServiceEnv = before.service.installed
    ? CliService.writeServiceEnv(baseDir, {
        ONICODE_LAN: previous.ONICODE_LAN,
        ONICODE_TAILNET_ONLY: previous.ONICODE_TAILNET_ONLY,
      })
    : Effect.void;
  // A failed update or restart may still have started the service with the new
  // settings, so restart it once more on the old ones.
  const rollBack = before.service.installed
    ? restoreServiceEnv.pipe(Effect.andThen(service.restart.pipe(Effect.ignore)))
    : Effect.void;
  if (before.host !== undefined) {
    yield* Console.warn(
      `ONICODE_HOST=${before.host} in service.env overrides the network choice. Remove it to apply it.`,
    );
  }

  const printServeCommand = Effect.fn(function* (reason: string) {
    const { command } = yield* resolveHostCliCommand("serve", [
      ...baseDirArgs,
      // Explicit either way, so ONICODE_LAN or ONICODE_TAILNET_ONLY in the shell cannot override it.
      access === "lan" ? "--lan" : "--no-lan",
      access === "tailnet" ? "--tailnet-only" : "--no-tailnet-only",
    ]);
    yield* Console.log(`${reason} Keep this command running:\n  ${command}`);
    // A host wins over --lan and --no-lan, as it does in service.env.
    const shellHost = (yield* HostProcess.Environment).ONICODE_HOST;
    if (shellHost !== undefined) {
      yield* Console.warn(
        `ONICODE_HOST=${shellHost} in this shell overrides that choice. Unset it before you run the command.`,
      );
    }
  });
  if (!before.service.supported) {
    yield* printServeCommand("Background service unavailable.");
  } else {
    if (newer) {
      yield* Console.log(`Keeping installed service version onicode@${installedVersion}.`);
    }
    if (update && !interactive) {
      yield* Console.log("Updating Onicode. Running agent turns will stop.");
    }
    const progress = createUpdateProgress();
    const result = newer
      ? ({ changed: false } as const)
      : yield* CliService.reconcileService({ onProgress: progress.report }).pipe(
          Effect.ensuring(Effect.sync(progress.finish)),
          Effect.catchTags({
            BootServicePrerequisiteError: (error) => Effect.succeed({ failed: error.message }),
            BootServiceUnsupportedError: (error) => Effect.succeed({ failed: error.message }),
          }),
          Effect.tapError(() => rollBack),
        );
    if ("failed" in result && before.service.installed) {
      // The old service still runs, so a foreground server would clash with it.
      yield* restoreServiceEnv;
      yield* Console.log(
        `Service setup failed: ${result.failed} Fix that, then run \`${hints.up}\` again.`,
      );
    } else if ("failed" in result) {
      yield* printServeCommand(`Service setup failed: ${result.failed}`);
    } else if (result.changed) {
      yield* Console.log(CliService.formatServiceChange(result));
    } else if (restart) {
      if (!interactive && !stopped) {
        yield* Console.log("Restarting Onicode. Running agent turns will stop.");
      }
      const outcome = yield* service.restart.pipe(Effect.tapError(() => rollBack));
      if (outcome === "queued") {
        yield* Console.log("Restart queued. This session will disconnect.");
      }
      if (outcome === "skipped") {
        yield* Console.log(
          "The installed service was not restarted. Run `onicode service status` to see why.",
        );
      }
    }
  }

  const after = yield* readSetup();
  yield* Console.log(
    // From what took effect: a failed service step can undo a choice.
    `\nThis machine\n${formatSetup(after, hints)}\n\n${formatNextSteps(
      accessOf(after),
      after.service.installed,
      hints,
    )}`,
  );
});

export const upCommand = Command.make("up", {
  ...projectLocationFlags,
  lan: Flag.Boolean("lan").pipe(
    Flag.withDescription(
      "Allow LAN and tailnet connections. Anyone there can reach the port; a pairing code is the only lock. Turn off with --no-lan.",
    ),
    Flag.optional,
  ),
  tailnetOnly: Flag.Boolean("tailnet-only").pipe(
    Flag.withDescription(
      "Allow tailnet connections only, not the local network. Devices connect with a pairing code, or with Tailscale sign-in when it is on.",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription(
      "Ask nothing. Keep the access settings. A restart stops running agent turns.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withShortDescription("Set up remote access and the Onicode background service."),
  Command.withDescription(
    "Set up remote access and the Onicode background service. An access flag skips the question. Without a terminal, a needed restart runs without asking and stops running agent turns.",
  ),
  Command.withExamples([
    { command: "onicode up", description: "Choose remote access." },
    { command: "onicode up --lan", description: "Allow LAN access with pairing codes." },
    { command: "onicode up --tailnet-only", description: "Allow only devices on your tailnet." },
    { command: "onicode up --no-lan", description: "Stop LAN access." },
    { command: "onicode up --yes", description: "Take the defaults with no questions." },
    { command: "onicode status --json", description: "Read the settings from a script." },
  ]),
  Command.withHandler(
    Effect.fn("cli.up.run")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      return yield* setUp(flags).pipe(
        Effect.provide(
          Layer.mergeAll(CliService.layer(config), ManagedPolicy.layer).pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
          ),
        ),
      );
    }),
  ),
);

/** `onicode status --json`, for scripts and agents. */
const setupJson = (setup: Setup) =>
  JSON.stringify(
    {
      service: {
        supported: setup.service.supported,
        installed: setup.service.installed,
        installedVersion: setup.service.installedVersion ?? null,
        otherBaseDir: setup.service.otherBaseDir ?? null,
      },
      lan: {
        enabled: setup.lan,
        inheritedDefault: setup.lanFromOldDefault,
        hostOverride: setup.host ?? null,
      },
      tailnetOnly: setup.tailnetOnly,
    },
    null,
    2,
  );

export const statusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the settings as JSON. Does not test connections."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Show service setup and remote access settings."),
  Command.withExamples([
    { command: "onicode status", description: "Show the settings." },
    { command: "onicode status --json", description: "Print them for scripts and agents." },
  ]),
  Command.withHandler(
    Effect.fn("cli.status")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: flags.json,
      });
      const setup = yield* readSetup().pipe(
        Effect.provide(
          CliService.layer(config).pipe(Layer.provideMerge(ServerConfig.layer(config))),
        ),
      );
      if (flags.json) return yield* Console.log(setupJson(setup));
      const hints = yield* resolveHints(flags.baseDir);
      yield* Console.log(
        setup.service.otherBaseDir !== undefined
          ? `This machine\n${formatSetup(setup, hints)}`
          : `This machine\n${formatSetup(setup, hints)}\n\nChange access: \`${hints.up}\`.`,
      );
    }),
  ),
);
