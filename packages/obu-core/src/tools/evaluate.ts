import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { mapLocatorError } from "../actions/observe.ts";
import type * as Alerts from "../browser/alerts.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import {
  type Json,
  type JsonObject,
  at,
  encodeJsLiteral,
  isJsonObject,
  stringAt,
} from "../cdp/json.ts";
import { utf8ByteLength } from "../cdp/utf8.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import {
  EVALUATE_RESULT_CAP,
  type ObuEvaluatePayload,
  type ObuEvaluateResult,
} from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";
import { drainNotices } from "./notices.ts";
import { validateEvaluateJs } from "./validate.ts";

const EVAL_TIMEOUT_MS = 30_000;

const jsonEncodedSize = (value: Json): number => utf8ByteLength(JSON.stringify(value));

const encodeJsString = (value: string): string => encodeJsLiteral(value);

const buildWrapperLadder = (js: string, hasRef: boolean): ReadonlyArray<string> => {
  const hasAwait = /\bawait\b/.test(js);
  const hasReturn = /\breturn\b/.test(js);
  const candidates: Array<string> = [];

  if (hasRef) {
    candidates.push(
      `function(){var el=this;var __r=(\n${js}\n);return typeof __r==="function"?__r.call(el,el):__r;}`,
    );
    if (hasAwait) {
      candidates.push(
        `async function(){var el=this;var __r=(\n${js}\n);return typeof __r==="function"?await __r.call(el,el):__r;}`,
      );
      candidates.push(`async function(){var el=this;\n${js}\n}`);
    }
    candidates.push(
      `function(){var el=this;var __r=eval(${encodeJsString(js)});return typeof __r==="function"?__r.call(el,el):__r;}`,
    );
    if (hasReturn && !hasAwait) {
      candidates.push(`function(){var el=this;\n${js}\n}`);
    }
    return candidates;
  }

  candidates.push(`(function(){return (\n${js}\n);})()`);
  if (hasAwait) {
    candidates.push(`(async function(){return (\n${js}\n);})()`);
    candidates.push(`(async function(){\n${js}\n})()`);
  }
  candidates.push(`(function(){return eval(${encodeJsString(js)});})()`);
  if (hasReturn && !hasAwait) {
    candidates.push(`(function(){\n${js}\n})()`);
  }
  return candidates;
};

const shouldAdvanceWrapper = (reply: JsonObject): boolean => {
  const details = at(reply, "exceptionDetails");
  if (!isJsonObject(details)) return false;
  const className = stringAt(details, "exception", "className") ?? "";
  const description =
    stringAt(details, "exception", "description") ?? stringAt(details, "text") ?? "";
  if (description.includes("Illegal return statement")) return true;
  if (description.includes("unsafe-eval") || description.includes("EvalError")) return true;
  if (className === "SyntaxError" && !description.includes("\n    at ")) return true;
  return false;
};

const extractExceptionText = (reply: JsonObject): string | undefined => {
  const details = at(reply, "exceptionDetails");
  if (!isJsonObject(details)) return undefined;
  return (
    stringAt(details, "exception", "description") ??
    stringAt(details, "exception", "value") ??
    stringAt(details, "text") ??
    "evaluation threw an exception"
  );
};

const usesPopupGesture = (js: string): boolean =>
  js.includes("window.open") || js.includes("open('") || js.includes('open("');

// Untraced: per-attempt wrapper dispatch under Tools.evaluate span.
const evalExpressionInMainWorld = Effect.fnUntraced(function* (
  session: CdpSession,
  expression: string,
  userGesture: boolean,
) {
  return yield* session.mainWorld().send(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(userGesture ? { userGesture: true } : {}),
    },
    EVAL_TIMEOUT_MS,
  );
});

// Untraced: per-attempt wrapper dispatch under Tools.evaluate span.
const evalFunctionOnObject = Effect.fnUntraced(function* (
  session: CdpSession,
  objectId: string,
  functionDeclaration: string,
  userGesture: boolean,
) {
  return yield* session.mainWorld().send(
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration,
      returnByValue: true,
      awaitPromise: true,
      ...(userGesture ? { userGesture: true } : {}),
    },
    EVAL_TIMEOUT_MS,
  );
});

/**
 * Evaluates JavaScript in the page's main world and returns clean `{ value, notes }`.
 * Inline results are bounded at 1 MiB (`RESULT_TOO_LARGE` above); never wraps values in `{ data, note }`.
 */
export const runEvaluate = Effect.fn("Tools.evaluate")(function* (
  session: Session.Session["Service"],
  alerts: Alerts.Alerts["Service"],
  payload: typeof ObuEvaluatePayload.Type,
): Effect.fn.Return<ObuEvaluateResult, ObuWorkerError> {
  const validated = validateEvaluateJs(payload.js);
  if (Result.isFailure(validated)) return yield* validated.failure;
  const js = validated.success;

  if (payload.ref !== undefined && payload.h !== undefined) {
    return yield* new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: "evaluate cannot combine ref and h",
      dispatched: "no",
    });
  }

  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;

  return yield* tab.withLock(
    page.withBusy(
      Effect.gen(function* () {
        const userGesture = usesPopupGesture(js);
        const notes: Array<string> = [];
        const dialogStartIndex = page.state.dialogs.length;

        let refObjectId: string | undefined;
        if (payload.h !== undefined) {
          const resolved = yield* page.locator
            .target(page.session, payload.h, "focus", 5_000)
            .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
          refObjectId = resolved.objectId;
        } else if (payload.ref !== undefined) {
          const entry = page.state.model.refTable.lookup(payload.ref);
          if (entry === undefined) {
            return yield* new ObuWorkerError({
              code: "BAD_ARGUMENT",
              message: `element not found in DOM (${payload.ref})`,
              dispatched: "no",
            });
          }
          if (entry.backendNodeId !== undefined) {
            const resolved = yield* page.session
              .send("DOM.resolveNode", { backendNodeId: entry.backendNodeId }, 5_000)
              .pipe(Effect.orElseSucceed(() => undefined));
            refObjectId = stringAt(resolved, "object", "objectId");
          }
          if (refObjectId === undefined) {
            const targetRes = yield* Effect.result(
              page.locator.target(page.session, payload.ref, "focus", 5_000),
            );
            if (Result.isSuccess(targetRes)) {
              refObjectId = targetRes.success.objectId;
            }
          }
          if (refObjectId === undefined) {
            return yield* new ObuWorkerError({
              code: "BAD_ARGUMENT",
              message: `element not found in DOM (${payload.ref})`,
              dispatched: "no",
            });
          }
        }

        const wrappers = buildWrapperLadder(js, refObjectId !== undefined);
        let reply: JsonObject | undefined;
        let unserializable = false;

        const runEvalLoop = Effect.gen(function* () {
          for (let i = 0; i < wrappers.length; i += 1) {
            const wrapper = wrappers[i]!;
            const attempt = yield* Effect.result(
              refObjectId !== undefined
                ? evalFunctionOnObject(page.session, refObjectId, wrapper, userGesture)
                : evalExpressionInMainWorld(page.session, wrapper, userGesture),
            );
            if (Result.isFailure(attempt)) {
              const err = attempt.failure;
              if (
                err._tag === "CdpError" &&
                err.cdpMessage.includes("Object reference chain is too long")
              ) {
                unserializable = true;
                return;
              }
              return yield* toObuWorkerError(err, "unknown");
            }
            reply = attempt.success;
            if (i + 1 < wrappers.length && shouldAdvanceWrapper(reply)) {
              continue;
            }
            return;
          }
        });

        yield* runEvalLoop.pipe(
          Effect.ensuring(
            refObjectId === undefined
              ? Effect.void
              : page.session
                  .send("Runtime.releaseObject", { objectId: refObjectId }, 2_000)
                  .pipe(Effect.ignore),
          ),
        );

        const dialogs = page.state.dialogs;
        const newestDialog =
          dialogs.length > dialogStartIndex ? dialogs[dialogs.length - 1] : undefined;
        const dialogField =
          newestDialog === undefined
            ? {}
            : { dialog: { type: newestDialog.kind, message: newestDialog.message } };

        const drained = yield* drainNotices(page, alerts);
        for (const n of drained) notes.push(n);

        if (unserializable) {
          notes.push("result was an unserializable Window or DOM object");
          return { value: "unserializable object (Window/DOM node)", notes, ...dialogField };
        }

        if (reply !== undefined) {
          const exception = extractExceptionText(reply);
          if (exception !== undefined) {
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: exception,
              dispatched: "unknown",
            });
          }
        }

        const remoteResult = at(reply, "result");
        const rawType = stringAt(remoteResult, "type");
        const rawValue = at(remoteResult, "value");
        let value: Json;
        if (rawValue === undefined) {
          value = null;
          if (rawType === "bigint" || stringAt(remoteResult, "unserializableValue") !== undefined) {
            notes.push("non-JSON result (NaN/Infinity/BigInt) converted to null");
          }
        } else {
          value = rawValue as Json;
        }

        const bytes = jsonEncodedSize(value);
        if (bytes > EVALUATE_RESULT_CAP) {
          return yield* new ObuWorkerError({
            code: "RESULT_TOO_LARGE",
            message: `evaluation result (${bytes} bytes) exceeds the ${EVALUATE_RESULT_CAP} byte cap`,
            dispatched: "unknown",
          });
        }

        return { value, notes, ...dialogField };
      }),
    ),
  );
});
