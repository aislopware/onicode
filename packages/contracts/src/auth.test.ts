import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthEnvironmentScopes,
  AuthGrantScopes,
  AuthStandardClientScopes,
  mcpClientScopes,
  pairingCredentialScopes,
  sessionGrantsScope,
  sessionHasLegacyPermissions,
} from "./auth.ts";
import { EnvironmentAuthInvalidError } from "./environmentHttp.ts";

describe("authorization grants", () => {
  it("decodes legacy review credentials without offering them in new grants", () => {
    const decodeAuthEnvironmentScopes = Schema.decodeSync(AuthEnvironmentScopes);

    expect(decodeAuthEnvironmentScopes(["review:write"])).toEqual(["review:write"]);
    const decodeAuthGrantScopes = Schema.decodeUnknownSync(AuthGrantScopes);

    expect(() => decodeAuthGrantScopes(["review:write"])).toThrow();
    expect(AuthStandardClientScopes).not.toContain("review:write");
  });

  it.each([
    {
      label: "exact granted scope",
      session: { authenticated: true, scopes: ["filesystem:read"] },
      scope: "filesystem:read",
      expected: true,
    },
    {
      label: "missing granular scope without parent expansion",
      session: { authenticated: true, scopes: ["orchestration:operate"] },
      scope: "settings:write",
      expected: false,
    },
    {
      label: "nothing for an unauthenticated session",
      session: { authenticated: false, scopes: ["settings:write"] },
      scope: "settings:write",
      expected: false,
    },
  ] as const)("sessionGrantsScope accepts $label", ({ session, scope, expected }) => {
    expect(sessionGrantsScope(session, scope)).toBe(expected);
  });

  it("detects persisted pre-split sessions that should re-pair", () => {
    expect(
      sessionHasLegacyPermissions({
        authenticated: true,
        scopes: ["orchestration:read", "orchestration:operate", "terminal:operate"],
      }),
    ).toBe(true);
    expect(
      sessionHasLegacyPermissions({
        authenticated: true,
        scopes: AuthStandardClientScopes,
      }),
    ).toBe(false);
  });

  it("keeps auth invalid credential failure reasons forward- and backward-compatible", () => {
    const codec = Schema.toCodecJson(EnvironmentAuthInvalidError);
    const expired = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
      traceId: "trace-1",
    });
    const encoded = Schema.encodeSync(codec)(expired);
    expect(encoded).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
    });
    expect(Schema.decodeSync(codec)(encoded).credentialFailureReason).toBe("session_expired");
    expect(
      Schema.decodeSync(codec)({
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-old",
      }).credentialFailureReason,
    ).toBeUndefined();
    expect(
      Schema.decodeSync(codec)({
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "future_reason",
        traceId: "trace-future",
      }).credentialFailureReason,
    ).toBeUndefined();
  });
});

describe("pairingCredentialScopes", () => {
  it("delegates only the link's scopes for a peer-link code", () => {
    expect(pairingCredentialScopes({ access: "approval-required", purpose: "peer-link" })).toEqual(
      mcpClientScopes("approval-required"),
    );
    expect(pairingCredentialScopes({ scopes: ["orchestration:read"] })).toEqual([
      "orchestration:read",
    ]);
    expect(pairingCredentialScopes(undefined)).toEqual(AuthStandardClientScopes);
  });
});
