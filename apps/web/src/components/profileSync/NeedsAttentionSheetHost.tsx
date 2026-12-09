import { useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";

import { Button } from "../ui/button";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { NeedsAttentionPanel } from "./NeedsAttentionPanel";
import { closeNeedsAttentionSheet, useNeedsAttentionSheetStore } from "./needsAttentionStore";

export function NeedsAttentionSheetHost() {
  const open = useNeedsAttentionSheetStore((state) => state.open);
  const environmentId = useNeedsAttentionSheetStore((state) => state.environmentId);
  const navigate = useNavigate();

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeNeedsAttentionSheet();
      }}
    >
      <SheetPopup side="right" className="sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>
            <T>Sync attention & approvals</T>
          </SheetTitle>
          <SheetDescription>
            <T>
              Review synced executable items, clock skew holds, and local actions needed on your
              machines.
            </T>
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
          {open ? (
            <NeedsAttentionPanel
              environmentId={environmentId}
              onNavigateAway={closeNeedsAttentionSheet}
            />
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-6 py-3">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              closeNeedsAttentionSheet();
              void navigate({ to: "/settings/sync" });
            }}
          >
            <T>Open Synced Machines</T>
          </Button>
          <Button size="sm" variant="outline" onClick={closeNeedsAttentionSheet}>
            <T>Done</T>
          </Button>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
