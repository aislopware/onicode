import { T, useGT } from "gt-react";
import { CloudIcon, LaptopIcon, RotateCcwIcon, ShieldIcon } from "~/icons";

import { cn } from "../../lib/utils";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { Button } from "../ui/button";

export type SettingsScopeGlyphKind =
  | "synced"
  | "device-override"
  | "machine-override"
  | "seed-once"
  | "most-private"
  | "approval"
  | "local";

/**
 * Always-visible quiet scope indicator on settings rows inside a synced profile. Hovering opens
 * the canonical `ThreadHoverCard` explaining how the setting syncs across machines.
 */
export function SettingsScopeGlyph({
  kind,
  onResetToShared,
  resetting = false,
}: {
  readonly kind: SettingsScopeGlyphKind;
  readonly onResetToShared?: () => void;
  readonly resetting?: boolean;
}) {
  const gt = useGT();

  const meta = (() => {
    switch (kind) {
      case "synced":
        return {
          title: gt`Synced across machines`,
          detail: gt`Shared automatically with every machine in your Sync Profile.`,
          icon: <CloudIcon aria-hidden className="size-3.5" />,
        };
      case "seed-once":
        return {
          title: gt`Synced once on join`,
          detail: gt`Copied from your profile when a new device joins, then kept local so display and notification tweaks stay per device.`,
          icon: <CloudIcon aria-hidden className="size-3.5" />,
        };
      case "most-private":
        return {
          title: gt`Most private wins`,
          detail: gt`Synced across devices; turning this off on any device keeps it off everywhere.`,
          icon: <ShieldIcon aria-hidden className="size-3.5" />,
        };
      case "approval":
        return {
          title: gt`Synced with approval`,
          detail: gt`Executable or security-sensitive change synced across machines and reviewed before applying on untrusted peers.`,
          icon: <ShieldIcon aria-hidden className="size-3.5" />,
        };
      case "device-override":
        return {
          title: gt`Overridden on this device`,
          detail: gt`Using a local value instead of your shared profile. Reset to follow the profile again.`,
          icon: <LaptopIcon aria-hidden className="size-3.5" />,
        };
      case "machine-override":
        return {
          title: gt`Overridden on this machine`,
          detail: gt`Using a per-machine override instead of your shared profile. Reset to follow the profile again.`,
          icon: <LaptopIcon aria-hidden className="size-3.5" />,
        };
      case "local":
        return {
          title: gt`This machine only`,
          detail: gt`Hardware, host control, or privacy setting that never leaves this machine.`,
          icon: <LaptopIcon aria-hidden className="size-3.5" />,
        };
    }
  })();

  const isOverride = kind === "device-override" || kind === "machine-override";

  return (
    <span className="inline-flex shrink-0 items-center gap-1" data-slot="settings-scope-glyph">
      <ThreadHoverCardTrigger
        side="top"
        align="start"
        card={
          <ThreadHoverCard title={meta.title}>
            <p>{meta.detail}</p>
          </ThreadHoverCard>
        }
        render={
          <span
            tabIndex={0}
            aria-label={meta.title}
            className={cn(
              "inline-flex size-5 cursor-default items-center justify-center rounded-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              isOverride
                ? "text-warning-foreground hover:text-warning-foreground"
                : kind === "approval"
                  ? "text-muted-foreground/80 hover:text-foreground"
                  : "text-muted-foreground/65 hover:text-foreground",
            )}
          >
            {meta.icon}
          </span>
        }
      />
      {isOverride && onResetToShared ? (
        <Button size="micro" variant="ghost" disabled={resetting} onClick={onResetToShared}>
          <RotateCcwIcon aria-hidden className="size-3" />
          <T>Reset to shared</T>
        </Button>
      ) : null}
    </span>
  );
}
