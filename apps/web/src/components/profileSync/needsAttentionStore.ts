import type { EnvironmentId } from "@onicode/contracts";
import { create } from "zustand";

interface NeedsAttentionSheetState {
  readonly open: boolean;
  readonly environmentId: EnvironmentId | null;
}

export const useNeedsAttentionSheetStore = create<NeedsAttentionSheetState>(() => ({
  open: false,
  environmentId: null,
}));

export function openNeedsAttentionSheet(environmentId: EnvironmentId | null = null): void {
  useNeedsAttentionSheetStore.setState({ open: true, environmentId });
}

export function closeNeedsAttentionSheet(): void {
  useNeedsAttentionSheetStore.setState({ open: false, environmentId: null });
}
