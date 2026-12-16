import { Tabs } from "@base-ui/react/tabs";
import type { ProviderInstanceId } from "@onicode/contracts";
import { useGT } from "gt-react";
import { LayoutGridIcon, PlusIcon } from "~/icons";
import type { ReactNode } from "react";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelPickerRailItem, ModelPickerRailTab } from "./modelPickerPools";

export type ModelPickerTab = ModelPickerRailTab;

/** The model picker's provider column: All, then one tab per pool or standalone provider. */
export function ModelPickerProviderTabs(props: {
  value: ModelPickerTab;
  onValueChange: (tab: ModelPickerTab) => void;
  items: ReadonlyArray<ModelPickerRailItem>;
  badgedInstanceIds: ReadonlySet<ProviderInstanceId>;
  badgeTextByInstanceId: ReadonlyMap<ProviderInstanceId, string>;
  isLockedOut: (entry: ProviderInstanceEntry) => boolean;
  /** Pins an Add provider action under the scrolling provider list. */
  onAddProvider?: () => void;
}) {
  const gt = useGT();
  const tab = (value: ModelPickerTab, label: string, icon: ReactNode, disabled = false) => (
    <SharedTooltipTrigger
      key={value}
      side="left"
      sideOffset={10}
      label={label}
      render={
        <Tabs.Tab
          value={value}
          aria-label={label}
          disabled={disabled}
          className="group/tab relative flex h-8 w-full shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-muted-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:outline-ring-inset data-active:text-foreground data-disabled:cursor-not-allowed data-disabled:opacity-40"
        />
      }
    >
      {icon}
    </SharedTooltipTrigger>
  );

  return (
    <Tabs.Root
      orientation="vertical"
      value={props.value}
      onValueChange={(value: ModelPickerTab) => props.onValueChange(value)}
      className="flex w-11 shrink-0 flex-col border-e border-border bg-secondary dark:bg-white/4.5"
    >
      <Tabs.List
        aria-label={gt`Providers`}
        activateOnFocus
        className="relative isolate flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:none]"
      >
        {tab("all", gt`All models`, <LayoutGridIcon className="size-3.5" aria-hidden />)}
        <div aria-hidden className="mx-2 my-1 h-px shrink-0 bg-border" />
        {props.items.map((item) => {
          const entry = item.representative;
          const lockedOut = item.members.every((member) => props.isLockedOut(member));
          return tab(
            item.tab,
            item.label,
            <ProviderInstanceIcon
              driverKind={entry.driverKind}
              displayName={item.label}
              accentColor={item.kind === "pool" ? undefined : entry.accentColor}
              acpRegistryAgentId={entry.acpRegistryAgentId}
              acpRegistryIconUrl={entry.acpRegistryIconUrl}
              showBadge={item.kind === "instance" && props.badgedInstanceIds.has(entry.instanceId)}
              badgeText={
                item.kind === "instance"
                  ? props.badgeTextByInstanceId.get(entry.instanceId)
                  : undefined
              }
              // Brand colour marks the chosen provider; the rest stay quiet until pointed at.
              className={
                props.value === item.tab
                  ? "size-4"
                  : "size-4 opacity-55 grayscale transition-[filter,opacity] duration-100 group-hover/tab:opacity-100 group-hover/tab:grayscale-0"
              }
              iconClassName="size-4"
              indicatorBackground="var(--popover)"
              badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 px-0.5 text-5xs"
            />,
            lockedOut,
          );
        })}
        <Tabs.Indicator
          // A keyboard move lands at once: the plate must not trail the focus ring.
          className="pointer-events-none absolute top-0 left-0 -z-1 h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) translate-y-(--active-tab-top) rounded-(--control-radius) bg-card shadow-raised transition-[translate,height] duration-200 ease-out-quint motion-reduce:transition-none in-[[role=tablist]:has(:focus-visible)]:transition-none dark:bg-white/8 forced-colors:border-2 forced-colors:border-foreground"
        />
      </Tabs.List>
      {props.onAddProvider ? (
        <div className="shrink-0 p-1.5 pt-0">
          <SharedTooltipTrigger
            side="left"
            sideOffset={10}
            label={gt`Add provider`}
            render={
              <button
                type="button"
                aria-label={gt`Add provider`}
                onClick={props.onAddProvider}
                className="flex h-8 w-full shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-muted-foreground outline-none transition-colors duration-100 hover:bg-foreground/10 hover:text-foreground focus-visible:outline-ring-inset focus-visible:text-foreground"
              />
            }
          >
            <PlusIcon className="size-3.5 shrink-0" aria-hidden />
          </SharedTooltipTrigger>
        </div>
      ) : null}
    </Tabs.Root>
  );
}
