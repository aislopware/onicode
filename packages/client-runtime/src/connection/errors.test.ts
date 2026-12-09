import { EnvironmentAuthInvalidError } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";

import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";

describe("mapRemoteEnvironmentError", () => {
  it("maps expired and revoked sessions to distinct causes", () => {
    const expired = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "session_expired",
        traceId: "trace-expired",
      }),
    );
    expect(expired).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "session_expired",
      detail: "The environment session has expired.",
      hop: "server",
    });
    expect(isHostCredentialRefusal(expired)).toBe(true);

    const revoked = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "session_revoked",
        traceId: "trace-revoked",
      }),
    );
    expect(revoked).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "session_revoked",
      detail: "The environment session was revoked.",
      hop: "server",
    });
    expect(isHostCredentialRefusal(revoked)).toBe(true);
  });

  it("maps missing credentials and preserves tailnet identity refusals", () => {
    expect(
      mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "missing_credential",
          traceId: "trace-missing",
        }),
      ),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "missing_credential",
      detail: "The environment did not receive credentials for this request.",
      hop: "server",
    });

    expect(
      mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "tailnet_identity_refused",
          traceId: "trace-tailnet",
        }),
      ),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: expect.stringContaining("tailnet"),
      hop: "server",
    });
  });
});
