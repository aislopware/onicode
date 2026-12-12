#!/usr/bin/env bun
// oxlint-disable effecttsgo/node-builtin-import -- Standalone AOT binary smoke script runs directly under Bun or Node outside Effect.
// oxlint-disable effecttsgo/global-console -- Standalone smoke script reports step progress to stdout/stderr.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

interface SmokeCliArgs {
  readonly bin: string;
  readonly maxStartupMs: number;
}

const parseArgs = (argv: ReadonlyArray<string>): SmokeCliArgs => {
  let bin: string | undefined;
  let maxStartupMs = 200;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--bin") {
      bin = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--max-startup-ms") {
      maxStartupMs = Number(argv[i + 1] ?? "200");
      i += 1;
    } else if (arg.startsWith("--max-startup-ms=")) {
      maxStartupMs = Number(arg.slice("--max-startup-ms=".length));
    } else {
      throw new Error(`Unknown argument '${arg}'`);
    }
  }
  if (bin === undefined || bin.trim().length === 0) {
    throw new Error("Usage: bun apps/farm/test/aot.smoke.ts --bin <path-to-farm-binary>");
  }
  return { bin: NodePath.resolve(bin), maxStartupMs };
};

const assert = (condition: boolean, message: string): void => {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
};

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const allocateFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        server.close(() => reject(new Error("Could not determine ephemeral port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });

const httpRequest = (opts: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly token?: string;
  readonly body?: unknown;
}): Promise<{ readonly status: number; readonly text: string }> =>
  new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {};
    if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));
    }
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });

const buildProxyV2Ipv4Header = (
  srcIp: readonly [number, number, number, number],
  dstIp: readonly [number, number, number, number],
  srcPort: number,
  dstPort: number,
): Buffer => {
  const sig = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
  const meta = Buffer.alloc(16);
  meta[0] = 0x21;
  meta[1] = 0x11;
  meta.writeUInt16BE(12, 2);
  meta[4] = srcIp[0];
  meta[5] = srcIp[1];
  meta[6] = srcIp[2];
  meta[7] = srcIp[3];
  meta[8] = dstIp[0];
  meta[9] = dstIp[1];
  meta[10] = dstIp[2];
  meta[11] = dstIp[3];
  meta.writeUInt16BE(srcPort, 12);
  meta.writeUInt16BE(dstPort, 14);
  return Buffer.concat([sig, meta]);
};

const encodeWsClientTextFrame = (text: string): Buffer => {
  const payload = Buffer.from(text, "utf8");
  const mask = NodeCrypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i]! ^ mask[i % 4]!;
  }
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
};

const encodeWsClientPongFrame = (payload: Buffer): Buffer => {
  const mask = NodeCrypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i]! ^ mask[i % 4]!;
  }
  const header = Buffer.from([0x8a, 0x80 | payload.length]);
  return Buffer.concat([header, mask, masked]);
};

interface MinimalWsClient {
  readonly sendJson: (msg: unknown) => void;
  readonly close: () => void;
}

const connectRawWebSocket = (opts: {
  readonly port: number;
  readonly path: string;
  readonly token: string;
  readonly proxyHeader?: Buffer;
  readonly onText: (text: string) => void;
}): Promise<MinimalWsClient> =>
  new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port: opts.port });
    const key = NodeCrypto.randomBytes(16).toString("base64");
    let upgraded = false;
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const drainFrames = (): void => {
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const maskBytes = buf.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i++) {
            payload[i] = payload[i]! ^ maskBytes[i % 4]!;
          }
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 0x1) {
          opts.onText(payload.toString("utf8"));
        } else if (opcode === 0x9) {
          socket.write(encodeWsClientPongFrame(payload));
        } else if (opcode === 0x8) {
          socket.end();
          return;
        }
      }
    };

    socket.once("error", (err) => {
      if (!upgraded) reject(err);
    });

    socket.on("connect", () => {
      if (opts.proxyHeader !== undefined) {
        socket.write(opts.proxyHeader);
      }
      const req = [
        `GET ${opts.path} HTTP/1.1`,
        `Host: 127.0.0.1:${opts.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        `Authorization: Bearer ${opts.token}`,
        "",
        "",
      ].join("\r\n");
      socket.write(req);
    });

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const head = buf.subarray(0, headerEnd).toString("utf8");
        buf = buf.subarray(headerEnd + 4);
        if (!head.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          reject(new Error(`WebSocket upgrade rejected: ${head.split("\r\n")[0]}`));
          return;
        }
        upgraded = true;
        resolve({
          sendJson: (msg) => {
            if (!socket.destroyed) {
              socket.write(encodeWsClientTextFrame(JSON.stringify(msg)));
            }
          },
          close: () => {
            if (!socket.destroyed) socket.end();
          },
        });
      }
      drainFrames();
    });
  });

const sendProxyV2HttpGet = (
  port: number,
  path: string,
  token: string,
  srcIp: readonly [number, number, number, number],
): Promise<{ readonly statusLine: string; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    const chunks: Array<Buffer> = [];
    socket.once("error", reject);
    socket.on("connect", () => {
      socket.write(buildProxyV2Ipv4Header(srcIp, [127, 0, 0, 1], 45_123, port));
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${token}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
      );
    });
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const sep = raw.indexOf("\r\n\r\n");
      const head = sep >= 0 ? raw.slice(0, sep) : raw;
      const body = sep >= 0 ? raw.slice(sep + 4) : "";
      resolve({ statusLine: head.split("\r\n")[0] ?? "", body });
    });
  });

const measureSyncRun = (bin: string, args: ReadonlyArray<string>) => {
  const t0 = performance.now();
  const res = NodeChildProcess.spawnSync(bin, args, { encoding: "utf8" });
  const elapsedMs = performance.now() - t0;
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    elapsedMs,
  };
};

const waitUntil = async (
  label: string,
  fn: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await fn()) return;
    await NodeTimersPromises.setTimeout(50);
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

const openSseCollector = (port: number, token: string) => {
  const events: Array<{ readonly event: string; readonly data: string }> = [];
  let buffer = "";
  let currentEvent = "message";
  let currentData = "";

  const req = NodeHttp.request({
    host: "127.0.0.1",
    port,
    method: "GET",
    path: "/v1/events",
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
  });

  const connected = new Promise<void>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      const statusCode = Number(res.statusCode ?? 0);
      if (statusCode !== 200) {
        reject(new Error(`SSE /v1/events returned status ${statusCode}`));
        return;
      }
      resolve();
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl < 0) break;
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line.length === 0) {
            if (currentData.length > 0) {
              events.push({ event: currentEvent, data: currentData });
              currentEvent = "message";
              currentData = "";
            }
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            const part = line.slice("data:".length).trim();
            currentData = currentData.length > 0 ? `${currentData}\n${part}` : part;
          }
        }
      });
    });
  });
  req.end();

  return {
    connected,
    events,
    close: () => req.destroy(),
  };
};

async function runSmoke(): Promise<void> {
  const { bin, maxStartupMs } = parseArgs(process.argv.slice(2));
  assert(NodeFS.existsSync(bin), `binary does not exist at ${bin}`);

  // Warm the OS page cache / macOS dyld once before asserting sub-200ms startup.
  measureSyncRun(bin, ["--version"]);

  const ver = measureSyncRun(bin, ["--version"]);
  assert(ver.status === 0, `farm --version exited ${ver.status}: ${ver.stderr}`);
  assert(/^farm \d+\.\d+\.\d+/.test(ver.stdout.trim()), `unexpected version: ${ver.stdout.trim()}`);
  assert(
    ver.elapsedMs < maxStartupMs,
    `farm --version took ${ver.elapsedMs.toFixed(1)}ms (limit ${maxStartupMs}ms)`,
  );

  const help = measureSyncRun(bin, ["--help"]);
  assert(help.status === 0, `farm --help exited ${help.status}: ${help.stderr}`);
  assert(help.stdout.includes("lease") && help.stdout.includes("hub"), "help missing subcommands");
  assert(
    help.elapsedMs < maxStartupMs,
    `farm --help took ${help.elapsedMs.toFixed(1)}ms (limit ${maxStartupMs}ms)`,
  );
  console.log(
    `[smoke] startup ok: --version ${ver.elapsedMs.toFixed(1)}ms, --help ${help.elapsedMs.toFixed(1)}ms`,
  );

  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "farm-aot-smoke-"));
  const listenPort = await allocateFreePort();
  const proxyPort = await allocateFreePort();
  const adminToken = NodeCrypto.randomBytes(24).toString("hex");
  const agentToken = NodeCrypto.randomBytes(24).toString("hex");
  const proxyAgentToken = NodeCrypto.randomBytes(24).toString("hex");

  const dbPath = NodePath.join(tmpDir, "farm.db");
  const hubTomlPath = NodePath.join(tmpDir, "hub.toml");
  const hubToml = [
    `listen = "127.0.0.1:${listenPort}"`,
    `proxy_listen = "127.0.0.1:${proxyPort}"`,
    `db = ${JSON.stringify(dbPath)}`,
    "tailnet_only = false",
    "",
    "[[agent]]",
    'id = "smoke-agent"',
    `token_sha256 = ${JSON.stringify(sha256Hex(agentToken))}`,
    "",
    "[[agent]]",
    'id = "smoke-proxy-agent"',
    `token_sha256 = ${JSON.stringify(sha256Hex(proxyAgentToken))}`,
    "",
    "[[token]]",
    'name = "smoke-admin"',
    `sha256 = ${JSON.stringify(sha256Hex(adminToken))}`,
    "admin = true",
    'role = "admin"',
    "max_leases = 10",
    "max_minutes = 60",
    "",
  ].join("\n");
  NodeFS.writeFileSync(hubTomlPath, hubToml, "utf8");

  const hubProc = NodeChildProcess.spawn(bin, ["hub", "serve", "--config", hubTomlPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let hubStderr = "";
  hubProc.stderr.on("data", (chunk: Buffer) => {
    hubStderr += chunk.toString("utf8");
  });

  let agentWs: MinimalWsClient | undefined;
  let proxyWs: MinimalWsClient | undefined;
  let sse: ReturnType<typeof openSseCollector> | undefined;

  try {
    await waitUntil("hub /healthz", async () => {
      if (hubProc.exitCode !== null) {
        throw new Error(`hub exited early (${hubProc.exitCode}): ${hubStderr}`);
      }
      try {
        const r = await httpRequest({ port: listenPort, method: "GET", path: "/healthz" });
        return r.status === 200 && r.text.trim() === "ok";
      } catch {
        return false;
      }
    });

    const who = await httpRequest({
      port: listenPort,
      method: "GET",
      path: "/v1/whoami",
      token: adminToken,
    });
    assert(who.status === 200, `/v1/whoami failed: ${who.status} ${who.text}`);
    const whoJson = JSON.parse(who.text) as { readonly principal: string; readonly admin: boolean };
    assert(whoJson.principal === "token:smoke-admin" && whoJson.admin, "unexpected whoami payload");

    const proxyHttp = await sendProxyV2HttpGet(
      proxyPort,
      "/v1/whoami",
      adminToken,
      [100, 64, 1, 2],
    );
    assert(proxyHttp.statusLine.includes("200"), `PROXY v2 HTTP failed: ${proxyHttp.statusLine}`);
    const proxyWho = JSON.parse(proxyHttp.body) as { readonly ip: string };
    assert(proxyWho.ip === "100.64.1.2", `PROXY v2 IP mismatch: got ${proxyWho.ip}`);

    proxyWs = await connectRawWebSocket({
      port: proxyPort,
      path: "/agent/connect",
      token: proxyAgentToken,
      proxyHeader: buildProxyV2Ipv4Header([100, 64, 1, 3], [127, 0, 0, 1], 45_124, proxyPort),
      onText: () => {},
    });
    proxyWs.sendJson({
      type: "hello",
      agent_id: "smoke-proxy-agent",
      hostname: "proxy-host",
      version: "0.5.0",
      capabilities: {
        adb: false,
        agent_device: false,
        stream: false,
        mjpeg: false,
        screenshot: false,
      },
      catalog: [],
    });
    proxyWs.close();
    console.log("[smoke] PROXY v2 HTTP + WS ok");

    agentWs = await connectRawWebSocket({
      port: listenPort,
      path: "/agent/connect",
      token: agentToken,
      onText: (raw) => {
        const msg = JSON.parse(raw) as { readonly type?: string; readonly lease_id?: string };
        if (msg.type === "lease_start" && typeof msg.lease_id === "string") {
          agentWs?.sendJson({
            type: "lease_ready",
            lease_id: msg.lease_id,
            ok: true,
            error: null,
            agent_device_token: null,
          });
        }
      },
    });
    agentWs.sendJson({
      type: "hello",
      agent_id: "smoke-agent",
      hostname: "smoke-host",
      version: "0.5.0",
      capabilities: {
        adb: true,
        agent_device: false,
        stream: false,
        mjpeg: false,
        screenshot: true,
      },
      catalog: [],
    });
    agentWs.sendJson({
      type: "inventory",
      devices: [
        {
          id: "smoke-android-1",
          platform: "android",
          kind: "real",
          driver: "android-usb",
          serial: "SMOKE001",
          model: "Pixel 9",
          name: "Smoke Pixel",
          os_version: "15",
          state: "ready",
          tags: ["smoke"],
          capabilities: {
            adb: true,
            agent_device: false,
            stream: false,
            mjpeg: false,
            screenshot: true,
          },
          props: {},
        },
      ],
      catalog: [],
    });

    await waitUntil("fake agent device online", async () => {
      const r = await httpRequest({
        port: listenPort,
        method: "GET",
        path: "/v1/devices",
        token: adminToken,
      });
      if (r.status !== 200) return false;
      const list = JSON.parse(r.text) as ReadonlyArray<{
        readonly id: string;
        readonly online: boolean;
      }>;
      return list.some((d) => d.id === "smoke-android-1" && d.online);
    });

    sse = openSseCollector(listenPort, adminToken);
    await sse.connected;

    const created = await httpRequest({
      port: listenPort,
      method: "POST",
      path: "/v1/leases",
      token: adminToken,
      body: { device: "smoke-android-1", minutes: 5, agent_device: false },
    });
    assert(
      created.status === 200 || created.status === 201,
      `POST /v1/leases failed: ${created.status} ${created.text}`,
    );
    const createdLease = JSON.parse(created.text) as {
      readonly id: string;
      readonly device_id: string;
    };
    assert(createdLease.device_id === "smoke-android-1", "unexpected leased device");

    await waitUntil("SSE lease_changed event", async () =>
      sse!.events.some((ev) => ev.event === "lease_changed" && ev.data.includes(createdLease.id)),
    );

    const released = await httpRequest({
      port: listenPort,
      method: "DELETE",
      path: `/v1/leases/${createdLease.id}`,
      token: adminToken,
    });
    assert(
      released.status === 200 || released.status === 204,
      `DELETE lease failed: ${released.status}`,
    );
    console.log("[smoke] HTTP + SSE + lease create/release ok");
  } finally {
    sse?.close();
    agentWs?.close();
    proxyWs?.close();
    if (hubProc.exitCode === null) {
      hubProc.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => hubProc.once("exit", () => resolve())),
        NodeTimersPromises.setTimeout(5_000),
      ]);
      if (hubProc.exitCode === null) hubProc.kill("SIGKILL");
    }
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runSmoke().catch((err) => {
  const detail = (err instanceof Error ? (err.stack ?? err.message) : String(err)).replace(
    /[\r\n]+/g,
    " | ",
  );
  console.error(`[smoke] FAILED: ${detail}`);
  process.exit(1);
});
