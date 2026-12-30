import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts/baseSchemas";
import { EnvironmentResourceNotFoundError } from "@onicode/contracts/environmentHttp";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
} from "@onicode/contracts/orchestrationV2";
import * as Cause from "effect/Cause";

import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import { RPC_SPAN_PREFIX } from "./RpcInstrumentation.ts";
import { isExpectedServerSpanFailure } from "./ServerSentry.ts";

describe("isExpectedServerSpanFailure", () => {
  const threadId = ThreadId.make("thread-missing-1");
  const getThreadProjectionSpan = `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.getThreadProjection}`;
  const subscribeThreadSpan = `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.subscribeThread}`;
  const dispatchCommandSpan = `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.dispatchCommand}`;

  it("treats direct and wrapped ProjectionStoreThreadNotFoundError on read/subscribe roots and their child spans as expected", () => {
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

    expect(isExpectedServerSpanFailure(getThreadProjectionSpan, wrapped)).toBe(true);
    expect(isExpectedServerSpanFailure(subscribeThreadSpan, wrapped)).toBe(true);
    expect(
      isExpectedServerSpanFailure("sql.transaction", direct, [
        getThreadProjectionSpan,
        "OrchestratorV2.getThreadProjection",
        "ProjectionStore.readProjection",
        "sql.transaction",
      ]),
    ).toBe(true);
    expect(
      isExpectedServerSpanFailure("ProjectionStore.getTranscriptByteFloor", direct, [
        "environment.orchestration.threadTranscript",
        "orchestrationV2.threadManagement.getThreadTranscript",
        "ProjectionStore.getTranscriptByteFloor",
      ]),
    ).toBe(true);
    expect(isExpectedServerSpanFailure("environment.orchestration.threadSnapshot", http404)).toBe(
      true,
    );
  });

  it("keeps mutation paths, child spans under mutations, defects, interrupts, and other errors as unexpected errors", () => {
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

    expect(isExpectedServerSpanFailure(dispatchCommandSpan, notFound)).toBe(false);
    expect(
      isExpectedServerSpanFailure("ProjectionStore.getThread", notFound, [
        dispatchCommandSpan,
        "ProjectionStore.getThread",
      ]),
    ).toBe(false);
    expect(
      isExpectedServerSpanFailure("sql.transaction", notFound, [
        dispatchCommandSpan,
        "sql.transaction",
      ]),
    ).toBe(false);
    expect(
      isExpectedServerSpanFailure("environment.orchestration.threadSnapshot", otherNotFound),
    ).toBe(false);
    expect(isExpectedServerSpanFailure(getThreadProjectionSpan, internal)).toBe(false);
    expect(
      isExpectedServerSpanFailure(
        getThreadProjectionSpan,
        Cause.die(new ProjectionStoreThreadNotFoundError({ threadId })),
      ),
    ).toBe(false);
    expect(isExpectedServerSpanFailure(subscribeThreadSpan, Cause.interrupt())).toBe(false);
  });
});
