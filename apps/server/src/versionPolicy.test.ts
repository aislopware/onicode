import { CLIENT_VERSION_HEADER, isEnvironmentVersionIncompatibleError } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpServerRequest } from "effect/http";

import * as ServerVersionPolicy from "./versionPolicy.ts";

function fakeRequest(headers: Record<string, string> = {}) {
  return HttpServerRequest.fromWeb(new Request("http://127.0.0.1:3773/api/projects", { headers }));
}

describe("ServerVersionPolicy", () => {
  it.effect(
    "enforces exact version matching and explicit minClientVersion across client checks",
    () =>
      Effect.gen(function* () {
        const policy = yield* ServerVersionPolicy.ServerVersionPolicy;

        expect(yield* policy.getEffectiveMinClientVersion).toBe("0.41.0");

        // Client matching server (0.40.0) is still blocked because minClientVersion is 0.41.0.
        const belowMin = yield* Effect.exit(
          policy.checkClientRequest({
            request: fakeRequest({ [CLIENT_VERSION_HEADER]: "0.40.0" }),
            surface: "http",
          }),
        );
        expect(Exit.isFailure(belowMin)).toBe(true);
        if (Exit.isFailure(belowMin) && belowMin.cause.reasons[0]?._tag === "Fail") {
          const error = belowMin.cause.reasons[0].error;
          expect(isEnvironmentVersionIncompatibleError(error)).toBe(true);
          expect(error.reason).toBe("client_below_min_version");
          expect(error.outdatedSide).toBe("both");
          expect(error.minClientVersion).toBe("0.41.0");
          expect(error.serverVersion).toBe("0.40.0");
          expect(error.clientVersion).toBe("0.40.0");
        }

        // Newer client (0.41.0) is blocked in normal mode...
        const normalNewer = yield* Effect.exit(
          policy.checkClientRequest({
            request: fakeRequest({ [CLIENT_VERSION_HEADER]: "0.41.0" }),
            surface: "ws",
            mode: "normal",
          }),
        );
        expect(Exit.isFailure(normalNewer)).toBe(true);
        if (Exit.isFailure(normalNewer) && normalNewer.cause.reasons[0]?._tag === "Fail") {
          const error = normalNewer.cause.reasons[0].error;
          expect(error.reason).toBe("server_outdated");
          expect(error.action).toBe("update_server");
        }

        // ...but permitted in update-only recovery mode.
        yield* policy.checkClientRequest({
          request: fakeRequest({ [CLIENT_VERSION_HEADER]: "0.41.0" }),
          surface: "ws_update",
          mode: "update-only",
        });

        // Missing header is rejected cleanly.
        const missingHeader = yield* Effect.exit(
          policy.checkClientRequest({
            request: fakeRequest(),
            surface: "http",
          }),
        );
        expect(Exit.isFailure(missingHeader)).toBe(true);
        if (Exit.isFailure(missingHeader) && missingHeader.cause.reasons[0]?._tag === "Fail") {
          expect(missingHeader.cause.reasons[0].error.reason).toBe("client_version_required");
        }
      }).pipe(
        Effect.provide(
          ServerVersionPolicy.layerTest({
            serverVersion: "0.40.0",
            cliMinClientVersion: "0.41.0",
            serverCanSelfUpdate: true,
          }),
        ),
      ),
  );

  it.effect(
    "raises effective minClientVersion dynamically when feed minimumSupportedVersion updates",
    () =>
      Effect.gen(function* () {
        const policy = yield* ServerVersionPolicy.ServerVersionPolicy;
        expect(yield* policy.getEffectiveMinClientVersion).toBe("0.40.0");
        yield* policy.checkClientVersion({ clientVersion: "0.40.0", surface: "ws" });

        yield* policy.setFeedMinimumSupportedVersion("0.42.0");
        expect(yield* policy.getEffectiveMinClientVersion).toBe("0.42.0");

        const rejected = yield* Effect.exit(
          policy.checkClientVersion({ clientVersion: "0.40.0", surface: "ws" }),
        );
        expect(Exit.isFailure(rejected)).toBe(true);

        // Local desktop-bootstrap exemption bypasses the floor above serverVersion while
        // still requiring exact parity with serverVersion.
        yield* policy.checkClientVersion({
          clientVersion: "0.40.0",
          surface: "ws",
          ignoreMinClientFloor: true,
        });
        const mismatchedEvenWithExemption = yield* Effect.exit(
          policy.checkClientVersion({
            clientVersion: "0.39.0",
            surface: "ws",
            ignoreMinClientFloor: true,
          }),
        );
        expect(Exit.isFailure(mismatchedEvenWithExemption)).toBe(true);

        // Clearing the feed floor restores normal serverVersion parity.
        yield* policy.setFeedMinimumSupportedVersion(null);
        expect(yield* policy.getEffectiveMinClientVersion).toBe("0.40.0");
        yield* policy.checkClientVersion({ clientVersion: "0.40.0", surface: "ws" });
      }).pipe(Effect.provide(ServerVersionPolicy.layerTest({ serverVersion: "0.40.0" }))),
  );

  it.effect("enforces bidirectional peer version sync", () =>
    Effect.gen(function* () {
      const policy = yield* ServerVersionPolicy.ServerVersionPolicy;
      yield* policy.checkPeerVersion({ peerVersion: "0.40.0", peerMinClientVersion: "0.40.0" });

      const peerOlder = yield* Effect.exit(policy.checkPeerVersion({ peerVersion: "0.39.0" }));
      expect(Exit.isFailure(peerOlder)).toBe(true);
      if (Exit.isFailure(peerOlder) && peerOlder.cause.reasons[0]?._tag === "Fail") {
        expect(peerOlder.cause.reasons[0].error.reason).toBe("peer_outdated");
      }

      const peerNewer = yield* Effect.exit(policy.checkPeerVersion({ peerVersion: "0.41.0" }));
      expect(Exit.isFailure(peerNewer)).toBe(true);
      if (Exit.isFailure(peerNewer) && peerNewer.cause.reasons[0]?._tag === "Fail") {
        expect(peerNewer.cause.reasons[0].error.reason).toBe("local_outdated");
      }
    }).pipe(Effect.provide(ServerVersionPolicy.layerTest({ serverVersion: "0.40.0" }))),
  );
});
