import type * as NodeOS from "node:os";
import { it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NetService from "@onicode/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as RemoteOpenTargets from "./RemoteOpenTargets.ts";

const encoder = new TextEncoder();
const LAN_ADDRESS = "192.168.10.20";
// Zscaler Client Connector's tunnel address on macOS.
const VPN_TUNNEL_ADDRESS = "fc00::6440:1";

const ipv4 = (
  address: string,
  options?: { readonly internal?: boolean; readonly mac?: string },
): NodeOS.NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: options?.mac ?? (options?.internal ? "00:00:00:00:00:00" : "aa:bb:cc:dd:ee:ff"),
  internal: options?.internal ?? false,
  cidr: `${address}/24`,
});

const ipv6 = (
  address: string,
  options?: { readonly internal?: boolean; readonly mac?: string },
): NodeOS.NetworkInterfaceInfo => ({
  address,
  netmask: "ffff:ffff:ffff:ffff::",
  family: "IPv6",
  mac: options?.mac ?? (options?.internal ? "00:00:00:00:00:00" : "aa:bb:cc:dd:ee:ff"),
  internal: options?.internal ?? false,
  scopeid: 0,
  cidr: `${address}/64`,
});

const DEFAULT_INTERFACES: NodeJS.Dict<NodeOS.NetworkInterfaceInfo[]> = {
  lo: [ipv4("127.0.0.1", { internal: true }), ipv6("::1", { internal: true })],
  eth0: [ipv4(LAN_ADDRESS)],
};

const TAILSCALE_STATUS_JSON = JSON.stringify({
  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
});

interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
}

const layerSpawner = (input: { readonly status: CommandResult; readonly prefs: CommandResult }) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      const result = args[0] === "debug" ? input.prefs : input.status;
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(result.exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(result.stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );

const layerNet = (input: {
  readonly ipv4: boolean;
  readonly ipv6: boolean;
  readonly tailnet?: boolean;
  readonly lan?: boolean;
  readonly listeningHosts?: ReadonlySet<string>;
}) =>
  Layer.succeed(NetService.NetService, {
    canListenOnHost: () => Effect.succeed(true),
    probeListenOnHost: () => Effect.succeed(true),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    hasListenerOnHost: (_port, host) =>
      host === VPN_TUNNEL_ADDRESS
        ? Effect.die(new Error("Dialed SSH on a VPN tunnel address"))
        : Effect.succeed(
            input.listeningHosts?.has(host) === true ||
              (host === "127.0.0.1" && input.ipv4) ||
              (host === "::1" && input.ipv6) ||
              ((host === LAN_ADDRESS || host === "bb-1.local") && input.lan === true) ||
              ((host === "100.64.1.2" || host === "bb-1.tail1234.ts.net") &&
                input.tailnet === true),
          ),
    reserveLoopbackPort: () => Effect.succeed(40_000),
    findAvailablePort: (preferred) => Effect.succeed(preferred),
  });

const resolveTargets = (input: {
  readonly sshd: Parameters<typeof layerNet>[0];
  readonly tailscale: { readonly status: CommandResult; readonly prefs: CommandResult };
  readonly hostname: string;
  readonly username?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly interfaces?: NodeJS.Dict<NodeOS.NetworkInterfaceInfo[]>;
}) => {
  const resolve = Effect.flatMap(RemoteOpenTargets.RemoteOpenTargets, (service) =>
    service.resolveTargets(),
  ).pipe(
    Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
    Effect.provideService(HostProcess.Hostname, input.hostname),
    Effect.provideService(
      HostProcess.NetworkInterfaces,
      Effect.succeed(input.interfaces ?? DEFAULT_INTERFACES),
    ),
    Effect.provide(
      RemoteOpenTargets.layer.pipe(
        Layer.provide(Layer.mergeAll(layerNet(input.sshd), layerSpawner(input.tailscale))),
      ),
    ),
  );

  return input.username === undefined
    ? resolve
    : resolve.pipe(Effect.provideService(HostProcess.Username, input.username));
};

const prefsJson = (prefs: { readonly RunSSH: boolean; readonly WantRunning: boolean }) => ({
  exitCode: 0,
  stdout: JSON.stringify(
    { ControlURL: "https://controlplane.tailscale.com", ...prefs },
    null,
    "\t",
  ),
});

const STATUS_UP = { exitCode: 0, stdout: TAILSCALE_STATUS_JSON };
const TAILSCALE_UP = { status: STATUS_UP, prefs: prefsJson({ RunSSH: false, WantRunning: true }) };
const TAILSCALE_SSH = { status: STATUS_UP, prefs: prefsJson({ RunSSH: true, WantRunning: true }) };

describe("RemoteOpenTargets", () => {
  it.effect.each([
    { binding: "LAN address only", ipv4: false, lan: true },
    { binding: "loopback only", ipv4: true, lan: false },
  ])("matches LAN editor availability to sshd on the $binding", ({ ipv4, lan }) =>
    Effect.gen(function* () {
      const noTailscale = { exitCode: 1, stdout: "" };
      const targets = yield* resolveTargets({
        sshd: { ipv4, ipv6: false, lan },
        tailscale: { status: noTailscale, prefs: noTailscale },
        hostname: "bb-1",
        username: "oni-user",
      });
      expect(targets.length > 0).toBe(lan);
    }),
  );

  it.effect("advertises nothing when no sshd accepts and Tailscale SSH is off", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
        username: "oni-user",
      });
      expect(targets).toEqual([]);
    }),
  );

  it.effect("advertises only the tailnet name when Tailscale SSH serves without sshd", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false },
        tailscale: TAILSCALE_SSH,
        hostname: "bb-1",
        username: "oni-user",
      });
      expect(targets).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net", username: "oni-user" },
      ]);
    }),
  );

  it.effect("drops the tailnet name after `tailscale down` while sshd listens", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: true, ipv6: false, lan: true },
        tailscale: {
          // After `tailscale down`, status still exits 0 and keeps Self from the last netmap.
          status: {
            exitCode: 0,
            stdout: JSON.stringify({
              BackendState: "Stopped",
              Self: {
                DNSName: "bb-1.tail1234.ts.net.",
                TailscaleIPs: ["100.64.1.2"],
                Online: false,
              },
            }),
          },
          prefs: prefsJson({ RunSSH: false, WantRunning: false }),
        },
        hostname: "bb-1",
        username: "oni-user",
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local", username: "oni-user" }]);
    }),
  );

  it.effect(
    "does not advertise mDNS when sshd listens only on container/VM bridges, link-local addresses, VPN tunnels, or Tailscale adapters",
    () =>
      Effect.gen(function* () {
        const noTailscale = { exitCode: 1, stdout: "" };
        const interfaces: NodeJS.Dict<NodeOS.NetworkInterfaceInfo[]> = {
          docker0: [ipv4("172.17.0.1")],
          "br-3f2a1b4c5d6e:0": [ipv4("172.18.0.1")],
          virbr0: [ipv4("192.168.122.1")],
          tailscale0: [ipv4("100.64.1.2")],
          utun4: [ipv4("100.64.1.9")],
          wg0: [ipv4("10.8.0.1")],
          en5: [ipv4("169.254.1.2")],
          eth0: [ipv6("fe80::1"), ipv6("febf::2"), ipv4(LAN_ADDRESS)],
        };
        const targets = yield* resolveTargets({
          sshd: {
            ipv4: false,
            ipv6: false,
            listeningHosts: new Set([
              "172.17.0.1",
              "172.18.0.1",
              "192.168.122.1",
              "100.64.1.2",
              "100.64.1.9",
              "10.8.0.1",
              "169.254.1.2",
              "fe80::1",
              "febf::2",
            ]),
          },
          tailscale: { status: noTailscale, prefs: noTailscale },
          hostname: "bb-1",
          username: "oni-user",
          interfaces,
        });
        expect(targets).toEqual([]);
      }),
  );

  it.effect("advertises only the tailnet target when sshd binds only Tailscale IPv4 or IPv6", () =>
    Effect.gen(function* () {
      const ipv4OnlyTargets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false, tailnet: true },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
        username: "oni-user",
        interfaces: {
          tailscale0: [ipv4("100.64.1.2")],
          eth0: [ipv4(LAN_ADDRESS)],
        },
      });
      expect(ipv4OnlyTargets).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net", username: "oni-user" },
      ]);

      const ipv6OnlyTargets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false, listeningHosts: new Set(["fd7a:115c:a1e0::1"]) },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
        username: "oni-user",
        interfaces: {
          utun4: [ipv6("fd7a:115c:a1e0::1")],
          eth0: [ipv4(LAN_ADDRESS)],
        },
      });
      expect(ipv6OnlyTargets).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net", username: "oni-user" },
      ]);
    }),
  );

  it.effect(
    "skips Windows host-only adapters while keeping host bridges and routable IPv6 for mDNS",
    () =>
      Effect.gen(function* () {
        const noTailscale = { exitCode: 1, stdout: "" };
        const windowsTargets = yield* resolveTargets({
          platform: "win32",
          sshd: { ipv4: false, ipv6: false, listeningHosts: new Set(["192.168.56.1"]) },
          tailscale: { status: noTailscale, prefs: noTailscale },
          hostname: "win-box",
          username: "oni-user",
          interfaces: {
            "Ethernet 2": [ipv4("192.168.56.1", { mac: "0a:00:27:00:00:0a" })],
          },
        });
        expect(windowsTargets).toEqual([]);

        const ipv6Targets = yield* resolveTargets({
          sshd: { ipv4: false, ipv6: false, listeningHosts: new Set(["2001:db8::5"]) },
          tailscale: { status: noTailscale, prefs: noTailscale },
          hostname: "bb-1",
          username: "oni-user",
          interfaces: { "br-lan": [ipv6("2001:db8::5")] },
        });
        expect(ipv6Targets).toEqual([{ kind: "mdns", host: "bb-1.local", username: "oni-user" }]);
      }),
  );

  it.effect("does not dial SSH on a VPN tunnel address", () =>
    Effect.gen(function* () {
      const noTailscale = { exitCode: 1, stdout: "" };
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false, lan: true },
        tailscale: { status: noTailscale, prefs: noTailscale },
        hostname: "bb-1",
        username: "oni-user",
        interfaces: {
          ...DEFAULT_INTERFACES,
          zscaler0: [ipv6(VPN_TUNNEL_ADDRESS, { mac: "00:00:00:00:00:00" })],
        },
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local", username: "oni-user" }]);
    }),
  );
});
