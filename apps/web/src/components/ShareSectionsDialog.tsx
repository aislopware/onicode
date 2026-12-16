import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import {
  parseInstructionSections,
  splitInstructionsBySelection,
} from "./ShareSectionsDialog.logic";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Spinner } from "./ui/spinner";

export function ShareSectionsDialog({
  open,
  localText,
  sharedText,
  onClose,
  onApply,
}: {
  readonly open: boolean;
  readonly localText: string;
  readonly sharedText: string;
  readonly onClose: () => void;
  readonly onApply: (result: {
    readonly nextSharedText: string;
    readonly nextLocalText: string;
  }) => Promise<boolean>;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        {open ? (
          <ShareSectionsDialogBody
            key={`${localText.length}:${sharedText.length}`}
            localText={localText}
            sharedText={sharedText}
            onClose={onClose}
            onApply={onApply}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ShareSectionsDialogBody({
  localText,
  sharedText,
  onClose,
  onApply,
}: {
  readonly localText: string;
  readonly sharedText: string;
  readonly onClose: () => void;
  readonly onApply: (result: {
    readonly nextSharedText: string;
    readonly nextLocalText: string;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const sections = parseInstructionSections(localText, m);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () =>
      new Set(sections.filter((section) => section.defaultSelected).map((section) => section.id)),
  );
  const [saving, setSaving] = useState(false);

  const toggleSection = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const split = splitInstructionsBySelection({
    sections,
    selectedIds,
    existingSharedText: sharedText,
  });

  const handleConfirm = async () => {
    if (split.movedCount === 0) return;
    setSaving(true);
    const ok = await onApply({
      nextSharedText: split.nextSharedText,
      nextLocalText: split.nextLocalText,
    });
    setSaving(false);
    if (ok) onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Share sections across all machines</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Pick which sections from This machine to move into All my machines. Sections mentioning
            hostnames, IPs, ssh, or local paths are unchecked automatically so they stay on this
            machine.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {sections.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>This machine has no instructions to split yet.</T>
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <ul className="divide-y divide-border rounded-lg border border-border">
              {sections.map((section) => {
                const checked = selectedIds.has(section.id);
                const checkboxId = `share-section-${section.id}`;
                return (
                  <li key={section.id} className="px-3 py-2.5">
                    <label
                      htmlFor={checkboxId}
                      className="flex cursor-pointer items-start gap-2.5 text-sm text-foreground"
                    >
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        disabled={saving}
                        onCheckedChange={(next) => toggleSection(section.id, next === true)}
                      />
                      <span className="min-w-0 flex-1 space-y-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">
                            {section.isPreamble ? gt`Introduction` : section.heading}
                          </span>
                          {section.machineSpecificReasons.length > 0 ? (
                            <Badge size="sm" variant="warning">
                              {gt`Machine-specific: ${{ markers: section.machineSpecificReasons.join(", ") }}`}
                            </Badge>
                          ) : null}
                        </span>
                        <span className="block line-clamp-2 font-mono text-2xs text-muted-foreground">
                          {section.content}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 p-3">
                <span className="text-xs font-medium text-foreground">
                  <T>Result: All my machines</T>
                </span>
                <pre className="max-h-36 overflow-auto font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                  {split.nextSharedText || gt`(empty)`}
                </pre>
              </div>
              <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 p-3">
                <span className="text-xs font-medium text-foreground">
                  <T>Result: This machine</T>
                </span>
                <pre className="max-h-36 overflow-auto font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                  {split.nextLocalText || gt`(empty)`}
                </pre>
              </div>
            </div>
          </div>
        )}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" disabled={saving} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button disabled={saving || split.movedCount === 0} onClick={() => void handleConfirm()}>
          {saving ? <Spinner size="sm" /> : null}
          <T>
            Move <Var>{split.movedCount}</Var> section(s) to All my machines
          </T>
        </Button>
      </DialogFooter>
    </>
  );
}
