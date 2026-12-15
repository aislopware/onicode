import {
  type ClockStore,
  durationClock,
  secondTick,
  toServerClock,
} from "@onicode/client-runtime/clock";
import type { EnvironmentId } from "@onicode/contracts";
import { formatLiveDuration } from "@onicode/shared/orchestrationTimingCopy";
import type { MessageResolver } from "~/i18n/messages";

export function tickLiveDuration(
  startedAtMs: number,
  resolve: MessageResolver,
  environmentId?: EnvironmentId,
) {
  return tickTextContent(
    (nowMs) =>
      formatLiveDuration(
        (environmentId === undefined ? nowMs : toServerClock(environmentId, nowMs)) - startedAtMs,
        resolve,
      ),
    true,
    durationClock(startedAtMs, environmentId),
  );
}

/**
 * Ref callback that writes the formatted time into a node and, while `live`,
 * rewrites it on the shared clock. Running timers update through the DOM
 * so a ticking label never re-renders the timeline or composer around it.
 */
export function tickTextContent(
  format: (nowMs: number) => string,
  live: boolean,
  clock?: ClockStore<number>,
) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    const write = () => {
      const text = format(clock?.getSnapshot() ?? Date.now());
      if (node.textContent !== text) node.textContent = text;
    };
    write();
    return live ? (clock ?? secondTick).subscribe(write) : undefined;
  };
}
