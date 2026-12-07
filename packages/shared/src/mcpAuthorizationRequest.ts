import type { LoopbackAuthRequest } from "./loopbackAuthCallback.ts";
import { oauthCallbackUrl } from "./oauthCallback.ts";

const LOOPBACK_REDIRECT = /^http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4}\/[^?#]*$/u;

/**
 * An MCP server's sign-in page whose redirect this computer can receive: a loopback `redirect_uri`
 * on a fixed port, one `state`, and the code flow. Throws for anything else.
 */
export function mcpAuthorizationRequest(value: string): LoopbackAuthRequest {
  const url = new URL(value);
  if (
    value.length > 16_384 ||
    !(url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("This sign-in page can't send its answer to this computer.");
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !values[0])
      throw new Error("This sign-in page can't send its answer to this computer.");
    return values[0];
  };
  const redirectUri = single("redirect_uri");
  const state = single("state");
  // `URL` drops a written `:80`, and listening on port "" would take any free port instead.
  const port = new URL(redirectUri).port;
  if (
    !LOOPBACK_REDIRECT.test(redirectUri) ||
    port === "" ||
    Number(port) > 65_535 ||
    single("response_type") !== "code"
  )
    throw new Error("This sign-in page can't send its answer to this computer.");
  return { authorizationUrl: url.toString(), redirectUri, state };
}

/** The redirect, if it answers this sign-in: its own address, one state, one code or one error. */
export function mcpCallbackUrl(value: string, request: LoopbackAuthRequest) {
  return oauthCallbackUrl(value, request.redirectUri, request.state);
}

function isLoopbackHost(host: string) {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}
