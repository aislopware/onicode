import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@onicode/contracts";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const CAPACITY_EXHAUSTED_ERROR = errorPayload(
  "Error 429, Message: No capacity available for model gemini-test., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:MODEL_CAPACITY_EXHAUSTED]]",
);
const PREFILL_OVERLOADED_ERROR = errorPayload(
  "Error 429, Message: Prefill queue overloaded., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:PREFILL_QUEUE_OVERLOADED]]",
);
const UNAVAILABLE_ERROR = errorPayload(
  "Error 503, Message: The model is overloaded., Status: UNAVAILABLE, Details: []",
);
const STATUS_UNAVAILABLE_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from("UNAVAILABLE (code 503): No capacity available for model gemini-test."),
]);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const CLASSIC_VERIFICATION_URL =
  "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string | undefined, compact = false) => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const STATUS_CORRUPTED_MEDIA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6f]),
  Buffer.from(
    "INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.",
  ),
]);
const API_CORRUPTED_MEDIA_ERROR = errorPayload(
  "Error 400, Message: Unable to process input: the file or media data is empty, corrupted, or malformed., Status: INVALID_ARGUMENT, Details: []",
);
const VERTEX_CLAUDE_CORRUPTED_IMAGE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}, Status: INVALID_ARGUMENT, Details: []',
);
// Gemini refuses the whole tool list for one MCP tool whose array schema lacks `items`.
const TOOL_SCHEMA_ERROR = errorPayload(
  "Error 400, Message: * GenerateContentRequest.tools[0].function_declarations[16].parameters.properties[steps].items: missing field., Status: INVALID_ARGUMENT, Details: []",
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// Antigravity 1.5 states the quota reset only as a Go duration in its message.
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);
// Antigravity 1.5 can attach the quota details only as the HTTP JSON body, pretty-printed or compact.
const jsonQuotaError = (metadata: Record<string, string>, compact = false) => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};
// Transport errors trimmed from Antigravity 1.5.27 when a network switch or drop breaks SSE.
// Protobuf field tag 0x32 ('2') follows the message string directly in the native step blob.
const NETWORK_BANNER_EOF_ERROR = Buffer.from(
  'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
);
const REQUEST_EOF_ERROR = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
);
const STREAM_UNEXPECTED_EOF_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: unexpected EOF2'778b0295-6b4e-4b03-b65f-932f3d10dc43-72",
);
const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);
const UNKNOWN_INTERNAL_ERROR = errorPayload("unexpected planner state transition");
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A>(outcome: A | "completed") =>
  outcome === "completed" ? assert.fail("expected no completed outcome") : outcome;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return failureOf(yield* check(result, options));
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
          limitKind: "quota",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", limitKind: "quota", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      for (const compact of [false, true]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [
              ERROR_MESSAGE,
              jsonQuotaError(
                { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
                compact,
              ),
            ],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
            limitKind: "quota",
          }),
        );
        // The quota reset delay outranks the retry delay here too.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T01:00:00.000Z",
        );
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({}, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T00:00:42.000Z",
        );
      }
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
          limitKind: "throttle",
        }),
      );
      // Capacity and overload errors retry as provider errors rather than usage limits.
      for (const [error, message, code] of [
        [
          CAPACITY_EXHAUSTED_ERROR,
          "No capacity available for model gemini-test.",
          "MODEL_CAPACITY_EXHAUSTED",
        ],
        [PREFILL_OVERLOADED_ERROR, "Prefill queue overloaded.", "PREFILL_QUEUE_OVERLOADED"],
        [UNAVAILABLE_ERROR, "The model is overloaded.", "UNAVAILABLE"],
        [STATUS_UNAVAILABLE_ERROR, "No capacity available for model gemini-test.", "UNAVAILABLE"],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message,
              code,
              retryable: true,
            }),
            resumeWith: "continue",
            maxResumes: 5,
          },
        );
      }
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        ]))?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
          retryable: true,
        },
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        undefined,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered is an unknown or unentitled model.
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
        ]))?.failure.retryable,
        false,
      );
      // Mid-turn Go transport drops (EOF, network switches, stream idle timeouts) are retryable
      // transport errors with 5 in-turn resumes once agy persisted the prompt (even before the model answered).
      for (const error of [
        NETWORK_BANNER_EOF_ERROR,
        REQUEST_EOF_ERROR,
        STREAM_UNEXPECTED_EOF_ERROR,
      ]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "transport_error",
              message: "There was a network issue connecting to Antigravity. Retry this turn.",
              code: "NETWORK_ERROR",
              retryable: true,
            }),
            resumeWith: "continue",
            maxResumes: 5,
            sawModelProgress: true,
          },
        );
      }
      // Once agy persisted USER_INPUT, a network drop before the model answered still resumes with "continue".
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, REQUEST_EOF_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumes: 5,
        },
      );
      // When the readable DB proves zero user/turn steps were persisted after startIndex, resend the prompt.
      assert.deepEqual(yield* turn([[ERROR_MESSAGE, REQUEST_EOF_ERROR]]), {
        ...reusable({
          class: "transport_error",
          message: "There was a network issue connecting to Antigravity. Retry this turn.",
          code: "NETWORK_ERROR",
          retryable: true,
        }),
        resumeWith: "resend",
        maxResumes: 5,
      });
      // An unrecognized non-error step without USER_INPUT or PLANNER_RESPONSE leaves prompt delivery unknown: fail visibly.
      assert.deepEqual(
        yield* turn([
          [TOOL, reply],
          [ERROR_MESSAGE, REQUEST_EOF_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          unknownPromptDelivery: true,
        },
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message:
              "Antigravity timed out waiting for a response from the server. Retry this turn.",
            code: "STREAM_IDLE_TIMEOUT",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumes: 5,
          sawModelProgress: true,
        },
      );
      assert.deepEqual(yield* turn([[ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR]]), {
        ...reusable({
          class: "transport_error",
          message: "Antigravity timed out waiting for a response from the server. Retry this turn.",
          code: "STREAM_IDLE_TIMEOUT",
          retryable: true,
        }),
        resumeWith: "resend",
        maxResumes: 5,
      });
      // Unrecognized non-HTTP errors still fall back to a generic non-auto-resuming provider error.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, UNKNOWN_INTERNAL_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
          retryable: null,
        }),
      );
      // A prompt-steer reads its own final step, but the model answering earlier in the turn counts.
      const steered = (
        beforeSteer: ReadonlyArray<readonly [number, Uint8Array]>,
        afterSteer: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            turnStart,
          );
          appendSteps(afterSteer);
          return failureOf(yield* check({ stopReason: "end_turn" }));
        });
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* steered(
          [[USER_INPUT, input]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.failure.retryable,
        false,
      );
      const errorBeforeSteer = [
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ] as const;
      assert.isUndefined(
        yield* steered(errorBeforeSteer, [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.isUndefined(yield* steered(errorBeforeSteer, []));
      // Repeated pre-prompt network drops keep requesting "resend" until USER_INPUT is recorded.
      assert.deepEqual(
        yield* steered([[ERROR_MESSAGE, REQUEST_EOF_ERROR]], [[ERROR_MESSAGE, REQUEST_EOF_ERROR]]),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "resend",
          maxResumes: 5,
        },
      );
      assert.deepEqual(
        yield* steered(
          [[ERROR_MESSAGE, REQUEST_EOF_ERROR]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, REQUEST_EOF_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumes: 5,
        },
      );
      // Prompt receipt and model progress are scoped to the failed steer, not prompt A's baseline.
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [[ERROR_MESSAGE, REQUEST_EOF_ERROR]],
        ),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "resend",
          maxResumes: 5,
        },
      );
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [TOOL, reply],
            [ERROR_MESSAGE, REQUEST_EOF_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          unknownPromptDelivery: true,
        },
      );
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, REQUEST_EOF_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumes: 5,
        },
      );
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [ERROR_MESSAGE, REQUEST_EOF_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumes: 5,
          sawModelProgress: true,
        },
      );
      // Google account verification errors surface the verified continuation link on both
      // pretty-printed and compact HTTP bodies, while rejecting untrusted or malformed URLs.
      for (const [url, compact, accepted] of [
        [VERIFICATION_URL, false, true],
        [CLASSIC_VERIFICATION_URL, true, true],
        [undefined, false, false],
        [
          "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
          false,
          false,
        ],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url, compact)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted && url !== undefined ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));
      // A saved thinking block without a valid signature fails every later prompt.
      for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, "INVALID_THINKING_SIGNATURE");
        assert.equal(outcome?.threadDisposition, "broken");
      }
      // Corrupted media stays in native history and fails every later prompt unless rotated.
      for (const error of [
        STATUS_CORRUPTED_MEDIA_ERROR,
        API_CORRUPTED_MEDIA_ERROR,
        VERTEX_CLAUDE_CORRUPTED_IMAGE_ERROR,
      ]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, "CORRUPTED_MEDIA");
        assert.equal(outcome?.failure.retryable, true);
        assert.equal(outcome?.threadDisposition, "broken");
      }
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, TOOL_SCHEMA_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message:
            "Gemini rejected an MCP tool's input schema: * GenerateContentRequest.tools[0].function_declarations[16].parameters.properties[steps].items: missing field.",
          code: "INVALID_TOOL_SCHEMA",
          retryable: false,
        }),
      );
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.failure.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
          limitKind: "quota",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects permission-denied turn aborts with cancelled siblings and large payloads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "6e4a92f0-4a7d-4e58-9214-2fa84cc32b91";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const TOOL_CALL = 132;
        const STATUS_DONE = 3;
        const STATUS_CANCELLED = 6;
        const STATUS_ERROR = 7;
        let nextIndex = 0;
        const appendSteps = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) => {
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
            for (const [type, status, payload] of steps)
              insert.run(nextIndex++, type, status, payload);
          } finally {
            database.close();
          }
        };
        const turn = (
          steps: ReadonlyArray<readonly [number, number, Uint8Array]>,
          result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        ) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            appendSteps(steps);
            return failureOf(yield* check(result));
          });
        const input = Buffer.from("Inspect the spill file.");
        const reply = Buffer.from("Calling tools.");
        const deniedTail = Buffer.from(
          'permission check failed for read_file "/state/code-mode-spills/other/0001.txt": user denied permission for read_file(/state/code-mode-spills/other/0001.txt)\nDo not attempt to circumvent this denial. Proceed without performing this action.',
        );
        // Error text sits past the 16 KiB head slice when tool input arguments are large.
        const largeDeniedPayload = Buffer.concat([Buffer.alloc(24_000, 0x41), deniedTail]);
        const cancelledSibling = Buffer.from("cancelled parallel run_code");

        // Single denied tool with no following planner response.
        const single = yield* turn([
          [USER_INPUT, STATUS_DONE, input],
          [PLANNER_RESPONSE, STATUS_DONE, reply],
          [TOOL_CALL, STATUS_ERROR, deniedTail],
        ]);
        assert.equal(single?.failure.class, "permission_error");
        assert.equal(single?.failure.code, "PERMISSION_DENIED_TURN_ABORT");
        assert.equal(single?.failure.retryable, false);
        assert.equal(single?.threadDisposition, "reusable");
        assert.isString(single?.resumeWith);
        assert.equal(single?.maxResumes, 2);
        assert.isNull(single?.retryDelayMs);

        // Denied tool with large payload followed by cancelled parallel sibling tool calls.
        const withSiblings = yield* turn([
          [USER_INPUT, STATUS_DONE, input],
          [PLANNER_RESPONSE, STATUS_DONE, reply],
          [TOOL_CALL, STATUS_ERROR, largeDeniedPayload],
          [TOOL_CALL, STATUS_CANCELLED, cancelledSibling],
          [TOOL_CALL, STATUS_CANCELLED, cancelledSibling],
        ]);
        assert.equal(withSiblings?.failure.code, "PERMISSION_DENIED_TURN_ABORT");
        assert.equal(withSiblings?.threadDisposition, "reusable");
        assert.isString(withSiblings?.resumeWith);

        // When the model actually answered after the denial, the turn completed normally.
        assert.isUndefined(
          yield* turn([
            [USER_INPUT, STATUS_DONE, input],
            [PLANNER_RESPONSE, STATUS_DONE, reply],
            [TOOL_CALL, STATUS_ERROR, deniedTail],
            [PLANNER_RESPONSE, STATUS_DONE, Buffer.from("Proceeding without that file.")],
          ]),
        );

        // A regular failed tool call (e.g. ENOENT or grep output) is not a permission-denied abort.
        assert.isUndefined(
          yield* turn([
            [USER_INPUT, STATUS_DONE, input],
            [PLANNER_RESPONSE, STATUS_DONE, reply],
            [TOOL_CALL, STATUS_ERROR, Buffer.from("ENOENT: no such file or directory")],
          ]),
        );
        assert.isUndefined(
          yield* turn([
            [USER_INPUT, STATUS_DONE, input],
            [PLANNER_RESPONSE, STATUS_DONE, reply],
            [TOOL_CALL, STATUS_ERROR, Buffer.from("grep: user denied permission: No such file")],
          ]),
        );
        assert.isUndefined(
          yield* turn([
            [USER_INPUT, STATUS_DONE, input],
            [PLANNER_RESPONSE, STATUS_DONE, reply],
            [
              TOOL_CALL,
              STATUS_ERROR,
              Buffer.from(": user denied permission before permission check failed for read_file"),
            ],
          ]),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (
          steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>,
          steered = false,
        ) =>
          Effect.gen(function* () {
            const turnStart = steered
              ? yield* watchAntigravityPromptOutcome(profileDirectory, sessionId)
              : undefined;
            const check = yield* watchAntigravityPromptOutcome(
              profileDirectory,
              sessionId,
              turnStart,
            );
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: true });
          });

        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          "completed",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
        );
        assert.isUndefined(
          yield* runRetired([[PLANNER_RESPONSE, 3, 0, finalPlannerPayload]], true),
          "a steered prompt's final reply counts only after agy reads the steer",
        );
        assert.equal(
          yield* runRetired(
            [
              [USER_INPUT, 3, 0, Buffer.from("Keep it brief")],
              [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
            ],
            true,
          ),
          "completed",
        );

        // Back-to-back steers dispatched before agy reads either share startIndex; replying to steer #1
        // must not retire the turn early before steer #2's USER_INPUT is also recorded.
        const appendSteps = (
          steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>,
        ) => {
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
          try {
            const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
            for (const [type, status, format, payload] of steps) {
              insert.run(nextIndex++, type, status, format, payload);
            }
          } finally {
            database.close();
          }
        };
        const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        appendSteps([
          [USER_INPUT, 3, 0, Buffer.from("Initial prompt")],
          [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
        ]);
        const steer1Check = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          sessionId,
          turnStart,
        );
        const steer2Check = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          sessionId,
          turnStart,
        );
        appendSteps([
          [USER_INPUT, 3, 0, Buffer.from("Steer 1")],
          [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
        ]);
        assert.isUndefined(
          yield* steer2Check({ stopReason: "end_turn" }, { retired: true, expectedUserInputs: 2 }),
          "steer #1 reply alone must not satisfy expectedUserInputs: 2",
        );
        assert.isUndefined(
          yield* steer2Check(
            { stopReason: "end_turn" },
            { retired: true, expectedTurnUserInputs: 3 },
          ),
          "steer #1 reply alone must not satisfy expectedTurnUserInputs: 3",
        );
        assert.equal(
          yield* steer1Check(
            { stopReason: "end_turn" },
            { retired: true, expectedTurnUserInputs: 2 },
          ),
          "completed",
        );
        appendSteps([
          [USER_INPUT, 3, 0, Buffer.from("Steer 2")],
          [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
        ]);
        assert.equal(
          yield* steer2Check(
            { stopReason: "end_turn" },
            { retired: true, expectedUserInputs: 2, expectedTurnUserInputs: 3 },
          ),
          "completed",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "classifies Gemini corrupted thought signature as broken, unknown model key as non-retryable, and wrapped 500 stream idle timeouts as resumable transport errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "d2e4f6a8-1b3c-4d5e-9f0a-123456789abc";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        let nextIndex = 0;
        const checkSteps = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?)");
              for (const [type, status, payload] of steps) {
                insert.run(nextIndex++, type, status, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" });
          });

        const expectOutcome = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const outcome = yield* checkSteps(steps);
            if (!outcome || outcome === "completed") {
              assert.fail(`expected structured failure outcome, got ${String(outcome)}`);
            }
            return outcome;
          });

        const corrupted = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 400, Message: Corrupted thought signature in conversation history., Status: INVALID_ARGUMENT, Details: []",
            ),
          ],
        ]);
        assert.equal(corrupted.threadDisposition, "broken");
        assert.equal(corrupted.failure.code, "INVALID_THINKING_SIGNATURE");
        assert.equal(corrupted.failure.retryable, true);
        assert.isUndefined(corrupted.resumeWith);

        const missingThoughtSig = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 400, Message: Function call is missing a thought_signature in functionCall parts., Status: INVALID_ARGUMENT, Details: []",
            ),
          ],
        ]);
        assert.equal(missingThoughtSig.threadDisposition, "broken");
        assert.equal(missingThoughtSig.failure.code, "INVALID_THINKING_SIGNATURE");

        const unknownModel = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 400, Message: unknown model key MODEL_PLACEHOLDER_M99, Status: INVALID_ARGUMENT, Details: []",
            ),
          ],
        ]);
        assert.equal(unknownModel.threadDisposition, "reusable");
        assert.equal(unknownModel.failure.code, "UNKNOWN_MODEL");
        assert.equal(unknownModel.failure.retryable, false);
        assert.equal(unknownModel.failure.message, "unknown model key MODEL_PLACEHOLDER_M99");
        assert.isUndefined(unknownModel.resumeWith);

        // UNKNOWN_MODEL never auto-resumes even when the turn has reached the model.
        const unknownModelAfterPlanner = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [PLANNER_RESPONSE, 3, Buffer.from("thinking")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 400, Message: unknown model key MODEL_PLACEHOLDER_M99, Status: INVALID_ARGUMENT, Details: []",
            ),
          ],
        ]);
        assert.equal(unknownModelAfterPlanner.failure.code, "UNKNOWN_MODEL");
        assert.equal(unknownModelAfterPlanner.failure.retryable, false);
        assert.isUndefined(unknownModelAfterPlanner.resumeWith);

        // 404 remains strictly gated on reachedModel (promptReceived alone is NOT enough).
        const notFoundBeforeModel = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [ERROR_MESSAGE, 4, STATUS_NOT_FOUND_ERROR],
        ]);
        assert.equal(notFoundBeforeModel.failure.code, "NOT_FOUND");
        assert.equal(notFoundBeforeModel.failure.retryable, false);
        assert.isUndefined(notFoundBeforeModel.resumeWith);

        // A transient capacity error naming an internal MODEL_PLACEHOLDER_* must stay retryable capacity, not UNKNOWN_MODEL.
        const capacityWithPlaceholder = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 429, Message: No capacity available for model MODEL_PLACEHOLDER_M99., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:MODEL_CAPACITY_EXHAUSTED]]",
            ),
          ],
        ]);
        assert.equal(capacityWithPlaceholder.failure.code, "MODEL_CAPACITY_EXHAUSTED");
        assert.equal(capacityWithPlaceholder.failure.retryable, true);

        // Exercises the real API_ERROR 500/INTERNAL branch (would fail if isTransportWrappedApiError reverted to apiError === null).
        const wrappedTimeout = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [PLANNER_RESPONSE, 3, Buffer.from("thinking")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 500, Message: request failed: stream idle timeout, Status: INTERNAL, Details: []",
            ),
          ],
        ]);
        assert.equal(wrappedTimeout.failure.class, "transport_error");
        assert.equal(wrappedTimeout.failure.code, "STREAM_IDLE_TIMEOUT");
        assert.equal(wrappedTimeout.resumeWith, "continue");
        assert.equal(wrappedTimeout.maxResumes, 5);

        const wrappedStatusError = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [PLANNER_RESPONSE, 3, Buffer.from("thinking")],
          [
            ERROR_MESSAGE,
            4,
            Buffer.from("INTERNAL (code 500): request failed: stream idle timeout"),
          ],
        ]);
        assert.equal(wrappedStatusError.failure.class, "transport_error");
        assert.equal(wrappedStatusError.failure.code, "STREAM_IDLE_TIMEOUT");
        assert.equal(wrappedStatusError.resumeWith, "continue");
        assert.equal(wrappedStatusError.maxResumes, 5);

        // A 400 INVALID_ARGUMENT mentioning stream idle timeout must NOT be reclassified as a transport error.
        const clientErrorNotTransport = yield* expectOutcome([
          [USER_INPUT, 3, Buffer.from("hello")],
          [PLANNER_RESPONSE, 3, Buffer.from("thinking")],
          [
            ERROR_MESSAGE,
            4,
            errorPayload(
              "Error 400, Message: request failed: stream idle timeout, Status: INVALID_ARGUMENT, Details: []",
            ),
          ],
        ]);
        assert.notEqual(clientErrorNotTransport.failure.class, "transport_error");
        assert.isUndefined(clientErrorNotTransport.resumeWith);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resends when a fresh DB proves prompt absence and never blindly resumes when the session log is unreadable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });

        // First prompt creates a brand-new DB containing only a pre-prompt network error -> resend.
        const freshSessionId = "11111111-2222-4333-8444-555555555555";
        const freshDbPath = path.join(conversations, `${freshSessionId}.db`);
        const freshCheck = yield* watchAntigravityPromptOutcome(profileDirectory, freshSessionId);
        {
          const db = new NodeSqlite.DatabaseSync(freshDbPath);
          try {
            db.exec(
              "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(
              0,
              ERROR_MESSAGE,
              NETWORK_BANNER_EOF_ERROR,
            );
          } finally {
            db.close();
          }
        }
        const freshOutcome = failureOf(yield* freshCheck({ stopReason: "end_turn" }));
        assert.equal(freshOutcome?.failure.class, "transport_error");
        assert.equal(freshOutcome?.failure.code, "NETWORK_ERROR");
        assert.equal(freshOutcome?.resumeWith, "resend");
        assert.equal(freshOutcome?.maxResumes, 5);

        // If the DB file is replaced (inode mismatch -> sameFile === false) or corrupted, never auto-resume.
        const corruptCheck = yield* watchAntigravityPromptOutcome(profileDirectory, freshSessionId);
        yield* fs.remove(freshDbPath);
        yield* fs.writeFile(freshDbPath, Buffer.from("not a sqlite database"));
        assert.isUndefined(failureOf(yield* corruptCheck({ stopReason: "end_turn" })));
        const corruptRefusal = failureOf(yield* corruptCheck({ stopReason: "refusal" }));
        assert.equal(corruptRefusal?.failure.class, "usage_limit");
        assert.isUndefined(corruptRefusal?.resumeWith);

        // When the DB is unreadable before the prompt (falls back to typedOnly), never auto-resume.
        const unreadableBefore = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          freshSessionId,
        );
        assert.isUndefined(failureOf(yield* unreadableBefore({ stopReason: "end_turn" })));
        const typedRefusal = failureOf(yield* unreadableBefore({ stopReason: "refusal" }));
        assert.equal(typedRefusal?.failure.class, "usage_limit");
        assert.isUndefined(typedRefusal?.resumeWith);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
