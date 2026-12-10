import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SecureFs from "../core/SecureFs.ts";
import * as LaneRuntime from "../lanes/LaneRuntime.ts";
import type { ObuWorkerError } from "../rpc/errors.ts";
import type {
  BlockUrlsPayload,
  DialogPolicyPayload,
  DialogsListPayload,
  DialogsListResult,
  DownloadsListPayload,
  DownloadsListResult,
  EmulateMediaPayload,
  ExpectDialogPayload,
  KeyboardPayload,
  NavigatePayload,
  NavigateResult,
  Observation,
  ObservePayload,
  PageLogsPayload,
  PageLogsResult,
  PerformPayload,
  PerformResult,
  ReadAllPayload,
  ReadAllResult,
  ReadPayload,
  ReadResult,
  ScreenshotPayload,
  ScreenshotResult,
  TabMetaPayload,
  TabMetaResult,
  ViewportSetPayload,
  WaitForDownloadPayload,
  WaitForDownloadResult,
  WaitForPayload,
  WaitForResult,
} from "../rpc/schemas.ts";
import * as Session from "../session/Session.ts";
import { runObserve } from "./observe.ts";
import {
  runBlockUrls,
  runDialogPolicy,
  runDialogsList,
  runDownloadsList,
  runEmulateMedia,
  runExpectDialog,
  runKeyboard,
  runNavigate,
  runPageLogs,
  runRead,
  runReadAll,
  runScreenshot,
  runTabMeta,
  runViewportSet,
  runWaitFor,
  runWaitForDownload,
} from "./pageOps.ts";
import { runPerform } from "./perform.ts";

export interface ActionServiceOptions {
  readonly navigationWindowMs?: number;
}

export class ActionService extends Context.Service<
  ActionService,
  {
    readonly observe: (payload: ObservePayload) => Effect.Effect<Observation, ObuWorkerError>;
    readonly perform: (payload: PerformPayload) => Effect.Effect<PerformResult, ObuWorkerError>;
    readonly read: (payload: ReadPayload) => Effect.Effect<typeof ReadResult.Type, ObuWorkerError>;
    readonly readAll: (payload: ReadAllPayload) => Effect.Effect<ReadAllResult, ObuWorkerError>;
    readonly tabMeta: (payload: TabMetaPayload) => Effect.Effect<TabMetaResult, ObuWorkerError>;
    readonly navigate: (payload: NavigatePayload) => Effect.Effect<NavigateResult, ObuWorkerError>;
    readonly keyboard: (
      payload: KeyboardPayload,
    ) => Effect.Effect<Record<string, never>, ObuWorkerError>;
    readonly screenshot: (
      payload: ScreenshotPayload,
    ) => Effect.Effect<ScreenshotResult, ObuWorkerError>;
    readonly dialogPolicy: (
      payload: DialogPolicyPayload,
    ) => Effect.Effect<Record<string, never>, ObuWorkerError>;
    readonly expectDialog: (
      payload: ExpectDialogPayload,
    ) => Effect.Effect<Record<string, never>, ObuWorkerError>;
    readonly dialogsList: (
      payload: DialogsListPayload,
    ) => Effect.Effect<DialogsListResult, ObuWorkerError>;
    readonly downloadsList: (
      payload: DownloadsListPayload,
    ) => Effect.Effect<DownloadsListResult, ObuWorkerError>;
    readonly waitForDownload: (
      payload: WaitForDownloadPayload,
    ) => Effect.Effect<WaitForDownloadResult, ObuWorkerError>;
    readonly waitFor: (payload: WaitForPayload) => Effect.Effect<WaitForResult, ObuWorkerError>;
    readonly viewportSet: (
      payload: ViewportSetPayload,
    ) => Effect.Effect<Record<string, never>, ObuWorkerError>;
    readonly emulateMedia: (
      payload: EmulateMediaPayload,
    ) => Effect.Effect<Record<string, never>, ObuWorkerError>;
    readonly pageLogs: (payload: PageLogsPayload) => Effect.Effect<PageLogsResult, ObuWorkerError>;
    readonly blockUrls: (
      payload: BlockUrlsPayload,
    ) => Effect.Effect<Record<string, never>, ObuWorkerError>;
  }
>()("@onicode/obu-core/actions/ActionService") {}

// Untraced: layer constructor invoked once per worker incarnation.
const makeWithOptions = Effect.fnUntraced(function* (options?: ActionServiceOptions) {
  const session = yield* Session.Session;
  const lane = yield* LaneRuntime.LaneRuntime;
  const fs = yield* SecureFs.SecureFs;
  const navigationWindowMs = options?.navigationWindowMs ?? 0;

  return ActionService.of({
    observe: Effect.fn("ActionService.observe")((payload) => runObserve(session, payload)),
    perform: Effect.fn("ActionService.perform")((payload) =>
      runPerform({ session, lane, fs, navigationWindowMs }, payload),
    ),
    read: Effect.fn("ActionService.read")((payload) => runRead(session, payload)),
    readAll: Effect.fn("ActionService.readAll")((payload) => runReadAll(session, payload)),
    tabMeta: Effect.fn("ActionService.tabMeta")((payload) => runTabMeta(session, payload)),
    navigate: Effect.fn("ActionService.navigate")((payload) => runNavigate(session, payload)),
    keyboard: Effect.fn("ActionService.keyboard")((payload) => runKeyboard(session, payload)),
    screenshot: Effect.fn("ActionService.screenshot")((payload) => runScreenshot(session, payload)),
    dialogPolicy: Effect.fn("ActionService.dialogPolicy")((payload) =>
      runDialogPolicy(session, payload),
    ),
    expectDialog: Effect.fn("ActionService.expectDialog")((payload) =>
      runExpectDialog(session, payload),
    ),
    dialogsList: Effect.fn("ActionService.dialogsList")((payload) =>
      runDialogsList(session, payload),
    ),
    downloadsList: Effect.fn("ActionService.downloadsList")((payload) =>
      runDownloadsList(session, payload),
    ),
    waitForDownload: Effect.fn("ActionService.waitForDownload")((payload) =>
      runWaitForDownload(session, payload),
    ),
    waitFor: Effect.fn("ActionService.waitFor")((payload) => runWaitFor(session, payload)),
    viewportSet: Effect.fn("ActionService.viewportSet")((payload) =>
      runViewportSet(session, payload),
    ),
    emulateMedia: Effect.fn("ActionService.emulateMedia")((payload) =>
      runEmulateMedia(session, payload),
    ),
    pageLogs: Effect.fn("ActionService.pageLogs")((payload) => runPageLogs(session, payload)),
    blockUrls: Effect.fn("ActionService.blockUrls")((payload) => runBlockUrls(session, payload)),
  });
});

export const layer = Layer.effect(ActionService, makeWithOptions());

export const layerWithOptions = (options: ActionServiceOptions) =>
  Layer.effect(ActionService, makeWithOptions(options));
