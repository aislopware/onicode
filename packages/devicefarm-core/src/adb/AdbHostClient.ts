import * as NodeNet from "node:net";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ByteChannel from "./ByteChannel.ts";

export interface AdbServerAddress {
  readonly host: string;
  readonly port: number;
}

export const SHARED_ADB_PORT = 5037;

export const DEFAULT_ADB_SERVER: AdbServerAddress = { host: "127.0.0.1", port: SHARED_ADB_PORT };

export const formatAdbServerAddress = (address: AdbServerAddress): string =>
  address.host.includes(":")
    ? `[${address.host}]:${address.port}`
    : `${address.host}:${address.port}`;

/** Parses `host:port` or `[ipv6]:port` (as in `FARM_ADB_SERVER`), falling back to the shared server. */
export const parseAdbServerAddress = (raw: string | undefined): AdbServerAddress => {
  const value = raw?.trim() ?? "";
  const match = /^(?:\[([^[\]]+)\]|([^[\]:]+)):(\d{1,5})$/.exec(value);
  const host = match?.[1] ?? match?.[2];
  const port = match?.[3] === undefined ? Number.NaN : Number(match[3]);
  if (host === undefined || host === "" || !(port > 0 && port <= 0xffff)) {
    return DEFAULT_ADB_SERVER;
  }
  return { host, port };
};

export const localAdbServer = (port: number): AdbServerAddress => ({ host: "127.0.0.1", port });

export class AdbConnectError extends Schema.TaggedError<AdbConnectError>()("AdbConnectError", {
  host: Schema.String,
  port: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not connect to the adb server at ${this.host}:${this.port}.`;
  }
}

export class AdbRequestError extends Schema.TaggedError<AdbRequestError>()("AdbRequestError", {
  request: Schema.String,
  status: Schema.Literals(["fail", "unexpected", "malformed"]),
  reply: Schema.String,
}) {
  override get message(): string {
    return this.status === "fail"
      ? `adb: ${this.request}: ${this.reply}`
      : `adb: ${this.request}: unexpected reply ${JSON.stringify(this.reply)}`;
  }
}

export type AdbError =
  | AdbConnectError
  | AdbRequestError
  | ByteChannel.ByteChannelError
  | ByteChannel.ByteChannelEof;

const ascii = new TextEncoder();
const lossy = new TextDecoder();
const MAX_REPLY_CHARS = 512;

const bounded = (text: string) =>
  text.length > MAX_REPLY_CHARS ? `${text.slice(0, MAX_REPLY_CHARS)}…` : text;

export const encodeRequest = (request: string): Uint8Array => {
  const body = ascii.encode(request);
  return ascii.encode(`${body.length.toString(16).padStart(4, "0")}${request}`);
};

/** A TCP connection to an adb server; the socket is destroyed when the scope closes. */
export const connect = Effect.fn("AdbHostClient.connect")(function* (address: AdbServerAddress) {
  const socket = yield* Effect.callback<NodeNet.Socket, AdbConnectError>((resume) => {
    const candidate = NodeNet.connect({
      host: address.host,
      port: address.port,
      allowHalfOpen: true,
    });
    const onError = (cause: unknown) => {
      candidate.destroy();
      resume(Effect.fail(new AdbConnectError({ host: address.host, port: address.port, cause })));
    };
    candidate.once("error", onError);
    candidate.once("connect", () => {
      candidate.off("error", onError);
      candidate.setNoDelay(true);
      resume(Effect.succeed(candidate));
    });
    return Effect.sync(() => candidate.destroy());
  });
  return yield* ByteChannel.fromDuplex(socket);
});

export const readHexString = Effect.fn("AdbHostClient.readHexString")(function* (
  channel: ByteChannel.ByteChannel,
  request: string,
) {
  const header = lossy.decode(yield* channel.readExact(4));
  if (!/^[0-9a-fA-F]{4}$/.test(header)) {
    return yield* new AdbRequestError({ request, status: "malformed", reply: header });
  }
  return lossy.decode(yield* channel.readExact(Number.parseInt(header, 16)));
});

/** Sends one host request and checks the `OKAY`/`FAIL` status. */
export const request = Effect.fn("AdbHostClient.request")(function* (
  channel: ByteChannel.ByteChannel,
  body: string,
) {
  yield* channel.write(encodeRequest(body));
  const status = lossy.decode(yield* channel.readExact(4));
  if (status === "OKAY") return;
  if (status === "FAIL") {
    const reply = yield* readHexString(channel, body).pipe(Effect.orElseSucceed(() => ""));
    return yield* new AdbRequestError({ request: body, status: "fail", reply: bounded(reply) });
  }
  return yield* new AdbRequestError({ request: body, status: "unexpected", reply: status });
});

/** A host request answered by one length-prefixed string, such as `host:devices`. */
export const hostQuery = Effect.fn("AdbHostClient.hostQuery")(function* (
  address: AdbServerAddress,
  body: string,
) {
  const channel = yield* connect(address);
  yield* request(channel, body);
  return yield* readHexString(channel, body);
}, Effect.scoped);

/** A stream to a device service through the adb server; closed with the scope. */
export const openService = Effect.fn("AdbHostClient.openService")(function* (
  address: AdbServerAddress,
  serial: string,
  service: string,
) {
  const channel = yield* connect(address);
  yield* request(channel, `host:transport:${serial}`);
  yield* request(channel, service);
  return channel;
});

/** Runs a raw (no pty) command on the device and collects its stdout. */
export const execOut = Effect.fn("AdbHostClient.execOut")(function* (
  address: AdbServerAddress,
  serial: string,
  command: string,
) {
  const channel = yield* openService(address, serial, `exec:${command}`);
  return yield* channel.readToEnd;
}, Effect.scoped);

export const shell = Effect.fn("AdbHostClient.shell")(function* (
  address: AdbServerAddress,
  serial: string,
  command: string,
) {
  return lossy.decode(yield* execOut(address, serial, command)).trim();
});

export const parseDeviceList = (text: string): ReadonlyArray<readonly [string, string]> =>
  text.split("\n").flatMap((line) => {
    const [serial, state] = line.trim().split(/\s+/);
    return serial === undefined || serial === "" || state === undefined
      ? []
      : [[serial, state] as const];
  });

export const devices = Effect.fn("AdbHostClient.devices")(function* (address: AdbServerAddress) {
  return parseDeviceList(yield* hostQuery(address, "host:devices"));
});

export const features = (address: AdbServerAddress, serial: string) =>
  hostQuery(address, `host-serial:${serial}:features`);

/** Calls `onSnapshot` with the full `host:devices` text on every change until the server closes. */
export const trackDevices = Effect.fn("AdbHostClient.trackDevices")(function* (
  address: AdbServerAddress,
  onSnapshot: (text: string) => Effect.Effect<void>,
) {
  const channel = yield* connect(address);
  yield* request(channel, "host:track-devices");
  return yield* Effect.forever(
    Effect.flatMap(readHexString(channel, "host:track-devices"), onSnapshot),
  );
}, Effect.scoped);

/** Opens `service` and drains it until the device closes it, for at most `timeout`. */
export const runToEnd = Effect.fn("AdbHostClient.runToEnd")(function* (
  address: AdbServerAddress,
  serial: string,
  service: string,
  timeout: Duration.Input = Duration.seconds(2),
) {
  const channel = yield* openService(address, serial, service);
  yield* channel.readToEnd.pipe(Effect.timeoutOption(timeout));
}, Effect.scoped);

/** Announces an emulator's adb port to a server started with `ADB_EMU=0`. */
export const registerEmulator = Effect.fn("AdbHostClient.registerEmulator")(function* (
  address: AdbServerAddress,
  emulatorAdbPort: number,
) {
  const channel = yield* connect(address);
  yield* request(channel, `host:emulator:${emulatorAdbPort}`);
}, Effect.scoped);

/** Whether something accepts TCP connections on the address. */
export const isListening = (address: AdbServerAddress): Effect.Effect<boolean> =>
  connect(address).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.scoped,
  );
