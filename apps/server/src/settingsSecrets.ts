import {
  AntigravitySettings,
  ClaudeSettings,
  CloudSpeechCredentials,
  CodexSettings,
  EasDeviceHostConfig,
  FarmDeviceHostConfig,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerSettings,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type UsageLimitSourceId,
  secretSettingsFields,
} from "@onicode/contracts";
import * as Predicate from "effect/Predicate";
import { acpRegistryClient } from "@onicode/provider-acp-registry/client";
import { commandCodeClient } from "@onicode/provider-command-code/client";
import { cursorClient } from "@onicode/provider-cursor/client";
import { kiroClient } from "@onicode/provider-kiro/client";
import { museClient } from "@onicode/provider-muse/client";
import { openCodeClient } from "@onicode/provider-opencode/client";
import { piClient } from "@onicode/provider-pi/client";
import { secretDestination } from "@onicode/shared/secretDestination";
import { withoutRedirectedMcpSecrets } from "./mcpServerSecrets.ts";
import {
  readSecretFieldValues,
  SOURCE_CONTROL_HOST_SECRET_FIELDS,
  sourceControlHostSecretName,
  writeSecretFieldValues,
} from "./sourceControl/sourceControlHostSecrets.ts";

export const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

export const PROVIDER_SECRET_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["codex", secretSettingsFields(CodexSettings)],
  ["claudeAgent", secretSettingsFields(ClaudeSettings)],
  ["antigravity", secretSettingsFields(AntigravitySettings)],
  ...[
    cursorClient,
    kiroClient,
    commandCodeClient,
    museClient,
    openCodeClient,
    piClient,
    acpRegistryClient,
  ].map(
    (definition) =>
      [definition.driverKind, secretSettingsFields(definition.settingsSchema)] as const,
  ),
]);
const providerSecretFields = PROVIDER_SECRET_FIELDS;
export const USAGE_LIMIT_SECRET_FIELDS: ReadonlyArray<string> =
  secretSettingsFields(UsageLimitSourceConfig);
export const TEXT_GENERATOR_SECRET_FIELDS: ReadonlyArray<string> =
  secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
export const EAS_DEVICE_HOST_SECRET_FIELDS: ReadonlyArray<string> =
  secretSettingsFields(EasDeviceHostConfig);
export const FARM_DEVICE_HOST_SECRET_FIELDS: ReadonlyArray<string> =
  secretSettingsFields(FarmDeviceHostConfig);
const usageLimitSecretFields = USAGE_LIMIT_SECRET_FIELDS;
const textGeneratorSecretFields = TEXT_GENERATOR_SECRET_FIELDS;
const easDeviceHostSecretFields = EAS_DEVICE_HOST_SECRET_FIELDS;
const farmDeviceHostSecretFields = FARM_DEVICE_HOST_SECRET_FIELDS;
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const providerEnvSecretName = (instanceId: string, variableName: string) =>
  `provider-env-${encode(instanceId)}-${encode(variableName)}`;

const PROVIDER_ENV_DESTINATION_PATTERN = /(?:^|_)(?:API_BASE|ENDPOINT|HOST(?:NAME)?|PROXY|URL)$/i;

export function isProviderEnvDestinationVariable(name: string): boolean {
  return PROVIDER_ENV_DESTINATION_PATTERN.test(name.trim());
}

export interface SettingsSecret {
  readonly secretName: string;
  readonly kind: "field" | "environment";
  readonly value: string;
  readonly redacted: boolean;
  readonly sensitive: boolean;
  readonly providerInstanceId?: string;
  readonly environmentVariable?: string;
}

type SecretValue = Pick<SettingsSecret, "value" | "redacted">;
type SecretSlotName = (field: string, serverHost: string | null) => string;
type SecretFieldsMapper = (
  fields: Readonly<Record<string, unknown>>,
  secretFields: ReadonlyArray<string>,
  name: SecretSlotName,
) => Record<string, unknown>;
type ProviderEnvironment = NonNullable<ProviderInstanceConfig["environment"]>;

export function mapSettingsSecrets(
  settings: ServerSettings,
  map: (secret: SettingsSecret) => SecretValue,
): ServerSettings {
  const mapFields: SecretFieldsMapper = (fields, secretFields, name) => {
    const next = { ...fields };
    for (const field of secretFields) {
      if (!(field in next)) continue;
      next[field] = writeSecretFieldValues(
        next[field],
        readSecretFieldValues(next[field]).map(([serverHost, value]) => {
          const result = map({
            secretName: name(field, serverHost),
            kind: "field",
            value,
            redacted: value === SECRET_REDACTED,
            sensitive: true,
          });
          return [serverHost, result.redacted ? SECRET_REDACTED : result.value] as const;
        }),
      );
    }
    return next;
  };

  return mapSecretFieldGroups(settings, mapFields, (instanceId, environment) =>
    environment.map((variable) => {
      const { valueRedacted: _omit, ...rest } = variable;
      const result = map({
        secretName: providerEnvSecretName(instanceId, variable.name),
        kind: "environment",
        value: variable.value,
        redacted: variable.valueRedacted === true,
        sensitive: variable.sensitive,
        providerInstanceId: instanceId,
        environmentVariable: variable.name,
      });
      return {
        ...rest,
        value: result.value,
        ...(result.redacted ? { valueRedacted: true } : {}),
      };
    }),
  );
}

function mapSecretFieldGroups(
  settings: ServerSettings,
  mapFields: SecretFieldsMapper,
  mapEnvironment: (instanceId: string, environment: ProviderEnvironment) => ProviderEnvironment = (
    _instanceId,
    environment,
  ) => environment,
): ServerSettings {
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => {
      const config = instance.config;
      return [
        instanceId,
        {
          ...instance,
          ...(config !== null && typeof config === "object" && !Array.isArray(config)
            ? {
                config: mapFields(
                  config as Record<string, unknown>,
                  providerSecretFields.get(instance.driver) ?? [],
                  (field, serverHost) =>
                    `provider-config-${encode(instanceId)}-${encode(instance.driver)}-${encode(field)}` +
                    (serverHost === null ? "" : `-${encode(serverHost)}`),
                ),
              }
            : {}),
          ...(instance.environment
            ? { environment: mapEnvironment(instanceId, instance.environment) }
            : {}),
        },
      ];
    }),
  );

  const sourceControlHosts = Object.fromEntries(
    Object.entries(settings.sourceControlHosts).map(([kind, fields]) => [
      kind,
      mapFields(fields, SOURCE_CONTROL_HOST_SECRET_FIELDS.get(kind) ?? [], (field, serverHost) =>
        sourceControlHostSecretName({ kind, field, serverHost }),
      ),
    ]),
  ) as ServerSettings["sourceControlHosts"];

  const usageLimitSources = Object.fromEntries(
    Object.entries(settings.usageLimitSources).map(([id, source]) => [
      id,
      mapFields(
        source,
        usageLimitSecretFields,
        (field, serverHost) =>
          `usage-limit-source-${encode(id)}` +
          (field === "managementKey" && serverHost === null
            ? ""
            : `-${encode(field)}${serverHost === null ? "" : `-${encode(serverHost)}`}`),
      ),
    ]),
  ) as ServerSettings["usageLimitSources"];

  const textGenerators = Object.fromEntries(
    Object.entries(settings.textGenerators).map(([id, generator]) => [
      id,
      mapFields(
        generator,
        textGeneratorSecretFields,
        (field, serverHost) =>
          `text-generator-${encode(id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ),
    ]),
  ) as ServerSettings["textGenerators"];

  const easDeviceHosts = settings.easDeviceHosts.map(
    (host) =>
      mapFields(
        host,
        easDeviceHostSecretFields,
        (field, serverHost) =>
          `device-host-${encode(host.id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ) as EasDeviceHostConfig,
  );

  // Its own prefix: an Expo and a Device Farm host may share an id.
  const farmDeviceHosts = settings.farmDeviceHosts.map(
    (host) =>
      mapFields(
        host,
        farmDeviceHostSecretFields,
        (field, serverHost) =>
          `farm-device-host-${encode(host.id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ) as FarmDeviceHostConfig,
  );

  return {
    ...settings,
    cloudSpeechCredentials: mapFields(
      settings.cloudSpeechCredentials,
      voiceSecretFields,
      (provider) => `voice-cloud-${provider}`,
    ) as ServerSettings["cloudSpeechCredentials"],
    providerInstances,
    sourceControlHosts,
    usageLimitSources,
    textGenerators,
    easDeviceHosts,
    farmDeviceHosts,
  };
}

/** Per provider driver, the config field naming where credentials are sent. */
const providerConfigDestinationField = new Map<string, string>([
  [openCodeClient.driverKind, "serverUrl"],
  [cursorClient.driverKind, "apiEndpoint"],
]);

const normalizeOptionalDestination = (url: unknown) =>
  typeof url === "string" && url.trim() === "" ? undefined : secretDestination(url);

function normalizedEnvDestinations(
  environment: ProviderEnvironment | undefined,
): Map<string, string> {
  const destinations = new Map<string, string>();
  for (const variable of environment ?? []) {
    if (!isProviderEnvDestinationVariable(variable.name)) continue;
    const key = variable.name.trim().toUpperCase();
    const trimmed = variable.value.trim();
    if (trimmed.length === 0) continue;
    destinations.set(key, String(secretDestination(trimmed)));
  }
  return destinations;
}

function sameDestinationMaps(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

/**
 * `next` with a kept secret cleared when the address it is sent to changed: a saved secret goes
 * only to the address it was saved for. A newly entered secret stays. Machine-local
 * `sourceControlHosts[].signIns` are always preserved.
 */
export function withoutRedirectedSecrets(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const kept = (secret: unknown) => secret === SECRET_REDACTED;
  const rebound = <T extends object>(
    entry: T,
    previous: object | null | undefined,
    secret: string,
    url: string,
  ): T => {
    if (previous === null || previous === undefined) return entry;
    const fields = entry as Readonly<Record<string, unknown>>;
    const saved = previous as Readonly<Record<string, unknown>>;
    return normalizeOptionalDestination(saved[url]) !== normalizeOptionalDestination(fields[url]) &&
      kept(fields[secret])
      ? { ...entry, [secret]: "" }
      : entry;
  };
  const clearKeptProviderSecrets = (instance: ProviderInstanceConfig): ProviderInstanceConfig => {
    let nextConfig = instance.config;
    if (Predicate.isObject(instance.config)) {
      const secretFields = providerSecretFields.get(instance.driver) ?? [];
      if (secretFields.length > 0) {
        const fields = { ...(instance.config as Record<string, unknown>) };
        let changed = false;
        for (const field of secretFields) {
          if (field in fields && kept(fields[field])) {
            fields[field] = "";
            changed = true;
          }
        }
        if (changed) nextConfig = fields;
      }
    }
    const nextEnvironment = instance.environment?.map((variable) => {
      if (!variable.sensitive) return variable;
      const keptLocal = variable.value.length === 0 && variable.valueRedacted === true;
      if (!keptLocal) return variable;
      const { valueRedacted: _omit, ...rest } = variable;
      return { ...rest, value: "", sensitive: true };
    });
    return {
      ...instance,
      ...(nextConfig === undefined ? {} : { config: nextConfig }),
      ...(nextEnvironment === undefined ? {} : { environment: nextEnvironment }),
    };
  };

  const farmHosts = new Map(current.farmDeviceHosts.map((host) => [host.id, host]));
  const updated: ServerSettings = {
    ...next,
    providerInstances: Object.fromEntries(
      Object.entries(next.providerInstances).map(([instanceId, instance]) => {
        const previous = current.providerInstances[instanceId as ProviderInstanceId];
        if (previous === undefined || previous.driver !== instance.driver) {
          return [instanceId, instance];
        }
        const configUrlField = providerConfigDestinationField.get(instance.driver);
        const configDestinationChanged =
          configUrlField !== undefined &&
          normalizeOptionalDestination(
            Predicate.isObject(previous.config)
              ? (previous.config as Readonly<Record<string, unknown>>)[configUrlField]
              : undefined,
          ) !==
            normalizeOptionalDestination(
              Predicate.isObject(instance.config)
                ? (instance.config as Readonly<Record<string, unknown>>)[configUrlField]
                : undefined,
            );
        const envDestinationsChanged = !sameDestinationMaps(
          normalizedEnvDestinations(previous.environment),
          normalizedEnvDestinations(instance.environment),
        );
        return [
          instanceId,
          configDestinationChanged || envDestinationsChanged
            ? clearKeptProviderSecrets(instance)
            : instance,
        ];
      }),
    ) as ServerSettings["providerInstances"],
    usageLimitSources: Object.fromEntries(
      Object.entries(next.usageLimitSources).map(([id, source]) => [
        id,
        rebound(
          source,
          current.usageLimitSources[id as UsageLimitSourceId],
          "managementKey",
          "url",
        ),
      ]),
    ) as ServerSettings["usageLimitSources"],
    textGenerators: Object.fromEntries(
      Object.entries(next.textGenerators).map(([id, generator]) => [
        id,
        rebound(generator, current.textGenerators[id as ProviderInstanceId], "apiKey", "baseUrl"),
      ]),
    ) as ServerSettings["textGenerators"],
    farmDeviceHosts: next.farmDeviceHosts.map((host) =>
      rebound(host, farmHosts.get(host.id), "token", "hubUrl"),
    ),
  };
  return withoutRedirectedMcpSecrets(current, updated);
}
