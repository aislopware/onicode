import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stdio from "effect/Stdio";
import * as CliError from "effect/cli/CliError";
import * as CliOutput from "effect/cli/CliOutput";
import * as Command from "effect/cli/Command";

import { preSplitArgv } from "./argv.ts";
import {
  auditCommand,
  disableCommand,
  drainCommand,
  enableCommand,
  undrainCommand,
  usageCommand,
} from "./commands/admin.ts";
import {
  configCommand,
  hashTokenCommand,
  hubsCommand,
  joinCommand,
  leaveCommand,
  useCommand,
} from "./commands/config.ts";
import {
  catalogCommand,
  inspectCommand,
  lsCommand,
  queueCommand,
  statusCommand,
  watchCommand,
  whoamiCommand,
} from "./commands/fleet.ts";
import { iosCommand } from "./commands/ios.ts";
import {
  envCommand,
  getCommand,
  handoverCommand,
  installCommand,
  leaseCommand,
  leasesCommand,
  logsCommand,
  openCommand,
  releaseCommand,
  renewCommand,
  screenshotCommand,
} from "./commands/leases.ts";
import { baselineCommand, doctorCommand, nukeCommand } from "./commands/local.ts";
import {
  adbHelpCommand,
  adHelpCommand,
  runHelpCommand,
  runPassthrough,
  simctlHelpCommand,
} from "./commands/passthrough.ts";
import { GlobalFlags, sharedGlobalFlags, toGlobalCliFlags } from "./commands/rootFlags.ts";
import { agentCommand, daemonCommand, hubCommand } from "./commands/serve.ts";
import { formatErrorJson, formatErrorText, normalizeCliError, printStderr } from "./format.ts";
import { FarmProcessInfo } from "./runtime.ts";
import { formatFarmVersion } from "./version.ts";

const farmCommand = Command.make("farm").pipe(
  Command.withDescription("Device farm CLI, host agent, and embedded local daemon"),
  Command.withSharedFlags(sharedGlobalFlags),
  Command.withSubcommands([
    lsCommand,
    inspectCommand,
    statusCommand,
    whoamiCommand,
    catalogCommand,
    queueCommand,
    watchCommand,
    leaseCommand,
    leasesCommand,
    getCommand,
    renewCommand,
    releaseCommand,
    handoverCommand,
    screenshotCommand,
    logsCommand,
    iosCommand,
    envCommand,
    installCommand,
    openCommand,
    adbHelpCommand,
    simctlHelpCommand,
    adHelpCommand,
    runHelpCommand,
    disableCommand,
    enableCommand,
    drainCommand,
    undrainCommand,
    auditCommand,
    usageCommand,
    hubsCommand,
    joinCommand,
    useCommand,
    leaveCommand,
    configCommand,
    hashTokenCommand,
    baselineCommand,
    doctorCommand,
    nukeCommand,
    hubCommand,
    agentCommand,
    daemonCommand,
  ]),
  Command.provideSync(GlobalFlags, (parsed) => toGlobalCliFlags(parsed)),
);

const makeCliOutputLayers = (opts: {
  readonly colors: boolean;
  readonly jsonHint: boolean;
  readonly bareRootTty: boolean;
}) => {
  const base = CliOutput.defaultFormatter({
    colors: opts.colors,
    inheritedFlags: "summary",
    globalFlags: "summary",
  });
  const formatter: CliOutput.Formatter = {
    ...base,
    formatVersion: (name, version) => `${name} ${version}`,
  };
  const presenter: CliOutput.Presenter = {
    present: (event) => {
      switch (event._tag) {
        case "Version":
          return Console.log(formatter.formatVersion(event.name, event.version));
        case "Help":
          if (event.reason === "Requested") {
            return Console.log(formatter.formatHelpDoc(event.helpDoc));
          }
          if (opts.jsonHint) {
            return Effect.void;
          }
          if (opts.bareRootTty && event.commandPath.length === 1) {
            return Console.log(formatter.formatHelpDoc(event.helpDoc));
          }
          return Console.error(formatter.formatHelpDoc(event.helpDoc));
        case "InvalidInvocation":
          if (opts.jsonHint) {
            return Effect.void;
          }
          return Console.error(formatter.formatErrors(event.errors));
      }
    },
  };
  return Layer.mergeAll(CliOutput.layer(formatter), CliOutput.layerPresenter(presenter));
};

const emitError = Effect.fnUntraced(function* (error: unknown, json: boolean) {
  const normalized = normalizeCliError(error);
  if (normalized.silent !== true) {
    yield* printStderr(json ? formatErrorJson(normalized) : formatErrorText(normalized));
  }
  return normalized.exitCode;
});

export const runCli = Effect.fn("Cli.run")(function* (argv: ReadonlyArray<string>) {
  const split = preSplitArgv(argv);

  if (split.kind === "error") {
    const normalized = {
      error: split.message,
      code: "INVALID_ARGUMENTS",
      exitCode: 2,
      ...(split.hint !== undefined ? { hint: split.hint } : {}),
    };
    yield* printStderr(split.json ? formatErrorJson(normalized) : formatErrorText(normalized));
    return 2;
  }

  if (split.kind === "passthrough") {
    return yield* runPassthrough(split.target).pipe(
      Effect.catch((err) => emitError(err, split.target.globalFlags.json)),
    );
  }

  const stdio = yield* Stdio.Stdio;
  const info = yield* FarmProcessInfo;
  const stdoutIsTty = yield* stdio.stdoutIsTerminal;
  const noColor = info.env.NO_COLOR !== undefined && info.env.NO_COLOR.length > 0;
  const isBareRoot = split.argv.length === 0;
  const outputLayer = makeCliOutputLayers({
    colors: stdoutIsTty && !noColor && !split.jsonHint,
    jsonHint: split.jsonHint,
    bareRootTty: isBareRoot && stdoutIsTty,
  });

  const run = Command.runWith(farmCommand, {
    version: formatFarmVersion(),
    renderErrors: false,
  })(split.argv).pipe(Effect.provide(outputLayer));

  return yield* run.pipe(
    Effect.as(0),
    Effect.catch((err) =>
      Effect.gen(function* () {
        if (CliError.isCliError(err) && err._tag === "ShowHelp" && err.errors.length === 0) {
          if (isBareRoot && stdoutIsTty && !split.jsonHint) {
            return 0;
          }
          if (!split.jsonHint) {
            return 2;
          }
        }
        return yield* emitError(err, split.jsonHint);
      }),
    ),
  );
});
