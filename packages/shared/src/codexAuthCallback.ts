import * as Schema from "effect/Schema";
import { codexAuthorizationRequest, codexCallbackUrl } from "@onicode/shared/codexAuthRequest";
import {
  cancelLoopbackAuthCallback,
  receiveLoopbackAuthCallback,
} from "@onicode/shared/loopbackAuthCallback";

export class CodexAuthCallbackError extends Schema.TaggedError<CodexAuthCallbackError>()(
  "CodexAuthCallbackError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export function cancelCodexAuthCallback(authorizationUrl: string) {
  cancelLoopbackAuthCallback(codexAuthorizationRequest(authorizationUrl).state);
}

/** Receive an authorization code locally. Credentials and PKCE stay on the target environment. */
export function receiveCodexAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<boolean>,
  signal?: AbortSignal,
) {
  const request = codexAuthorizationRequest(authorizationUrl);
  return receiveLoopbackAuthCallback(request, {
    callbackUrl: (value) => codexCallbackUrl(value, request.redirectUri, request.state),
    portInUse:
      "The ChatGPT callback port is in use on this computer. Close the other sign-in and try again.",
    openBrowser,
    ...(signal === undefined ? {} : { signal }),
  });
}
