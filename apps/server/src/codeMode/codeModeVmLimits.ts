/** A leaf module: `HubExecControl` sizes its permits from it without loading the VM runner. */
export const CODE_MODE_VM_LIMITS = {
  stackBytes: 384 * 1024,
  heapBytes: 256 * 1024 * 1024,
  cpuMs: 60_000,
} as const;
