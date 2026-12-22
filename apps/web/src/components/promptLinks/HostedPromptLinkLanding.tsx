import type { ReactNode } from "react";

/** Prompt links open the desktop app directly; there is no hosted page to land on. */
// oxlint-disable-next-line onicode/no-hookless-use-function -- keeps upstream's hook name so its callers stay unchanged
export function useHostedPromptLinkLanding(_enabled: boolean): ReactNode | null {
  return null;
}
