interface ObservedAnimation {
  readonly element: HTMLElement | SVGElement;
  readonly doc: Document;
  intersecting: boolean;
}

interface DocumentAnimationObserver {
  readonly observer: IntersectionObserver;
  readonly reducedMotion: MediaQueryList;
  readonly animations: Map<Element, ObservedAnimation>;
  readonly refreshAll: () => void;
}

const documentObservers = new WeakMap<Document, DocumentAnimationObserver>();

function updateAnimation(animation: ObservedAnimation, reducedMotion: MediaQueryList) {
  const running =
    animation.intersecting && animation.doc.visibilityState === "visible" && !reducedMotion.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

export function syncDocumentHiddenAnimationAttribute(doc: Document = document): () => void {
  const apply = () => {
    doc.documentElement.toggleAttribute("data-document-hidden", doc.visibilityState !== "visible");
  };
  apply();
  doc.addEventListener("visibilitychange", apply);
  return () => {
    doc.removeEventListener("visibilitychange", apply);
    doc.documentElement.removeAttribute("data-document-hidden");
  };
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  const doc = element.ownerDocument;
  const view = doc.defaultView;
  const ObserverCtor = view?.IntersectionObserver ?? globalThis.IntersectionObserver;
  if (typeof ObserverCtor === "undefined") return;

  let state = documentObservers.get(doc);
  if (state === undefined) {
    const animations = new Map<Element, ObservedAnimation>();
    const reducedMotion = (view ?? window).matchMedia("(prefers-reduced-motion: reduce)");
    const refreshAll = () => {
      for (const entry of animations.values()) updateAnimation(entry, reducedMotion);
    };
    const observer = new ObserverCtor((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation, reducedMotion);
      }
    });
    reducedMotion.addEventListener("change", refreshAll);
    doc.addEventListener("visibilitychange", refreshAll);
    state = { observer, reducedMotion, animations, refreshAll };
    documentObservers.set(doc, state);
  }

  const animation: ObservedAnimation = { element, doc, intersecting: false };
  state.animations.set(element, animation);
  state.observer.observe(element);

  const ownedState = state;
  return () => {
    if (ownedState.animations.get(element) !== animation) return;
    ownedState.animations.delete(element);
    ownedState.observer.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (ownedState.animations.size === 0) {
      ownedState.observer.disconnect();
      ownedState.reducedMotion.removeEventListener("change", ownedState.refreshAll);
      doc.removeEventListener("visibilitychange", ownedState.refreshAll);
      if (documentObservers.get(doc) === ownedState) {
        documentObservers.delete(doc);
      }
    }
  };
}
