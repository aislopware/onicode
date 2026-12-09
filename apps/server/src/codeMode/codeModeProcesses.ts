// Pids of live code-mode Bun scripts spawned by this server. Kept in a leaf module so
// PortScanner can query live scripts without pulling CodeModeRunner into its import graph.
const activeCodeModePids = new Set<number>();

/** Registers a live code-mode Bun script pid until the process exits. */
export const registerCodeModePid = (pid: number): void => {
  activeCodeModePids.add(pid);
};

/** Removes a code-mode Bun script pid once the process has exited or failed to start. */
export const unregisterCodeModePid = (pid: number): void => {
  activeCodeModePids.delete(pid);
};

/** Whether this process is a live code-mode Bun script spawned by this server. */
export const isCodeModeProcess = (pid: number): boolean => activeCodeModePids.has(pid);
