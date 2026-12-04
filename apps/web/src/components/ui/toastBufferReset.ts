const resetters = new Set<() => void>();

/** Registers a cleanup hook run between browser tests without pulling toast UI into test setup. */
export function registerToastBufferReset(reset: () => void): void {
  resetters.add(reset);
}

export function resetBufferedToasts(): void {
  for (const reset of resetters) reset();
}
