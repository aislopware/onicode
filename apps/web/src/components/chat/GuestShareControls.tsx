import type { ScopedThreadRef } from "@onicode/contracts/environment";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

/** Guests arrive through T3 Connect, which Onicode ships without. */
export function GuestShareIndicator(_props: { readonly threadRef: ScopedThreadRef }) {
  return null;
}

export function GuestShareDialogHost() {
  return null;
}

export function GuestPendingMessages(_props: {
  readonly threadRef: ScopedThreadRef;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: unknown;
}) {
  return null;
}

export function StopSharingButton(_props: {
  readonly threadRef: ScopedThreadRef;
  readonly shareId: string;
  readonly onStopped: () => void;
}) {
  return null;
}
