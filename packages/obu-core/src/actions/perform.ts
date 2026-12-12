// oxlint-disable effecttsgo/node-builtin-import -- Upload readback formats file basenames with platform path semantics.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { type CdpEvent, nextEvent } from "../cdp/CdpClient.ts";
import type { CdpSession, SessionSubscription } from "../cdp/CdpSession.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { type Json, stringAt } from "../cdp/json.ts";
import { stageUploadFile } from "../browser/Flatpak.ts";
import type * as SecureFs from "../core/SecureFs.ts";
import { isValidKey } from "../input/keys.ts";
import type * as LaneRuntime from "../lanes/LaneRuntime.ts";
import type { LocatorBridgeService } from "../locator/LocatorBridge.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { PerformAction, PerformPayload, PerformResult } from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";
import { mapKeyError, mapLocatorError } from "./observe.ts";

export const ELEMENT_CALL_TIMEOUT_MS = 15_000;
export const DEFAULT_NAVIGATION_WINDOW_MS = 300;
export const MAX_PRESS_SEQUENTIALLY_DELAY_MS = 10_000;

export const isMainFrameNavigationEvent = (
  event: CdpEvent,
  mainFrameId: string | undefined,
): boolean => {
  switch (event.method) {
    case "Page.frameRequestedNavigation": {
      const disposition = stringAt(event.params, "disposition");
      const frameId = stringAt(event.params, "frameId");
      return (
        (disposition === undefined || disposition === "currentTab") &&
        (mainFrameId === undefined || frameId === undefined || frameId === mainFrameId)
      );
    }
    case "Page.frameStartedNavigating": {
      const navType = stringAt(event.params, "navigationType") ?? "";
      const frameId = stringAt(event.params, "frameId");
      return (
        !navType.toLowerCase().endsWith("samedocument") &&
        (mainFrameId === undefined || frameId === undefined || frameId === mainFrameId)
      );
    }
    case "Page.frameStartedLoading": {
      const frameId = stringAt(event.params, "frameId");
      return mainFrameId === undefined || frameId === undefined || frameId === mainFrameId;
    }
    case "Page.frameNavigated": {
      const frameId = stringAt(event.params, "frame", "id");
      const parentId = stringAt(event.params, "frame", "parentId");
      return mainFrameId !== undefined ? frameId === mainFrameId : parentId === undefined;
    }
    default:
      return false;
  }
};

interface WatchOutcome {
  readonly navigated: boolean;
  readonly sawWindowOpen: boolean;
  readonly windowOpenUrl: string | undefined;
  readonly openedTargetId: string | undefined;
}

const isNavigationOrPopupEvent = (event: CdpEvent, mainFrameId: string | undefined): boolean =>
  isMainFrameNavigationEvent(event, mainFrameId) ||
  event.method === "Page.windowOpen" ||
  (event.method === "Target.targetCreated" &&
    stringAt(event.params, "targetInfo", "type") === "page");

// Untraced: internal helper called inside Actions.perform span.
const watchNavigation = Effect.fnUntraced(function* (
  subscription: SessionSubscription,
  mainFrameId: string | undefined,
  windowMs: number,
): Effect.fn.Return<WatchOutcome> {
  let navigated = false;
  let sawWindowOpen = false;
  let windowOpenUrl: string | undefined;
  let openedTargetId: string | undefined;

  const inspect = (event: CdpEvent) => {
    if (isMainFrameNavigationEvent(event, mainFrameId)) {
      navigated = true;
    } else if (event.method === "Page.windowOpen") {
      sawWindowOpen = true;
      windowOpenUrl = stringAt(event.params, "url") ?? windowOpenUrl;
    } else if (
      event.method === "Target.targetCreated" &&
      stringAt(event.params, "targetInfo", "type") === "page"
    ) {
      openedTargetId = stringAt(event.params, "targetInfo", "targetId") ?? openedTargetId;
    }
  };

  while (true) {
    const queued = subscription.poll();
    if (queued === undefined) break;
    if (queued !== Lagged) inspect(queued);
  }
  if (navigated || sawWindowOpen || openedTargetId !== undefined || windowMs <= 0) {
    return { navigated, sawWindowOpen, windowOpenUrl, openedTargetId };
  }
  const waited = yield* Effect.result(
    nextEvent(subscription, (event) => isNavigationOrPopupEvent(event, mainFrameId), windowMs),
  );
  if (Result.isSuccess(waited)) {
    inspect(waited.success);
  }
  return { navigated, sawWindowOpen, windowOpenUrl, openedTargetId };
});

const preValidateAction = (action: PerformAction): ObuWorkerError | undefined => {
  if (action.type === "press" && !isValidKey(action.key)) {
    return new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: `invalid key '${action.key}'`,
      dispatched: "no",
    });
  }
  if (action.type === "setInputFiles" && action.files.length === 0) {
    return new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: "setInputFiles requires at least one file path",
      dispatched: "no",
    });
  }
  return undefined;
};

// Untraced: internal helper called inside Actions.perform span.
const focusTarget = Effect.fnUntraced(function* (
  session: CdpSession,
  locator: LocatorBridgeService,
  handle: string,
) {
  const resolved = yield* locator
    .target(session, handle, "focus", ELEMENT_CALL_TIMEOUT_MS)
    .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
  yield* session.send("DOM.focus", { objectId: resolved.objectId }, ELEMENT_CALL_TIMEOUT_MS).pipe(
    Effect.mapError((error) => toObuWorkerError(error, "no")),
    Effect.ensuring(
      session
        .send("Runtime.releaseObject", { objectId: resolved.objectId }, 2_000)
        .pipe(Effect.ignore),
    ),
  );
});

// Untraced: internal helper called inside Actions.perform span.
const readFillReadback = Effect.fnUntraced(function* (
  session: CdpSession,
  locator: LocatorBridgeService,
  handle: string,
) {
  const valueRes = yield* Effect.result(
    locator.read(session, handle, "inputValue", ELEMENT_CALL_TIMEOUT_MS),
  );
  if (Result.isSuccess(valueRes)) return valueRes.success;
  if (valueRes.failure._tag === "LocatorPageError") {
    return yield* locator
      .read(session, handle, "innerText", ELEMENT_CALL_TIMEOUT_MS)
      .pipe(Effect.mapError((error) => mapLocatorError(error, "unknown")));
  }
  return yield* mapLocatorError(valueRes.failure, "unknown");
});

export interface PerformDeps {
  readonly session: Session.Session["Service"];
  readonly lane: LaneRuntime.LaneRuntime["Service"];
  readonly fs: SecureFs.SecureFs["Service"];
  readonly navigationWindowMs: number;
}

export const runPerform = Effect.fn("Actions.perform")(function* (
  deps: PerformDeps,
  payload: PerformPayload,
): Effect.fn.Return<PerformResult, ObuWorkerError> {
  const validationError = preValidateAction(payload.action);
  if (validationError !== undefined) return yield* validationError;

  const tab = yield* deps.session.resolveTab(payload.tab);
  const { page } = tab;
  const { session: cdp, locator, input } = page;
  const action = payload.action;

  return yield* tab.withLock(
    page.withBusy(
      Effect.gen(function* () {
        const dialogStartIndex = page.state.dialogs.length;
        const windowOpenBefore = page.state.windowOpenCount;
        const windowMs = payload.watchNavigationMs ?? deps.navigationWindowMs;
        const stealth = page.state.stealth;

        if (action.type === "check" || action.type === "uncheck") {
          const current = yield* locator
            .read(cdp, payload.h, "checked", ELEMENT_CALL_TIMEOUT_MS)
            .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
          if (typeof current !== "boolean") {
            return yield* new ObuWorkerError({
              code: "BAD_ARGUMENT",
              message: "the target has no checked state",
              dispatched: "no",
            });
          }
          const want = action.type === "check";
          if (current === want) {
            return { readback: want } satisfies PerformResult;
          }
        }

        const probed = yield* locator
          .probe(cdp, payload.h, action.type, ELEMENT_CALL_TIMEOUT_MS)
          .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
        if (!Number.isFinite(probed.x) || !Number.isFinite(probed.y)) {
          return yield* new ObuWorkerError({
            code: "BAD_MATCHER",
            message: "probe returned no point",
            dispatched: "no",
          });
        }

        if (action.type === "scrollIntoView" || action.type === "scrollUntilVisible") {
          return {} satisfies PerformResult;
        }

        const { readback, navigated, sawWindowOpen, windowOpenUrl, openedTargetId } =
          yield* Effect.scoped(
            Effect.gen(function* () {
              // Subscribe before dispatching input only when watching for post-action navigation.
              const navSub = windowMs > 0 ? yield* cdp.subscribe : undefined;
              const mainFrameId = page.mainFrameId;
              let resultReadback: Json | undefined;

              switch (action.type) {
                case "click":
                case "dblclick": {
                  const beforeCount = page.state.mouse.dispatchCount ?? 0;
                  yield* input
                    .click(cdp, page.state.mouse, probed.x, probed.y, {
                      button: action.button ?? "left",
                      clickCount: action.type === "dblclick" ? 2 : 1,
                      stealth,
                      ...(action.modifiers === undefined ? {} : { modifiers: action.modifiers }),
                    })
                    .pipe(
                      Effect.mapError((error) =>
                        toObuWorkerError(
                          error,
                          (page.state.mouse.dispatchCount ?? 0) !== beforeCount ? "unknown" : "no",
                        ),
                      ),
                    );
                  break;
                }
                case "hover": {
                  const beforeCount = page.state.mouse.dispatchCount ?? 0;
                  yield* input
                    .hover(cdp, page.state.mouse, probed.x, probed.y, undefined, { stealth })
                    .pipe(
                      Effect.mapError((error) =>
                        toObuWorkerError(
                          error,
                          (page.state.mouse.dispatchCount ?? 0) !== beforeCount ? "unknown" : "no",
                        ),
                      ),
                    );
                  break;
                }
                case "check":
                case "uncheck": {
                  const want = action.type === "check";
                  const beforeCount = page.state.mouse.dispatchCount ?? 0;
                  yield* input
                    .click(cdp, page.state.mouse, probed.x, probed.y, { stealth })
                    .pipe(
                      Effect.mapError((error) =>
                        toObuWorkerError(
                          error,
                          (page.state.mouse.dispatchCount ?? 0) !== beforeCount ? "unknown" : "no",
                        ),
                      ),
                    );
                  const after = yield* locator
                    .read(cdp, payload.h, "checked", ELEMENT_CALL_TIMEOUT_MS)
                    .pipe(Effect.mapError((error) => mapLocatorError(error, "unknown")));
                  if (after !== want) {
                    return yield* new ObuWorkerError({
                      code: "NOT_TOGGLED",
                      message: "clicked; the checked state did not change",
                      dispatched: "unknown",
                      detail: "clicked; the checked state did not change",
                    });
                  }
                  resultReadback = after;
                  break;
                }
                case "fill": {
                  yield* focusTarget(cdp, locator, payload.h);
                  yield* input.selectAll(cdp).pipe(Effect.mapError(mapKeyError));
                  if (action.value.length === 0) {
                    yield* input.pressKey(cdp, "Backspace").pipe(Effect.mapError(mapKeyError));
                  } else {
                    yield* input.insertText(cdp, action.value).pipe(Effect.mapError(mapKeyError));
                  }
                  resultReadback = yield* readFillReadback(cdp, locator, payload.h);
                  break;
                }
                case "pressSequentially": {
                  yield* focusTarget(cdp, locator, payload.h);
                  const delayMs = Math.min(
                    MAX_PRESS_SEQUENTIALLY_DELAY_MS,
                    Math.max(0, action.delay ?? 0),
                  );
                  yield* input
                    .typeText(cdp, action.text, { delayMs })
                    .pipe(Effect.mapError(mapKeyError));
                  break;
                }
                case "press": {
                  yield* focusTarget(cdp, locator, payload.h);
                  yield* input.pressKey(cdp, action.key).pipe(Effect.mapError(mapKeyError));
                  break;
                }
                case "selectOption": {
                  const selected = yield* locator
                    .selectOption(cdp, payload.h, action.values, ELEMENT_CALL_TIMEOUT_MS)
                    .pipe(
                      Effect.mapError((error) =>
                        error._tag === "LocatorRefusal"
                          ? mapLocatorError(error, "no")
                          : mapLocatorError(error, "unknown", { goneAsNavFailed: true }),
                      ),
                    );
                  resultReadback = [...selected];
                  break;
                }
                case "setInputFiles": {
                  const resolved = yield* locator
                    .target(cdp, payload.h, "files", ELEMENT_CALL_TIMEOUT_MS)
                    .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
                  const stagingDir = deps.lane.flatpakStagingDir();
                  const uploadResult = yield* Effect.gen(function* () {
                    const stagedPaths: Array<string> = [];
                    for (const rawPath of action.files) {
                      const canon = yield* deps.fs
                        .realPath(rawPath)
                        .pipe(Effect.orElseSucceed(() => rawPath));
                      const staged = yield* stageUploadFile(stagingDir, canon, deps.fs).pipe(
                        Effect.mapError(
                          (error) =>
                            new ObuWorkerError({
                              code: "DRIVER_ERROR",
                              message: error.message,
                              dispatched: "no",
                            }),
                        ),
                      );
                      stagedPaths.push(staged);
                    }
                    return yield* input
                      .uploadFilesByObjectId(cdp, resolved.objectId, stagedPaths)
                      .pipe(
                        Effect.mapError((error) =>
                          error._tag === "UploadPathError"
                            ? new ObuWorkerError({
                                code: "BAD_ARGUMENT",
                                message: error.message,
                                dispatched: "no",
                              })
                            : toObuWorkerError(error, "unknown"),
                        ),
                      );
                  }).pipe(
                    Effect.ensuring(
                      cdp
                        .send("Runtime.releaseObject", { objectId: resolved.objectId }, 2_000)
                        .pipe(Effect.ignore),
                    ),
                  );
                  const basenames = action.files.map((filePath) => NodePath.basename(filePath));
                  switch (uploadResult.check._tag) {
                    case "Verified":
                      resultReadback = { files: basenames, verified: true };
                      break;
                    case "Unverified":
                      resultReadback = {
                        files: basenames,
                        verified: false,
                        note: uploadResult.summary,
                      };
                      break;
                    case "Empty":
                    case "Unreadable":
                      resultReadback = {
                        files: basenames,
                        verified: false,
                        delivered: false,
                        note: uploadResult.summary,
                      };
                      break;
                  }
                  break;
                }
              }

              if (navSub === undefined) {
                return {
                  readback: resultReadback,
                  navigated: false,
                  sawWindowOpen: false,
                  windowOpenUrl: undefined,
                  openedTargetId: undefined,
                };
              }
              const watched = yield* watchNavigation(navSub, mainFrameId, windowMs);
              return { readback: resultReadback, ...watched };
            }),
          );

        let openedTab = openedTargetId;
        if (
          openedTab === undefined &&
          (sawWindowOpen || page.state.windowOpenCount > windowOpenBefore)
        ) {
          const popupUrl = windowOpenUrl ?? page.state.lastWindowOpenUrl;
          const targets = yield* deps.lane.listTargets.pipe(Effect.orElseSucceed(() => []));
          const others = targets.filter((candidate) => candidate.id !== tab.id);
          const byUrl =
            popupUrl !== undefined && popupUrl.length > 0
              ? others.find((candidate) => candidate.url === popupUrl)
              : undefined;
          openedTab = byUrl?.id ?? others[others.length - 1]?.id;
        }

        const dialogs = page.state.dialogs;
        const newestDialog =
          dialogs.length > dialogStartIndex ? dialogs[dialogs.length - 1] : undefined;

        const out: PerformResult = {
          ...(readback === undefined ? {} : { readback }),
          ...(navigated ? { navigated: true as const } : {}),
          ...(newestDialog === undefined
            ? {}
            : { dialog: { type: newestDialog.kind, message: newestDialog.message } }),
          ...(openedTab === undefined ? {} : { openedTab }),
        };
        return out;
      }),
    ),
  );
});
