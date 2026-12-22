import type { ReactNode } from "react";

/** Onicode has no T3 Connect accounts to provide. */
export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  return props.children;
}
