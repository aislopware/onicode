import type { PluginInspection, PluginSource, PluginSummary } from "@onicode/contracts";

const sourceText = (source: PluginSource) =>
  source.type === "local"
    ? source.path
    : source.type === "native"
      ? `${source.nativeId} (installed by ${source.provider})`
      : `${source.url}${source.ref === undefined ? "" : `@${source.ref}`}${
          source.subdir === undefined ? "" : ` (${source.subdir})`
        }`;

const list = (title: string, lines: ReadonlyArray<string>, limit = 20) =>
  lines.length === 0
    ? []
    : [
        `${title}:`,
        ...lines.slice(0, limit).map((line) => `- ${line}`),
        ...(lines.length > limit ? [`- and ${lines.length - limit} more`] : []),
      ];

const surfaces = (inspection: Pick<PluginInspection, "surfaces">) =>
  (
    [
      ["skills", inspection.surfaces.skills.length],
      ["commands", inspection.surfaces.commands.length],
      ["agents", inspection.surfaces.agents.length],
      ["MCP servers", inspection.surfaces.mcpServers.length],
      ["rules", inspection.surfaces.rules.length],
      ["hooks", inspection.surfaces.hooks?.events.length ?? 0],
      ["language servers", inspection.surfaces.lspServers.length],
      ["output styles", inspection.surfaces.outputStyles.length],
      ["monitors", inspection.surfaces.monitors.length],
      ["command-line tools", inspection.surfaces.bin.length],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${count} ${name}`)
    .join(", ");

const locationSuffix = (environmentLabel: string | undefined) => {
  const trimmed = environmentLabel?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

/** The card an agent's install or update ends on: what the plugin runs comes first. */
export function pluginInstallConsentPrompt(
  inspection: PluginInspection,
  environmentLabel?: string,
): string {
  const where = locationSuffix(environmentLabel);
  const onWhere = where === undefined ? "" : ` on ${where}`;
  const update = inspection.update;
  const head =
    update === undefined
      ? `An agent wants to install the plugin ${inspection.name}${
          inspection.version === undefined ? "" : ` ${inspection.version}`
        }${onWhere} from ${sourceText(inspection.source)}.`
      : `An agent wants to update the plugin ${inspection.name}${onWhere} from ${
          update.fromVersion ?? "its installed copy"
        } to ${inspection.version ?? "the fetched copy"}.`;
  return [
    head,
    "",
    ...(update === undefined
      ? list(
          `It runs these ${where === undefined ? "on this machine" : `on ${where}`}`,
          inspection.executables,
        )
      : [
          ...list(`It newly runs${onWhere}`, update.executablesAdded),
          ...list("Changed files", [
            ...update.added.map((file) => `added ${file}`),
            ...update.modified.map((file) => `changed ${file}`),
            ...update.removed.map((file) => `removed ${file}`),
          ]),
        ]),
    ...(surfaces(inspection) === "" ? [] : [`It adds ${surfaces(inspection)}.`]),
    `${inspection.fileCount} files.`,
    ...list("Warnings", inspection.warnings, 5),
  ].join("\n");
}

export function pluginUninstallConsentPrompt(
  plugin: Pick<PluginSummary, "name">,
  environmentLabel?: string,
): string {
  const where = locationSuffix(environmentLabel);
  const onWhere = where === undefined ? "" : ` on ${where}`;
  return `An agent wants to uninstall the plugin ${plugin.name}${onWhere}. Its files, its data and its stored settings are deleted.`;
}
