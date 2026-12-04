const END_DRAG_SETTLE_MS = 160;
const MOMENTUM_SETTLE_FALLBACK_MS = 400;
// Guard against platforms dropping onScrollEndDrag when a drag is interrupted or cancelled.
const DRAG_SETTLE_FALLBACK_MS = 1_500;

export function createSwipeableScrollGateController(input: {
  readonly isGateEnabled: () => boolean;
  readonly setGateEnabled: (enabled: boolean) => void;
  readonly setListScrolling: (scrolling: boolean, owner: object) => void;
}) {
  let dragging = false;
  let momentum = false;
  let dragStartY = 0;
  const scrollOwner = {};
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSettle = () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  // Releases scrolling/swipe gates without clearing `dragging`: if a user holds their finger
  // stationary past DRAG_SETTLE_FALLBACK_MS and then resumes dragging, `onScroll` re-arms both.
  const settleScroll = () => {
    clearSettle();
    momentum = false;
    input.setGateEnabled(true);
    input.setListScrolling(false, scrollOwner);
  };

  const scheduleSettle = (delayMs: number) => {
    clearSettle();
    settleTimer = setTimeout(settleScroll, delayMs);
  };

  return {
    onScrollBeginDrag(offsetY: number) {
      dragging = true;
      momentum = false;
      dragStartY = offsetY;
      input.setListScrolling(true, scrollOwner);
      scheduleSettle(DRAG_SETTLE_FALLBACK_MS);
    },
    onScroll(offsetY: number) {
      if (dragging) {
        input.setListScrolling(true, scrollOwner);
        if (input.isGateEnabled() && Math.abs(offsetY - dragStartY) > 4) {
          input.setGateEnabled(false);
        }
        scheduleSettle(DRAG_SETTLE_FALLBACK_MS);
      } else if (momentum) {
        // Guard against platforms dropping onMomentumScrollEnd after overscroll or list updates.
        scheduleSettle(MOMENTUM_SETTLE_FALLBACK_MS);
      }
    },
    onScrollEndDrag() {
      dragging = false;
      scheduleSettle(END_DRAG_SETTLE_MS);
    },
    onMomentumScrollBegin() {
      dragging = false;
      momentum = true;
      input.setListScrolling(true, scrollOwner);
      scheduleSettle(MOMENTUM_SETTLE_FALLBACK_MS);
    },
    onMomentumScrollEnd() {
      // Ignore a late momentum-end from a previous fling that the user caught with a new drag.
      if (dragging) return;
      settleScroll();
    },
    dispose() {
      clearSettle();
      dragging = false;
      momentum = false;
      input.setListScrolling(false, scrollOwner);
    },
  };
}
