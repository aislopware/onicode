import { stripAppImageRuntimeEnv } from "./appImageRuntimeEnv.ts";

// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
const CHILD_PROCESS_ENV_BLOCKLIST: ReadonlySet<string> = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

/** Onicode's own and its dev server's variables, which a user's shell or script must not inherit. */
export function shouldExcludeChildProcessEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("ONICODE_")) return true;
  if (normalizedKey.startsWith("VITE_")) return true;
  return CHILD_PROCESS_ENV_BLOCKLIST.has(normalizedKey);
}

/** `env` as a user's command should see it: without Onicode's variables or an AppImage's mount. */
export function childProcessEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !shouldExcludeChildProcessEnvKey(key)) kept[key] = value;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(stripAppImageRuntimeEnv(kept))) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
