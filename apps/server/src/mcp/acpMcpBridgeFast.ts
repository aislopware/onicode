// Relays JSON-RPC verbatim without Effect: agy spawns one per session and keeps it for hours.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeModule from "node:module";
import type * as NodeStream from "node:stream";

import {
  AGY_PLUGIN_BRIDGE,
  MCP_BRIDGE_GENERATION_HEADER,
  MCP_BRIDGE_HEADER,
} from "@onicode/provider-core/server/mcpSession";
import { responsePayloadsAsync } from "@onicode/shared/mcpSse";
import type * as Undici from "undici";

import { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } from "../outboundHttp.ts";

/** agy waits up to an hour for a tool; undici's own five-minute timeouts must not cut it first. */
const PLUGIN_DISPATCHER_OPTIONS = { headersTimeout: 0, bodyTimeout: 0 } as const;

export type BridgeDispatcherFactory = (
  options: typeof PLUGIN_DISPATCHER_OPTIONS,
) => Undici.Dispatcher;

export type BunFetchRequestInit = NonNullable<Parameters<typeof fetch>[1]> & {
  readonly timeout?: boolean | number;
  readonly proxy?: string | false;
};

export type BridgeFetch = (
  input: Parameters<typeof fetch>[0],
  init?: BunFetchRequestInit,
) => Promise<Response>;

export interface RunAcpMcpBridgeOptions {
  readonly dispatcherFactory?: BridgeDispatcherFactory;
  /** Overrides Bun runtime detection in tests. Defaults to `typeof process.versions.bun === "string"`. */
  readonly isBun?: boolean;
  /** Overrides global `fetch` in tests. */
  readonly fetch?: BridgeFetch;
}

const isBunRuntime = (versions: NodeJS.ProcessVersions = process.versions): boolean =>
  typeof (versions as { readonly bun?: unknown }).bun === "string";

type JsonRpcId = string | number;

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

const asEnvelope = (value: unknown): JsonRpcEnvelope | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRpcEnvelope)
    : undefined;

const asId = (value: unknown): JsonRpcId | undefined =>
  typeof value === "string" || typeof value === "number" ? value : undefined;

const protocolVersionOf = (entry: unknown): string | undefined => {
  const result = asEnvelope(asEnvelope(entry)?.result);
  const version =
    result === undefined ? undefined : (result as { protocolVersion?: unknown }).protocolVersion;
  return typeof version === "string" && version.length > 0 ? version : undefined;
};

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

type Post = (
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<Response>;

/** Resolves with the process exit code once stdin ends or fails. */
export async function runAcpMcpBridge(
  env: NodeJS.ProcessEnv,
  stdin: NodeStream.Readable,
  stdout: NodeStream.Writable,
  dispatcherFactoryOrOptions?: BridgeDispatcherFactory | RunAcpMcpBridgeOptions,
): Promise<number> {
  const options: RunAcpMcpBridgeOptions =
    typeof dispatcherFactoryOrOptions === "function"
      ? { dispatcherFactory: dispatcherFactoryOrOptions }
      : (dispatcherFactoryOrOptions ?? {});
  const useBunFetch = options.isBun ?? isBunRuntime();
  const fetchImpl: BridgeFetch = options.fetch ?? fetch;
  const endpoint = env.ONICODE_ACP_MCP_ENDPOINT;
  const authorization = env.ONICODE_ACP_MCP_AUTHORIZATION;
  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(
      "acp-mcp-bridge requires ONICODE_ACP_MCP_ENDPOINT and ONICODE_ACP_MCP_AUTHORIZATION.\n",
    );
    return 2;
  }
  const plugin = env.ONICODE_ACP_MCP_ROUTE === "plugin";
  // Session-route, sign-in and disposable agy processes also scan the plugin; only the one
  // Onicode spawned for it may list Onicode's tools, or agy shows them twice.
  if (plugin && env.ONICODE_ACP_MCP_PLUGIN !== "1") return 2;

  const generation = env.ONICODE_ACP_MCP_GENERATION;
  const fixedHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization,
    ...(plugin ? { [MCP_BRIDGE_HEADER]: AGY_PLUGIN_BRIDGE } : {}),
    ...(plugin && generation !== undefined && generation.length > 0
      ? { [MCP_BRIDGE_GENERATION_HEADER]: generation }
      : {}),
  };

  let dispatcher: Undici.Dispatcher | undefined;
  let post: Post = (body, headers, signal) =>
    fetchImpl(endpoint, {
      method: "POST",
      headers,
      body,
      signal,
      ...(useBunFetch ? { proxy: false } : {}),
    });
  if (plugin) {
    if (useBunFetch) {
      // Bun stubs undici and ignores headersTimeout: 0; native fetch needs timeout: false so
      // hour-long tool calls are not cut at Bun's five-minute default idle timeout, and
      // proxy: false so ambient HTTP_PROXY/ALL_PROXY never hijack the local Onicode MCP endpoint.
      post = (body, headers, signal) =>
        fetchImpl(endpoint, {
          method: "POST",
          headers,
          body,
          signal,
          timeout: false,
          proxy: false,
        });
    } else {
      // undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
      const undici = NodeModule.createRequire(import.meta.url)("undici") as typeof Undici;
      const pluginDispatcher = (
        options.dispatcherFactory ?? ((dispatcherOptions) => new undici.Agent(dispatcherOptions))
      )(PLUGIN_DISPATCHER_OPTIONS);
      dispatcher = pluginDispatcher;
      // Node's global fetch runs its internal undici copy, which ignores an npm dispatcher.
      post = (body, headers, signal) =>
        undici.fetch(endpoint, {
          method: "POST",
          headers,
          body,
          signal,
          dispatcher: pluginDispatcher,
        }) as unknown as Promise<Response>;
    }
  }

  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let closed = false;
  const controllers = new Set<AbortController>();
  const inFlight = new Map<JsonRpcId, AbortController>();

  const write = (message: unknown) => {
    if (!closed) stdout.write(`${JSON.stringify(message)}\n`);
  };
  const writeError = (id: unknown, message: string, code = -32603) =>
    write({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  const forward = async (line: string, requestId: JsonRpcId | undefined): Promise<void> => {
    const controller = new AbortController();
    controllers.add(controller);
    if (requestId !== undefined) inFlight.set(requestId, controller);
    try {
      const response = await post(
        line,
        {
          ...fixedHeaders,
          ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
          ...(protocolVersion === undefined ? {} : { "mcp-protocol-version": protocolVersion }),
        },
        controller.signal,
      );
      sessionId = response.headers.get("mcp-session-id") ?? sessionId;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (requestId !== undefined) {
          writeError(requestId, `Onicode MCP endpoint responded with HTTP ${response.status}.`);
        }
        return;
      }
      for await (const payload of responsePayloadsAsync(response)) {
        for (const entry of Array.isArray(payload) ? payload : [payload]) {
          protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
          write(entry);
        }
      }
    } catch (cause) {
      // A cancelled request gets no answer, as MCP asks of a receiver.
      if (requestId !== undefined && !controller.signal.aborted) {
        writeError(requestId, `Onicode MCP bridge request failed: ${errorMessage(cause)}`);
      }
    } finally {
      controllers.delete(controller);
      if (requestId !== undefined && inFlight.get(requestId) === controller) {
        inFlight.delete(requestId);
      }
    }
  };

  // Only the handshake is ordered. A client response bypasses it, so an answer the server awaits
  // during `initialize` cannot deadlock it; other requests wait for it, then run concurrently.
  let barrier: Promise<void> = Promise.resolve();
  let barrierPending = false;

  const dispatch = (line: string) => {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeError(null, "Parse error", -32700);
      return;
    }
    const envelope = asEnvelope(parsed);
    if (envelope === undefined) return;
    const isClientResponse =
      envelope.id !== undefined && ("result" in envelope || "error" in envelope);
    if (isClientResponse) {
      void forward(line, undefined);
      return;
    }
    const requestId = typeof envelope.method === "string" ? asId(envelope.id) : undefined;
    if (envelope.method === "initialize" || envelope.method === "notifications/initialized") {
      const handshake = barrier.then(() => forward(line, requestId));
      barrier = handshake;
      barrierPending = true;
      void handshake.then(() => {
        if (barrier === handshake) barrierPending = false;
      });
      return;
    }
    if (envelope.method === "notifications/cancelled") {
      const params = asEnvelope(envelope.params) as { readonly requestId?: unknown } | undefined;
      const cancelled = asId(params?.requestId);
      if (cancelled !== undefined) inFlight.get(cancelled)?.abort();
    }
    if (barrierPending) void barrier.then(() => forward(line, requestId));
    else void forward(line, requestId);
  };

  const decoder = new TextDecoder();
  let pending = "";
  // Splits on "\n" only: U+2028 and U+2029, which JSON.stringify leaves raw, stay inside a message.
  const take = (text: string) => {
    pending += text;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      dispatch(line.endsWith("\r") ? line.slice(0, -1) : line);
      newline = pending.indexOf("\n");
    }
  };

  await new Promise<void>((resolve) => {
    const finish = () => {
      if (closed) return;
      closed = true;
      stdin.off("data", onData);
      for (const controller of controllers) controller.abort();
      resolve();
    };
    const onData = (chunk: Buffer | string) => {
      take(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
    };
    stdin.on("data", onData);
    stdin.once("end", finish);
    stdin.once("close", finish);
    stdin.once("error", finish);
  });
  await dispatcher?.destroy().catch(() => undefined);
  return 0;
}

/** The `acp-mcp-bridge` command, dispatched by `bin.ts` before the CLI module graph loads. */
export async function runAcpMcpBridgeCli(): Promise<void> {
  if (!isBunRuntime()) {
    ignoreMacosTypeOfServiceEinval();
    extendConnectionAttemptTimeout();
  }
  process.once("SIGTERM", () => process.stdin.destroy());
  const code = await runAcpMcpBridge(process.env, process.stdin, process.stdout);
  process.exitCode = code;
  // Aborted sockets and the stdin handle must not hold the process past the client.
  if (code === 0) process.exit();
}
