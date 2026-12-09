import { MemoryScopeId } from "@onicode/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MemorySettingsPanel } from "../components/settings/MemorySettings";

const decodeMemoryScopeId = Schema.decodeUnknownOption(MemoryScopeId);

function SettingsMemoryRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <MemorySettingsPanel
      routeScope={search.scope}
      routeNote={search.note}
      onRouteChange={(next) => {
        void navigate({
          search: (prev) => ({
            ...prev,
            scope: next.scope,
            note: next.note,
          }),
          replace: next.replace ?? false,
          resetScroll: false,
        });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/memory")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { scope?: MemoryScopeId | undefined; note?: string | undefined } => {
    const scope = Option.getOrUndefined(decodeMemoryScopeId(raw.scope));
    const note =
      typeof raw.note === "string" && raw.note.trim().length > 0 ? raw.note.trim() : undefined;
    return {
      // Explicit undefined clears stale query keys during TanStack search merges.
      scope,
      note,
    };
  },
  component: SettingsMemoryRoute,
});
