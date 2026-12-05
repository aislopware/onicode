// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import { mcpToolSession, runAcpMcpCliFastPath } from "./AcpMcpStdioBridge.ts";

function pendingFetch(started: Deferred.Deferred<AbortSignal | undefined>) {
  return (_url: string, init?: RequestInit): Promise<Response> => {
    Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
    return new Promise(() => {});
  };
}

describe("AcpMcpStdioBridge", () => {
  it("prints structured results once in the terminal while retaining other content and errors", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      ONICODE_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      ONICODE_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const structuredContent = { taskId: "task-1", status: "failed" };
    const explanation = { type: "text", text: "The command failed." };
    const image = { type: "image", data: "image-data", mimeType: "image/png" };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, explanation, image],
      isError: true,
    };
    using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : result,
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    });
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await runAcpMcpCliFastPath("acp-mcp-call", ["task_status", '{"taskId":"task-1"}']);

    expect(output).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ ...result, content: [explanation, image] })}\n`,
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:1/mcp",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("reads the arguments from stdin when given -", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      ONICODE_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      ONICODE_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const calls: Array<unknown> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as {
        id?: string;
        method: string;
        params?: unknown;
      };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (message.method === "tools/call") calls.push(message.params);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [] },
      });
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from(['{"task":"say \\"hi\\"",', '"mode":"async"}\r\n']) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-call", ["delegate_task", "-"]);

    expect(calls).toEqual([
      { name: "delegate_task", arguments: { task: 'say "hi"', mode: "async" } },
    ]);
  });

  it.effect("aborts the pending fetch when a tool call is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const fiber = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "onicode-acp-cli",
        fetchImplementation: pendingFetch(started),
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
        Effect.forkChild,
      );

      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("answers a server ping that arrives before the tool result on its SSE stream", () =>
    Effect.gen(function* () {
      const sent: Array<{ id?: unknown; method?: string; result?: unknown }> = [];
      const result = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "onicode-acp-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(message);
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            );
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          const ping = { jsonrpc: "2.0", id: "server-ping", method: "ping" };
          const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
          return new Response(
            `data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
      );

      expect(result).toEqual({ content: [] });
      expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    }),
  );
});
