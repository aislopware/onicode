import type { FullObservation, Observation, StepsExpr } from "../expression.ts";
import {
  evaluate,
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

const MAX_WATCHED_ROOTS = 512;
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
      const matches = evaluate(view, expr);
      const nodes = matches
        .slice(0, MAX_OBSERVED_NODES)
        .map((element) => view.toUiNode(element, registry.handleOf(element)));
      return makeObservation({
        total: matches.length,
        nodes,
        ...(nearest && matches.length === 0 ? { nearest: nearestNodes(view, expr) } : {}),
      });
    });
  } catch (error) {
    // A CSS selector the browser cannot parse throws a SyntaxError from querySelectorAll.
    return {
      error: {
        code: "BAD_LOCATOR",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
};

/** Every open shadow root reachable from `root`, the root first, bounded. */
const watchedRoots = (root: Node, out: Array<Node>) => {
  if (out.length >= MAX_WATCHED_ROOTS) return;
  out.push(root);
  const walker = (root.ownerDocument ?? (root as Document)).createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT,
  );
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const shadow = (node as Element).shadowRoot;
    if (shadow) watchedRoots(shadow, out);
    if (out.length >= MAX_WATCHED_ROOTS) return;
  }
};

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
      let lastDuration = 0;
      let frame: number | undefined;
      let delayed: number | undefined;
      const roots: Array<Node> = [];
      const finish = (result: ObserveResult) => {
        if (done) return;
        done = true;
        mutations.disconnect();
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
      const schedule = () => {
        if (done || frame !== undefined || delayed !== undefined) return;
        const wait =
          Math.max(MIN_INTERVAL_MS, 4 * lastDuration) - (window.performance.now() - lastLocateAt);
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
            if (added.nodeType === 1 && roots.length < MAX_WATCHED_ROOTS) {
              const found: Array<Node> = [];
              watchedRoots(added, found);
              for (const root of found) {
                if (root === added) continue;
                roots.push(root);
                mutations.observe(root, MUTATION_OPTIONS);
              }
            }
          }
        }
        dirty = true;
        schedule();
      });
      watchedRoots(document, roots);
      for (const root of roots) mutations.observe(root, MUTATION_OPTIONS);
      const backstop = window.setInterval(() => {
        if (dirty) schedule();
        else relocate();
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
