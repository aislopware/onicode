import type { FullObservation, Observation, StepsExpr } from "../expression.ts";
import {
  evaluate,
  type EvaluateNote,
  makeObservation,
  MAX_OBSERVED_NODES,
  nearestNodes,
  validateExpr,
} from "../match.ts";
import type { HandleRegistry } from "./registry.ts";
import type { PageWindow } from "./view.ts";
import { withDomView } from "./view.ts";

export interface ObserveRequest {
  readonly id: string;
  readonly expr: StepsExpr;
  readonly sinceRev?: string;
  readonly waitMs: number;
  readonly nearest?: boolean;
}

/** A failure the page reports in place of a result; obu turns it into its error `data.code`. */
export interface PageError {
  readonly error: { readonly code: "BAD_LOCATOR" | "BAD_ARGUMENT"; readonly detail: string };
}

export type ObserveResult = Observation | PageError;

export type ReadAllWhat = "textContent";

export interface ReadAllRequest {
  readonly expr: StepsExpr;
  readonly what: ReadAllWhat;
}

export type ReadAllResult = { readonly values: ReadonlyArray<string | null> } | PageError;

const MAX_WATCHED_ROOTS = 512;
const MAX_READ_ALL_NODES = 10_000;
const BACKSTOP_MS = 100;
const MIN_INTERVAL_MS = 16;

const locate = (
  document: Document,
  registry: HandleRegistry,
  expr: StepsExpr,
  nearest: boolean,
): FullObservation | PageError => {
  const invalid = validateExpr(expr, "browser");
  if (invalid !== undefined) return { error: { code: "BAD_LOCATOR", detail: invalid } };
  try {
    return withDomView(document, (view) => {
      const note: EvaluateNote = {};
      const matches = evaluate(view, expr, null, note);
      const nodes = matches
        .slice(0, MAX_OBSERVED_NODES)
        .map((element) => view.toUiNode(element, registry.handleOf(element)));
      return makeObservation({
        total: matches.length,
        nodes,
        ...(nearest && matches.length === 0 ? { nearest: nearestNodes(view, expr) } : {}),
        ...(note.ambiguousFrame === undefined ? {} : { ambiguousFrame: note.ambiguousFrame }),
        ...(note.crossOriginFrame === undefined ? {} : { crossOriginFrame: true }),
      });
    });
  } catch (error) {
    // A CSS selector the browser cannot parse throws a SyntaxError from querySelectorAll, and
    // `contentFrame()` over an element that is no frame throws too.
    return {
      error: {
        code: "BAD_LOCATOR",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
};

export const readAll = (document: Document, request: ReadAllRequest): ReadAllResult => {
  const invalid = validateExpr(request.expr, "browser");
  if (invalid !== undefined) return { error: { code: "BAD_LOCATOR", detail: invalid } };
  if (request.what !== "textContent") {
    return {
      error: {
        code: "BAD_ARGUMENT",
        detail: `unsupported readAll property: ${String(request.what)}`,
      },
    };
  }
  try {
    return withDomView(document, (view) => {
      const note: EvaluateNote = {};
      const matches = evaluate(view, request.expr, null, note);
      const count = Math.min(matches.length, MAX_READ_ALL_NODES);
      const values: Array<string | null> = new Array(count);
      for (let i = 0; i < count; i += 1) {
        values[i] = matches[i]!.textContent ?? null;
      }
      return { values };
    });
  } catch (error) {
    return {
      error: {
        code: "BAD_LOCATOR",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
};

/**
 * Every open shadow root and same-origin frame document reachable from `root`, the root first,
 * bounded.
 */
const watchedRoots = (root: Node, out: Array<Node>) => {
  if (out.length >= MAX_WATCHED_ROOTS) return;
  out.push(root);
  const walker = (root.ownerDocument ?? (root as Document)).createTreeWalker(root, 1);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const shadow = (node as Element).shadowRoot;
    if (shadow) watchedRoots(shadow, out);
    const frame = frameDocument(node);
    if (frame !== null) watchedRoots(frame, out);
    if (out.length >= MAX_WATCHED_ROOTS) return;
  }
};

const frameDocument = (node: Node): Document | null =>
  node.nodeName === "IFRAME" || node.nodeName === "FRAME"
    ? (node as HTMLIFrameElement).contentDocument
    : null;

export interface Observer {
  readonly observe: (request: ObserveRequest) => Promise<ObserveResult>;
  readonly cancel: (id: string) => boolean;
}

/**
 * §2.3: without `sinceRev` (or with `waitMs` 0) one `locate`; otherwise a MutationObserver that
 * includes attributes marks the tree dirty, and a throttled re-locate resolves on the first rev
 * that differs from `sinceRev`, or `unchanged` at `waitMs` or on cancel.
 */
export const makeObserver = (window: PageWindow, registry: HandleRegistry): Observer => {
  const pending = new Map<string, () => void>();
  const document = window.document;
  const observe = (request: ObserveRequest): Promise<ObserveResult> => {
    const nearest = request.nearest === true;
    const firstStarted = window.performance.now();
    const first = locate(document, registry, request.expr, nearest);
    if (
      "error" in first ||
      request.sinceRev === undefined ||
      request.waitMs <= 0 ||
      first.rev !== request.sinceRev
    )
      return Promise.resolve(first);
    const sinceRev = request.sinceRev;
    return new Promise<ObserveResult>((resolve) => {
      let done = false;
      let dirty = false;
      let lastLocateAt = window.performance.now();
      let lastDuration = lastLocateAt - firstStarted;
      let frame: number | undefined;
      let delayed: number | undefined;
      const roots: Array<Node> = [];
      const listened: Array<Document> = [];
      const finish = (result: ObserveResult) => {
        if (done) return;
        done = true;
        mutations.disconnect();
        for (const listening of listened) listening.removeEventListener("load", onFrameLoad, true);
        window.clearInterval(backstop);
        window.clearTimeout(deadline);
        if (delayed !== undefined) window.clearTimeout(delayed);
        if (frame !== undefined) window.cancelAnimationFrame(frame);
        pending.delete(request.id);
        resolve(result);
      };
      const relocate = () => {
        if (done) return;
        frame = undefined;
        delayed = undefined;
        dirty = false;
        const started = window.performance.now();
        const next = locate(document, registry, request.expr, nearest);
        lastLocateAt = window.performance.now();
        lastDuration = lastLocateAt - started;
        if ("error" in next || next.rev !== sinceRev) finish(next);
      };
      // A locate costs at most a fifth of the main thread, whatever wakes it.
      const untilDue = () =>
        Math.max(MIN_INTERVAL_MS, 4 * lastDuration) - (window.performance.now() - lastLocateAt);
      const schedule = () => {
        if (done || frame !== undefined || delayed !== undefined) return;
        const wait = untilDue();
        if (wait <= 0) {
          relocate();
          return;
        }
        // A hidden tab runs no animation frames; a timer still fires there.
        if (document.visibilityState === "visible") frame = window.requestAnimationFrame(relocate);
        else delayed = window.setTimeout(relocate, wait);
      };
      const mutations = new window.MutationObserver((records) => {
        for (const record of records) {
          for (const added of record.addedNodes) {
            if (added.nodeType === 1) watch(added, true);
          }
        }
        dirty = true;
        schedule();
      });
      // `from` itself is skipped when an observed subtree already covers it.
      const watch = (from: Node, skipFrom: boolean) => {
        const found: Array<Node> = [];
        watchedRoots(from, found);
        for (const root of found) {
          if (roots.length >= MAX_WATCHED_ROOTS) return;
          if (skipFrom && root === from) continue;
          roots.push(root);
          mutations.observe(root, MUTATION_OPTIONS);
          if (root.nodeType === 9) {
            root.addEventListener("load", onFrameLoad, true);
            listened.push(root as Document);
          }
        }
      };
      // A frame added later, or one that navigates, shows its new document at its `load`.
      const onFrameLoad = (event: Event) => {
        const frame = frameDocument(event.target as Node);
        if (frame === null) return;
        watch(frame, false);
        dirty = true;
        schedule();
      };
      watch(document, false);
      // Layout-only changes (a resize, a style sheet) mutate nothing the observer sees.
      const backstop = window.setInterval(() => {
        if (dirty) schedule();
        else if (frame === undefined && delayed === undefined && untilDue() <= 0) relocate();
      }, BACKSTOP_MS);
      const deadline = window.setTimeout(
        () => finish({ rev: sinceRev, unchanged: true }),
        request.waitMs,
      );
      pending.set(request.id, () => finish({ rev: sinceRev, unchanged: true }));
    });
  };
  return {
    observe,
    cancel: (id) => {
      const cancel = pending.get(id);
      if (cancel === undefined) return false;
      cancel();
      return true;
    },
  };
};

const MUTATION_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
};
