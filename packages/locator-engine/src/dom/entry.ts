import type { TextMatch } from "../expression.ts";
import { makeObserver, type ObserveRequest, type ReadAllRequest, readAll } from "./observe.ts";
import {
  type ProbeAction,
  probe,
  read,
  type ReadWhat,
  selectOption,
  targetElement,
} from "./probe.ts";
import { documentEpoch, makeRegistry } from "./registry.ts";
import { isLive, type PageWindow } from "./view.ts";

/**
 * Installed by obu in the tab's isolated (reader) world, once per document. The page's own
 * world never sees it. Every method takes one JSON argument and returns JSON or a promise of it,
 * except `target`, whose element obu reads as a remote object.
 */
const install = (window: PageWindow) => {
  const key = Symbol.for("oni.m");
  const existing = (window as unknown as Record<symbol, unknown>)[key];
  if (existing !== undefined) return;
  // oxlint-disable-next-line effecttsgo/global-random -- page code, outside any Effect runtime.
  const epoch = documentEpoch(window.performance.timeOrigin, Math.random());
  const registry = makeRegistry(epoch, (element) => isLive(element, window.document));
  const observer = makeObserver(window, registry);
  const api = Object.freeze({
    epoch: registry.epoch,
    observe: (request: ObserveRequest) => observer.observe(request),
    cancel: (request: { readonly id: string }) => ({ cancelled: observer.cancel(request.id) }),
    probe: (request: { readonly h: string; readonly action: ProbeAction }) =>
      probe(window, registry, request.h, request.action),
    read: (request: { readonly h: string; readonly what: ReadWhat }) =>
      read(window, registry, request.h, request.what),
    readAll: (request: ReadAllRequest) => readAll(window.document, request),
    selectOption: (request: { readonly h: string; readonly values: ReadonlyArray<TextMatch> }) =>
      selectOption(registry, request.h, request.values),
    target: (request: { readonly h: string; readonly purpose: "focus" | "files" }) =>
      targetElement(registry, request.h, request.purpose),
  });
  Object.defineProperty(window, key, { value: api, configurable: false, enumerable: false });
};

install(globalThis as PageWindow);
