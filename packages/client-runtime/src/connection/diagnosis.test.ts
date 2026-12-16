import { EnvironmentAuthInvalidError, EnvironmentScopeRequiredError } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";

import { presentConnectionDiagnosis } from "./diagnosis.ts";
import { environmentMismatchError, mapRemoteEnvironmentError } from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";
import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const diagnose = (state: SupervisorConnectionState) =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state });

const results = (state: SupervisorConnectionState) =>
  diagnose(state)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

const unreachable = () =>
  mapRemoteEnvironmentError(
    new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
  );

describe("presentConnectionDiagnosis", () => {
  it("names Onicode on the host when the request never arrives", () => {
    expect(diagnose(backoff(unreachable()))?.headline).toBe("Onicode on Mac mini did not answer");
    expect(results(backoff(unreachable()))).toEqual(["device:ok", "server:failed"]);
  });

  it("returns nothing before any attempt fails", () => {
    expect(diagnose(AVAILABLE_CONNECTION_STATE)).toBeNull();
  });

  it("tells a host that refused this device's login to sign in again, not to start Onicode", () => {
    const failure = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    const state = backoff(failure);
    const diagnosis = diagnose(state);
    const steps = diagnosis?.steps.join(" ");
    expect(steps).not.toContain("Make sure Onicode is running");
    expect(steps).toMatch(/pair|sign in/i);
    expect(diagnosis?.retryAttempt).toBe(3);
    expect(
      diagnose({ ...state, phase: "connecting", attempt: 4, retryAt: null })?.retryAttempt,
    ).toBe(4);
    expect(diagnose({ ...state, phase: "offline", retryAt: null })?.retryAttempt).toBeNull();
  });

  it("says another machine answered when the address reaches a different Onicode", () => {
    const state = backoff(environmentMismatchError());
    const diagnosis = diagnose(state);
    expect(diagnosis?.headline).toBe("Another Onicode answers at the address of Mac mini");
    expect(results(state)).toEqual(["device:ok", "server:failed"]);
    expect(diagnosis?.steps.join(" ")).toMatch(/another network/);
    expect(diagnosis?.steps.join(" ")).toContain("remove Mac mini");
    // This desktop app's own server cannot be removed.
    const primary = presentConnectionDiagnosis({ hostLabel: "Mac mini", state, primary: true });
    expect(primary?.steps.join(" ")).not.toMatch(/remove/i);
  });

  it("does not blame a host that answered for not running", () => {
    const failure = new ConnectionBlockedError({
      reason: "configuration",
      detail: "The environment endpoint could not be found.",
      hop: "server",
    });
    expect(diagnose(backoff(failure))?.headline).toBe("Could not connect to Onicode on Mac mini");
    expect(diagnose(backoff(failure))?.steps.join(" ")).not.toContain("running");
  });

  it("explains expired, revoked, missing, and forbidden access instead of generic refusal", () => {
    const expired = diagnose({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "blocked",
      attempt: 1,
      lastFailure: mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          credentialFailureReason: "session_expired",
          traceId: "trace-expired",
        }),
      ),
    });
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
    expect(expired?.retryAttempt).toBeNull();
    expect(expired?.facts).toContainEqual(["Attempts", "1"]);
    expect(expired?.steps.join(" ")).toContain("session on Mac mini expired");
    expect(expired?.facts).toContainEqual(["Cause", "session_expired"]);

    const revoked = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked",
          }),
        ),
      ),
    );
    expect(revoked?.headline).toBe("This device's access to Mac mini was revoked");
    expect(revoked?.steps.join(" ")).toContain("access to Mac mini was revoked");
    expect(revoked?.facts).toContainEqual(["Cause", "session_revoked"]);

    const missing = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing",
          }),
        ),
      ),
    );
    expect(missing?.headline).toBe("Onicode on Mac mini did not receive this device's sign-in");
    expect(missing?.steps.join(" ")).toContain("Authorization header");
    expect(missing?.steps.join(" ")).toContain("pair this device again");

    const forbidden = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentScopeRequiredError({
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          }),
        ),
      ),
    );
    expect(forbidden?.headline).toBe("This device does not have permission to access Mac mini");
    expect(forbidden?.steps.join(" ")).not.toContain("Make sure Onicode is running");
    expect(forbidden?.steps.join(" ")).toContain("permissions");

    const legacy = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-legacy",
          }),
        ),
      ),
    );
    expect(legacy?.headline).toBe("Onicode on Mac mini did not accept this device");
    expect(legacy?.steps.join(" ")).toContain("expired or was revoked");
  });

  it("renders version-mismatch diagnostics even after the supervisor pauses and clears lastFailure", () => {
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      clientVersion: "0.41.0",
      serverVersion: "0.40.0",
      versionMismatch: {
        reason: "server_outdated",
        outdatedSide: "server",
        action: "update_server_manually",
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
        minClientVersion: "0.40.0",
        guidance: "Update Onicode on Mac mini.",
      },
    });
    expect(diagnosis?.headline).toBe("Mac mini runs an older Onicode");
    expect(diagnosis?.steps[0]).toContain("onicode update");
    expect(diagnosis?.facts).toContainEqual(["App version", "0.41.0"]);
    expect(diagnosis?.facts).toContainEqual(["Host version", "0.40.0"]);
    expect(diagnosis?.facts).toContainEqual(["Minimum version", "0.40.0"]);
  });
});
