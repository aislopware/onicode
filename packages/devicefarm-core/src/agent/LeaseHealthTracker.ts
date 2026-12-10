import type { DeviceState } from "@onicode/devicefarm-contracts/domain";

export type HealthAction =
  | { readonly _tag: "None" }
  | { readonly _tag: "Reboot"; readonly attempt: number }
  | { readonly _tag: "DeviceLost" };

const NONE: HealthAction = { _tag: "None" };
const DEVICE_LOST: HealthAction = { _tag: "DeviceLost" };

interface LeaseHealthEntry {
  consecutiveStopped: number;
  consecutiveUnavailable: number;
  recoveryAttempts: number;
}

/**
 * Pure crash-recovery state machine for leased simulators and emulators:
 * `Stopped` x `stableObservations` (2) -> `Reboot` up to `maxRecoveryAttempts` (3) -> `DeviceLost`;
 * `Unavailable` x `stableObservations` (2) -> `DeviceLost`; `Ready` resets all counters.
 */
export class LeaseHealthTracker {
  readonly #stableObservations: number;
  readonly #maxRecoveryAttempts: number;
  readonly #entries = new Map<string, LeaseHealthEntry>();

  constructor(stableObservations = 2, maxRecoveryAttempts = 3) {
    this.#stableObservations = Math.max(1, Math.trunc(stableObservations));
    this.#maxRecoveryAttempts = Math.max(0, Math.trunc(maxRecoveryAttempts));
  }

  observe(leaseId: string, state: DeviceState): HealthAction {
    let entry = this.#entries.get(leaseId);
    if (entry === undefined) {
      entry = { consecutiveStopped: 0, consecutiveUnavailable: 0, recoveryAttempts: 0 };
      this.#entries.set(leaseId, entry);
    }

    switch (state) {
      case "ready":
        entry.consecutiveStopped = 0;
        entry.consecutiveUnavailable = 0;
        entry.recoveryAttempts = 0;
        return NONE;
      case "stopped":
        entry.consecutiveUnavailable = 0;
        entry.consecutiveStopped += 1;
        if (entry.consecutiveStopped < this.#stableObservations) return NONE;
        entry.consecutiveStopped = 0;
        if (entry.recoveryAttempts >= this.#maxRecoveryAttempts) return DEVICE_LOST;
        entry.recoveryAttempts += 1;
        return { _tag: "Reboot", attempt: entry.recoveryAttempts };
      case "unavailable":
        entry.consecutiveStopped = 0;
        entry.consecutiveUnavailable += 1;
        return entry.consecutiveUnavailable >= this.#stableObservations ? DEVICE_LOST : NONE;
    }
  }

  remove(leaseId: string): void {
    this.#entries.delete(leaseId);
  }

  attempts(leaseId: string): number {
    return this.#entries.get(leaseId)?.recoveryAttempts ?? 0;
  }
}
