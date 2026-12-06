import { oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ClaudeRuleCache } from "../../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { PublicAccess } from "../../publicAccess/PublicAccess.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import * as CodeModeSpills from "../CodeModeSpills.ts";
import { fetchRuleCovers } from "../directCallDisposition.ts";
import { SafeHttpFetch, type SafeFetchResponse } from "../SafeHttpFetch.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP, isLoopbackLiteralUrl } from "../taint.ts";
import type { FetchInput } from "./fetchOps.ts";

/** A body over the reply cap is streamed to a spill file up to this; a larger one fails. */
const FETCH_SPILL_MAX_BYTES = CodeModeSpills.SPILL_THREAD_MAX_BYTES;
const READ_METHODS = new Set(["GET", "HEAD"]);
const encoder = new TextEncoder();

/**
 * The reply the prelude's `Response` reads: a 4-byte big-endian header length, the JSON header
 * (status, statusText, url, redirected, headers), then the body bytes.
 */
const encodeFetchFrame = (response: SafeFetchResponse): Uint8Array => {
  const header = encoder.encode(
    JSON.stringify({
      status: response.status,
      statusText: response.statusText,
      url: response.url,
      redirected: response.redirected,
      headers: response.headers,
    }),
  );
  const frame = new Uint8Array(4 + header.byteLength + response.body.byteLength);
  new DataView(frame.buffer).setUint32(0, header.byteLength);
  frame.set(header, 4);
  frame.set(response.body, 4 + header.byteLength);
  return frame;
};

/** The URL's origin must be one the manifest named for this op, unless it named none for it. */
const originAdmitted = (ctx: ExecContext, op: string, url: string) => {
  const named = ctx.manifest.fetches.filter((entry) => entry.op === op);
  if (named.length === 0 || named.some((entry) => entry.origin === undefined)) return true;
  return URL.canParse(url) && named.some((entry) => entry.origin === new URL(url).origin);
};

export const makeRuns = Effect.gen(function* () {
  const safe = yield* SafeHttpFetch;
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const claudeRules = yield* Effect.serviceOption(ClaudeRuleCache);
  const publicAccess = yield* Effect.serviceOption(PublicAccess);
  /** Funnel's origin fronts this server from the internet, where the address checks cannot see it. */
  const funnelOrigin = Option.isNone(publicAccess)
    ? Effect.succeed(null)
    : publicAccess.value.origin.pipe(
        Effect.map((origin) =>
          origin !== null && URL.canParse(origin) ? new URL(origin).origin : null,
        ),
      );

  /** The Claude deny rule on `WebFetch`, `Bash` or the URL's domain that refuses it, if any. */
  const denyingRule = (ctx: ExecContext, url: string) => {
    if (ctx.provider !== "claude" || Option.isNone(claudeRules)) return undefined;
    const rules = claudeRules.value.get(ctx.threadId);
    // Unreadable rules made the script ask before it ran.
    if (rules === "unreadable") return undefined;
    const origin = URL.canParse(url) ? new URL(url).origin : undefined;
    return rules.find((rule) => rule.behavior === "deny" && fetchRuleCovers(rule, origin));
  };

  const run = (op: typeof FETCH_READ_OP | typeof FETCH_WRITE_OP) =>
    Effect.fn("CodeMode.fetch")(function* (ctx: ExecContext, args: unknown) {
      const input = args as FetchInput;
      const method = (input.method ?? "GET").toUpperCase();
      if (READ_METHODS.has(method) !== (op === FETCH_READ_OP)) {
        return yield* oniError("invalid_arguments", `${method} does not go through ${op}.`, {
          tool: op,
        });
      }
      if (!originAdmitted(ctx, op, input.url)) {
        return yield* oniError(
          "permission_denied",
          `${input.url} is not an origin the script was approved for.`,
          { reason: "op_not_in_manifest", tool: op },
        );
      }
      const funnel = yield* funnelOrigin;
      const isFunnel = (url: string) => URL.canParse(url) && new URL(url).origin === funnel;
      if (isFunnel(input.url)) {
        return yield* oniError("permission_denied", "Scripts cannot call the Onicode server.", {
          reason: "fetch_own_server",
          tool: op,
        });
      }
      const denying = denyingRule(ctx, input.url);
      if (denying !== undefined) {
        return yield* oniError("permission_denied", `A Claude deny rule covers ${input.url}.`, {
          reason: "denied_by_rule",
          tool: op,
          data: { rule: denying.rule },
        });
      }
      const body =
        input.bodyBase64 !== undefined
          ? new Uint8Array(Buffer.from(input.bodyBase64, "base64"))
          : input.body === undefined
            ? undefined
            : encoder.encode(input.body);
      const response = yield* safe.fetch({
        url: input.url,
        method,
        headers: input.headers ?? [],
        body,
        maxBytes: CodeModeSpills.SPILL_REPLY_MAX_BYTES,
        overflow: {
          maxBytes: FETCH_SPILL_MAX_BYTES,
          file: spills.reserve({ threadId: ctx.threadId, execId: ctx.execId }, "body"),
        },
        // Each redirect hop is admitted as the first URL was.
        admits: (url) =>
          originAdmitted(ctx, op, url.href) &&
          !isFunnel(url.href) &&
          denyingRule(ctx, url.href) === undefined,
      });
      // Canon 50 R5: a response from anywhere but this machine's loopback taints the exec.
      if (!isLoopbackLiteralUrl(input.url)) ctx.markTainted();
      if (response.spilled !== undefined) {
        const body = response.spilled;
        const spilled = yield* spills.spill(
          { threadId: ctx.threadId, execId: ctx.execId },
          {
            status: response.status,
            statusText: response.statusText,
            url: response.url,
            headers: response.headers,
            body: { spilledTo: body.path, bytes: body.bytes },
          },
        );
        return yield* oniError(
          "result_too_large",
          `The response body is ${body.bytes} bytes; it was spilled to ${body.path}, with the status and headers in ${spilled.path}.`,
          {
            reason: "spilled",
            tool: op,
            hint: "Read it with oni.fs.read or oni.fs.lines.",
            data: {
              spilled: spilled.path,
              body: body.path,
              bytes: body.bytes,
              format: spilled.format,
            },
          },
        );
      }
      return encodeFetchFrame(response);
    });

  return {
    [FETCH_READ_OP]: run(FETCH_READ_OP),
    [FETCH_WRITE_OP]: run(FETCH_WRITE_OP),
  } satisfies OpRuns;
});
