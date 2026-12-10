import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import type { CdpSession } from "../cdp/CdpSession.ts";
import type { CdpFailure } from "../cdp/errors.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as InputDispatcher from "../input/InputDispatcher.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import { attachPage } from "./attach.ts";
import type { Page, PageAttachOptions } from "./model.ts";
import { makeUaHintsCache } from "./ua.ts";

export type {
  CaptureResult,
  CaptureSink,
  DialogEvent,
  DialogExpect,
  DialogKind,
  DialogPolicy,
  DialogRecord,
  DownloadRecord,
  LivePageModel,
  MouseState,
  NavigateOptions,
  NavigateOutcome,
  NetworkTrackerState,
  Page,
  PageAttachHooks,
  PageAttachOptions,
  PageDelta,
  PageElement,
  PageNotice,
  PageState,
  RefEntry,
  StealthApplyResult,
} from "./model.ts";

export class PageFactory extends Context.Service<
  PageFactory,
  {
    readonly attach: (
      session: CdpSession,
      options: PageAttachOptions,
    ) => Effect.Effect<Page, CdpFailure, Scope.Scope>;
  }
>()("@onicode/obu-core/page/Page/PageFactory") {}

const make = Effect.gen(function* () {
  const input = yield* InputDispatcher.InputDispatcher;
  const locator = yield* LocatorBridge.LocatorBridge;
  const launchFacts = yield* LaunchFacts.LaunchFacts;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const config = yield* WorkerConfig.WorkerConfig;
  const uaCache = makeUaHintsCache();

  const attach = Effect.fn("PageFactory.attach")(function* (
    session: CdpSession,
    options: PageAttachOptions,
  ) {
    return yield* attachPage(session, options, {
      input,
      locator,
      launchFacts,
      paths,
      fs,
      config,
      uaCache,
    });
  });

  return PageFactory.of({ attach });
});

export const layer = Layer.effect(PageFactory, make);
