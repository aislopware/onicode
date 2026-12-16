import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@onicode/client-runtime/host-pressure-dismissals";
import {
  type EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  hostPressureRanking,
} from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import {
  CalendarClockIcon,
  CircleCheckIcon,
  ClockIcon,
  CpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
} from "~/icons";
import { memo, useId, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { hostPressuresAtom } from "../../state/presentation";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Visible warnings, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "onicode:host-pressure-dismissals";

export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const [open, setOpen] = useState(false);
  const dismissLabelId = useId();
  const configs = useServerConfigs();
  const pressures = useAtomValue(hostPressuresAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = pressures.get(environmentId);
    if (pressure === undefined) return [];
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    return kinds.length > 0
      ? [{ environmentId, label: config.environment.label, pressure, kinds }]
      : [];
  });
  const close = () => {
    setOpen(false);
    if (isMobile) setOpenMobile(false);
  };
  const only = strained.length === 1 ? strained[0]! : null;
  if (strained.length === 0) return null;
  // One notice however many machines are strained, so the sidebar never fills with warnings.
  const pillTitle =
    only === null
      ? machinesTitle(gt, strained)
      : kindTitle(gt, only.kinds[0]!, configs.size > 1 ? only.label : null);
  const Icon = KIND_ICONS[titleGroup(strained[0]!.kinds[0]!)];
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) => {
    setOpen(false);
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  };
  // Onicode keeps status warnings to an icon in the sidebar's icon row, not a full-width pill.
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  aria-label={pillTitle}
                  size="icon"
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                />
              }
            />
          }
          label={pillTitle}
        >
          {/* Wrapped, because the button recolours an icon that is its direct child. */}
          <span className="flex size-6 items-center justify-center rounded-md bg-warning/12 text-warning transition-[opacity,scale] duration-200 ease-out-quint starting:opacity-0 motion-safe:starting:scale-95">
            <Icon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="start" width="md" padding="compact">
          {only === null ? (
            <MachinesDetails strained={strained} onNavigate={close} />
          ) : (
            <>
              <KindExplanations
                kinds={only.kinds}
                pressure={only.pressure}
                machineName={configs.size > 1 ? only.label : null}
              />
              <AgentList
                environmentId={only.environmentId}
                pressure={only.pressure}
                onNavigate={close}
              />
            </>
          )}
          <div
            role="group"
            aria-labelledby={dismissLabelId}
            className="mt-3 border-t border-border/60 pt-2"
          >
            <p id={dismissLabelId} className="text-xs text-muted-foreground">
              <T>Dismiss notice</T>
            </p>
            <div className="-mx-2 mt-1 flex flex-col">
              {canHideHostPressureUntilClear(strained) ? (
                <Button variant="ghost" size="compact" onClick={() => hide("untilClear")}>
                  <CircleCheckIcon />
                  <span className="me-auto">
                    <T>Until it clears</T>
                  </span>
                </Button>
              ) : null}
              <Button variant="ghost" size="compact" onClick={() => hide("hour")}>
                <ClockIcon />
                <span className="me-auto">
                  <T>For 1 hour</T>
                </span>
              </Button>
              <Button variant="ghost" size="compact" onClick={() => hide("tomorrow")}>
                <CalendarClockIcon />
                <span className="me-auto">
                  <T>Until tomorrow</T>
                </span>
              </Button>
            </div>
          </div>
          <div className="mt-2">
            <InlineButton
              tone="muted"
              onClick={() => {
                close();
                void navigate({ to: "/settings/connections", hash: "environment-hardware" });
              }}
            >
              <T>Hardware settings</T>
            </InlineButton>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

/** Overload covers both CPU and storage stalls, which share one title. */
const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);
const startsTitleGroup = (kinds: ReadonlyArray<HostPressureKind>, index: number) =>
  index === 0 || titleGroup(kinds[index]!) !== titleGroup(kinds[index - 1]!);

const KIND_ICONS = { memory: MemoryStickIcon, disk: HardDriveIcon, cpu: CpuIcon };

function machinesTitle(gt: GT, strained: ReadonlyArray<Strained>): string {
  const count = strained.length;
  const groups = new Set(strained.map((entry) => titleGroup(entry.kinds[0]!)));
  if (groups.size > 1) return gt`${{ count }} machines need attention`;
  switch ([...groups][0]!) {
    case "memory":
      return gt`${{ count }} machines are low on memory`;
    case "disk":
      return gt`${{ count }} machines are almost out of disk space`;
    default:
      return gt`${{ count }} machines are overloaded`;
  }
}

function kindTitle(gt: GT, kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null ? gt`Low on memory` : gt`${{ name }} is low on memory`;
    case "disk":
      return name === null
        ? gt`Almost out of disk space`
        : gt`${{ name }} is almost out of disk space`;
    case "cpu":
    case "io":
      return name === null ? gt`Machine overloaded` : gt`${{ name }} is overloaded`;
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
function kindExplanation(
  gt: GT,
  kind: HostPressureKind,
  pressure: HostPressure | null,
  locale: string | undefined,
  messages: MessageResolver,
): string {
  switch (kind) {
    case "memory":
      return gt`Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.`;
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? gt`Agents fail once the disk is full. Remove worktrees you no longer need.`
        : gt`${{ free: formatBytes(pressure.diskFreeBytes, locale, messages) }} left where Onicode keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.`;
    case "cpu":
      return gt`Work waits for a free CPU most of the time, so agents and builds run slowly.`;
    case "io":
      return gt`Work waits on disk reads and writes most of the time, so agents run slowly.`;
  }
}

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      {startsTitleGroup(props.kinds, index) ? (
        <PopoverTitle>
          <span className="wrap-anywhere">{kindTitle(gt, kind, props.machineName)}</span>
        </PopoverTitle>
      ) : null}
      <p className="mt-1 max-w-64 text-2xs text-muted-foreground">
        {kind === "memory" && props.pressure?.macOSMemory
          ? messages(
              macOSMemoryMessage(props.pressure.macOSMemory, (bytes) =>
                formatBytes(bytes, locale, messages),
              ),
            )
          : kindExplanation(gt, kind, props.pressure, locale, messages)}
      </p>
    </div>
  ));
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 border-t border-border/60 pt-2">
          <p className="truncate text-xs font-medium">{entry.label}</p>
          {kinds.length > 1 ? (
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {[...new Set(entry.kinds.map((kind) => kindTitle(gt, kind, null)))].join(" · ")}
            </p>
          ) : null}
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <p className="mt-1 text-2xs text-muted-foreground">
              {m(
                macOSMemoryMessage(entry.pressure.macOSMemory, (bytes) =>
                  formatBytes(bytes, locale, m),
                ),
              )}
            </p>
          ) : null}
          <AgentList
            environmentId={entry.environmentId}
            pressure={entry.pressure}
            onNavigate={props.onNavigate}
          />
        </section>
      ))}
    </>
  );
}

function AgentList(props: {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
  readonly onNavigate: () => void;
}) {
  const rankedBy = hostPressureRanking(props.pressure);
  if (props.pressure.heaviestAgents.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1">
      {props.pressure.heaviestAgents.map((agent, index) => (
        <HostPressureAgentRow
          key={agent.threadId ?? `${agent.agent}:${index}`}
          environmentId={props.environmentId}
          agent={agent}
          rankedBy={rankedBy}
          onNavigate={props.onNavigate}
        />
      ))}
    </ul>
  );
}

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: GT,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
  locale: string | undefined,
  messages: MessageResolver,
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes, locale, messages)
    : gt`${plural({ count: agent.cpuCores }, { one: part`${{ count: agent.cpuCores }} core`, other: part`${{ count: agent.cpuCores }} cores` })}`;
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const threadId = props.agent.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  const forceStop = useForceStopThread(props.environmentId);
  const name =
    thread?.title ??
    (threadId !== null
      ? props.agent.agent
      : props.agent.agent === "terminal"
        ? gt`Terminal`
        : gt`${{ agent: props.agent.agent }} (shared)`);
  return (
    <li className="flex min-w-0 items-center gap-2 text-xs">
      {threadRef === null ? (
        <span className="min-w-0 flex-1 truncate">{name}</span>
      ) : (
        <span className="min-w-0 flex-1 truncate *:max-w-full">
          <InlineButton
            onClick={() => {
              props.onNavigate();
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              });
            }}
          >
            <span className="truncate">{name}</span>
          </InlineButton>
        </span>
      )}
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {hostPressureAgentUsage(gt, props.agent, props.rankedBy, locale, messages)}
      </span>
      {threadId !== null && forceStop.canForceStop ? (
        <InlineButton
          tone="muted"
          disabled={forceStop.stoppingThreadId === threadId}
          onClick={() => void forceStop.forceStopThread(threadId)}
        >
          {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
        </InlineButton>
      ) : null}
    </li>
  );
}
