import type { OrchestrationV2ProviderCapabilities } from "@onicode/contracts";
import { AcpProviderCapabilities } from "@onicode/provider-acp/server/capabilities";
import type { AcpSessionModeState } from "@onicode/provider-acp/server/sessionConfig";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { PLUGIN_MCP_RELEASE } from "./AntigravityPluginMcp.ts";

export function parseAntigravityVersion(version: string | null | undefined) {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareAntigravityVersions(
  left: ReadonlyArray<number>,
  right: ReadonlyArray<number>,
) {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors.
export const OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1] as const;

/**
 * Whether a runtime that reported its version can run Onicode's threads: from `PLUGIN_MCP_RELEASE`
 * it loads Onicode's tools from the profile plugin, the only route code mode has.
 */
export const antigravityServesOnicode = (version: string) => {
  const parsed = parseAntigravityVersion(version);
  return parsed === undefined || compareAntigravityVersions(parsed, PLUGIN_MCP_RELEASE) >= 0;
};

export function antigravitySessionMode(
  modeId: string,
  modeState: AcpSessionModeState | undefined,
): string {
  if (modeId === "yolo") return "default";
  return modeState?.availableModes.some((mode) => mode.id === modeId) === true ? modeId : "default";
}

export function antigravityModelOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const model = configOptions.find((option) => option.id === "model");
  if (model?.type !== "select") return [];
  return model.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Runtime 1.4 reports thinking as its own option; 1.3 encoded it in the model ID. */
export function antigravityThinkingConfig(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
) {
  const option = configOptions?.find((candidate) => candidate.category === "thought_level");
  return option?.type === "select" ? option : undefined;
}

/**
 * The listed model a runtime 1.3 ID belongs to: 1.4 lists `gemini-3.8-flash` where 1.3 listed
 * `gemini-3.8-flash-high`. The agent still accepts a saved old ID, so pass it through; the
 * current model may have no thinking option.
 */
export function legacyAntigravityFamily(listed: ReadonlyArray<string>, model: string) {
  return listed
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

export const AntigravityProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
    supportsBackgroundWait: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export const antigravityViewedIdlePolicy = (invalidated: Effect.Effect<void> = Effect.never) => ({
  timeoutMs: 10 * 60 * 1000,
  invalidated,
});

const decodeJsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const PluginPreferences = Schema.Struct({
  plugins: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        enabled: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
});
const decodePluginPreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(PluginPreferences),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isEmptyConfigurationFile = Effect.fn("AntigravityConfig.isEmptyConfigurationFile")(function* (
  configurationPath: string,
  wrapperKey: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(configurationPath))) {
    return true;
  }
  const info = yield* fs.stat(configurationPath).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 64_000n) {
    return false;
  }
  // CLI 1.5.8 writes a 0-byte mcp_config.json before any server exists.
  return yield* fs.readFileString(configurationPath).pipe(
    Effect.flatMap((text) =>
      text.trim().length === 0
        ? Effect.succeed(true)
        : decodeJsonValue(text).pipe(
            Effect.map((decoded) => {
              if (Array.isArray(decoded)) return decoded.length === 0;
              if (!isRecord(decoded)) return false;
              const target = decoded[wrapperKey] ?? decoded;
              if (Array.isArray(target)) return target.length === 0;
              return isRecord(target) && Object.keys(target).length === 0;
            }),
          ),
    ),
    Effect.orElseSucceed(() => false),
  );
});

/** Global and plugin hooks, MCP servers, and sidecars can run before a helper can deny a tool request. */
export const isAntigravityTextGenerationAvailable = Effect.fn(
  "isAntigravityTextGenerationAvailable",
)(function* (profileDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDirectory = path.join(profileDirectory, "config");
  for (const [name, wrapperKey] of [
    ["hooks.json", "hooks"],
    ["mcp_config.json", "mcpServers"],
  ] as const) {
    if (!(yield* isEmptyConfigurationFile(path.join(configDirectory, name), wrapperKey))) {
      return false;
    }
  }

  const pluginsDirectory = path.join(configDirectory, "plugins");
  if (!(yield* fs.exists(pluginsDirectory))) {
    return true;
  }
  const pluginsInfo = yield* fs.stat(pluginsDirectory).pipe(Effect.option);
  if (Option.isNone(pluginsInfo) || pluginsInfo.value.type !== "Directory") {
    return false;
  }
  const configPath = path.join(configDirectory, "config.json");
  const disabledPlugins = yield* fs.readFileString(configPath).pipe(
    Effect.map((contents) => {
      const parsed = decodePluginPreferences(contents);
      if (Option.isNone(parsed)) return new Set<string>();
      return new Set(
        Object.entries(parsed.value.plugins ?? {}).flatMap(([name, plugin]) =>
          plugin.enabled === false ? [name] : [],
        ),
      );
    }),
    Effect.orElseSucceed(() => new Set<string>()),
  );
  const plugins = yield* fs.readDirectory(pluginsDirectory).pipe(Effect.option);
  if (Option.isNone(plugins)) {
    return false;
  }
  for (const plugin of plugins.value) {
    if (disabledPlugins.has(plugin)) continue;
    const pluginDirectory = path.join(pluginsDirectory, plugin);
    const pluginInfo = yield* fs.stat(pluginDirectory).pipe(Effect.option);
    if (Option.isNone(pluginInfo) || pluginInfo.value.type !== "Directory") continue;
    for (const [name, wrapperKey] of [
      ["hooks.json", "hooks"],
      ["mcp_config.json", "mcpServers"],
      ["sidecars.json", "sidecars"],
    ] as const) {
      if (!(yield* isEmptyConfigurationFile(path.join(pluginDirectory, name), wrapperKey))) {
        return false;
      }
    }
  }
  return true;
});

/** Length-delimited fields only; varints and fixed values are skipped. */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// `agy` 1.5.30 expands a leading `~` in the user's skills.json; older runtimes keep it relative.
const SKILLS_CONFIG_HOME_RELEASE = [1, 5, 30] as const;

/** False for an unknown version, so an unverified runtime keeps the older resolution. */
export const antigravityExpandsSkillsConfigHome = (version: string | null | undefined) => {
  const parsed = parseAntigravityVersion(version);
  return (
    parsed !== undefined && compareAntigravityVersions(parsed, SKILLS_CONFIG_HOME_RELEASE) >= 0
  );
};
