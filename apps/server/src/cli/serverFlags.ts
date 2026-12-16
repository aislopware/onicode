import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { Argument, Flag } from "effect/cli";

import type { RuntimeMode } from "../config.ts";

// Copied rather than imported so `onicode --help` and subcommand dispatch skip contracts and server config.
const PortFlagSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const STRICT_SEMVER_PATTERN =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SemverVersionFlagSchema = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.makeFilter((value: string) => STRICT_SEMVER_PATTERN.test(value), {
        expected: "a semantic version string (for example 0.40.0)",
      }),
    ),
    SchemaTransformation.transform({
      decode: (value: string) => value.trim(),
      encode: (value: string) => value.trim(),
    }),
  ),
);

const modeFlag = Flag.Literals("mode", [
  "standalone",
  "desktop",
] as const satisfies ReadonlyArray<RuntimeMode>).pipe(
  Flag.withDescription("Runtime mode. `desktop` keeps loopback defaults unless overridden."),
  Flag.optional,
);
const portFlag = Flag.Int("port").pipe(
  Flag.withSchema(PortFlagSchema),
  Flag.withDescription("Port for the HTTP/WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription("Host/interface to bind (for example 127.0.0.1, 0.0.0.0, or a Tailnet IP)."),
  Flag.optional,
);
export const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription(
    "Explicit Onicode data directory; runtime state is stored under userdata (equivalent to ONICODE_HOME).",
  ),
  Flag.optional,
);
export const devFlag = Flag.Boolean("dev").pipe(
  Flag.withDescription(
    "Run as a development server from a checkout: dev state directory and dev-only providers (equivalent to ONICODE_DEV).",
  ),
  Flag.optional,
);
const minClientVersionFlag = Flag.String("min-client-version").pipe(
  Flag.withSchema(SemverVersionFlagSchema),
  Flag.withDescription(
    "Minimum Onicode client version allowed to connect (equivalent to ONICODE_MIN_CLIENT_VERSION).",
  ),
  Flag.optional,
);
const allowVersionMismatchFlag = Flag.Boolean("allow-version-mismatch").pipe(
  Flag.withDescription(
    "Dev-only: allow clients and peers with mismatched versions to connect (requires --dev; equivalent to ONICODE_ALLOW_VERSION_MISMATCH).",
  ),
  Flag.optional,
);
const bootstrapFdFlag = Flag.Int("bootstrap-fd").pipe(
  Flag.withSchema(Schema.Int),
  Flag.withDescription("Read one-time bootstrap secrets from the given file descriptor."),
  Flag.optional,
);
const autoBootstrapProjectFromCwdFlag = Flag.Boolean("auto-bootstrap-project-from-cwd").pipe(
  Flag.withDescription(
    "Create a project for the current working directory on startup when missing.",
  ),
  Flag.optional,
);
const logWebSocketEventsFlag = Flag.Boolean("log-websocket-events").pipe(
  Flag.withDescription(
    "Emit server-side logs for outbound WebSocket push traffic (equivalent to ONICODE_LOG_WS_EVENTS).",
  ),
  Flag.withAlias("log-ws-events"),
  Flag.optional,
);
const tailscaleServeFlag = Flag.Boolean("tailscale-serve").pipe(
  Flag.withDescription(
    "Configure Tailscale Serve to expose this backend over HTTPS on the Tailnet.",
  ),
  Flag.optional,
);
const tailscaleServePortFlag = Flag.Int("tailscale-serve-port").pipe(
  Flag.withSchema(PortFlagSchema),
  Flag.withDescription("HTTPS port for Tailscale Serve when --tailscale-serve is enabled."),
  Flag.optional,
);
const lanFlag = Flag.Boolean("lan").pipe(
  Flag.withDescription(
    "Accept connections from your local network and tailnet, not only this machine (equivalent to ONICODE_LAN).",
  ),
  Flag.optional,
);
const tailnetOnlyFlag = Flag.Boolean("tailnet-only").pipe(
  Flag.withDescription(
    "Accept connections from your tailnet and this machine, not your local network (equivalent to ONICODE_TAILNET_ONLY).",
  ),
  Flag.optional,
);

export const sharedServerCommandFlags = {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  baseDir: baseDirFlag,
  cwd: Argument.String("cwd").pipe(
    Argument.withDescription(
      "Working directory for provider sessions (defaults to the current directory).",
    ),
    Argument.optional,
  ),
  dev: devFlag,
  minClientVersion: minClientVersionFlag,
  allowVersionMismatch: allowVersionMismatchFlag,
  bootstrapFd: bootstrapFdFlag,
  autoBootstrapProjectFromCwd: autoBootstrapProjectFromCwdFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
  tailscaleServeEnabled: tailscaleServeFlag,
  tailscaleServePort: tailscaleServePortFlag,
  lan: lanFlag,
  tailnetOnly: tailnetOnlyFlag,
} as const;
