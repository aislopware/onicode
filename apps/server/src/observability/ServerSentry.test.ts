import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentResourceNotFoundError,
  OrchestrationV2GetThreadProjectionError,
  ThreadId,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";

import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import { isExpectedServerSpanFailure } from "./ServerSentry.ts";

describe("isExpectedServerSpanFailure", () => {
  const threadId = ThreadId.make("thread-missing-1");

  it("treats direct and wrapped ProjectionStoreThreadNotFoundError on thread read/subscribe spans as expected", () => {
    const direct = Cause.fail(new ProjectionStoreThreadNotFoundError({ threadId }));
    const wrapped = Cause.fail(
      new OrchestrationV2GetThreadProjectionError({
        threadId,
        message: "Failed to load thread",
        cause: new ProjectionStoreThreadNotFoundError({ threadId }),
      }),
    );
    const http404 = Cause.fail(
      new EnvironmentResourceNotFoundError({
        code: "not_found",
        reason: "thread_not_found",
        traceId: "trace-1",
      }),
    );

    expect(isExpectedServerSpanFailure("ProjectionStore.getThread", direct)).toBe(true);
    expect(isExpectedServerSpanFailure("ws.rpc.orchestrationV2.getThreadProjection", wrapped)).toBe(
      true,
    );
    expect(isExpectedServerSpanFailure("ws.rpc.orchestrationV2.subscribeThread", wrapped)).toBe(
      true,
    );
    expect(isExpectedServerSpanFailure("environment.orchestration.threadSnapshot", http404)).toBe(
      true,
    );
  });

  it("keeps defects, interrupts, other errors, and non-read spans as unexpected errors", () => {
    const notFound = Cause.fail(new ProjectionStoreThreadNotFoundError({ threadId }));
    const otherNotFound = Cause.fail(
      new EnvironmentResourceNotFoundError({
        code: "not_found",
        reason: "push_device_not_found",
        traceId: "trace-2",
      }),
    );
    const internal = Cause.fail(
      new OrchestrationV2GetThreadProjectionError({
        threadId,
        message: "Disk IO error",
        cause: new Error("EIO"),
      }),
    );

    expect(isExpectedServerSpanFailure("ws.rpc.orchestrationV2.dispatchCommand", notFound)).toBe(
      false,
    );
    expect(
      isExpectedServerSpanFailure("environment.orchestration.threadSnapshot", otherNotFound),
    ).toBe(false);
    expect(
      isExpectedServerSpanFailure("ws.rpc.orchestrationV2.getThreadProjection", internal),
    ).toBe(false);
    expect(
      isExpectedServerSpanFailure(
        "ws.rpc.orchestrationV2.getThreadProjection",
        Cause.die(new ProjectionStoreThreadNotFoundError({ threadId })),
      ),
    ).toBe(false);
    expect(
      isExpectedServerSpanFailure("ws.rpc.orchestrationV2.subscribeThread", Cause.interrupt()),
    ).toBe(false);
  });
});
