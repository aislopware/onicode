import type { ReactNode } from "react";

/** Onicode has no T3 Connect sign-in, so setup starts right away. */
export function DesktopSignInStep({
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  return children;
}
