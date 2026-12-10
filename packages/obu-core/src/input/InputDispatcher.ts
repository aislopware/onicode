import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import type { CdpSession } from "../cdp/CdpSession.ts";
import type { CdpFailure } from "../cdp/errors.ts";
import type { JsonObject } from "../cdp/json.ts";
import * as Behavior from "../core/Behavior.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import type { Modifier } from "../rpc/schemas.ts";
import {
  type InvalidKeyError,
  type KeySpec,
  MODIFIER_SHIFT,
  comboEvents,
  isMacOsPlatform,
  keyEvent,
  namedKey,
  modifiersMask,
  parseKeyCombo,
  parseSingleKey,
  selectAllEvents,
} from "./keys.ts";
import {
  type BoundingBox,
  type Point,
  clickTargetOf,
  generateMousePath,
  pickStartPoint,
  snapPoint,
  typingCadenceMs,
} from "./mousePath.ts";
import {
  type UploadPathError,
  type UploadResult,
  uploadFilesToBackendNode,
  uploadFilesToObject,
} from "./upload.ts";

export type MouseButton = "left" | "right" | "middle";

export interface MouseState {
  x: number;
  y: number;
  initialized: boolean;
  readonly attachedBrowser: boolean;
  readonly stealth: boolean;
  fastMove: boolean;
  dispatchCount?: number;
}

export const makeMouseState = (
  attachedBrowser = false,
  stealth = !attachedBrowser,
): MouseState => ({
  x: 0,
  y: 0,
  initialized: false,
  attachedBrowser,
  stealth,
  fastMove: false,
  dispatchCount: 0,
});

export interface MoveMouseOptions {
  readonly stealth?: boolean;
}

export interface ClickOptions {
  readonly button?: MouseButton;
  readonly clickCount?: number;
  readonly modifiers?: ReadonlyArray<Modifier>;
  readonly bounds?: BoundingBox;
  readonly stealth?: boolean;
}

export interface HoverOptions {
  readonly stealth?: boolean;
}

export interface DragOptions {
  readonly button?: MouseButton;
  readonly modifiers?: ReadonlyArray<Modifier>;
  readonly stealth?: boolean;
}

export interface ScrollOptions {
  readonly x?: number;
  readonly y?: number;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly steps?: number;
  readonly modifiers?: ReadonlyArray<Modifier>;
}

export interface TypeTextOptions {
  readonly delayMs?: number;
}

export interface KeyOptions {
  readonly delayMs?: number;
  readonly macOs?: boolean;
}

const BUTTON_MASK: Readonly<Record<MouseButton, number>> = {
  left: 1,
  right: 2,
  middle: 4,
};

const ATTACHED_SLOW_MOVE_MS = 400;

const sleepPositive = (ms: number): Effect.Effect<void> =>
  ms > 0 ? Effect.sleep(Duration.millis(ms)) : Effect.void;

export class InputDispatcher extends Context.Service<
  InputDispatcher,
  {
    readonly moveMouse: (
      session: CdpSession,
      state: MouseState,
      toX: number,
      toY: number,
      options?: MoveMouseOptions,
    ) => Effect.Effect<Point, CdpFailure>;
    readonly click: (
      session: CdpSession,
      state: MouseState,
      x: number,
      y: number,
      options?: ClickOptions,
    ) => Effect.Effect<Point, CdpFailure>;
    readonly hover: (
      session: CdpSession,
      state: MouseState,
      x: number,
      y: number,
      bounds?: BoundingBox,
      options?: HoverOptions,
    ) => Effect.Effect<Point, CdpFailure>;
    readonly drag: (
      session: CdpSession,
      state: MouseState,
      fromX: number,
      fromY: number,
      toX: number,
      toY: number,
      options?: DragOptions,
    ) => Effect.Effect<void, CdpFailure>;
    readonly scroll: (
      session: CdpSession,
      state: MouseState,
      options: ScrollOptions,
    ) => Effect.Effect<void, CdpFailure>;
    readonly typeText: (
      session: CdpSession,
      text: string,
      options?: TypeTextOptions,
    ) => Effect.Effect<void, CdpFailure>;
    readonly pressKey: (
      session: CdpSession,
      key: string,
      options?: KeyOptions,
    ) => Effect.Effect<void, CdpFailure | InvalidKeyError>;
    readonly keyDown: (
      session: CdpSession,
      key: string,
      options?: KeyOptions,
    ) => Effect.Effect<void, CdpFailure | InvalidKeyError>;
    readonly keyUp: (
      session: CdpSession,
      key: string,
      options?: KeyOptions,
    ) => Effect.Effect<void, CdpFailure | InvalidKeyError>;
    readonly selectAll: (session: CdpSession, macOs?: boolean) => Effect.Effect<void, CdpFailure>;
    readonly insertText: (session: CdpSession, text: string) => Effect.Effect<void, CdpFailure>;
    readonly uploadFiles: (
      session: CdpSession,
      backendNodeId: number,
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<UploadResult, CdpFailure | UploadPathError>;
    readonly uploadFilesByObjectId: (
      session: CdpSession,
      objectId: string,
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<UploadResult, CdpFailure | UploadPathError>;
  }
>()("@onicode/obu-core/input/InputDispatcher") {}

const make = Effect.gen(function* () {
  const rngService = yield* Rng.Rng;
  const behavior = yield* Behavior.Behavior;
  const fs = yield* SecureFs.SecureFs;
  const profile = behavior.profile;
  const rng = yield* rngService.create;

  const dispatchMouseEvent = (session: CdpSession, state: MouseState, params: JsonObject) =>
    Effect.suspend(() => {
      state.dispatchCount = (state.dispatchCount ?? 0) + 1;
      return session.send("Input.dispatchMouseEvent", params);
    });

  const dispatchMovePoint = Effect.fnUntraced(function* (
    session: CdpSession,
    state: MouseState,
    nextX: number,
    nextY: number,
    buttons: number,
    modifiers: number,
  ) {
    const snapped = snapPoint(nextX, nextY);
    if (state.initialized && snapped.x === state.x && snapped.y === state.y) return;
    const movementX = state.initialized ? snapped.x - state.x : 0;
    const movementY = state.initialized ? snapped.y - state.y : 0;
    const before = yield* Clock.currentTimeMillis;
    yield* dispatchMouseEvent(session, state, {
      type: "mouseMoved",
      x: snapped.x,
      y: snapped.y,
      movementX,
      movementY,
      buttons,
      modifiers,
      pointerType: "mouse",
    });
    const elapsed = (yield* Clock.currentTimeMillis) - before;
    if (state.attachedBrowser && elapsed >= ATTACHED_SLOW_MOVE_MS) {
      state.fastMove = true;
    }
    state.x = snapped.x;
    state.y = snapped.y;
    state.initialized = true;
  });

  const moveAlongPath = Effect.fnUntraced(function* (
    session: CdpSession,
    state: MouseState,
    toX: number,
    toY: number,
    buttons: number,
    modifiers: number,
    useStealth: boolean,
  ) {
    const target = snapPoint(toX, toY);
    if (!useStealth) {
      yield* dispatchMovePoint(session, state, target.x, target.y, buttons, modifiers);
      return target;
    }
    const origin = state.initialized ? { x: state.x, y: state.y } : pickStartPoint(rng);
    const path = generateMousePath(rng, profile, origin, target);
    for (const step of path) {
      yield* dispatchMovePoint(session, state, step.x, step.y, buttons, modifiers);
      const waitMs = state.fastMove ? 1 : step.delayMs;
      yield* sleepPositive(waitMs);
    }
    if (!state.initialized || state.x !== target.x || state.y !== target.y) {
      yield* dispatchMovePoint(session, state, target.x, target.y, buttons, modifiers);
    }
    return target;
  });

  const moveMouse = Effect.fn("InputDispatcher.moveMouse")(function* (
    session: CdpSession,
    state: MouseState,
    toX: number,
    toY: number,
    options?: MoveMouseOptions,
  ) {
    const useStealth = options?.stealth ?? state.stealth;
    return yield* Effect.uninterruptible(moveAlongPath(session, state, toX, toY, 0, 0, useStealth));
  });

  const maybeTremor = Effect.fnUntraced(function* (
    session: CdpSession,
    state: MouseState,
    target: Point,
    bounds: BoundingBox,
    modifiers: number,
  ) {
    if (bounds.width < 12 || bounds.height < 12) return;
    const jitterX = Math.max(
      Math.ceil(bounds.x + 1),
      Math.min(Math.floor(bounds.x + bounds.width - 1), target.x + rng.range(-1, 1)),
    );
    const jitterY = Math.max(
      Math.ceil(bounds.y + 1),
      Math.min(Math.floor(bounds.y + bounds.height - 1), target.y + rng.range(-1, 1)),
    );
    if (jitterX === target.x && jitterY === target.y) return;
    yield* dispatchMovePoint(session, state, jitterX, jitterY, 0, modifiers);
    yield* sleepPositive(state.fastMove ? 1 : rng.range(10, 22));
    yield* dispatchMovePoint(session, state, target.x, target.y, 0, modifiers);
  });

  const click = Effect.fn("InputDispatcher.click")(function* (
    session: CdpSession,
    state: MouseState,
    x: number,
    y: number,
    options?: ClickOptions,
  ) {
    const button = options?.button ?? "left";
    const clickCount = Math.max(1, Math.min(3, Math.trunc(options?.clickCount ?? 1)));
    const modifiers = modifiersMask(options?.modifiers);
    const buttonBit = BUTTON_MASK[button];
    const useStealth = options?.stealth ?? state.stealth;
    const target = useStealth
      ? clickTargetOf(rng, x, y, options?.bounds, profile.clickPrecision)
      : snapPoint(x, y);

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* moveAlongPath(session, state, target.x, target.y, 0, modifiers, useStealth);
        if (useStealth && options?.bounds !== undefined) {
          yield* maybeTremor(session, state, target, options.bounds, modifiers);
        }
        for (let count = 1; count <= clickCount; count += 1) {
          yield* dispatchMouseEvent(session, state, {
            type: "mousePressed",
            x: target.x,
            y: target.y,
            button,
            buttons: buttonBit,
            clickCount: count,
            modifiers,
            force: 0.5,
            pointerType: "mouse",
          });
          if (useStealth) {
            yield* sleepPositive(state.fastMove ? 1 : rng.range(28, 70));
          }
          yield* dispatchMouseEvent(session, state, {
            type: "mouseReleased",
            x: target.x,
            y: target.y,
            button,
            buttons: 0,
            clickCount: count,
            modifiers,
            pointerType: "mouse",
          });
          if (useStealth && count < clickCount) {
            yield* sleepPositive(state.fastMove ? 1 : rng.range(45, 80));
          }
        }
        return target;
      }),
    );
  });

  const hover = Effect.fn("InputDispatcher.hover")(function* (
    session: CdpSession,
    state: MouseState,
    x: number,
    y: number,
    bounds?: BoundingBox,
    options?: HoverOptions,
  ) {
    const useStealth = options?.stealth ?? state.stealth;
    const target = useStealth
      ? clickTargetOf(rng, x, y, bounds, profile.clickPrecision)
      : snapPoint(x, y);
    return yield* Effect.uninterruptible(
      moveAlongPath(session, state, target.x, target.y, 0, 0, useStealth),
    );
  });

  const drag = Effect.fn("InputDispatcher.drag")(function* (
    session: CdpSession,
    state: MouseState,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    options?: DragOptions,
  ) {
    const button = options?.button ?? "left";
    const modifiers = modifiersMask(options?.modifiers);
    const buttonBit = BUTTON_MASK[button];
    const useStealth = options?.stealth ?? state.stealth;
    const start = snapPoint(fromX, fromY);
    const end = snapPoint(toX, toY);

    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* moveAlongPath(session, state, start.x, start.y, 0, modifiers, useStealth);
        yield* dispatchMouseEvent(session, state, {
          type: "mousePressed",
          x: start.x,
          y: start.y,
          button,
          buttons: buttonBit,
          clickCount: 1,
          modifiers,
          force: 0.5,
          pointerType: "mouse",
        });
        if (useStealth) {
          yield* sleepPositive(state.fastMove ? 1 : rng.range(30, 65));
        }
        let released = false;
        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* moveAlongPath(session, state, end.x, end.y, buttonBit, modifiers, useStealth);
            if (useStealth) {
              yield* sleepPositive(state.fastMove ? 1 : rng.range(20, 45));
            }
            yield* dispatchMouseEvent(session, state, {
              type: "mouseReleased",
              x: end.x,
              y: end.y,
              button,
              buttons: 0,
              clickCount: 1,
              modifiers,
              pointerType: "mouse",
            });
            released = true;
          }),
          Effect.suspend(() =>
            released
              ? Effect.void
              : dispatchMouseEvent(session, state, {
                  type: "mouseReleased",
                  x: state.x,
                  y: state.y,
                  button,
                  buttons: 0,
                  clickCount: 1,
                  modifiers,
                  pointerType: "mouse",
                }).pipe(Effect.ignore),
          ),
        );
      }),
    );
  });

  const scroll = Effect.fn("InputDispatcher.scroll")(function* (
    session: CdpSession,
    state: MouseState,
    options: ScrollOptions,
  ) {
    const totalDx = options.deltaX ?? 0;
    const totalDy = options.deltaY ?? 0;
    if (totalDx === 0 && totalDy === 0) return;
    const modifiers = modifiersMask(options.modifiers);
    const anchor = snapPoint(
      options.x ?? (state.initialized ? state.x : 640),
      options.y ?? (state.initialized ? state.y : 360),
    );
    const magnitude = Math.hypot(totalDx, totalDy);
    const steps = Math.max(
      1,
      Math.min(16, Math.trunc(options.steps ?? Math.max(3, Math.round(magnitude / 120)))),
    );

    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        let sentX = 0;
        let sentY = 0;
        for (let i = 1; i <= steps; i += 1) {
          const t = i / steps;
          const eased = t * t * (3 - 2 * t);
          const nextX = i === steps ? totalDx : Math.round(totalDx * eased);
          const nextY = i === steps ? totalDy : Math.round(totalDy * eased);
          const stepDx = nextX - sentX;
          const stepDy = nextY - sentY;
          sentX = nextX;
          sentY = nextY;
          if (stepDx === 0 && stepDy === 0) continue;
          yield* dispatchMouseEvent(session, state, {
            type: "mouseWheel",
            x: anchor.x,
            y: anchor.y,
            deltaX: stepDx,
            deltaY: stepDy,
            modifiers,
            pointerType: "mouse",
          });
          if (i < steps) {
            yield* sleepPositive(state.fastMove ? 1 : rng.range(12, 28));
          }
        }
      }),
    );
  });

  const dispatchAsciiChar = Effect.fnUntraced(function* (session: CdpSession, ch: string) {
    if (ch === "\n") {
      const enter = namedKey("Enter")!;
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* session.send("Input.dispatchKeyEvent", keyEvent("keyDown", enter, 0));
          yield* sleepPositive(rng.range(18, 42));
          yield* session.send("Input.dispatchKeyEvent", keyEvent("keyUp", enter, 0));
        }),
      );
      return;
    }
    const spec: KeySpec | undefined = namedKey(ch);
    if (spec === undefined || spec.code.length === 0) {
      yield* session.send("Input.insertText", { text: ch });
      return;
    }
    const modifiers = spec.shiftImplied ? MODIFIER_SHIFT : 0;
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* session.send("Input.dispatchKeyEvent", keyEvent("keyDown", spec, modifiers));
        yield* sleepPositive(rng.range(16, 36));
        yield* session.send("Input.dispatchKeyEvent", keyEvent("keyUp", spec, modifiers));
      }),
    );
  });

  const typeText = Effect.fn("InputDispatcher.typeText")(function* (
    session: CdpSession,
    text: string,
    options?: TypeTextOptions,
  ) {
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const chars = Array.from(normalized);
    let prev: string | undefined;
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!;
      const cp = ch.codePointAt(0) ?? 0;
      const isAsciiPrintable = (cp >= 0x20 && cp <= 0x7e) || ch === "\n" || ch === "\t";
      if (isAsciiPrintable) {
        if (ch === "\t") {
          const tab = namedKey("Tab")!;
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* session.send("Input.dispatchKeyEvent", keyEvent("rawKeyDown", tab, 0));
              yield* session.send("Input.dispatchKeyEvent", keyEvent("keyUp", tab, 0));
            }),
          );
        } else {
          yield* dispatchAsciiChar(session, ch);
        }
      } else {
        yield* session.send("Input.insertText", { text: ch });
      }
      if (i + 1 < chars.length) {
        const delayMs =
          options?.delayMs !== undefined
            ? Math.max(0, Math.round(options.delayMs))
            : typingCadenceMs(rng, profile, ch, prev);
        yield* sleepPositive(delayMs);
      }
      prev = ch;
    }
  });

  const pressKey = Effect.fn("InputDispatcher.pressKey")(function* (
    session: CdpSession,
    key: string,
    options?: KeyOptions,
  ) {
    const macOs = options?.macOs ?? isMacOsPlatform();
    const parsed = parseKeyCombo(key, macOs);
    if (Result.isFailure(parsed)) return yield* parsed.failure;
    const events = comboEvents(parsed.success, macOs);
    const holdMs = options?.delayMs ?? rng.range(18, 42);
    const midIndex = parsed.success.modifierKeys.length;
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        for (let i = 0; i < events.length; i += 1) {
          yield* session.send("Input.dispatchKeyEvent", events[i]!);
          if (i === midIndex) {
            yield* sleepPositive(holdMs);
          }
        }
      }),
    );
  });

  const keyDown = Effect.fn("InputDispatcher.keyDown")(function* (
    session: CdpSession,
    key: string,
    options?: KeyOptions,
  ) {
    const parsed = parseSingleKey(key, options?.macOs ?? isMacOsPlatform());
    if (Result.isFailure(parsed)) return yield* parsed.failure;
    const spec = parsed.success;
    const modifiers = (spec.modifierBit ?? 0) | (spec.shiftImplied ? MODIFIER_SHIFT : 0);
    const eventType =
      spec.text.length > 0 && spec.modifierBit === undefined ? "keyDown" : "rawKeyDown";
    yield* session.send("Input.dispatchKeyEvent", keyEvent(eventType, spec, modifiers));
  });

  const keyUp = Effect.fn("InputDispatcher.keyUp")(function* (
    session: CdpSession,
    key: string,
    options?: KeyOptions,
  ) {
    const parsed = parseSingleKey(key, options?.macOs ?? isMacOsPlatform());
    if (Result.isFailure(parsed)) return yield* parsed.failure;
    const spec = parsed.success;
    const modifiers = spec.shiftImplied ? MODIFIER_SHIFT : 0;
    yield* session.send("Input.dispatchKeyEvent", keyEvent("keyUp", spec, modifiers));
  });

  const selectAll = Effect.fn("InputDispatcher.selectAll")(function* (
    session: CdpSession,
    macOs?: boolean,
  ) {
    const events = selectAllEvents(macOs ?? isMacOsPlatform());
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        for (const event of events) {
          yield* session.send("Input.dispatchKeyEvent", event);
        }
      }),
    );
  });

  const insertText = Effect.fn("InputDispatcher.insertText")(function* (
    session: CdpSession,
    text: string,
  ) {
    yield* session.send("Input.insertText", { text });
  });

  const uploadFiles = Effect.fn("InputDispatcher.uploadFiles")(function* (
    session: CdpSession,
    backendNodeId: number,
    paths: ReadonlyArray<string>,
  ) {
    return yield* uploadFilesToBackendNode(session, backendNodeId, paths).pipe(
      Effect.provideService(SecureFs.SecureFs, fs),
    );
  });

  const uploadFilesByObjectId = Effect.fn("InputDispatcher.uploadFilesByObjectId")(function* (
    session: CdpSession,
    objectId: string,
    paths: ReadonlyArray<string>,
  ) {
    return yield* uploadFilesToObject(session, objectId, paths).pipe(
      Effect.provideService(SecureFs.SecureFs, fs),
    );
  });

  return InputDispatcher.of({
    moveMouse,
    click,
    hover,
    drag,
    scroll,
    typeText,
    pressKey,
    keyDown,
    keyUp,
    selectAll,
    insertText,
    uploadFiles,
    uploadFilesByObjectId,
  });
});

export const layer = Layer.effect(InputDispatcher, make);
