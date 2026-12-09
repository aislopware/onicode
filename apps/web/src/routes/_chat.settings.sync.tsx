import { createFileRoute } from "@tanstack/react-router";

import { SyncedMachinesSettings } from "../components/settings/SyncedMachinesSettings";

type SyncTab = "machines" | "attention" | "relay" | "repos";

function parseSyncTab(raw: unknown): SyncTab | undefined {
  return raw === "machines" || raw === "attention" || raw === "relay" || raw === "repos"
    ? raw
    : undefined;
}

function SettingsSyncRoute() {
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();
  const activeTab: SyncTab = tab ?? "machines";
  return (
    <SyncedMachinesSettings
      tab={activeTab}
      onTabChange={(next) => {
        void navigate({
          search: (prev) => ({ ...prev, tab: next }),
          replace: true,
        });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/sync")({
  validateSearch: (raw: Record<string, unknown>): { tab?: SyncTab | undefined } => {
    const tab = parseSyncTab(raw.tab);
    return tab !== undefined ? { tab } : {};
  },
  component: SettingsSyncRoute,
});
