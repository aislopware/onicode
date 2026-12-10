import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import { type CdpFailure, CdpTimeout, ReaderError, isStaleContext } from "./errors.ts";
import {
  type Json,
  type JsonObject,
  at,
  booleanAt,
  isJsonObject,
  numberAt,
  stringAt,
} from "./json.ts";

/**
 * The reader world: driver reads run in an isolated world of the main frame, where the page's
 * own prototypes cannot observe them. It is addressed by the object id of its `globalThis`,
 * which stops resolving when the document goes; context ids restart per renderer process.
 * Never `Runtime.enable` here: it is the one CDP side effect pages can detect.
 */

/** `Runtime.evaluate` parameters that mean the same on `Runtime.callFunctionOn`. */
const SHARED_PARAMS: ReadonlySet<string> = new Set([
  "expression",
  "returnByValue",
  "awaitPromise",
  "userGesture",
  "silent",
  "generatePreview",
  "objectGroup",
]);

/** In the reader world: the calls that started running and were not asked about yet. */
export const RAN_SLOT = "Symbol.for('r')";

/** A command on the reader's own session, as written. */
export type RawSend = (
  method: string,
  params: JsonObject | undefined,
  timeoutMs: number,
) => Effect.Effect<JsonObject, CdpFailure>;

export interface InitialFrame {
  readonly id: string;
  readonly loaderId: string;
}

export interface Reader {
  anchor: string | undefined;
  initialFrame: InitialFrame | undefined;
  /** Held while an anchor is made, so concurrent first calls share one world. */
  readonly making: Semaphore.Semaphore;
  /** The target has no frame to make a world in (a worker): stop asking. */
  unavailable: boolean;
  calls: number;
}

export const makeReader = (initialFrame?: InitialFrame): Reader => ({
  anchor: undefined,
  initialFrame,
  making: Semaphore.makeUnsafe(1),
  unavailable: false,
  calls: 0,
});

/** Reads go to the reader world. */
export const isApart = (reader: Reader): boolean => !reader.unavailable;

interface Budget {
  readonly until: number;
  readonly total: number;
}

const makeBudget = (total: number) =>
  Effect.map(Clock.currentTimeMillis, (now): Budget => ({ until: now + total, total }));

/** What is left of the caller's deadline; spent means the page is not answering. */
const leftOf = (budget: Budget) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => {
    const left = budget.until - now;
    return left > 0
      ? Effect.succeed(left)
      : Effect.fail(new CdpTimeout({ timeoutMs: budget.total }));
  });

const ANCHOR_GONE = [
  "Cannot find context",
  "Could not find object",
  "Invalid remote object id",
] as const;

/** The anchor no longer resolves: its document is gone and nothing ran. */
export const anchorGone = (error: CdpFailure | ReaderError): boolean =>
  error._tag === "CdpError" && ANCHOR_GONE.some((needle) => error.cdpMessage.includes(needle));

/** The document a reader-world call ran in, or was about to, is gone. */
export const documentGone = (error: CdpFailure | ReaderError): boolean =>
  anchorGone(error) || isStaleContext(error);

/**
 * The expression as a function body. Every identifier must resolve as at the top level, so no
 * locals; the newlines keep a trailing `//` comment from eating the closing parenthesis.
 */
export const asFunction = (expression: string, call: number): string => {
  const body = expression.trim().replace(/;+$/, "").trimEnd();
  return (
    `function(){(this[${RAN_SLOT}]||(this[${RAN_SLOT}]=new Set())).add(${call});` +
    `this[${RAN_SLOT}].size>256&&this[${RAN_SLOT}].forEach(function(v,_,s){v<${call}-128&&s.delete(v)});` +
    `return (\n${body}\n);}`
  );
};

/** The expression of a plain evaluation; anything else asked for something specific. */
export const translatable = (params: JsonObject | undefined): string | undefined => {
  if (params === undefined) return undefined;
  for (const key of Object.keys(params)) if (!SHARED_PARAMS.has(key)) return undefined;
  const expression = params.expression;
  return typeof expression === "string" ? expression : undefined;
};

/**
 * A `SyntaxError` with no stack frame: what a body that does not compile answers. One thrown by
 * running code carries its frames. Necessary, not sufficient: `ran` settles it.
 */
export const neverCompiled = (reply: JsonObject): boolean => {
  const exception = at(reply, "exceptionDetails", "exception");
  if (!isJsonObject(exception)) return false;
  const description = exception.description;
  return (
    exception.className === "SyntaxError" &&
    !(typeof description === "string" && description.includes("\n    at "))
  );
};

const frameOf = (
  tree: JsonObject,
): { readonly id: string; readonly loaderId: string } | undefined => {
  const id = stringAt(tree, "frameTree", "frame", "id");
  if (id === undefined) return undefined;
  return { id, loaderId: stringAt(tree, "frameTree", "frame", "loaderId") ?? "" };
};

/** Makes the reader world of the main frame's current document; the object id of its global. */
// Untraced here and below: these run inside every driver read, under its caller's span.
const makeAnchor = Effect.fnUntraced(function* (raw: RawSend, budget: Budget, reader: Reader) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let frame: InitialFrame | undefined;
    if (attempt === 0 && reader.initialFrame !== undefined) {
      frame = reader.initialFrame;
      reader.initialFrame = undefined;
    } else {
      const before = yield* raw("Page.getFrameTree", undefined, yield* leftOf(budget));
      frame = frameOf(before);
    }
    if (frame === undefined) return yield* new ReaderError({ reason: "no-frame" });
    const world = yield* raw(
      "Page.createIsolatedWorld",
      { frameId: frame.id, worldName: "" },
      yield* leftOf(budget),
    );
    const context = numberAt(world, "executionContextId");
    if (context === undefined || !Number.isInteger(context)) {
      return yield* new ReaderError({ reason: "no-frame" });
    }
    const global = yield* Effect.result(
      raw(
        "Runtime.evaluate",
        { expression: "globalThis", contextId: context },
        yield* leftOf(budget),
      ),
    );
    let object: string | undefined;
    if (Result.isSuccess(global)) object = stringAt(global.success, "result", "objectId");
    else if (!anchorGone(global.failure)) return yield* global.failure;
    // A navigation committing between the commands could make the context id name another
    // document's context; the loader id says whether one did.
    const after = frameOf(yield* raw("Page.getFrameTree", undefined, yield* leftOf(budget)));
    if (object !== undefined && after !== undefined && after.loaderId === frame.loaderId)
      return object;
  }
  return yield* new ReaderError({ reason: "document-changing" });
});

/** The current document's anchor, made by one caller at a time. */
const current = (raw: RawSend, reader: Reader, budget: Budget) =>
  Effect.suspend(() => {
    const known = reader.anchor;
    if (known !== undefined) return Effect.succeed(known);
    return Effect.flatMap(leftOf(budget), (left) =>
      reader.making
        .withPermits(1)(
          Effect.suspend(() => {
            const made = reader.anchor;
            if (made !== undefined) return Effect.succeed(made);
            return makeAnchor(raw, budget, reader).pipe(
              Effect.tap((object) =>
                Effect.sync(() => {
                  reader.anchor = object;
                }),
              ),
            );
          }),
        )
        .pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(left),
            orElse: () => Effect.fail(new CdpTimeout({ timeoutMs: budget.total })),
          }),
        ),
    );
  });

const forget = (reader: Reader, object: string) => {
  if (reader.anchor === object) reader.anchor = undefined;
};

/** Did call `call` start running? Unknown counts as ran: never run a script twice. */
const ran = (raw: RawSend, anchor: string, call: number, budget: Budget) =>
  Effect.flatMap(Effect.result(leftOf(budget)), (left) =>
    Result.isFailure(left)
      ? Effect.succeed(true)
      : raw(
          "Runtime.callFunctionOn",
          {
            objectId: anchor,
            functionDeclaration: `function(){return !!(this[${RAN_SLOT}]&&this[${RAN_SLOT}].delete(${call}));}`,
            returnByValue: true,
          },
          left.success,
        ).pipe(
          Effect.map((reply) => booleanAt(reply, "result", "value") ?? true),
          Effect.orElseSucceed(() => true),
        ),
  );

/**
 * `Runtime.evaluate` in the reader world when there is one. Two rounds: the remembered anchor,
 * then a fresh one if that document is gone. A statement list, which does not compile as a body,
 * and a target without frames go to the page's world as written. Untraced: every perception
 * step is one of these.
 */
export const evaluate = Effect.fnUntraced(function* (
  raw: RawSend,
  reader: Reader,
  params: JsonObject | undefined,
  timeoutMs: number,
) {
  const inPage = (left: number) => raw("Runtime.evaluate", params, left);
  const expression = translatable(params);
  if (expression === undefined || reader.unavailable) return yield* inPage(timeoutMs);
  const budget = yield* makeBudget(timeoutMs);
  reader.calls += 1;
  const call = reader.calls;
  const shared: Record<string, Json> = {};
  for (const [key, value] of Object.entries(params ?? {}))
    if (key !== "expression") shared[key] = value;
  shared.functionDeclaration = asFunction(expression, call);

  for (let round = 0; round < 2; round += 1) {
    const anchor = yield* Effect.result(current(raw, reader, budget));
    if (Result.isFailure(anchor)) {
      const error = anchor.failure;
      if (error._tag === "CdpClosed" || error._tag === "CdpTimeout") return yield* error;
      // No Page domain (a worker): there is one world, and asking again costs two commands a read.
      if (error._tag === "CdpError" && error.code === -32601) reader.unavailable = true;
      return yield* inPage(yield* leftOf(budget));
    }
    const object = anchor.success;
    const reply = yield* Effect.result(
      raw("Runtime.callFunctionOn", { ...shared, objectId: object }, yield* leftOf(budget)),
    );
    if (Result.isFailure(reply)) {
      if (anchorGone(reply.failure)) {
        forget(reader, object);
        continue;
      }
      return yield* reply.failure;
    }
    if (neverCompiled(reply.success) && !(yield* ran(raw, object, call, budget))) {
      return yield* inPage(yield* leftOf(budget));
    }
    return reply.success;
  }
  return yield* inPage(yield* leftOf(budget));
});

/**
 * One expression in the reader world with no way back to the page's world and no second run:
 * a gone document is returned as the error it is, so a caller waiting on the page sees every
 * navigation, and a target without a reader world is refused.
 */
export const evaluateStrict = Effect.fnUntraced(function* (
  raw: RawSend,
  reader: Reader | undefined,
  expression: string,
  options: {
    readonly awaitPromise: boolean;
    readonly returnByValue: boolean;
    readonly timeoutMs: number;
  },
) {
  if (reader === undefined || reader.unavailable)
    return yield* new ReaderError({ reason: "unavailable" });
  const budget = yield* makeBudget(options.timeoutMs);
  const object = yield* current(raw, reader, budget);
  reader.calls += 1;
  const call = reader.calls;
  return yield* raw(
    "Runtime.callFunctionOn",
    {
      objectId: object,
      functionDeclaration: asFunction(expression, call),
      awaitPromise: options.awaitPromise,
      returnByValue: options.returnByValue,
    },
    yield* leftOf(budget),
  ).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        if (documentGone(error)) forget(reader, object);
      }),
    ),
  );
});
