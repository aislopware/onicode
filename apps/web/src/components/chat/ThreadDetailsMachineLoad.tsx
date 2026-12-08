import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@onicode/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type HostPressureLevel,
  worstHostPressureLevel,
} from "@onicode/contracts";
import { useGT, useMessages, plural, part } from "gt-react";
import { use, useSyncExternalStore } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import { environmentPresentations, hostPressuresAtom } from "../../state/presentation";
import { useEnvironmentQuerySelector } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

const percent = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

/** CPU, memory and disk on the machine the thread runs on, colored by whether work there stalls. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const connected = useAtomValue(
    environmentPresentations.connectionPhaseAtom(environmentId),
    (phase) => phase === "connected",
  );
  const pollingActive = connected && !hiddenThread && documentVisible;
  const pressure = useAtomValue(hostPressuresAtom, (pressures) => pressures.get(environmentId));
  // Unread while disconnected, hidden, or backgrounded, the query drops its last sample and pauses polling.
  const snapshot = useEnvironmentQuerySelector(
    pollingActive ? serverEnvironment.liveHostResources({ environmentId, input: {} }) : null,
    selectEnvironmentQueryData,
  );
  if (!connected || snapshot === null) return null;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  // CPU and storage stalls both slow work down, so the CPU row carries the worse of the two.
  const cpuTone =
    pressure === undefined
      ? null
      : toneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "machine load row label" })`CPU`}
          fill={snapshot.cpuUtilization === null ? null : percent(snapshot.cpuUtilization)}
          tone={cpuTone}
          muted
          value={
            snapshot.cpuUtilization === null
              ? gt`Unavailable`
              : `${percent(snapshot.cpuUtilization)}%`
          }
          tooltip={
            <span className="text-foreground">
              {cpuTone === null
                ? gt`${plural({ count: snapshot.cpuCount }, { one: part`${{ count: snapshot.cpuCount }} CPU`, other: part`${{ count: snapshot.cpuCount }} CPUs` })}`
                : gt`Work waits for a free CPU or for the disk, so agents run slowly.`}
            </span>
          }
        />
        <UsageRow
          label={gt({ context: "machine load row label" })`Memory`}
          fill={
            snapshot.totalMemoryBytes > 0 ? percent(usedMemory / snapshot.totalMemoryBytes) : null
          }
          tone={toneOf(pressure?.memory)}
          muted
          value={`${formatBytes(usedMemory, locale, messages)} / ${formatBytes(snapshot.totalMemoryBytes, locale, messages)}`}
          tooltip={
            <span className="text-foreground">
              {pressure?.memory === undefined || pressure.memory === "none"
                ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes, locale, messages) }} available`
                : gt`Agents keep waiting while the system frees up memory.`}
            </span>
          }
        />
        {diskFree !== null && diskTotal !== null && diskTotal > 0 ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk`}
            fill={percent((diskTotal - diskFree) / diskTotal)}
            tone={toneOf(pressure?.disk)}
            muted
            value={gt`${{ free: formatBytes(diskFree, locale, messages) }} free`}
            tooltip={
              <span className="text-foreground">
                {gt`Where Onicode keeps its data and worktrees`}
              </span>
            }
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
