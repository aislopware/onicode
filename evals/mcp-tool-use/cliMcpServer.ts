// oxlint-disable effecttsgo/node-builtin-import -- standalone stdio MCP bridge script runs directly under Node
/**
 * A stand-in for Onicode's MCP server that a real CLI connects to: it lists the tools Onicode would
 * list to the thread and answers each call through the eval's own world. JSON-RPC over plain HTTP
 * POST (streamable HTTP without streams), which Claude Code and agy both accept.
 */
import * as NodeHttp from "node:http";

export interface StubTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface StubCallResult {
  readonly text: string;
  readonly isError: boolean;
}

export interface StubServer {
  readonly url: string;
  readonly close: () => Promise<void>;
}

/** The same server also takes the zsh shim's commands at `/shell`, so agy needs one port only. */
export interface StubHandlers {
  readonly tools: () => ReadonlyArray<StubTool>;
  readonly call: (name: string, args: unknown) => Promise<StubCallResult>;
  readonly shell?: (request: unknown) => Promise<unknown>;
}

const readBody = async (request: NodeHttp.IncomingMessage) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
};

export const startStubServer = async (handlers: StubHandlers): Promise<StubServer> => {
  const server = NodeHttp.createServer((request, response) => {
    const send = (status: number, value?: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    if (request.method === "DELETE") return send(200);
    if (request.method !== "POST") return send(405);
    void readBody(request).then(
      async (body) => {
        const message = JSON.parse(body) as {
          readonly id?: number | string;
          readonly method?: string;
          readonly params?: Record<string, unknown>;
        };
        if (request.url === "/shell") return send(200, await handlers.shell?.(message));
        if (message.id === undefined) return send(202);
        const reply = (result: unknown) => send(200, { jsonrpc: "2.0", id: message.id, result });
        switch (message.method) {
          case "initialize":
            return reply({
              protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "onicode", version: "eval" },
            });
          case "tools/list":
            return reply({ tools: handlers.tools() });
          case "tools/call": {
            const result = await handlers.call(
              String(message.params?.name ?? ""),
              message.params?.arguments ?? {},
            );
            return reply({
              content: [{ type: "text", text: result.text }],
              ...(result.isError ? { isError: true } : {}),
            });
          }
          default:
            return reply({});
        }
      },
      (error: unknown) => send(500, { error: String(error) }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
