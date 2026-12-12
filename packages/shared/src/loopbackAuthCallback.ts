// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Native loopback helper uses a bounded Node listener with AbortController cleanup.
import * as NodeHttp from "node:http";

export interface LoopbackAuthRequest {
  readonly authorizationUrl: string;
  /** `http://127.0.0.1:<port>/…` or `http://localhost:<port>/…`, as the sign-in page will redirect. */
  readonly redirectUri: string;
  readonly state: string;
}

const listeners = new Map<string, AbortController>();

export function cancelLoopbackAuthCallback(state: string) {
  listeners.get(state)?.abort();
}

const RETURN_PAGE =
  '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Onicode</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>Return to Onicode</h1><p>Your sign-in response has been received. Onicode is finishing the connection. You can close this tab.</p></main></body></html>';

/**
 * Receives one sign-in redirect on this computer's loopback port (RFC 8252 §7.3) and returns its
 * whole URL. `callbackUrl` accepts only a redirect that answers this sign-in; the code, verifier and
 * tokens stay with whoever started it.
 */
export async function receiveLoopbackAuthCallback(
  request: LoopbackAuthRequest,
  options: {
    readonly callbackUrl: (value: string) => URL;
    readonly portInUse: string;
    /**
     * Opens the page even when the port is taken: the listener there is most likely the agent's
     * own on this computer, which finishes the sign-in, and pasting the address still works.
     */
    readonly openWhenPortInUse?: boolean;
    readonly openBrowser: (url: string) => Promise<boolean>;
    readonly signal?: AbortSignal;
  },
) {
  if (listeners.has(request.state))
    throw new Error("This sign-in is already open on this computer.");
  const redirect = new URL(request.redirectUri);
  // A browser may reach `localhost` over IPv6 first, so a `localhost` redirect is heard on both.
  const hosts = redirect.hostname === "localhost" ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
  const abort = new AbortController();
  const interrupted = () => abort.abort();
  options.signal?.addEventListener("abort", interrupted, { once: true });
  listeners.set(request.state, abort);
  const callback = Promise.withResolvers<string>();
  // Keep early open/bind failures from leaving an unobserved rejection behind.
  void callback.promise.catch(() => undefined);
  const handle: NodeHttp.RequestListener = (incoming, response) => {
    try {
      if (incoming.method !== "GET") throw new Error("method");
      const url = options
        .callbackUrl(new URL(incoming.url ?? "/", request.redirectUri).toString())
        .toString();
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(RETURN_PAGE);
      callback.resolve(url);
    } catch {
      response.writeHead(400).end("This response does not belong to the active sign-in.");
    }
  };
  const servers = hosts.map(() => NodeHttp.createServer(handle));
  const closeAll = () =>
    Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
  const cancelled = () => callback.reject(new Error("Sign-in cancelled on this computer."));
  abort.signal.addEventListener("abort", cancelled, { once: true });
  const timer = setTimeout(
    () => callback.reject(new Error("Sign-in expired. Try again.")),
    300_000,
  );
  timer.unref();
  try {
    if (options.signal?.aborted) throw new Error("Sign-in cancelled on this computer.");
    const port = redirect.port ? Number(redirect.port) : redirect.protocol === "https:" ? 443 : 80;
    await Promise.all(
      servers.map(
        (server, index) =>
          new Promise<void>((resolve, reject) => {
            server.once("error", (error: NodeJS.ErrnoException) =>
              // A computer without IPv6 has no `::1` to hear on; IPv4 alone serves it.
              index > 0 && error.code !== "EADDRINUSE"
                ? resolve()
                : reject(new Error(options.portInUse)),
            );
            server.listen(port, hosts[index], resolve);
          }),
      ),
    ).catch(async (error: unknown) => {
      // The other address may have bound: closed first, so it can't take the code and drop it.
      await closeAll();
      if (options.openWhenPortInUse === true && !abort.signal.aborted) {
        await options.openBrowser(request.authorizationUrl).catch(() => false);
      }
      throw error;
    });
    if (abort.signal.aborted) throw new Error("Sign-in cancelled on this computer.");
    const opened = await Promise.race([
      options.openBrowser(request.authorizationUrl),
      callback.promise,
    ]);
    if (!opened) throw new Error("Could not open your sign-in browser.");
    return await callback.promise;
  } finally {
    clearTimeout(timer);
    abort.signal.removeEventListener("abort", cancelled);
    options.signal?.removeEventListener("abort", interrupted);
    listeners.delete(request.state);
    await closeAll();
  }
}
