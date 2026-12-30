import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns";
import * as NodeOS from "node:os";

export const Platform = Context.Reference<NodeJS.Platform>("@onicode/shared/HostProcess/Platform", {
  defaultValue: () => process.platform,
});

export const Architecture = Context.Reference<NodeJS.Architecture>(
  "@onicode/shared/HostProcess/Architecture",
  {
    defaultValue: () => process.arch,
  },
);

export const KernelRelease = Context.Reference<string>(
  "@onicode/shared/HostProcess/KernelRelease",
  {
    defaultValue: () => NodeOS.release(),
  },
);

// Both defaults need the same process report. A failed read can be transient.
let cachedGlibcVersionRuntime: string | undefined;

// Without excludeNetwork, getReport() does a synchronous reverse DNS lookup per open socket.
function readGlibcVersionRuntime(): string | undefined {
  if (cachedGlibcVersionRuntime !== undefined) return cachedGlibcVersionRuntime;
  const report = process.report as (NodeJS.ProcessReport & { excludeNetwork: boolean }) | undefined;
  if (!report) return undefined;
  const excludeNetwork = report.excludeNetwork;
  try {
    report.excludeNetwork = true;
    const header = (report.getReport() as { header?: { glibcVersionRuntime?: unknown } }).header;
    if (typeof header?.glibcVersionRuntime !== "string") return undefined;
    cachedGlibcVersionRuntime = header.glibcVersionRuntime;
    return cachedGlibcVersionRuntime;
  } catch {
    return undefined;
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}

export const LinuxLibc = Context.Reference<"gnu" | "musl">(
  "@onicode/shared/HostProcess/LinuxLibc",
  {
    defaultValue: () => (readGlibcVersionRuntime() === undefined ? "musl" : "gnu"),
  },
);

/** The running glibc, such as `2.39`; undefined off glibc. */
export const GlibcVersion = Context.Reference<string | undefined>(
  "@onicode/shared/HostProcess/GlibcVersion",
  {
    defaultValue: readGlibcVersionRuntime,
  },
);

export const Hostname = Context.Reference<string>("@onicode/shared/HostProcess/Hostname", {
  defaultValue: () => NodeOS.hostname(),
});

export const Username = Context.Reference<string | null>("@onicode/shared/HostProcess/Username", {
  defaultValue: () => {
    try {
      return NodeOS.userInfo().username.trim() || null;
    } catch {
      return null;
    }
  },
});

export const HomeDirectory = Context.Reference<string>(
  "@onicode/shared/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir(),
  },
);

export const Environment = Context.Reference<NodeJS.ProcessEnv>(
  "@onicode/shared/HostProcess/Environment",
  {
    defaultValue: () => process.env,
  },
);

export const WorkingDirectory = Context.Reference<string>(
  "@onicode/shared/HostProcess/WorkingDirectory",
  {
    defaultValue: () => process.cwd(),
  },
);

export const ExecutablePath = Context.Reference<string>(
  "@onicode/shared/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const Arguments = Context.Reference<ReadonlyArray<string>>(
  "@onicode/shared/HostProcess/Arguments",
  {
    defaultValue: () => process.argv,
  },
);

/** Original shell command spelling; argv[0] and execPath instead identify the resolved binary. */
export const InvokedAs = Context.Reference<string>("@onicode/shared/HostProcess/InvokedAs", {
  defaultValue: () => process.argv0,
});

// The farm CLI is compiled with Bun, which has no `node:sea`: a static import stops it at startup.
const isNodeSea = (): boolean => process.getBuiltinModule("node:sea")?.isSea() ?? false;

const isBunExecutable = (): boolean => {
  if (!("bun" in process.versions)) return false;
  const entry = process.argv[1];
  return (
    entry !== undefined && (entry.startsWith("/$bunfs/") || /^[A-Za-z]:[/\\]~BUN[/\\]/.test(entry))
  );
};

export const IsExecutable = Context.Reference<boolean>("@onicode/shared/HostProcess/IsExecutable", {
  defaultValue: () => isNodeSea() || isBunExecutable(),
});

export class HostnameLookupError extends Schema.TaggedError<HostnameLookupError>()(
  "HostnameLookupError",
  { hostname: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not resolve ${this.hostname}.`;
  }
}

/** Includes hostname-resolved addresses absent from interfaces, such as Debian's 127.0.1.1 used by Firefox locks. */
export const Addresses = Context.Reference<Effect.Effect<ReadonlySet<string>>>(
  "@onicode/shared/HostProcess/Addresses",
  {
    // The enclosing operation owns the span for this inline handler.
    defaultValue: Effect.fnUntraced(function* () {
      const interfaces = Object.values(NodeOS.networkInterfaces())
        .flat()
        .flatMap((entry) => (entry ? [entry.address] : []));
      const hostname = NodeOS.hostname();
      const resolved = yield* Effect.tryPromise({
        try: () => NodeDns.promises.lookup(hostname, { all: true }),
        catch: (cause) => new HostnameLookupError({ hostname, cause }),
      }).pipe(
        Effect.map((entries) => entries.map((entry) => entry.address)),
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      );
      return new Set([...interfaces, ...resolved]);
    }),
  },
);

/**
 * Addresses on interfaces with no link-layer address: VPN and other tunnels
 * (macOS utun, WireGuard, tun), which no LAN peer reaches.
 */
export const TunnelAddresses = Context.Reference<Effect.Effect<ReadonlySet<string>>>(
  "@onicode/shared/HostProcess/TunnelAddresses",
  {
    defaultValue: () =>
      Effect.sync(
        () =>
          new Set(
            Object.values(NodeOS.networkInterfaces())
              .flat()
              .flatMap((entry) =>
                entry && entry.mac === "00:00:00:00:00:00" ? [entry.address] : [],
              ),
          ),
      ),
  },
);

export const NetworkInterfaces = Context.Reference<
  () => ReturnType<typeof NodeOS.networkInterfaces>
>("@onicode/shared/HostProcess/NetworkInterfaces", {
  defaultValue: () => NodeOS.networkInterfaces,
});

// A UDP connect only asks the OS for its route and sends nothing. The target is a documentation
// address, because a DNS server such as 1.1.1.1 can have its own route past a VPN.
const readInternetAddress = Effect.promise(async () => {
  const socket = NodeDgram.createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      // Without a route this callback gets the error and no "error" event follows.
      socket.connect(443, "192.0.2.1", (error?: Error) => (error ? reject(error) : resolve()));
    });
    return socket.address().address;
  } finally {
    socket.close();
  }
}).pipe(Effect.catchCause(() => Effect.undefined));

/** The local IPv4 address new internet connections use; undefined offline and on Windows. */
export const InternetAddress = Context.Reference<Effect.Effect<string | undefined>>(
  "@onicode/shared/HostProcess/InternetAddress",
  {
    // Not tried on Windows yet: the UDP bind may make its firewall ask the user.
    defaultValue: () =>
      Effect.flatMap(isWindows, (windows) => (windows ? Effect.undefined : readInternetAddress)),
  },
);

export const AvailableMemoryBytes = Context.Reference<() => number>(
  "@onicode/shared/HostProcess/AvailableMemoryBytes",
  { defaultValue: () => process.availableMemory },
);

export const TotalMemoryBytes = Context.Reference<() => number>(
  "@onicode/shared/HostProcess/TotalMemoryBytes",
  {
    defaultValue: () => NodeOS.totalmem,
  },
);

export const UserId = Context.Reference<number | undefined>("@onicode/shared/HostProcess/UserId", {
  defaultValue: () => process.getuid?.(),
});

export const isWindows = Effect.map(Platform, (platform) => platform === "win32");
