import { locatorBundle } from "@onicode/locator-engine/bundle";
import {
  type Box,
  Observation,
  type RefusalCode,
  type StepsExpr,
  type TextMatch,
} from "@onicode/locator-engine/expression";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { type CdpFailure, type ReaderError } from "../cdp/errors.ts";
import {
  type Json,
  type JsonObject,
  at,
  booleanAt,
  encodeJsLiteral,
  isJsonObject,
  numberAt,
  stringAt,
} from "../cdp/json.ts";
import { documentGone } from "../cdp/Reader.ts";
import { PAGE_SCRIPTS } from "../pageScripts.generated.ts";

export const MATCHER_MISSING_SENTINEL = "\u0000oni.m missing";
const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const OBSERVE_TIMEOUT_SLACK_MS = 5_000;
const MAX_OBSERVE_RESUMES = 8;
const RESUME_BACKOFF_MS = 40;

export type ProbeAction =
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "pressSequentially"
  | "press"
  | "check"
  | "uncheck"
  | "selectOption"
  | "setInputFiles"
  | "scrollIntoView"
  | "scrollUntilVisible";

export type ReadWhat = "textContent" | "innerText" | "inputValue" | "boundingBox" | "checked";
export type ReadAllWhat = "textContent";
export type TargetPurpose = "focus" | "files";

export interface ProbeOk {
  readonly ok: true;
  readonly x: number;
  readonly y: number;
  readonly box: Box;
}

export interface TargetHandle {
  readonly objectId: string;
  readonly backendNodeId?: number;
}

export interface ObserveOptions {
  readonly expr: StepsExpr;
  readonly waitMs: number;
  readonly sinceRev?: string;
  readonly nearest?: boolean;
  readonly id?: string;
}

export interface CallOptions {
  readonly awaitPromise?: boolean;
  readonly returnByValue?: boolean;
  readonly timeoutMs?: number;
}

export interface InspectSelectOption {
  readonly label: string;
  readonly value: string;
  readonly selected: boolean;
  readonly disabled: boolean;
}

export interface ElementInspection {
  readonly tag: string;
  readonly value?: string;
  readonly valueTruncated?: boolean;
  readonly valueTotalChars?: number;
  readonly text?: string;
  readonly textTruncated?: boolean;
  readonly textTotalChars?: number;
  readonly type?: string;
  readonly checked?: boolean;
  readonly indeterminate?: boolean;
  readonly values?: ReadonlyArray<string>;
  readonly options?: ReadonlyArray<InspectSelectOption>;
  readonly optionsTotal?: number;
  readonly optionsTruncated?: boolean;
  readonly disabled?: boolean;
  readonly readonly?: boolean;
  readonly required?: boolean;
  readonly ariaChecked?: string;
  readonly ariaSelected?: string;
  readonly ariaPressed?: string;
  readonly ariaExpanded?: string;
  readonly ariaInvalid?: string;
}

export class DocumentGone extends Schema.TaggedError<DocumentGone>()("DocumentGone", {
  detail: Schema.String,
}) {
  override get message(): string {
    return `document navigated or execution context destroyed: ${this.detail}`;
  }
}

export class LocatorRefusal extends Schema.TaggedError<LocatorRefusal>()("LocatorRefusal", {
  code: Schema.Literals([
    "NODE_STALE",
    "COVERED",
    "MOVING",
    "DISABLED",
    "NOT_EDITABLE",
    "OUTSIDE_VIEWPORT",
  ]),
  detail: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    const by = this.by === undefined ? "" : ` (covered by ${this.by})`;
    const detail = this.detail === undefined ? "" : `: ${this.detail}`;
    return `locator action refused (${this.code})${by}${detail}`;
  }
}

export class LocatorPageError extends Schema.TaggedError<LocatorPageError>()("LocatorPageError", {
  code: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `locator error (${this.code}): ${this.detail}`;
  }
}

export type LocatorBridgeError =
  | CdpFailure
  | ReaderError
  | DocumentGone
  | LocatorRefusal
  | LocatorPageError;

const REFUSAL_SET: ReadonlySet<string> = new Set<RefusalCode>([
  "NODE_STALE",
  "COVERED",
  "MOVING",
  "DISABLED",
  "NOT_EDITABLE",
  "OUTSIDE_VIEWPORT",
]);

const decodeObservation = Schema.decodeUnknownEffect(Observation);

const encodeArg = (value: unknown): string => encodeJsLiteral(value);
const encodeSentinel = encodeJsLiteral(MATCHER_MISSING_SENTINEL);

const buildMatcherCallExpression = (method: string, arg: unknown): string =>
  `((m)=>m?m.${method}(${encodeArg(arg)}):${encodeSentinel})(globalThis[Symbol.for("oni.m")])`;

const extractExceptionMessage = (reply: JsonObject): string | undefined => {
  const details = at(reply, "exceptionDetails");
  if (!isJsonObject(details)) return undefined;
  return (
    stringAt(details, "exception", "description") ??
    stringAt(details, "exception", "value") ??
    stringAt(details, "text") ??
    "uncaught exception in matcher"
  );
};

const isDocumentGoneMessage = (text: string): boolean =>
  text.includes("Execution context was destroyed") ||
  text.includes("Cannot find context") ||
  text.includes("Inspected target navigated") ||
  text.includes("Could not find object");

const checkPageEnvelope = (value: unknown): LocatorRefusal | LocatorPageError | undefined => {
  if (!isJsonObject(value)) return undefined;
  const refusal = stringAt(value, "refusal");
  if (refusal !== undefined && REFUSAL_SET.has(refusal)) {
    const detail = stringAt(value, "detail");
    const by = stringAt(value, "by");
    return new LocatorRefusal({
      code: refusal as RefusalCode,
      ...(detail === undefined ? {} : { detail }),
      ...(by === undefined ? {} : { by }),
    });
  }
  const errObj = at(value, "error");
  if (isJsonObject(errObj)) {
    return new LocatorPageError({
      code: stringAt(errObj, "code") ?? "DRIVER_ERROR",
      detail: stringAt(errObj, "detail") ?? "matcher returned an error",
    });
  }
  return undefined;
};

const parseBox = (raw: unknown): Box | undefined => {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined;
  const [x, y, w, h] = raw;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof w !== "number" ||
    typeof h !== "number"
  ) {
    return undefined;
  }
  return [x, y, w, h];
};

const parseProbeOk = (value: unknown): ProbeOk | undefined => {
  if (!isJsonObject(value) || booleanAt(value, "ok") !== true) return undefined;
  const x = numberAt(value, "x");
  const y = numberAt(value, "y");
  const box = parseBox(value.box);
  if (x === undefined || y === undefined || box === undefined) return undefined;
  return { ok: true, x, y, box };
};

const parseInspection = (raw: unknown): ElementInspection | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const data = isJsonObject(raw.inspection) ? raw.inspection : raw;
  const tag = stringAt(data, "tag");
  if (tag === undefined) return undefined;

  const value = stringAt(data, "value");
  const valueTruncated = booleanAt(data, "value_truncated");
  const valueTotalChars = numberAt(data, "value_total_chars");
  const text = stringAt(data, "text");
  const textTruncated = booleanAt(data, "text_truncated");
  const textTotalChars = numberAt(data, "text_total_chars");
  const type = stringAt(data, "type");
  const checked = booleanAt(data, "checked");
  const indeterminate = booleanAt(data, "indeterminate");
  const optionsTotal = numberAt(data, "options_total");
  const optionsTruncated = booleanAt(data, "options_truncated");
  const disabled = booleanAt(data, "disabled");
  const readonlyFlag = booleanAt(data, "readonly");
  const required = booleanAt(data, "required");
  const ariaChecked = stringAt(data, "aria-checked");
  const ariaSelected = stringAt(data, "aria-selected");
  const ariaPressed = stringAt(data, "aria-pressed");
  const ariaExpanded = stringAt(data, "aria-expanded");
  const ariaInvalid = stringAt(data, "aria-invalid");

  let values: ReadonlyArray<string> | undefined;
  if (Array.isArray(data.values)) {
    values = data.values.filter((item): item is string => typeof item === "string");
  }

  let options: ReadonlyArray<InspectSelectOption> | undefined;
  if (Array.isArray(data.options)) {
    const parsed: Array<InspectSelectOption> = [];
    for (const item of data.options) {
      if (!isJsonObject(item)) continue;
      parsed.push({
        label: stringAt(item, "label") ?? "",
        value: stringAt(item, "value") ?? "",
        selected: booleanAt(item, "selected") ?? false,
        disabled: booleanAt(item, "disabled") ?? false,
      });
    }
    options = parsed;
  }

  return {
    tag,
    ...(value === undefined ? {} : { value }),
    ...(valueTruncated === undefined ? {} : { valueTruncated }),
    ...(valueTotalChars === undefined ? {} : { valueTotalChars }),
    ...(text === undefined ? {} : { text }),
    ...(textTruncated === undefined ? {} : { textTruncated }),
    ...(textTotalChars === undefined ? {} : { textTotalChars }),
    ...(type === undefined ? {} : { type }),
    ...(checked === undefined ? {} : { checked }),
    ...(indeterminate === undefined ? {} : { indeterminate }),
    ...(values === undefined ? {} : { values }),
    ...(options === undefined ? {} : { options }),
    ...(optionsTotal === undefined ? {} : { optionsTotal }),
    ...(optionsTruncated === undefined ? {} : { optionsTruncated }),
    ...(disabled === undefined ? {} : { disabled }),
    ...(readonlyFlag === undefined ? {} : { readonly: readonlyFlag }),
    ...(required === undefined ? {} : { required }),
    ...(ariaChecked === undefined ? {} : { ariaChecked }),
    ...(ariaSelected === undefined ? {} : { ariaSelected }),
    ...(ariaPressed === undefined ? {} : { ariaPressed }),
    ...(ariaExpanded === undefined ? {} : { ariaExpanded }),
    ...(ariaInvalid === undefined ? {} : { ariaInvalid }),
  };
};

const INSPECT_FUNCTION = `function(){var mode="inspect";var n=this;${PAGE_SCRIPTS.pageVisFn}\n${PAGE_SCRIPTS.pageLabelProxy}\n${PAGE_SCRIPTS.actionInspect}}`;

export interface LocatorBridgeService {
  readonly bundleSha256: string;
  readonly ensureInstalled: (
    session: CdpSession,
    timeoutMs?: number,
  ) => Effect.Effect<void, LocatorBridgeError>;
  readonly callOnce: (
    session: CdpSession,
    method: string,
    arg: Json,
    options?: CallOptions,
  ) => Effect.Effect<Json, LocatorBridgeError>;
  readonly call: (
    session: CdpSession,
    method: string,
    arg: Json,
    options?: CallOptions,
  ) => Effect.Effect<Json, LocatorBridgeError>;
  readonly observe: (
    session: CdpSession,
    options: ObserveOptions,
  ) => Effect.Effect<Observation, LocatorBridgeError>;
  readonly cancel: (session: CdpSession, id: string) => Effect.Effect<boolean, LocatorBridgeError>;
  readonly probe: (
    session: CdpSession,
    handle: string,
    action: ProbeAction,
    timeoutMs?: number,
  ) => Effect.Effect<ProbeOk, LocatorBridgeError>;
  readonly read: (
    session: CdpSession,
    handle: string,
    what: ReadWhat,
    timeoutMs?: number,
  ) => Effect.Effect<Json, LocatorBridgeError>;
  readonly readAll: (
    session: CdpSession,
    expr: StepsExpr,
    what: ReadAllWhat,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<string | null>, LocatorBridgeError>;
  readonly selectOption: (
    session: CdpSession,
    handle: string,
    values: ReadonlyArray<TextMatch>,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<string>, LocatorBridgeError>;
  readonly target: (
    session: CdpSession,
    handle: string,
    purpose: TargetPurpose,
    timeoutMs?: number,
  ) => Effect.Effect<TargetHandle, LocatorBridgeError>;
  readonly resolveTargetPoint: (
    session: CdpSession,
    handle: string,
    action?: ProbeAction,
    timeoutMs?: number,
  ) => Effect.Effect<
    { readonly x: number; readonly y: number; readonly box: Box },
    LocatorBridgeError
  >;
  readonly inspectElement: (
    session: CdpSession,
    handle: string,
    timeoutMs?: number,
  ) => Effect.Effect<ElementInspection, LocatorBridgeError>;
}

export class LocatorBridge extends Context.Service<LocatorBridge, LocatorBridgeService>()(
  "@onicode/obu-core/locator/LocatorBridge",
) {}

export const makeLocatorBridge = (): LocatorBridgeService => {
  let observeCounter = 0;

  const evalStrictRaw = Effect.fnUntraced(function* (
    session: CdpSession,
    expression: string,
    options: {
      readonly awaitPromise: boolean;
      readonly returnByValue: boolean;
      readonly timeoutMs: number;
    },
  ) {
    const reply = yield* session
      .evaluateStrict(expression, options)
      .pipe(
        Effect.mapError((error): LocatorBridgeError =>
          documentGone(error) ? new DocumentGone({ detail: error.message }) : error,
        ),
      );
    const exception = extractExceptionMessage(reply);
    if (exception !== undefined) {
      if (isDocumentGoneMessage(exception)) {
        return yield* new DocumentGone({ detail: exception });
      }
      return yield* new LocatorPageError({ code: "DRIVER_ERROR", detail: exception });
    }
    return reply;
  });

  const installBundle = Effect.fn("LocatorBridge.installBundle")(function* (
    session: CdpSession,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    yield* evalStrictRaw(session, locatorBundle.source, {
      awaitPromise: false,
      returnByValue: true,
      timeoutMs,
    });
  });

  const ensureInstalled = Effect.fn("LocatorBridge.ensureInstalled")(function* (
    session: CdpSession,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const probeReply = yield* evalStrictRaw(session, `Boolean(globalThis[Symbol.for("oni.m")])`, {
      awaitPromise: false,
      returnByValue: true,
      timeoutMs,
    });
    if (booleanAt(probeReply, "result", "value") === true) return;
    yield* installBundle(session, timeoutMs);
  });

  const callOnce = Effect.fn("LocatorBridge.callOnce")(function* (
    session: CdpSession,
    method: string,
    arg: Json,
    options?: CallOptions,
  ) {
    const reply = yield* evalStrictRaw(session, buildMatcherCallExpression(method, arg), {
      awaitPromise: options?.awaitPromise ?? true,
      returnByValue: options?.returnByValue ?? true,
      timeoutMs: options?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    });
    return (at(reply, "result", "value") ?? null) as Json;
  });

  const callWithReply = Effect.fnUntraced(function* (
    session: CdpSession,
    method: string,
    arg: Json,
    options: {
      readonly awaitPromise: boolean;
      readonly returnByValue: boolean;
      readonly timeoutMs: number;
    },
  ) {
    const expression = buildMatcherCallExpression(method, arg);
    const first = yield* evalStrictRaw(session, expression, options);
    if (at(first, "result", "value") !== MATCHER_MISSING_SENTINEL) {
      return first;
    }
    yield* installBundle(session, options.timeoutMs);
    const second = yield* evalStrictRaw(session, expression, options);
    if (at(second, "result", "value") === MATCHER_MISSING_SENTINEL) {
      return yield* new LocatorPageError({
        code: "DRIVER_ERROR",
        detail: "page matcher remained unavailable after installation",
      });
    }
    return second;
  });

  const call = Effect.fn("LocatorBridge.call")(function* (
    session: CdpSession,
    method: string,
    arg: Json,
    options?: CallOptions,
  ) {
    const reply = yield* callWithReply(session, method, arg, {
      awaitPromise: options?.awaitPromise ?? true,
      returnByValue: options?.returnByValue ?? true,
      timeoutMs: options?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    });
    return (at(reply, "result", "value") ?? null) as Json;
  });

  const cancel = Effect.fn("LocatorBridge.cancel")(function* (session: CdpSession, id: string) {
    const value = yield* callOnce(
      session,
      "cancel",
      { id },
      { awaitPromise: false, returnByValue: true, timeoutMs: 2_000 },
    );
    if (value === MATCHER_MISSING_SENTINEL) return false;
    return booleanAt(value, "cancelled") ?? false;
  });

  const observe = Effect.fn("LocatorBridge.observe")(function* (
    session: CdpSession,
    options: ObserveOptions,
  ) {
    observeCounter += 1;
    const baseId = options.id ?? `obs-${observeCounter}`;
    const startMs = yield* Clock.currentTimeMillis;
    const deadlineMs = startMs + Math.max(0, options.waitMs);
    let sinceRev = options.sinceRev;

    for (let attempt = 0; attempt <= MAX_OBSERVE_RESUMES; attempt += 1) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remainingMs = Math.max(0, deadlineMs - nowMs);
      const id = attempt === 0 ? baseId : `${baseId}-${attempt}`;
      const payload: JsonObject = {
        id,
        expr: options.expr as unknown as Json,
        waitMs: remainingMs,
        ...(sinceRev === undefined ? {} : { sinceRev }),
        ...(options.nearest === undefined ? {} : { nearest: options.nearest }),
      };

      const outcome = yield* Effect.result(
        call(session, "observe", payload, {
          awaitPromise: true,
          returnByValue: true,
          timeoutMs: remainingMs + OBSERVE_TIMEOUT_SLACK_MS,
        }).pipe(Effect.onInterrupt(() => cancel(session, id).pipe(Effect.ignore))),
      );

      if (Result.isFailure(outcome)) {
        const failure = outcome.failure;
        if (failure._tag === "DocumentGone" && attempt < MAX_OBSERVE_RESUMES) {
          sinceRev = undefined;
          const afterMs = yield* Clock.currentTimeMillis;
          const waitBeforeRetry = Math.min(RESUME_BACKOFF_MS, Math.max(0, deadlineMs - afterMs));
          if (waitBeforeRetry > 0) {
            yield* Effect.sleep(Duration.millis(waitBeforeRetry));
          }
          continue;
        }
        return yield* failure;
      }

      const raw = outcome.success;
      const envelopeError = checkPageEnvelope(raw);
      if (envelopeError !== undefined) return yield* envelopeError;

      const decoded = yield* Effect.result(decodeObservation(raw));
      if (Result.isFailure(decoded)) {
        return yield* new LocatorPageError({
          code: "DRIVER_ERROR",
          detail: `invalid observation payload: ${decoded.failure.message}`,
        });
      }
      return decoded.success;
    }

    return yield* new DocumentGone({ detail: "document kept navigating during observe" });
  });

  const probe = Effect.fn("LocatorBridge.probe")(function* (
    session: CdpSession,
    handle: string,
    action: ProbeAction,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const raw = yield* call(
      session,
      "probe",
      { h: handle, action },
      { awaitPromise: true, returnByValue: true, timeoutMs },
    );
    const envelopeError = checkPageEnvelope(raw);
    if (envelopeError !== undefined) return yield* envelopeError;
    const ok = parseProbeOk(raw);
    if (ok === undefined) {
      return yield* new LocatorPageError({
        code: "DRIVER_ERROR",
        detail: "invalid probe payload from page matcher",
      });
    }
    return ok;
  });

  const read = Effect.fn("LocatorBridge.read")(function* (
    session: CdpSession,
    handle: string,
    what: ReadWhat,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const raw = yield* call(
      session,
      "read",
      { h: handle, what },
      { awaitPromise: false, returnByValue: true, timeoutMs },
    );
    const envelopeError = checkPageEnvelope(raw);
    if (envelopeError !== undefined) return yield* envelopeError;
    if (!isJsonObject(raw) || !Object.hasOwn(raw, "value")) {
      return yield* new LocatorPageError({
        code: "DRIVER_ERROR",
        detail: "invalid read payload from page matcher",
      });
    }
    return (raw.value ?? null) as Json;
  });

  const readAll = Effect.fn("LocatorBridge.readAll")(function* (
    session: CdpSession,
    expr: StepsExpr,
    what: ReadAllWhat,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const raw = yield* call(
      session,
      "readAll",
      { expr: expr as unknown as Json, what },
      { awaitPromise: false, returnByValue: true, timeoutMs },
    );
    const envelopeError = checkPageEnvelope(raw);
    if (envelopeError !== undefined) return yield* envelopeError;
    if (!isJsonObject(raw) || !Array.isArray(raw.values)) {
      return yield* new LocatorPageError({
        code: "DRIVER_ERROR",
        detail: "invalid readAll payload from page matcher",
      });
    }
    return raw.values.map((item) => (typeof item === "string" ? item : null));
  });

  const selectOption = Effect.fn("LocatorBridge.selectOption")(function* (
    session: CdpSession,
    handle: string,
    values: ReadonlyArray<TextMatch>,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const raw = yield* call(
      session,
      "selectOption",
      { h: handle, values: values as unknown as Json },
      { awaitPromise: false, returnByValue: true, timeoutMs },
    );
    const envelopeError = checkPageEnvelope(raw);
    if (envelopeError !== undefined) return yield* envelopeError;
    if (!isJsonObject(raw) || !Array.isArray(raw.value)) {
      return yield* new LocatorPageError({
        code: "DRIVER_ERROR",
        detail: "invalid selectOption payload from page matcher",
      });
    }
    return raw.value.filter((item): item is string => typeof item === "string");
  });

  const target = Effect.fn("LocatorBridge.target")(function* (
    session: CdpSession,
    handle: string,
    purpose: TargetPurpose,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const reply = yield* callWithReply(
      session,
      "target",
      { h: handle, purpose },
      { awaitPromise: false, returnByValue: false, timeoutMs },
    );
    const objectId = stringAt(reply, "result", "objectId");
    if (objectId === undefined) {
      return yield* new LocatorRefusal({
        code: "NODE_STALE",
        detail:
          purpose === "files"
            ? "target is missing or is not an <input type=file>"
            : "target element is no longer live",
      });
    }
    const described = yield* session
      .send("DOM.describeNode", { objectId }, timeoutMs)
      .pipe(Effect.orElseSucceed(() => undefined));
    const backendNodeId = numberAt(described, "node", "backendNodeId");
    const result: TargetHandle = {
      objectId,
      ...(backendNodeId === undefined ? {} : { backendNodeId }),
    };
    return result;
  });

  const resolveTargetPoint = Effect.fn("LocatorBridge.resolveTargetPoint")(function* (
    session: CdpSession,
    handle: string,
    action: ProbeAction = "click",
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const probed = yield* probe(session, handle, action, timeoutMs);
    return { x: probed.x, y: probed.y, box: probed.box };
  });

  const inspectElement = Effect.fn("LocatorBridge.inspectElement")(function* (
    session: CdpSession,
    handle: string,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    const resolved = yield* target(session, handle, "focus", timeoutMs);
    const reply = yield* session
      .send(
        "Runtime.callFunctionOn",
        {
          objectId: resolved.objectId,
          functionDeclaration: INSPECT_FUNCTION,
          returnByValue: true,
        },
        timeoutMs,
      )
      .pipe(
        Effect.mapError((error): LocatorBridgeError =>
          documentGone(error) ? new DocumentGone({ detail: error.message }) : error,
        ),
      );
    const exception = extractExceptionMessage(reply);
    if (exception !== undefined) {
      return yield* new LocatorPageError({ code: "DRIVER_ERROR", detail: exception });
    }
    const parsed = parseInspection(at(reply, "result", "value"));
    if (parsed === undefined) {
      return yield* new LocatorPageError({
        code: "DRIVER_ERROR",
        detail: "invalid element inspection payload",
      });
    }
    return parsed;
  });

  return LocatorBridge.of({
    bundleSha256: locatorBundle.sha256,
    ensureInstalled,
    callOnce,
    call,
    observe,
    cancel,
    probe,
    read,
    readAll,
    selectOption,
    target,
    resolveTargetPoint,
    inspectElement,
  });
};

export const layer = Layer.sync(LocatorBridge, makeLocatorBridge);
