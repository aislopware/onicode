function alignmentDelta(start, end, low, high, alignment) {
  if (alignment === "start") return start - low;
  if (alignment === "end") return end - high;
  if (alignment === "center") return (start + end - low - high) / 2;
  if (alignment === "if-needed" && (end <= low || start >= high)) {
    return (start + end - low - high) / 2;
  }
  if (start < low && end > high) return 0;
  const oversized = end - start > high - low;
  if (start < low) return oversized ? end - high : start - low;
  if (end > high) return oversized ? start - low : end - high;
  return 0;
}

const pixels = (value) => Number.parseFloat(value) || 0;

// Contain scrollIntoView, scrollIntoViewIfNeeded and focus() inside the framed page so the outer
// chat never moves. Targets with no box scroll nothing; fixed targets/ancestors leave the viewport.
function containedScrollIntoView(value) {
  if (!this.getClientRects().length) return;
  const options =
    value !== null && (typeof value === "object" || typeof value === "function")
      ? value
      : { block: value == null || value ? "start" : "end" };
  const style = getComputedStyle(this);
  const bounds = this.getBoundingClientRect();
  const top = bounds.top - pixels(style.scrollMarginTop);
  const bottom = bounds.bottom + pixels(style.scrollMarginBottom);
  const left = bounds.left - pixels(style.scrollMarginLeft);
  const right = bounds.right + pixels(style.scrollMarginRight);
  let x = 0;
  let y = 0;

  function scroll(container, css, originTop, originLeft, scroller) {
    const minLeft = css.direction === "rtl" ? container.clientWidth - container.scrollWidth : 0;
    const dy = alignmentDelta(
      top - y,
      bottom - y,
      originTop + pixels(css.scrollPaddingTop),
      originTop + container.clientHeight - pixels(css.scrollPaddingBottom),
      options.block || "start",
    );
    const dx = alignmentDelta(
      left - x,
      right - x,
      originLeft + pixels(css.scrollPaddingLeft),
      originLeft + container.clientWidth - pixels(css.scrollPaddingRight),
      options.inline || "nearest",
    );
    const deltaY = Math.max(
      -container.scrollTop,
      Math.min(container.scrollHeight - container.clientHeight - container.scrollTop, dy),
    );
    const deltaX = Math.max(
      minLeft - container.scrollLeft,
      Math.min(minLeft + container.scrollWidth - container.clientWidth - container.scrollLeft, dx),
    );
    if (deltaX || deltaY)
      scroller.scrollBy({ left: deltaX, top: deltaY, behavior: options.behavior || "auto" });
    x += deltaX;
    y += deltaY;
  }

  if (style.position === "fixed") return;
  const viewport = document.scrollingElement || document.documentElement;
  let node = this;
  while (
    (node =
      node.assignedSlot || node.parentElement || (node.getRootNode && node.getRootNode().host))
  ) {
    if (node === viewport || node === document.documentElement) continue;
    if (node === document.body) {
      const root = getComputedStyle(document.documentElement);
      if (root.overflowX === "visible" && root.overflowY === "visible") continue;
    }
    const css = getComputedStyle(node);
    if (/auto|scroll|hidden/.test(css.overflowX + css.overflowY)) {
      const rect = node.getBoundingClientRect();
      scroll(node, css, rect.top + node.clientTop, rect.left + node.clientLeft, node);
    }
    if (css.position === "fixed") return;
  }
  scroll(viewport, getComputedStyle(viewport), 0, 0, window);
}

export function installContainedScroll() {
  Element.prototype.scrollIntoView = containedScrollIntoView;
  Element.prototype.scrollIntoViewIfNeeded = function (centerIfNeeded) {
    const align = centerIfNeeded === false ? "nearest" : "if-needed";
    containedScrollIntoView.call(this, { block: align, inline: align });
  };
  for (const Constructor of [HTMLElement, SVGElement]) {
    const nativeFocus = Constructor.prototype.focus;
    Constructor.prototype.focus = function (options) {
      const root = this.getRootNode();
      const wasActive = root.activeElement === this;
      nativeFocus.call(this, Object.assign({}, options, { preventScroll: true }));
      if (!wasActive && !(options && options.preventScroll) && root.activeElement === this) {
        containedScrollIntoView.call(this, { block: "if-needed", inline: "if-needed" });
      }
    };
  }
}
