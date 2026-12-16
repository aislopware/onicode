import {
  createContext,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { observeResize } from "~/lib/observeResize";
import { cn } from "../../lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";

const GroupedRows = createContext(false);

/** Groups may span virtualized timeline items. Each part owns its trailing space. */
export function WorkLogBlock({
  layout = "standalone",
  continues = false,
  children,
}: {
  layout?: "standalone" | "group-header" | "group-content";
  continues?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div
      className={
        continues || layout === "group-header"
          ? "pb-0"
          : layout === "group-content"
            ? "pb-1"
            : "pb-2"
      }
    >
      {children}
    </div>
  );
}

export function WorkLogList({ children }: { children: ReactNode }) {
  return (
    <GroupedRows value>
      <div className="flex min-w-0 flex-col ps-4">{children}</div>
    </GroupedRows>
  );
}

type RowContent = {
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
};

const focusRingClassName = "rounded-md outline-none focus-visible:outline-ring-inset";

type LineProps = Omit<ComponentProps<"div">, "className" | "style" | "children">;

function WorkLogLine({ icon, label, trailing, wrapLabel, ...lineProps }: RowContent & LineProps) {
  return (
    <div
      {...lineProps}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-sm leading-relaxed select-none [&_*]:select-none",
        wrapLabel ? "items-start" : "items-center",
        lineProps.role === "button" && focusRingClassName,
      )}
    >
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        {icon ? (
          <span className="relative min-w-6 shrink-0 leading-0">
            <span className="inline-block h-6 min-w-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
              <span className="flex size-full items-center justify-center">{icon}</span>
            </span>
          </span>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary-label",
            // A wrapped label with no spaces still has to break, or the lane clips it unmarked.
            wrapLabel ? "wrap-anywhere" : "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {label}
        </div>
      </div>
      {trailing}
    </div>
  );
}

const interactionClassName = "cursor-pointer hover:[&_.text-secondary-label]:text-foreground";

function useRowClassName(interactive: boolean, focusable = interactive) {
  const grouped = use(GroupedRows);
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 text-left transition-colors",
    grouped ? "py-0" : "py-0.5",
    interactive && interactionClassName,
    focusable && focusRingClassName,
  );
}

export function WorkLogButton({
  icon,
  label,
  trailing,
  wrapLabel = false,
  ...buttonProps
}: RowContent & Omit<ComponentProps<"button">, "className" | "style" | "children">) {
  const className = useRowClassName(true);
  return (
    <button {...buttonProps} type="button" className={className}>
      <WorkLogLine icon={icon} label={label} trailing={trailing} wrapLabel={wrapLabel} />
    </button>
  );
}

type RowProps = Omit<ComponentProps<"div">, "className" | "style"> & {
  toggle?: LineProps | undefined;
};

/**
 * Div disclosure permits selectable detail and nested actions. `toggle` goes on
 * the header line only: assistive tech hides a button's children.
 */
export function WorkLogRow({
  icon,
  label,
  trailing,
  wrapLabel = false,
  toggle,
  children,
  ...rowProps
}: RowContent & RowProps) {
  const className = useRowClassName(rowProps.onClick !== undefined, false);
  const detailsId = useId();
  return (
    <div {...rowProps} className={className}>
      <WorkLogLine
        aria-controls={toggle ? detailsId : undefined}
        {...toggle}
        icon={icon}
        label={label}
        trailing={trailing}
        wrapLabel={wrapLabel}
      />
      {toggle ? <div id={detailsId}>{children}</div> : children}
    </div>
  );
}

const LIVE_EDGE_PX = 4;

function computeScrollFades(el: HTMLDivElement) {
  return {
    top: el.scrollTop > 1,
    bottom: el.scrollHeight - el.clientHeight - el.scrollTop > 1,
  };
}

export function WorkLogDetails({
  children,
  kind = "text",
  followLive = false,
}: {
  children: ReactNode;
  kind?: "text" | "reasoning" | "panel" | "compact-panel" | "media";

  followLive?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atLiveEdgeRef = useRef(true);
  const trackFades = kind === "reasoning";
  const [fades, setFades] = useState({ top: false, bottom: false });

  const syncFades = (el: HTMLDivElement | null) => {
    if (!trackFades || !el) return;
    const next = computeScrollFades(el);
    setFades((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
  };

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- observes container resize to update reasoning scroll fades without re-subscribing on every streaming commit
  useLayoutEffect(() => {
    if (!trackFades) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    return observeResize(scroller, () => {
      const next = computeScrollFades(scroller);
      setFades((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
    });
  }, [trackFades]);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- pins the scroller's scrollTop to the bottom after each commit while following live output and updates scroll fades
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (followLive && atLiveEdgeRef.current) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    if (!trackFades) return;
    const next = computeScrollFades(scroller);
    setFades((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
  });

  return (
    <div
      ref={scrollerRef}
      onScroll={(event) => {
        const el = event.currentTarget;
        const { scrollHeight, scrollTop, clientHeight } = el;
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
        syncFades(el);
      }}
      className={cn(
        "cursor-auto",
        kind === "text"
          ? "ms-7 flex max-h-96 flex-col gap-3 overflow-auto px-0.5 py-1 select-text"
          : kind === "reasoning"
            ? cn(
                "flex max-h-96 flex-col gap-3 overflow-auto pe-7 py-0.5 select-text",
                getVirtualizedScrollFadeClassName(fades),
              )
            : kind === "panel"
              ? "ms-7.5 mt-0.5 mb-1.5 pb-2"
              : kind === "compact-panel"
                ? "ms-7.5 my-0.5"
                : "ms-7.5 mt-1",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
