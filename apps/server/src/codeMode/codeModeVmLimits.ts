/** A leaf module: `HubExecControl` sizes its permits from it without loading the VM runner. */
export const CODE_MODE_VM_LIMITS = {
  stackBytes: 384 * 1024,
  heapBytes: 256 * 1024 * 1024,
  cpuMs: 60_000,
} as const;

/** Spec §2.3: raw bytes one run may capture, and of those, overwritten history. */
export const STATE_RUN_RAW_BYTES = 32 * 1024 * 1024;
export const STATE_HISTORY_RAW_BYTES = 16 * 1024 * 1024;
/** A call result larger than this is not recorded for `oni.exec.callResult`. */
export const STATE_CALL_RESULT_BYTES = 2 * 1024 * 1024;
