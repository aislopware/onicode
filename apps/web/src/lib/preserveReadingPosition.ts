import { observeResize } from "./observeResize";

function nodeEdgeRect(node: Node, scroller: HTMLElement, atEnd: boolean): DOMRect | null {
  if (node instanceof Element) return node !== scroller ? node.getBoundingClientRect() : null;
  if (!(node instanceof Text) || node.data.length === 0) return null;
  const edge = document.createRange();
  edge.setStart(node, atEnd ? node.data.length : 0);
  edge.collapse(true);
  return edge.getBoundingClientRect();
}

/** Chromium returns an all-zero rect for collapsed carets on element nodes (blank lines, next to chips). */
function collapsedRangeRect(range: Range, scroller: HTMLElement): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.height > 0) return rect;
  const { startContainer: el, startOffset: i } = range;
  if (!(el instanceof Element)) return null;
  for (const [start, step] of [
    [i, 1],
    [i - 1, -1],
  ] as const) {
    for (let idx = start; idx >= 0 && idx < el.childNodes.length; idx += step) {
      const node = el.childNodes[idx];
      const box = node ? nodeEdgeRect(node, scroller, step < 0) : null;
      if (box && box.height > 0) return box;
    }
  }
  const box = el !== scroller ? el.getBoundingClientRect() : null;
  return box && box.height > 0 ? box : null;
}

/** Native anchoring keeps a paragraph's start fixed, losing the visible line in a long paragraph. */
export function preserveReadingPosition(
  scroller: HTMLElement,
  enabled: () => boolean = () => true,
): () => void {
  // Seeded by the observer's first report or an earlier scroll, never read here: that would force
  // a layout mid-commit. A resize before either is not corrected.
  let width: number | null = null;
  let anchor: { range: Range; top: number; container: Node } | null = null;
  let frame: number | null = null;
  let captureFrame: number | null = null;

  const capture = () => {
    if (frame !== null) return;
    if (captureFrame !== null) cancelAnimationFrame(captureFrame);
    captureFrame = null;
    if (!enabled()) {
      anchor = null;
      return;
    }
    width ??= scroller.clientWidth;
    if (scroller.clientWidth !== width) return;
    anchor = null;
    if (scroller.scrollTop === 0) return;
    const box = scroller.getBoundingClientRect();
    const selection =
      scroller.isContentEditable && document.activeElement === scroller
        ? document.getSelection()
        : null;
    if (selection?.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).cloneRange();
      const rect = collapsedRangeRect(range, scroller);
      if (
        rect &&
        scroller.contains(range.startContainer) &&
        rect.top >= box.top &&
        rect.bottom <= box.bottom
      ) {
        anchor = { range, top: rect.top - box.top, container: range.startContainer };
        return;
      }
    }
    // A point near the top captures text rather than the paragraph's bounding box.
    const x = box.left + box.width / 2;
    // The first point can land in paragraph spacing. Look only within the first few lines.
    for (let inset = Math.min(24, box.height / 2); inset < Math.min(64, box.height); inset += 8) {
      const y = box.top + inset;
      const position = document.caretPositionFromPoint?.(x, y);
      const fallback = position ? null : document.caretRangeFromPoint?.(x, y);
      // Inside an <input> or <textarea> the caret node is the element and the offset indexes its value.
      const node = position?.offsetNode ?? fallback?.startContainer;
      if (!node || node.nodeType !== Node.TEXT_NODE || !scroller.contains(node)) continue;
      const range = document.createRange();
      range.setStart(node, position?.offset ?? fallback?.startOffset ?? 0);
      range.collapse(true);
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top < scroller.clientHeight) {
        anchor = { range, top, container: node };
        break;
      }
    }
  };
  // Input reads layout at most once per frame; the caret's own selectionchange captures at once.
  const scheduleCapture = () => {
    if (frame !== null || captureFrame !== null) return;
    if (!enabled()) {
      anchor = null;
      return;
    }
    captureFrame = requestAnimationFrame(() => {
      captureFrame = null;
      capture();
    });
  };
  const restore = () => {
    // Replacing an anchored node relocates a live Range onto its parent element.
    if (
      !enabled() ||
      !anchor ||
      anchor.range.startContainer !== anchor.container ||
      !scroller.contains(anchor.container)
    )
      return;
    const rect = collapsedRangeRect(anchor.range, scroller);
    if (!rect) return;
    const delta = rect.top - scroller.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  };
  const stop = observeResize(scroller, () => {
    const nextWidth = scroller.clientWidth;
    if (width === null) width = nextWidth;
    if (nextWidth === width) {
      capture();
      return;
    }
    width = nextWidth;
    restore();
    if (frame !== null) cancelAnimationFrame(frame);
    if (captureFrame !== null) cancelAnimationFrame(captureFrame);
    captureFrame = null;
    // Virtualized rows can finish measuring in the next frame. The anchor stays the reader's
    // text until the width settles; capturing again per frame of a panel animation would drift.
    frame = requestAnimationFrame(() => {
      restore();
      frame = null;
    });
  });
  // Synchronous: scroll events already come once per frame, and a resize can follow in the same one.
  scroller.addEventListener("scroll", capture, { passive: true });
  scroller.addEventListener("input", scheduleCapture);
  // Synchronous: a panel shortcut pressed right after moving the caret can land before the next frame.
  const captureSelection = () => {
    if (document.activeElement === scroller && scroller.isContentEditable) capture();
  };
  document.addEventListener("selectionchange", captureSelection);
  const interrupt = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    if (captureFrame !== null) cancelAnimationFrame(captureFrame);
    captureFrame = null;
    anchor = null;
    // Scrolling wins over a pending resize correction; the next frame captures the reader's new place.
    frame = requestAnimationFrame(() => {
      frame = null;
      width = scroller.clientWidth;
      capture();
    });
  };
  scroller.addEventListener("wheel", interrupt, { passive: true });
  scroller.addEventListener("touchmove", interrupt, { passive: true });
  return () => {
    stop();
    if (frame !== null) cancelAnimationFrame(frame);
    if (captureFrame !== null) cancelAnimationFrame(captureFrame);
    scroller.removeEventListener("scroll", capture);
    scroller.removeEventListener("input", scheduleCapture);
    document.removeEventListener("selectionchange", captureSelection);
    scroller.removeEventListener("wheel", interrupt);
    scroller.removeEventListener("touchmove", interrupt);
  };
}
