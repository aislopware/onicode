import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderThreadId, RunId, ThreadId } from "@onicode/contracts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterV2.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";

describe("ProviderTurnStartService.refusedBeforePrompt", () => {
  const wrap = (
    cause: unknown,
    driver = ProviderDriverKind.make("antigravity"),
    refusedBeforePrompt?: boolean,
  ) =>
    new ProviderAdapter.ProviderAdapterTurnStartError({
      driver,
      threadId: ThreadId.make("thread:acp-refusal"),
      providerThreadId: ProviderThreadId.make("provider-thread:acp-refusal"),
      runId: RunId.make("run:acp-refusal"),
      cause,
      ...(refusedBeforePrompt === undefined ? {} : { refusedBeforePrompt }),
    });

  it("classifies ACP process setup failures as refused before the prompt, session failures not", () => {
    for (const method of [
      "session/load",
      "session/resume",
      "session/set_model",
      "session/set_mode",
      "session/set_config_option",
    ]) {
      assert.isFalse(
        ProviderTurnStart.refusedBeforePrompt(
          wrap(
            new EffectAcpErrors.AcpRequestError({
              code: -32603,
              errorMessage: `${method} failed`,
              method,
            }),
          ),
        ),
      );
    }

    for (const method of ["initialize", "authenticate", "session/new"]) {
      assert.isTrue(
        ProviderTurnStart.refusedBeforePrompt(
          wrap(
            new EffectAcpErrors.AcpRequestError({
              code: -32603,
              errorMessage: `${method} failed`,
              method,
            }),
          ),
        ),
      );
      assert.isTrue(
        ProviderTurnStart.refusedBeforePrompt(
          wrap(new EffectAcpErrors.AcpTransportError({ method, cause: "closed" })),
        ),
      );
      assert.isTrue(
        ProviderTurnStart.refusedBeforePrompt(
          wrap(
            new EffectAcpErrors.AcpProtocolParseError({
              operation: "encode-message",
              method,
              cause: "bad payload",
            }),
          ),
        ),
      );
    }

    assert.isTrue(
      ProviderTurnStart.refusedBeforePrompt(wrap({ _tag: "AcpModelSelectionError", model: "bad" })),
    );
    assert.isTrue(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(new EffectAcpErrors.AcpSpawnError({ command: "agy", cause: "ENOENT" })),
      ),
    );

    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(
          new EffectAcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "prompt failed",
            method: "session/prompt",
          }),
        ),
      ),
    );
    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(new EffectAcpErrors.AcpTransportError({ method: "session/prompt", cause: "closed" })),
      ),
    );
    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "no method" })),
      ),
    );
    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(new EffectAcpErrors.AcpProcessExitedError({ code: 1 })),
      ),
    );
  });

  it("classifies Claude query-ended-before-turn protocol errors and explicit turn-start refusals", () => {
    assert.isTrue(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
          }),
          CLAUDE_PROVIDER,
        ),
      ),
    );
    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: "Unexpected mid-turn disconnect",
          }),
          CLAUDE_PROVIDER,
        ),
      ),
    );
    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(
        wrap(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: ProviderDriverKind.make("antigravity"),
            detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
          }),
        ),
      ),
    );
    assert.isTrue(ProviderTurnStart.refusedBeforePrompt(wrap("rate limit", CLAUDE_PROVIDER, true)));
    assert.isFalse(
      ProviderTurnStart.refusedBeforePrompt(wrap("mid-turn failure", CLAUDE_PROVIDER, false)),
    );
  });
});
