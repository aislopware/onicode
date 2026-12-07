import { PROVIDER_DISPLAY_NAMES, type ServerProvider, type SkillRow } from "@onicode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** One line on how the providers get a skill: loaded natively, delivered by Onicode, or not at all. */
export function skillProviderSummary(
  row: Pick<SkillRow, "origin" | "providers">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "displayName">> | null,
  resolve: M = mFallback,
): string {
  if (row.origin === "mcp") return resolve(msg("Agents read it through the MCP server."));
  const nameOf = (instanceId: string) => {
    const provider = providers?.find((entry) => entry.instanceId === instanceId);
    return (
      provider?.displayName ??
      (provider === undefined ? undefined : PROVIDER_DISPLAY_NAMES[provider.driver]) ??
      instanceId
    );
  };
  const join = (views: SkillRow["providers"]) =>
    views.map((view) => nameOf(view.instanceId)).join(", ");
  const own = row.providers.filter((view) => view.scope !== undefined && !view.delivered);
  const delivered = row.providers.filter(
    (view) => view.delivered || (row.origin === "onicode" && !view.shadowed),
  );
  const shadowed = row.providers.filter((view) => view.shadowed);
  const unsupported = row.providers.filter((view) => view.switchUnsupported);
  return [
    own.length > 0 ? resolve(msg`Loaded by ${{ providers: join(own) }}`) : null,
    delivered.length > 0
      ? resolve(msg`Onicode gives it to ${{ providers: join(delivered) }}`)
      : null,
    shadowed.length > 0
      ? resolve(msg`${{ providers: join(shadowed) }} use their own skill of this name`)
      : null,
    unsupported.length > 0
      ? resolve(msg`The switch doesn't reach ${{ providers: join(unsupported) }}`)
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}
