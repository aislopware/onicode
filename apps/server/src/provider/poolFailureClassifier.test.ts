import type { OrchestrationV2ProviderFailure } from "@onicode/contracts/orchestrationV2";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { classifyPoolFailureSignal, TOOL_PERMISSION_DENIED_CODE } from "./poolFailureClassifier.ts";

const FAILED_AT = Date.parse("2026-12-22T07:37:53.000Z");
const classify = (failure: Partial<OrchestrationV2ProviderFailure>) =>
  classifyPoolFailureSignal(
    { class: "provider_error", message: "Provider turn failed.", code: null, ...failure },
    FAILED_AT,
  );
const inMinutes = (minutes: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(FAILED_AT + minutes * 60_000));

describe("classifyPoolFailureSignal", () => {
  it("calls a killed, exited, stalled or disconnected provider transient", () => {
    // The words "SIGTERM" and "spawn" once marked the account as crashed.
    expect(
      classify({
        class: "transport_error",
        code: "process_killed_by_signal",
        message: "Claude Code process terminated by signal SIGTERM.",
      }),
    ).toBe("crash");
    expect(classify({ class: "transport_error", code: "process_exited_nonzero" })).toBe("crash");
    expect(classify({ class: "transport_error", code: "NETWORK_ERROR" })).toBe("network");
    expect(classify({ class: "transport_error", code: "provider_unresponsive" })).toBe("hang");
    expect(
      classify({ class: "transport_error", code: "unknown", message: "Claude API unknown." }),
    ).toBe("network");
    expect(classify({ code: "api_error_529" })).toBe("provider_error");
    expect(classify({ code: "api_error_503" })).toBe("provider_error");
    for (const code of ["502 Bad Gateway", "503 Service Unavailable", "504", "DEADLINE_EXCEEDED"]) {
      expect(classify({ code })).toBe("provider_error");
    }
    expect(classify({ code: "400 Bad Request" })).toBeNull();
  });

  it("reads the code of a failure that only its cause names", () => {
    const exited = makeProviderFailure({
      cause: { _tag: "ProviderAdapterTurnStartError", cause: { _tag: "AcpProcessExitedError" } },
      class: "provider_error",
    });
    expect(classifyPoolFailureSignal(exited)).toBe("crash");
    const closed = makeProviderFailure({ cause: { _tag: "ProviderAdapterEventStreamError" } });
    expect(classifyPoolFailureSignal(closed)).toBe("crash");
    const model = makeProviderFailure({
      cause: { _tag: "AcpModelSelectionError", message: "The agent did not accept the model." },
      class: "provider_error",
    });
    expect(classifyPoolFailureSignal(model)).toBe("model_unavailable");
  });

  it("separates a spent plan from a short rate limit", () => {
    const limit = { class: "usage_limit", code: "api_error_429" } as const;
    expect(classify({ ...limit, limitKind: "quota" })).toBe("quota");
    expect(classify({ ...limit, limitKind: "throttle", resetAt: inMinutes(90) })).toBe("limit");
    expect(classify({ ...limit, limitKind: "unknown", resetAt: inMinutes(90) })).toBe("quota");
    expect(classify({ ...limit, limitKind: "unknown", resetAt: inMinutes(1) })).toBe("limit");
    expect(classify(limit)).toBe("limit");
    expect(classify({ class: "usage_limit", code: "usageLimitExceeded" })).toBe("quota");
    expect(classify({ class: "usage_limit", message: "You've hit your weekly limit" })).toBe(
      "quota",
    );
  });

  it("recognises a login failure by code, not by words in the message", () => {
    expect(classify({ class: "permission_error", code: "api_error_401" })).toBe("auth");
    expect(classify({ code: "api_error_401" })).toBe("auth");
    expect(classify({ class: "permission_error", code: "VALIDATION_REQUIRED" })).toBe("auth");
    expect(classify({ message: "Could not read src/oauth/callback.ts: line 401" })).toBeNull();
  });

  it("leaves alone what would fail again anywhere or was the user's choice", () => {
    expect(classify({ class: "permission_error", code: TOOL_PERMISSION_DENIED_CODE })).toBeNull();
    expect(classify({ class: "validation_error" })).toBeNull();
    expect(classify({ code: "cyberPolicy", message: "This content was flagged" })).toBeNull();
    expect(classify({ code: "api_error", message: "safeguards flagged this session" })).toBeNull();
    expect(classify({ message: "invalid line range: StartLine 500 is greater" })).toBeNull();
  });

  it("treats Google's 404 as a missing model only before the model answered", () => {
    const notFound = { code: "NOT_FOUND", message: "Requested entity was not found." };
    expect(classify({ ...notFound, retryable: false })).toBe("model_unavailable");
    expect(classify({ ...notFound, retryable: true })).toBe("provider_error");
  });
});
