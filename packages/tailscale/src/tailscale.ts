import { ExecutionEnvironmentDescriptor } from "@onicode/contracts/environment";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NetService from "@onicode/shared/Net";
import { isLocalLoopbackHost, normalizeHostname } from "@onicode/shared/hostClassification";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const DEFAULT_TAILSCALE_SERVE_PORT = 443;
/**
 * Bounds `tailscale status` and `tailscale debug prefs`. Allows the 1.8-2.6 s
 * `tailscale status` has been measured at when Onicode spawns it on Windows.
 * A CLI that never answers takes longer than this to fail, because the kill
 * that follows the timeout also takes time (`taskkill` on Windows).
 */
const TAILSCALE_STATUS_TIMEOUT = Duration.millis(3_500);
/**
 * How long a probe killed on timeout gets to exit after SIGTERM before its
 * process group is SIGKILLed. Without it the spawner never escalates, so a group
 * member that ignores SIGTERM outlives the call. Short because the timeout error
 * only surfaces once cleanup finishes, and a healthy `tailscale` exits at once.
 */
const TAILSCALE_KILL_GRACE = Duration.millis(500);
const TAILSCALE_SERVE_TIMEOUT = Duration.seconds(10);
const TAILSCALE_PROBE_TIMEOUT = Duration.millis(2_500);

const TailscaleExecutable = Schema.Literals(["tailscale", "tailscale.exe", "Tailscale.app"]);
type TailscaleExecutable = typeof TailscaleExecutable.Type;
const TailscaleSubcommand = Schema.Literals(["status", "serve", "funnel", "debug", "whois"]);
type TailscaleSubcommand = typeof TailscaleSubcommand.Type;

interface TailscaleInvocation {
  readonly executable: TailscaleExecutable;
  readonly command: string;
  readonly env?: Record<string, string>;
}

/**
 * The CLI on PATH, then on macOS the one inside the GUI app, which neither the App Store nor the
 * standalone app puts on PATH by default. TAILSCALE_BE_CLI keeps that binary from opening the GUI.
 */
const tailscaleInvocations = (platform: NodeJS.Platform): ReadonlyArray<TailscaleInvocation> =>
  platform === "win32"
    ? [{ executable: "tailscale.exe", command: "tailscale.exe" }]
    : platform === "darwin"
      ? [
          { executable: "tailscale", command: "tailscale" },
          {
            executable: "Tailscale.app",
            command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            env: { TAILSCALE_BE_CLI: "1" },
          },
        ]
      : [{ executable: "tailscale", command: "tailscale" }];

const TailscaleCommandContext = {
  executable: TailscaleExecutable,
  subcommand: TailscaleSubcommand,
  argumentCount: Schema.Number,
};

/**
 * Failure kinds we can name without quoting the CLI. Anything unrecognized
 * becomes "unknown" rather than falling back to raw text — stderr can contain
 * auth keys (`tskey-…`) and node names, and these labels are logged.
 */
export const TailscaleStderrDiagnostic = Schema.Literals([
  "no-existing-handler",
  "funnel-not-allowed",
  "https-disabled",
  "not-logged-in",
  "not-running",
  "permission-denied",
  "unsupported-target",
  "unknown",
]);
export type TailscaleStderrDiagnostic = typeof TailscaleStderrDiagnostic.Type;

const STDERR_DIAGNOSTIC_PATTERNS: ReadonlyArray<
  readonly [RegExp, Exclude<TailscaleStderrDiagnostic, "unknown">]
> = [
  [/handler does not exist/i, "no-existing-handler"],
  // `Funnel not available; "funnel" node attribute not set`, and the CLI's prompt to turn it on.
  [
    /"funnel" node attribute|funnel is not enabled|not allowed to use funnel/i,
    "funnel-not-allowed",
  ],
  [/https (must be|is not) enabled|enable https/i, "https-disabled"],
  [/not logged in|logged out|needs? login/i, "not-logged-in"],
  // Only answers that confirm no daemon; a dial can also fail for want of permission. Windows
  // reports a missing service as its pipe not being found, without the usual prefix.
  [
    /doesn't appear to be running|tailscaled\.service not running|tailscale is stopped|tailscaled: the system cannot find the file specified|failed to connect to local tailscale[\s\S]*(connection refused|no such file or directory|cannot find the file)/i,
    "not-running",
  ],
  [/permission denied|access denied|must be root|operation not permitted/i, "permission-denied"],
  // The macOS apps, and tailscaled without SO_MARK, proxy only to localhost, 127.0.0.1 and ::1.
  [/doesn't support connecting to remote destinations/i, "unsupported-target"],
];

const stderrDiagnosticOf = (stderr: string): TailscaleStderrDiagnostic | undefined => {
  if (stderr.trim().length === 0) {
    return undefined;
  }
  return STDERR_DIAGNOSTIC_PATTERNS.find(([pattern]) => pattern.test(stderr))?.[1] ?? "unknown";
};

export class TailscaleCommandSpawnError extends Schema.TaggedError<TailscaleCommandSpawnError>()(
  "TailscaleCommandSpawnError",
  {
    ...TailscaleCommandContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to spawn tailscale ${this.subcommand}.`;
  }
}

class TailscaleCommandOutputError extends Schema.TaggedError<TailscaleCommandOutputError>()(
  "TailscaleCommandOutputError",
  {
    ...TailscaleCommandContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read output from tailscale ${this.subcommand}.`;
  }
}

export class TailscaleCommandExitError extends Schema.TaggedError<TailscaleCommandExitError>()(
  "TailscaleCommandExitError",
  {
    ...TailscaleCommandContext,
    exitCode: Schema.Number,
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.Number,
    stderrDiagnostic: Schema.optional(TailscaleStderrDiagnostic),
  },
) {
  override get message(): string {
    return `tailscale ${this.subcommand} exited with code ${this.exitCode}.`;
  }
}

export class TailscaleCommandTimeoutError extends Schema.TaggedError<TailscaleCommandTimeoutError>()(
  "TailscaleCommandTimeoutError",
  {
    ...TailscaleCommandContext,
    timeoutMs: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `tailscale ${this.subcommand} timed out after ${this.timeoutMs}ms.`;
  }
}

export type TailscaleCommandError =
  | TailscaleCommandSpawnError
  | TailscaleCommandOutputError
  | TailscaleCommandExitError
  | TailscaleCommandTimeoutError;

export class TailscaleStatusParseError extends Schema.TaggedError<TailscaleStatusParseError>()(
  "TailscaleStatusParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to decode tailscale status JSON.";
  }
}

const TailscaleStatusSelf = Schema.Struct({
  DNSName: Schema.optional(Schema.Unknown),
  TailscaleIPs: Schema.optional(Schema.Unknown),
  CapMap: Schema.optional(Schema.Unknown),
});

const TailscaleStatusJson = Schema.Struct({
  BackendState: Schema.optional(Schema.Unknown),
  Self: Schema.optional(TailscaleStatusSelf),
});

export type TailscaleStatusJson = typeof TailscaleStatusJson.Type;

export interface TailscaleStatus {
  /**
   * `tailscale down` keeps `Self` from the last netmap, so the DNS name alone
   * does not mean the tailnet is reachable. `null` when the CLI omits BackendState.
   */
  readonly running: boolean | null;
  /** Narrower than `running === false`: `tailscale serve` still works while Tailscale is starting. */
  readonly stopped: boolean;
  readonly magicDnsName: string | null;
  readonly tailnetIpv4Addresses: readonly string[];
  /**
   * `tailscale serve --https` needs the `https` capability, which the control
   * plane grants once the tailnet enables HTTPS certificates. `null` when the
   * CLI reports no capability map (older CLI), so callers still attempt serve.
   */
  readonly httpsServeEnabled: boolean | null;
  /** Whether the tailnet policy grants this node the `funnel` attribute; `null` as above. */
  readonly funnelAllowed: boolean | null;
}

const collectStdout = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const collectStderr = collectStdout;

const decodeTailscaleStatusJson = Schema.decodeEffect(Schema.fromJsonString(TailscaleStatusJson));

function normalizeMagicDnsName(status: TailscaleStatusJson): string | null {
  const dnsName = status.Self?.DNSName;
  if (typeof dnsName !== "string") {
    return null;
  }

  const normalized = dnsName.trim().replace(/\.$/u, "");
  return normalized.length > 0 ? normalized : null;
}

export function isTailscaleIpv4Address(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const [first, second, third, fourth] = parts.map((part) => Number.parseInt(part, 10));
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined ||
    [first, second, third, fourth].some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  return first === 100 && second >= 64 && second <= 127;
}

// CGNAT is shared with other VPNs; adapter identity works without current CLI status. A stopped
// Tailscale on Linux keeps tailscale0 with only a link-local address, so the name alone is not enough.
export const isTailscaleInterface = (
  interfaceName: string,
  addresses:
    | ReadonlyArray<{
        readonly address: string;
        readonly family: string | number;
        readonly internal: boolean;
      }>
    | undefined,
): boolean =>
  (addresses ?? []).some(
    (address) =>
      !address.internal &&
      (address.family === "IPv6"
        ? /^fd7a:115c:a1e0:/iu.test(address.address)
        : /^tailscale(?:\d+|ipv[46])?$/iu.test(interfaceName) &&
          isTailscaleIpv4Address(address.address)),
  );

export const parseTailscaleStatus = (
  rawStatusJson: string,
): Effect.Effect<TailscaleStatus, TailscaleStatusParseError> =>
  decodeTailscaleStatusJson(rawStatusJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((parsed) => {
      const rawIps = parsed.Self?.TailscaleIPs;
      const tailnetIpv4Addresses: Array<string> = [];
      if (Array.isArray(rawIps)) {
        for (const address of rawIps) {
          if (typeof address === "string" && isTailscaleIpv4Address(address)) {
            tailnetIpv4Addresses.push(address);
          }
        }
      }

      const capMap = parsed.Self?.CapMap;
      const hasCapability = (name: string) =>
        typeof capMap === "object" && capMap !== null && !Array.isArray(capMap)
          ? Object.hasOwn(capMap, name)
          : null;
      return {
        running: parsed.BackendState === undefined ? null : parsed.BackendState === "Running",
        stopped: parsed.BackendState === "Stopped",
        magicDnsName: normalizeMagicDnsName(parsed),
        tailnetIpv4Addresses,
        httpsServeEnabled: hasCapability("https"),
        funnelAllowed: hasCapability("funnel"),
      };
    }),
  );

/** Spawns the first invocation that starts; the context names the one that did. */
const spawnTailscale = Effect.fnUntraced(function* (
  subcommand: TailscaleSubcommand,
  args: readonly string[],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const invocations = tailscaleInvocations(yield* HostProcess.Platform);
  let spawnError: TailscaleCommandSpawnError | undefined;
  for (const invocation of invocations) {
    const commandContext = {
      executable: invocation.executable,
      subcommand,
      argumentCount: args.length,
    };
    const command = ChildProcess.make(invocation.command, [...args], {
      forceKillAfter: TAILSCALE_KILL_GRACE,
      ...(invocation.env === undefined ? {} : { env: invocation.env, extendEnv: true }),
    });
    const spawned = yield* spawner.spawn(command).pipe(
      Effect.mapError((cause) => new TailscaleCommandSpawnError({ ...commandContext, cause })),
      // Spawning can also fail as a defect rather than a typed error - a
      // non-directory entry on PATH makes node throw ENOTDIR synchronously.
      // `mapError` never sees that, so it would escape as an uncaught error.
      Effect.catchDefect((cause) =>
        Effect.fail(new TailscaleCommandSpawnError({ ...commandContext, cause })),
      ),
      Effect.result,
    );
    if (spawned._tag === "Success") {
      return { child: spawned.success, commandContext };
    }
    spawnError = spawned.failure;
  }
  return yield* spawnError!;
});

const readTailscaleOutput = Effect.fn("tailscale.readTailscaleOutput")(function* (
  subcommand: TailscaleSubcommand,
  args: readonly string[],
  timeout: Duration.Duration = TAILSCALE_STATUS_TIMEOUT,
) {
  const timeoutContext = {
    executable: tailscaleInvocations(yield* HostProcess.Platform)[0]!.executable,
    subcommand,
    argumentCount: args.length,
  };
  return yield* Effect.gen(function* () {
    const { child, commandContext } = yield* spawnTailscale(subcommand, args);
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectStdout(child.stdout),
        collectStderr(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.mapError((cause) => new TailscaleCommandOutputError({ ...commandContext, cause })),
    );
    if (exitCode !== 0) {
      return yield* new TailscaleCommandExitError({
        ...commandContext,
        exitCode,
        stdoutLength: stdout.length,
        stderrLength: stderr.length,
        ...(stderrDiagnosticOf(stderr) !== undefined
          ? { stderrDiagnostic: stderrDiagnosticOf(stderr) }
          : {}),
      });
    }
    return stdout;
  }).pipe(
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.catchTags({
      TimeoutError: (cause) =>
        Effect.fail(
          new TailscaleCommandTimeoutError({
            ...timeoutContext,
            timeoutMs: Duration.toMillis(timeout),
            cause,
          }),
        ),
    }),
  );
});

export const readTailscaleStatus = readTailscaleOutput("status", ["status", "--json"]).pipe(
  Effect.flatMap(parseTailscaleStatus),
);

const TailscaleExitNodeJson = Schema.Struct({
  ExitNodeStatus: Schema.optional(Schema.Struct({ Online: Schema.optional(Schema.Unknown) })),
  Peer: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        ExitNode: Schema.optional(Schema.Unknown),
        HostName: Schema.optional(Schema.Unknown),
        DNSName: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
});

const decodeTailscaleExitNodeJson = Schema.decodeEffect(
  Schema.fromJsonString(TailscaleExitNodeJson),
);

export interface TailscaleExitNode {
  readonly name: string | null;
  readonly online: boolean;
}

/**
 * `ExitNodeStatus` is present only while an exit node is in use, but it has no
 * name. The name comes from the peer marked `ExitNode: true`.
 */
const parseTailscaleExitNode = (
  rawStatusJson: string,
): Effect.Effect<TailscaleExitNode | null, TailscaleStatusParseError> =>
  decodeTailscaleExitNodeJson(rawStatusJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((parsed) => {
      if (parsed.ExitNodeStatus === undefined) return null;
      const peer = Object.values(parsed.Peer ?? {}).find(
        (candidate) => candidate.ExitNode === true,
      );
      // The DNS label is the tailnet machine name; HostName is the OS name and ignores renames.
      const dnsLabel = typeof peer?.DNSName === "string" ? (peer.DNSName.split(".")[0] ?? "") : "";
      const hostName = typeof peer?.HostName === "string" ? peer.HostName.trim() : "";
      return {
        name: dnsLabel || hostName || null,
        online: parsed.ExitNodeStatus.Online === true,
      };
    }),
  );

export const readTailscaleExitNode = readTailscaleOutput("status", ["status", "--json"]).pipe(
  Effect.flatMap(parseTailscaleExitNode),
);

const TailscalePrefsJson = Schema.Struct({
  RunSSH: Schema.optional(Schema.Unknown),
  WantRunning: Schema.optional(Schema.Unknown),
});

const decodeTailscalePrefsJson = Schema.decodeEffect(Schema.fromJsonString(TailscalePrefsJson));

/**
 * `tailscale status --json` does not report this for the local node. `tailscale
 * down` clears WantRunning but keeps RunSSH, so check both.
 */
const parseTailscaleSshEnabled = (
  rawPrefsJson: string,
): Effect.Effect<boolean, TailscaleStatusParseError> =>
  decodeTailscalePrefsJson(rawPrefsJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((prefs) => prefs.RunSSH === true && prefs.WantRunning !== false),
  );

export const readTailscaleSshEnabled = readTailscaleOutput("debug", ["debug", "prefs"]).pipe(
  Effect.flatMap(parseTailscaleSshEnabled),
);

export function buildTailscaleHttpsBaseUrl(input: {
  readonly magicDnsName: string;
  readonly servePort?: number;
}): string {
  const url = new URL(`https://${input.magicDnsName}`);
  const servePort = input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  if (servePort !== DEFAULT_TAILSCALE_SERVE_PORT) {
    url.port = String(servePort);
  }
  url.pathname = "/";
  return url.toString();
}

const runTailscaleCommand = Effect.fn("tailscale.runTailscaleCommand")(function* (
  args: readonly string[],
  timeoutInput: Duration.Input,
): Effect.fn.Return<void, TailscaleCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const subcommand = args[0] === "funnel" ? ("funnel" as const) : ("serve" as const);
  const timeoutContext = {
    executable: tailscaleInvocations(yield* HostProcess.Platform)[0]!.executable,
    subcommand,
    argumentCount: args.length,
  };
  const timeout = Duration.fromInputUnsafe(timeoutInput);
  return yield* Effect.gen(function* () {
    const { child, commandContext } = yield* spawnTailscale(subcommand, args);
    // An unread stdout pipe fills on a long success summary and blocks the child before it exits.
    const [, stderr, exitCode] = yield* Effect.all(
      [
        Stream.runDrain(child.stdout),
        collectStderr(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.mapError((cause) => new TailscaleCommandOutputError({ ...commandContext, cause })),
    );
    if (exitCode !== 0) {
      return yield* new TailscaleCommandExitError({
        ...commandContext,
        exitCode,
        stderrLength: stderr.length,
        ...(stderrDiagnosticOf(stderr) !== undefined
          ? { stderrDiagnostic: stderrDiagnosticOf(stderr) }
          : {}),
      });
    }
  }).pipe(
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.catchTags({
      TimeoutError: (cause) =>
        Effect.fail(
          new TailscaleCommandTimeoutError({
            ...timeoutContext,
            timeoutMs: Duration.toMillis(timeout),
            cause,
          }),
        ),
    }),
  );
});

export class TailscaleServeHttpsDisabledError extends Schema.TaggedError<TailscaleServeHttpsDisabledError>()(
  "TailscaleServeHttpsDisabledError",
  {},
) {
  override get message(): string {
    return "Tailscale Serve needs HTTPS enabled on the tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns.";
  }
}

/** Only Linux tailscaled has an operator; elsewhere a denied Serve config needs another fix. */
export const isTailscaleOperatorDenial = (
  cause: {
    readonly _tag: string;
    readonly stderrDiagnostic?: TailscaleStderrDiagnostic | undefined;
  },
  platform: NodeJS.Platform,
): boolean =>
  platform === "linux" &&
  cause._tag === "TailscaleCommandExitError" &&
  cause.stderrDiagnostic === "permission-denied";

export const tailscaleOperatorHint = (nextStep: string): string =>
  `Tailscale refused the Serve config because this user is not its operator. Run \`sudo tailscale set --operator=$USER\` once, then ${nextStep}.`;

export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort?: number;
  readonly localHost?: string;
}): Effect.fn.Return<
  void,
  TailscaleCommandError | TailscaleServeHttpsDisabledError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  // Without the capability `tailscale serve` prints an enablement notice and exits 0, or blocks on
  // it, having configured nothing either way.
  const status = yield* Effect.option(readTailscaleStatus);
  if (Option.isSome(status) && status.value.httpsServeEnabled === false) {
    return yield* new TailscaleServeHttpsDisabledError();
  }
  const servePort = input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  const localHost = input.localHost ?? "127.0.0.1";
  const args = ["serve", "--bg", `--https=${servePort}`, `http://${localHost}:${input.localPort}`];
  return yield* runTailscaleCommand(args, TAILSCALE_SERVE_TIMEOUT);
});

/** A Serve route: a web handler at `mount` on `servePort`, or a TCP forward without one. */
export interface TailscaleServeRoute {
  readonly servePort: number;
  readonly mount?: string;
  /** The machine name a web route serves under. */
  readonly host?: string;
  /** A target, such as a name, that may dial this server or another service on the same port. */
  readonly ambiguous?: string;
  /** The Tailscale Service it belongs to, or `foreground` for a `tailscale serve` still running. */
  readonly owner?: string;
}

/**
 * The `tailscale` arguments that turn `route` off; a foreground route has none, since it ends with
 * its command. A web route names its path: without one the CLI removes every handler on the port,
 * and answers its own confirmation prompt with yes when nobody is there to answer.
 */
export const tailscaleServeOffArgs = (
  route: TailscaleServeRoute,
): ReadonlyArray<string> | undefined =>
  route.owner === "foreground"
    ? undefined
    : [
        "serve",
        ...(route.owner === undefined ? [] : [`--service=${route.owner}`]),
        ...(route.mount === undefined
          ? [`--tcp=${route.servePort}`]
          : [`--https=${route.servePort}`, `--set-path=${route.mount}`]),
        "off",
      ];

/** Removes the web handler at `mount` on `servePort`, the root one `ensureTailscaleServe` adds by default. */
export const disableTailscaleServe = Effect.fn("tailscale.disableTailscaleServe")(function* (
  input: {
    readonly servePort?: number;
    readonly mount?: string;
  } = {},
): Effect.fn.Return<void, TailscaleCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  return yield* runTailscaleCommand(
    tailscaleServeOffArgs({
      servePort: input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT,
      mount: input.mount ?? "/",
    })!,
    TAILSCALE_SERVE_TIMEOUT,
  );
});

/** Removes a TCP forward on `servePort`; one port holds one forward, so nothing else goes. */
export const disableTailscaleServeTcp = (servePort: number) =>
  runTailscaleCommand(tailscaleServeOffArgs({ servePort })!, TAILSCALE_SERVE_TIMEOUT);

const TailscaleServeConfigJson = Schema.Struct({
  TCP: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ TCPForward: Schema.optional(Schema.String) })),
  ),
  Web: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        Handlers: Schema.optional(
          Schema.Record(Schema.String, Schema.Struct({ Proxy: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  ),
  AllowFunnel: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const TailscaleServeStatusJson = Schema.Struct({
  ...TailscaleServeConfigJson.fields,
  // `host:port` web sites open to the public internet through Funnel.
  AllowFunnel: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  // A Tailscale Service's routes, and those of each `tailscale serve` still running in the foreground.
  Services: Schema.optional(Schema.Record(Schema.String, TailscaleServeConfigJson)),
  Foreground: Schema.optional(Schema.Record(Schema.String, TailscaleServeConfigJson)),
});
// A node without any Serve configuration prints `null`.
const decodeTailscaleServeStatusJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(TailscaleServeStatusJson)),
);

/**
 * Whether a proxy to `hostname` dials `bindHost`. `0.0.0.0` reaches 127.0.0.1. `[::]` may reach
 * either loopback, since Go dials `::` and then 0.0.0.0 (golang/go#18806), and a name such as
 * `localhost` may resolve to whatever the server binds.
 */
const reaches = (hostname: string, bindHost: string): "exact" | "either" | undefined => {
  let address = normalizeHostname(hostname);
  // Compare IPv6 by value: 0:0:0:0:0:ffff:7f00:1 is ::ffff:7f00:1.
  if (address.includes(":") && URL.canParse(`http://[${address}]`)) {
    address = normalizeHostname(new URL(`http://[${address}]`).hostname);
  }
  // An IPv4-mapped address can be written as hex, such as ::ffff:7f00:1 for 127.0.0.1.
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u.exec(address);
  if (mapped !== null) {
    const high = Number.parseInt(mapped[1]!, 16);
    const low = Number.parseInt(mapped[2]!, 16);
    address = [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join(".");
  } else if (address.startsWith("::ffff:")) {
    address = address.slice("::ffff:".length);
  }
  // Strict, as Go's ParseIP is; anything else, such as `127.1` or `box.1`, goes to the resolver.
  const literal =
    address.includes(":") ||
    /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/u.test(address);
  if (!literal) return "either";
  if (address === "::")
    return bindHost === "127.0.0.1" || bindHost === "::1" ? "either" : undefined;
  return (address === "0.0.0.0" ? "127.0.0.1" : address) === bindHost ? "exact" : undefined;
};

/** The URL Tailscale's proxy dials for a handler's `Proxy`, expanded as its `expandProxyArg` does. */
const expandProxy = (proxy: string) =>
  /^\d+$/u.test(proxy)
    ? `http://127.0.0.1:${proxy}`
    : proxy.startsWith("https+insecure://")
      ? `https://${proxy.slice("https+insecure://".length)}`
      : /^(?:https?:\/\/|unix:)/u.test(proxy)
        ? proxy
        : `http://${proxy}`;

/**
 * The host and port a proxy target dials, read as Go's url.Parse reads it rather than as a WHATWG
 * URL, which rejects `box.1` and rewrites `127.1`; none for a Unix socket.
 */
const dialedHostPort = (url: string) => {
  const match = /^(https?|tcp):\/\/(?:[^/?#]*@)?(\[[^\]]*\]|[^/?#:@]*)(?::(\d*))?/iu.exec(url);
  if (match === null) return undefined;
  const [, scheme = "", host = "", port] = match;
  return { host, port: port || (scheme.toLowerCase() === "https" ? "443" : "80") };
};

const reachesTarget = (url: string, target: { readonly host: string; readonly port: number }) => {
  const dialed = dialedHostPort(url);
  // Go reads the port as a decimal number, so 03773 is 3773.
  if (dialed === undefined || Number(dialed.port) !== target.port) return undefined;
  const reach = reaches(dialed.host, target.host);
  return reach === undefined ? undefined : { reach, hostname: dialed.host };
};

/**
 * The Serve routes that forward to the server bound at `target`, or undefined when the status
 * cannot be read.
 */
export const parseTailscaleServeRoutesTo = (
  rawServeStatusJson: string,
  target: { readonly host: string; readonly port: number },
): ReadonlyArray<TailscaleServeRoute> | undefined => {
  const status = decodeTailscaleServeStatusJson(rawServeStatusJson);
  if (Option.isNone(status)) return undefined;
  const routesIn = (
    config: typeof TailscaleServeConfigJson.Type | undefined,
    owner?: string,
  ): ReadonlyArray<TailscaleServeRoute> => {
    const scope = owner === undefined ? {} : { owner };
    const reached = (url: string) => {
      const found = reachesTarget(url, target);
      if (found === undefined) return undefined;
      return found.reach === "either" ? { ambiguous: found.hostname } : {};
    };
    const tcp = Object.entries(config?.TCP ?? {}).flatMap(([port, handler]) => {
      const reach =
        handler.TCPForward === undefined || handler.TCPForward.startsWith("unix:")
          ? undefined
          : reached(`tcp://${handler.TCPForward}`);
      return reach !== undefined && Number.isInteger(Number(port))
        ? [{ servePort: Number(port), ...reach, ...scope }]
        : [];
    });
    const web = Object.entries(config?.Web ?? {}).flatMap(([hostPort, site]) => {
      const separator = hostPort.lastIndexOf(":");
      const servePort = Number(hostPort.slice(separator + 1));
      if (!Number.isInteger(servePort)) return [];
      const host = hostPort.slice(0, separator);
      return Object.entries(site.Handlers ?? {}).flatMap(([mount, handler]) => {
        const reach = handler.Proxy === undefined ? undefined : reached(expandProxy(handler.Proxy));
        return reach === undefined ? [] : [{ servePort, mount, host, ...reach, ...scope }];
      });
    });
    return [...tcp, ...web];
  };
  return [
    ...routesIn(status.value ?? undefined),
    ...Object.entries(status.value?.Services ?? {}).flatMap(([name, service]) =>
      routesIn(service, name),
    ),
    ...Object.values(status.value?.Foreground ?? {}).flatMap((session) =>
      routesIn(session, "foreground"),
    ),
  ];
};

/** The Serve routes that forward to the server bound at `target` on this machine. */
export const readTailscaleServeRoutesTo = (target: {
  readonly host: string;
  readonly port: number;
}) =>
  readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT).pipe(
    Effect.flatMap((status) => {
      const routes = parseTailscaleServeRoutesTo(status, target);
      return routes === undefined
        ? Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }))
        : Effect.succeed(routes);
    }),
  );

/** A handler at the root of a Serve port: this server's, or another with the loopback port it dials. */
export type TailscaleServeRootHolder =
  | { readonly ours: true; readonly host: string }
  | { readonly ours: false; readonly loopback?: { readonly host: string; readonly port: number } };

/**
 * What answers at the root of `servePort` outside any Tailscale Service, where
 * `ensureTailscaleServe` publishes, or undefined when the status cannot be read.
 */
export const parseTailscaleServeRootHolders = (
  rawServeStatusJson: string,
  servePort: number,
  target: { readonly host: string; readonly port: number },
): ReadonlyArray<TailscaleServeRootHolder> | undefined => {
  const status = decodeTailscaleServeStatusJson(rawServeStatusJson);
  if (Option.isNone(status)) return undefined;
  const config = status.value ?? undefined;
  const tcp: ReadonlyArray<TailscaleServeRootHolder> =
    config?.TCP?.[String(servePort)]?.TCPForward === undefined ? [] : [{ ours: false }];
  const web = Object.entries(config?.Web ?? {}).flatMap(
    ([hostPort, site]): ReadonlyArray<TailscaleServeRootHolder> => {
      const root = site.Handlers?.["/"];
      const separator = hostPort.lastIndexOf(":");
      if (Number(hostPort.slice(separator + 1)) !== servePort || root === undefined) return [];
      if (root.Proxy === undefined) return [{ ours: false }];
      const url = expandProxy(root.Proxy);
      if (reachesTarget(url, target) !== undefined) {
        return [{ ours: true, host: hostPort.slice(0, separator).toLowerCase() }];
      }
      const dialed = dialedHostPort(url);
      return [
        dialed !== undefined && isLocalLoopbackHost(dialed.host)
          ? {
              ours: false,
              loopback: { host: normalizeHostname(dialed.host), port: Number(dialed.port) },
            }
          : { ours: false },
      ];
    },
  );
  return [...tcp, ...web];
};

const readTailscaleServeRootHolders = (
  servePort: number,
  target: { readonly host: string; readonly port: number },
) =>
  readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT).pipe(
    Effect.flatMap((status) => {
      const holders = parseTailscaleServeRootHolders(status, servePort, target);
      return holders === undefined
        ? Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }))
        : Effect.succeed(holders);
    }),
  );

// Read on every repair round, so it leaves out the peer list, which grows with the tailnet.
const readCurrentMagicDnsName = readTailscaleOutput("status", [
  "status",
  "--json",
  "--peers=false",
]).pipe(
  Effect.flatMap(parseTailscaleStatus),
  Effect.map((status) => status.magicDnsName?.toLowerCase() ?? null),
);

/**
 * Who holds the root of `servePort`: nobody, the server at `target`, only dead routes (an unclean
 * exit leaves one on a loopback port, a machine rename one under the old name), or another live
 * server or app, whose route must be left alone.
 */
export const readTailscaleServeRootHolder = Effect.fn("tailscale.readTailscaleServeRootHolder")(
  function* (servePort: number, target: { readonly host: string; readonly port: number }) {
    const net = yield* NetService.NetService;
    const holders = yield* readTailscaleServeRootHolders(servePort, target);
    if (holders.length === 0) return "none" as const;
    const ours = holders.flatMap((holder) => (holder.ours ? [holder.host] : []));
    if (ours.length > 0) {
      const currentName = yield* readCurrentMagicDnsName.pipe(Effect.orElseSucceed(() => null));
      if (currentName === null || ours.includes(currentName)) return "ours" as const;
    }
    const live = yield* Effect.forEach(holders, (holder) => {
      if (holder.ours) return Effect.succeed(false);
      return holder.loopback === undefined
        ? Effect.succeed(true)
        : net.hasListenerOnHost(holder.loopback.port, holder.loopback.host);
    });
    return live.includes(true) ? ("other" as const) : ("dead" as const);
  },
);

/**
 * Whether Serve itself answers HTTP on `servePort`, outside any Tailscale Service, and a handler can
 * be added there: `tailscale serve` ends Funnel for every path on the port it publishes to.
 */
export const readTailscaleServePortIsShareable = Effect.fn(
  "tailscale.readTailscaleServePortIsShareable",
)(function* (servePort: number) {
  const status = decodeTailscaleServeStatusJson(
    yield* readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT),
  );
  if (Option.isNone(status)) {
    return yield* new TailscaleStatusParseError({ cause: "unreadable serve status" });
  }
  const onPort = (hostPort: string) => hostPort.endsWith(`:${String(servePort)}`);
  return (
    Object.keys(status.value?.Web ?? {}).some(onPort) &&
    !Object.entries(status.value?.AllowFunnel ?? {}).some(
      ([hostPort, allowed]) => allowed && onPort(hostPort),
    )
  );
});

/**
 * Turns off the root route on `servePort` if it still forwards to `target`. Another service may hold
 * it by now, or it may sit under a former machine name, where `off` would act on the current one.
 */
export const disableOwnedTailscaleServe = Effect.fn("tailscale.disableOwnedTailscaleServe")(
  function* (input: {
    readonly servePort: number;
    readonly target: { readonly host: string; readonly port: number };
  }) {
    const { servePort } = input;
    const ours = yield* Effect.all(
      [readTailscaleServeRoutesTo(input.target), readTailscaleStatus],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([routes, status]) =>
        routes.some(
          (entry) =>
            entry.servePort === servePort &&
            entry.mount === "/" &&
            entry.owner === undefined &&
            entry.ambiguous === undefined &&
            entry.host?.toLowerCase() === status.magicDnsName?.toLowerCase(),
        ),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (!ours) {
      yield* Effect.logInfo("Tailscale Serve left on; its root route is not known to be ours", {
        servePort,
      });
      return;
    }
    yield* disableTailscaleServe({ servePort });
    yield* Effect.logInfo("Tailscale Serve disabled", { servePort });
  },
);

const TAILSCALE_SERVE_REPAIR_INTERVAL = Duration.seconds(30);

/**
 * Publishes `localHost:localPort` on Tailscale Serve's HTTPS `servePort` for the lifetime of the
 * scope, leaving another live server's route alone, claiming the port once it is empty or holds
 * only dead routes, and turning off only the root route we still own on release. Returns whether
 * startup published the route.
 */
export const manageTailscaleServe = Effect.fn("tailscale.manageTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort: number;
  readonly localHost?: string;
  readonly onProblem?: (message: string) => Effect.Effect<void>;
}): Effect.fn.Return<
  boolean,
  never,
  ChildProcessSpawner.ChildProcessSpawner | NetService.NetService | Scope.Scope
> {
  const urlHost = input.localHost ?? "127.0.0.1";
  const localHost = urlHost.replace(/^\[|\]$/gu, "");
  const route = {
    localPort: input.localPort,
    urlHost,
    localHost,
    servePort: input.servePort,
  };
  const target = { host: route.localHost, port: route.localPort };
  const reportProblem = (message: string, annotations: Record<string, unknown>) =>
    Effect.logWarning(message, annotations).pipe(
      Effect.andThen(input.onProblem ? input.onProblem(message).pipe(Effect.ignore) : Effect.void),
    );

  const platform = yield* HostProcess.Platform;
  // A repair can publish after a failed startup. An interrupted publish may also have taken effect.
  let mayOwnRoute = false;
  const readHolder = readTailscaleServeRootHolder(route.servePort, target).pipe(
    Effect.tap((holder) =>
      Effect.sync(() => {
        if (holder !== "other") mayOwnRoute = true;
      }),
    ),
  );
  const configured = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const holder = yield* readHolder.pipe(Effect.orElseSucceed(() => "unreadable" as const));
      if (holder === "other" || holder === "unreadable") {
        yield* reportProblem(
          holder === "other"
            ? "Tailscale Serve left off; its port already serves another server or app"
            : "Tailscale Serve left off; its current routes could not be read",
          { localPort: route.localPort, servePort: route.servePort },
        );
        return { route, published: false };
      }
      const platform = yield* HostProcess.Platform;
      return yield* ensureTailscaleServe({
        localPort: route.localPort,
        servePort: route.servePort,
        localHost: route.urlHost,
      }).pipe(
        Effect.as({ route, published: true }),
        Effect.tap(() =>
          Effect.logInfo("Tailscale Serve configured", {
            localPort: route.localPort,
            servePort: route.servePort,
          }),
        ),
        Effect.catch((cause) => {
          // A route an earlier run left on this port already reaches this server. Setting it
          // again can fail, e.g. without a Tailscale operator, while the route still serves.
          if (holder === "ours") {
            return Effect.succeed({ route, published: true });
          }
          // Only an install that cannot proxy to this host fails the same way every time.
          const permanent =
            cause._tag === "TailscaleCommandExitError" &&
            cause.stderrDiagnostic === "unsupported-target";
          return reportProblem(
            permanent
              ? `Tailscale Serve left off; this Tailscale install can only proxy to localhost, not ${route.urlHost}. Bind --host 127.0.0.1 or 0.0.0.0 instead`
              : isTailscaleOperatorDenial(cause, platform)
                ? tailscaleOperatorHint("restart Onicode")
                : "Failed to configure Tailscale Serve",
            { cause, localPort: route.localPort, servePort: route.servePort },
          ).pipe(Effect.as(permanent ? null : { route, published: false }));
        }),
      );
    }),
    (active) =>
      active && mayOwnRoute
        ? disableOwnedTailscaleServe({ servePort: active.route.servePort, target }).pipe(
            // Bound the entire macOS cleanup, including "off". Windows needs longer to start the CLI.
            platform === "darwin"
              ? (cleanup) => cleanup.pipe(Effect.interruptible, Effect.timeout("750 millis"))
              : (cleanup) => cleanup,
            Effect.catch((cause) =>
              Effect.logWarning("Failed to disable Tailscale Serve", {
                cause,
                servePort: active.route.servePort,
              }),
            ),
          )
        : Effect.void,
  );

  if (configured === null) return false;

  // Startup can fail to publish and the route can go stale later, so whoever finds the port
  // empty or holding only dead routes takes it.
  yield* Effect.sleep(TAILSCALE_SERVE_REPAIR_INTERVAL).pipe(
    Effect.andThen(readHolder),
    Effect.flatMap((holder) =>
      holder === "none" || holder === "dead"
        ? ensureTailscaleServe({
            localPort: configured.route.localPort,
            servePort: configured.route.servePort,
            localHost: configured.route.urlHost,
          }).pipe(
            Effect.andThen(
              Effect.logInfo("Tailscale Serve repaired", {
                localPort: configured.route.localPort,
                servePort: configured.route.servePort,
              }),
            ),
          )
        : Effect.void,
    ),
    Effect.ignore,
    Effect.forever,
    Effect.forkScoped,
  );
  return configured.published;
});

export type TailscaleHttpsProbeResult = "matched" | "other-https" | "unreachable";

export const probeTailscaleHttpsEndpoint = Effect.fn("tailscale.probeTailscaleHttpsEndpoint")(
  function* (input: {
    readonly baseUrl: string;
    readonly environmentId: string;
    readonly timeout?: Duration.Input;
  }): Effect.fn.Return<TailscaleHttpsProbeResult, never, HttpClient.HttpClient> {
    const client = yield* HttpClient.HttpClient;
    const url = new URL("/.well-known/onicode/environment", input.baseUrl);
    let receivedResponse = false;
    // Any HTTP response over TLS proves Tailscale Serve is actively terminating HTTPS on this port.
    const matched = yield* Effect.gen(function* () {
      const response = yield* client.execute(HttpClientRequest.get(url.toString()));
      receivedResponse = true;
      // Another app or another Onicode server can hold the Serve port; only our own descriptor counts.
      const ok = yield* HttpClientResponse.filterStatusOk(response);
      const descriptor = yield* HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)(
        ok,
      );
      return descriptor.environmentId === input.environmentId;
    }).pipe(
      Effect.timeoutOption(input.timeout ?? TAILSCALE_PROBE_TIMEOUT),
      Effect.map((result) => Option.isSome(result) && result.value),
      Effect.orElseSucceed(() => false),
    );
    return matched ? "matched" : receivedResponse ? "other-https" : "unreachable";
  },
);

const TailnetNodeJson = Schema.Struct({
  ID: Schema.optional(Schema.Unknown),
  HostName: Schema.optional(Schema.Unknown),
  DNSName: Schema.optional(Schema.Unknown),
  OS: Schema.optional(Schema.Unknown),
  TailscaleIPs: Schema.optional(Schema.Unknown),
  Online: Schema.optional(Schema.Unknown),
  UserID: Schema.optional(Schema.Unknown),
  AltSharerUserID: Schema.optional(Schema.Unknown),
  Tags: Schema.optional(Schema.Unknown),
  ShareeNode: Schema.optional(Schema.Unknown),
});
const TailnetUserJson = Schema.Struct({
  LoginName: Schema.optional(Schema.Unknown),
  DisplayName: Schema.optional(Schema.Unknown),
});
const TailnetStatusJson = Schema.Struct({
  BackendState: Schema.optional(Schema.Unknown),
  MagicDNSSuffix: Schema.optional(Schema.Unknown),
  CurrentTailnet: Schema.optional(
    Schema.NullOr(Schema.Struct({ Name: Schema.optional(Schema.Unknown) })),
  ),
  Self: Schema.optional(Schema.NullOr(TailnetNodeJson)),
  Peer: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, TailnetNodeJson))),
  User: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, TailnetUserJson))),
});
const decodeTailnetStatusJson = Schema.decodeEffect(Schema.fromJsonString(TailnetStatusJson));

export interface TailnetUser {
  readonly loginName: string;
  readonly displayName: string;
}

export interface TailnetNode {
  readonly id: string;
  /** The machine name the Tailscale apps show. */
  readonly name: string;
  readonly dnsName?: string;
  /** IPv4 first. */
  readonly addresses: ReadonlyArray<string>;
  readonly os?: string;
  readonly online: boolean;
  readonly userId: number | null;
  readonly tags: ReadonlyArray<string>;
  /** Null for a tagged node, which belongs to its tags rather than a user. */
  readonly owner: TailnetUser | null;
}

export interface TailnetStatus {
  readonly running: boolean;
  readonly tailnetName?: string;
  readonly self: TailnetNode | null;
  readonly peers: ReadonlyArray<TailnetNode>;
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const stringList = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.flatMap((entry) => nonEmptyString(entry) ?? []) : [];

/**
 * The machine name, as `tailscale status` prints it: the MagicDNS name without the tailnet suffix.
 * HostName is only a fallback, since iOS reports "localhost" there.
 */
const tailnetMachineName = (
  dnsName: string | undefined,
  hostName: string | undefined,
  suffix: string | undefined,
) => {
  if (dnsName !== undefined) {
    const fqdn = dnsName.replace(/\.$/u, "");
    const trimmed =
      suffix !== undefined && fqdn.endsWith(`.${suffix.replace(/\.$/u, "")}`)
        ? fqdn.slice(0, -suffix.replace(/\.$/u, "").length - 1)
        : fqdn.split(".")[0];
    if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  }
  return hostName;
};

const toTailnetNode = (
  node: typeof TailnetNodeJson.Type,
  users: Readonly<Record<string, typeof TailnetUserJson.Type>>,
  magicDnsSuffix: string | undefined,
): TailnetNode | undefined => {
  const id = nonEmptyString(node.ID);
  const dnsName = nonEmptyString(node.DNSName)?.replace(/\.$/u, "");
  const name = tailnetMachineName(dnsName, nonEmptyString(node.HostName), magicDnsSuffix);
  if (id === undefined || name === undefined) return undefined;
  const ips = stringList(node.TailscaleIPs);
  const tags = stringList(node.Tags);
  const userId =
    typeof node.AltSharerUserID === "number" && node.AltSharerUserID !== 0
      ? node.AltSharerUserID
      : typeof node.UserID === "number"
        ? node.UserID
        : null;
  const user = userId === null ? undefined : users[String(userId)];
  const loginName = nonEmptyString(user?.LoginName);
  const os = nonEmptyString(node.OS);
  return {
    id,
    name,
    ...(dnsName === undefined ? {} : { dnsName }),
    addresses: [...ips.filter((ip) => !ip.includes(":")), ...ips.filter((ip) => ip.includes(":"))],
    ...(os === undefined ? {} : { os }),
    online: node.Online === true,
    userId,
    tags,
    owner:
      tags.length > 0 || loginName === undefined
        ? null
        : { loginName, displayName: nonEmptyString(user?.DisplayName) ?? loginName },
  };
};

export const parseTailnetStatus = (
  rawStatusJson: string,
): Effect.Effect<TailnetStatus, TailscaleStatusParseError> =>
  decodeTailnetStatusJson(rawStatusJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((status) => {
      const users = status.User ?? {};
      const suffix = nonEmptyString(status.MagicDNSSuffix);
      const tailnetName = nonEmptyString(status.CurrentTailnet?.Name);
      return {
        running: status.BackendState === "Running",
        ...(tailnetName === undefined ? {} : { tailnetName }),
        self: status.Self ? (toTailnetNode(status.Self, users, suffix) ?? null) : null,
        // Nodes shared into this tailnet stay hidden, as `tailscale status` hides them.
        peers: Object.values(status.Peer ?? {}).flatMap((peer) =>
          peer.ShareeNode === true ? [] : (toTailnetNode(peer, users, suffix) ?? []),
        ),
      };
    }),
  );

export const readTailnetStatus = readTailscaleOutput("status", ["status", "--json"]).pipe(
  Effect.flatMap(parseTailnetStatus),
);

const TailscaleWhoisJson = Schema.Struct({
  Node: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        StableID: Schema.optional(Schema.Unknown),
        Name: Schema.optional(Schema.Unknown),
        ComputedName: Schema.optional(Schema.Unknown),
        Tags: Schema.optional(Schema.Unknown),
        Hostinfo: Schema.optional(
          Schema.NullOr(Schema.Struct({ OS: Schema.optional(Schema.Unknown) })),
        ),
      }),
    ),
  ),
  UserProfile: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        ID: Schema.optional(Schema.Unknown),
        LoginName: Schema.optional(Schema.Unknown),
        DisplayName: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
  CapMap: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});
const decodeTailscaleWhoisJson = Schema.decodeEffect(Schema.fromJsonString(TailscaleWhoisJson));

/** Who owns the tailnet node at an address, and the app capabilities grants give it here. */
export interface TailnetWhois {
  readonly nodeId: string;
  readonly name: string;
  readonly os?: string;
  readonly tags: ReadonlyArray<string>;
  /** Null for a tagged node. */
  readonly user: {
    readonly id: number;
    readonly loginName: string;
    readonly displayName: string;
  } | null;
  readonly capabilities: Readonly<Record<string, ReadonlyArray<unknown>>>;
}

export const parseTailscaleWhois = (
  rawWhoisJson: string,
): Effect.Effect<TailnetWhois, TailscaleStatusParseError> =>
  decodeTailscaleWhoisJson(rawWhoisJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.flatMap((whois) => {
      const nodeId = nonEmptyString(whois.Node?.StableID);
      const name =
        nonEmptyString(whois.Node?.ComputedName) ?? nonEmptyString(whois.Node?.Name)?.split(".")[0];
      if (nodeId === undefined || name === undefined) {
        return Effect.fail(new TailscaleStatusParseError({ cause: "whois names no node" }));
      }
      const tags = stringList(whois.Node?.Tags);
      const profile = whois.UserProfile;
      const loginName = nonEmptyString(profile?.LoginName);
      const os = nonEmptyString(whois.Node?.Hostinfo?.OS);
      return Effect.succeed({
        nodeId,
        name,
        ...(os === undefined ? {} : { os }),
        tags,
        user:
          tags.length > 0 || typeof profile?.ID !== "number" || loginName === undefined
            ? null
            : {
                id: profile.ID,
                loginName,
                displayName: nonEmptyString(profile.DisplayName) ?? loginName,
              },
        capabilities: Object.fromEntries(
          Object.entries(whois.CapMap ?? {}).flatMap(([name, values]) =>
            Array.isArray(values) ? [[name, values]] : [],
          ),
        ),
      });
    }),
  );

/** `address` is `ip:port`; a userspace tailscaled resolves only the exact port it proxied. */
export const readTailscaleWhois = (address: string) =>
  readTailscaleOutput("whois", ["whois", "--json", address]).pipe(
    Effect.flatMap(parseTailscaleWhois),
  );
/** The only ports Tailscale Funnel accepts. */
const TAILSCALE_FUNNEL_PORTS = [443, 8443, 10000] as const;
export type TailscaleFunnelPort = (typeof TAILSCALE_FUNNEL_PORTS)[number];
/**
 * Funnel opens a whole `host:port` to the internet, every Serve path on it included, so it gets a
 * port of its own and never the tailnet Serve default of 443.
 */
export const DEFAULT_TAILSCALE_FUNNEL_PORT: TailscaleFunnelPort = 8443;

export const TailscaleFunnelFailure = Schema.Literals([
  "not-installed",
  "not-running",
  "not-logged-in",
  "https-disabled",
  "funnel-not-allowed",
  "port-in-use",
  "permission-denied",
  "unknown",
]);
export type TailscaleFunnelFailure = typeof TailscaleFunnelFailure.Type;

export class TailscaleFunnelError extends Schema.TaggedError<TailscaleFunnelError>()(
  "TailscaleFunnelError",
  { reason: TailscaleFunnelFailure, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Tailscale Funnel is unavailable (${this.reason}).`;
  }
}

/** A local server Funnel forwards to, and the public port it listens on. */
export interface TailscaleFunnelTarget {
  readonly localHost: string;
  readonly localPort: number;
  readonly funnelPort: TailscaleFunnelPort;
}

export interface TailscaleFunnelStatus {
  /** `https://<node>.<tailnet>.ts.net[:port]`, or null while Funnel does not reach the target. */
  readonly origin: string | null;
}

const funnelFailureOf = (error: TailscaleCommandError | TailscaleStatusParseError) => {
  switch (error._tag) {
    case "TailscaleCommandSpawnError":
      return new TailscaleFunnelError({ reason: "not-installed", cause: error });
    case "TailscaleCommandExitError":
      return new TailscaleFunnelError({
        reason:
          error.stderrDiagnostic === undefined ||
          error.stderrDiagnostic === "no-existing-handler" ||
          error.stderrDiagnostic === "unsupported-target"
            ? "unknown"
            : error.stderrDiagnostic,
        cause: error,
      });
    // Without the `funnel` attribute the CLI waits for someone to approve it in a browser.
    case "TailscaleCommandTimeoutError":
      return new TailscaleFunnelError({ reason: "funnel-not-allowed", cause: error });
    default:
      return new TailscaleFunnelError({ reason: "unknown", cause: error });
  }
};

const tailscaleFunnelOrigin = (magicDnsName: string, funnelPort: number) =>
  new URL(buildTailscaleHttpsBaseUrl({ magicDnsName, servePort: funnelPort })).origin;

/**
 * Where Funnel on `funnelPort` of `host` stands: `ours` when its root handler dials the target,
 * `taken` when something else serves that port, so turning Funnel on would publish it.
 */
export const parseTailscaleFunnelState = (
  rawServeStatusJson: string,
  input: TailscaleFunnelTarget & { readonly host: string },
): { readonly funnel: boolean; readonly port: "free" | "ours" | "taken" } | undefined => {
  const status = decodeTailscaleServeStatusJson(rawServeStatusJson);
  if (Option.isNone(status)) return undefined;
  const hostPort = `${input.host}:${input.funnelPort}`;
  const funnel = Object.entries(status.value?.AllowFunnel ?? {}).some(
    ([key, allowed]) => allowed && key.toLowerCase() === hostPort.toLowerCase(),
  );
  const site = Object.entries(status.value?.Web ?? {}).find(
    ([key]) => key.toLowerCase() === hostPort.toLowerCase(),
  )?.[1];
  const handlers = Object.entries(site?.Handlers ?? {});
  const tcp = status.value?.TCP?.[String(input.funnelPort)];
  if (handlers.length === 0 && tcp?.TCPForward === undefined) {
    // A `tailscale serve` still running in the foreground holds the port until it exits.
    const foreground = Object.values(status.value?.Foreground ?? {}).some(
      (session) =>
        session.TCP?.[String(input.funnelPort)] !== undefined ||
        Object.keys(session.Web ?? {}).some((key) => key.endsWith(`:${input.funnelPort}`)),
    );
    return { funnel, port: foreground ? "taken" : "free" };
  }
  const ours =
    tcp?.TCPForward === undefined &&
    handlers.length === 1 &&
    handlers[0]![0] === "/" &&
    handlers[0]![1].Proxy !== undefined &&
    reachesTarget(expandProxy(handlers[0]![1].Proxy), {
      host: input.localHost,
      port: input.localPort,
    })?.reach === "exact";
  return { funnel, port: ours ? "ours" : "taken" };
};

/**
 * Publishes a local server on the internet with `tailscale funnel`. Separate from Serve because
 * Funnel is public: callers point it only at a listener that serves what strangers may reach.
 */
export class TailscaleFunnel extends Context.Service<
  TailscaleFunnel,
  {
    readonly status: (
      target: TailscaleFunnelTarget,
    ) => Effect.Effect<TailscaleFunnelStatus, TailscaleFunnelError>;
    /** Turns Funnel on for the target and returns its public origin. */
    readonly enable: (target: TailscaleFunnelTarget) => Effect.Effect<string, TailscaleFunnelError>;
    /** Turns Funnel off, but only while it still forwards to the target. */
    readonly disable: (target: TailscaleFunnelTarget) => Effect.Effect<void, TailscaleFunnelError>;
  }
>()("@onicode/tailscale/tailscale/TailscaleFunnel") {}

const makeTailscaleFunnel = Effect.gen(function* () {
  const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  const platform = yield* HostProcess.Platform;
  const run = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
    effect.pipe(
      Effect.provideContext(context),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // `disable` skips the running check: a route left on our port while Tailscale is down would
  // come back with it.
  const inspect = Effect.fn("TailscaleFunnel.inspect")(function* (
    target: TailscaleFunnelTarget,
    options?: { readonly requireRunning: boolean },
  ) {
    const status = yield* run(readTailscaleStatus).pipe(Effect.mapError(funnelFailureOf));
    if (options?.requireRunning === true && status.running === false) {
      return yield* new TailscaleFunnelError({ reason: "not-running" });
    }
    if (status.magicDnsName === null) {
      return yield* new TailscaleFunnelError({ reason: "not-logged-in" });
    }
    const raw = yield* run(readTailscaleOutput("serve", ["serve", "status", "--json"])).pipe(
      Effect.mapError(funnelFailureOf),
    );
    const state = parseTailscaleFunnelState(raw, { ...target, host: status.magicDnsName });
    if (state === undefined) {
      return yield* new TailscaleFunnelError({ reason: "unknown" });
    }
    return { status, state, origin: tailscaleFunnelOrigin(status.magicDnsName, target.funnelPort) };
  });

  const offArgs = (target: TailscaleFunnelTarget) => [
    "funnel",
    `--https=${target.funnelPort}`,
    "--set-path=/",
    "off",
  ];

  return TailscaleFunnel.of({
    status: Effect.fn("TailscaleFunnel.status")(function* (target) {
      const { state, origin } = yield* inspect(target, { requireRunning: true });
      return { origin: state.funnel && state.port === "ours" ? origin : null };
    }),
    enable: Effect.fn("TailscaleFunnel.enable")(function* (target) {
      const { status, state, origin } = yield* inspect(target, { requireRunning: true });
      if (state.port === "taken") {
        return yield* new TailscaleFunnelError({ reason: "port-in-use" });
      }
      if (state.funnel && state.port === "ours") return origin;
      // Checked first because the CLI would otherwise prompt and wait for a browser approval.
      if (status.httpsServeEnabled === false) {
        return yield* new TailscaleFunnelError({ reason: "https-disabled" });
      }
      if (status.funnelAllowed === false) {
        return yield* new TailscaleFunnelError({ reason: "funnel-not-allowed" });
      }
      yield* run(
        runTailscaleCommand(
          [
            "funnel",
            "--bg",
            `--https=${target.funnelPort}`,
            `http://${target.localHost.includes(":") ? `[${target.localHost}]` : target.localHost}:${target.localPort}`,
          ],
          TAILSCALE_SERVE_TIMEOUT,
        ),
      ).pipe(Effect.mapError(funnelFailureOf));
      return origin;
    }),
    disable: Effect.fn("TailscaleFunnel.disable")(function* (target) {
      const { state } = yield* inspect(target);
      if (state.port !== "ours") return;
      yield* run(runTailscaleCommand(offArgs(target), TAILSCALE_SERVE_TIMEOUT)).pipe(
        Effect.mapError(funnelFailureOf),
      );
    }),
  });
});

export const layerTailscaleFunnel = Layer.effect(TailscaleFunnel, makeTailscaleFunnel);
