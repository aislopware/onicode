import {
  AntigravitySettings,
  ClaudeSettings,
  CloudSpeechCredentials,
  CodexSettings,
  EasDeviceHostConfig,
  FarmDeviceHostConfig,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type SecretReference,
  type ServerSettings,
  type SettingsSecretValue,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type UsageLimitSourceId,
  isSecretReference,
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
import {
  withEchoedMcpSecretReferences,
  withoutRedirectedMcpSecrets,
  withoutRemovedMcpSecretProviderReferences,
} from "./mcpServerSecrets.ts";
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
      if (!(field in next) || isSecretReference(next[field])) continue;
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
      // A secret reference is not itself secret; storage sees the value cleared.
      const reference = typeof variable.value === "string" ? undefined : variable.value;
      const result = map({
        secretName: providerEnvSecretName(instanceId, variable.name),
        kind: "environment",
        value: typeof variable.value === "string" ? variable.value : "",
        redacted: reference === undefined && variable.valueRedacted === true,
        sensitive: variable.sensitive,
        providerInstanceId: instanceId,
        environmentVariable: variable.name,
      });
      if (reference !== undefined) return { ...rest, value: reference };
      return {
        ...rest,
        value: result.value,
        ...(result.redacted ? { valueRedacted: true } : {}),
      };
    }),
  );
}

/**
 * Maps each value a secret field holds, literal or reference, with the secret name of its slot.
 * Provider environment variables are left as they are.
 */
function mapSettingsSecretValues(
  settings: ServerSettings,
  map: (value: SettingsSecretValue, secretName: string) => SettingsSecretValue,
): ServerSettings {
  const mapValue = (value: unknown, secretName: string) =>
    typeof value === "string" || isSecretReference(value) ? map(value, secretName) : value;
  return mapSecretFieldGroups(settings, (fields, secretFields, name) => {
    const next = { ...fields };
    for (const field of secretFields) {
      if (!(field in next)) continue;
      const value = next[field];
      next[field] =
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        !isSecretReference(value)
          ? Object.fromEntries(
              Object.entries(value).map(([serverHost, entry]) => [
                serverHost,
                mapValue(entry, name(field, serverHost.trim().toLowerCase())),
              ]),
            )
          : mapValue(value, name(field, null));
    }
    return next;
  });
}

/**
 * Replaces every settings `SecretReference` with the legacy redacted shape for clients lacking
 * `SETTINGS_SECRET_REFERENCES_CAPABILITY`: `SECRET_REDACTED` on credential fields and
 * `{ value: "", sensitive: true, valueRedacted: true }` on `providerInstances[].environment`.
 */
export function redactSettingsSecretReferences(settings: ServerSettings): ServerSettings {
  const redactedFields = mapSettingsSecretValues(settings, (value) =>
    isSecretReference(value) ? SECRET_REDACTED : value,
  );
  return {
    ...redactedFields,
    providerInstances: Object.fromEntries(
      Object.entries(redactedFields.providerInstances).map(([instanceId, instance]) => [
        instanceId,
        instance.environment?.some((variable) => isSecretReference(variable.value))
          ? {
              ...instance,
              environment: instance.environment.map((variable) => {
                if (!isSecretReference(variable.value)) return variable;
                const { valueRedacted: _omit, ...rest } = variable;
                return { ...rest, value: "", sensitive: true, valueRedacted: true };
              }),
            }
          : instance,
      ]),
    ) as ServerSettings["providerInstances"],
  };
}

/**
 * Restores stored `SecretReference`s echoed back as redacted markers by older clients across
 * credential fields, `providerInstances[].environment`, and MCP servers.
 */
export function withEchoedSecretReferences(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const fieldReferences = new Map<string, SecretReference>();
  mapSettingsSecretValues(current, (value, secretName) => {
    if (isSecretReference(value)) fieldReferences.set(secretName, value);
    return value;
  });
  const envReferences = new Map<string, SecretReference>();
  for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
    for (const variable of instance.environment ?? []) {
      if (isSecretReference(variable.value)) {
        envReferences.set(providerEnvSecretName(instanceId, variable.name), variable.value);
      }
    }
  }
  const withFields =
    fieldReferences.size === 0
      ? next
      : mapSettingsSecretValues(next, (value, secretName) =>
          value === SECRET_REDACTED ? (fieldReferences.get(secretName) ?? value) : value,
        );
  const withEnvironment =
    envReferences.size === 0
      ? withFields
      : {
          ...withFields,
          providerInstances: Object.fromEntries(
            Object.entries(withFields.providerInstances).map(([instanceId, instance]) => [
              instanceId,
              instance.environment === undefined
                ? instance
                : {
                    ...instance,
                    environment: instance.environment.map((variable) => {
                      if (
                        !variable.sensitive ||
                        typeof variable.value !== "string" ||
                        variable.value.length > 0 ||
                        variable.valueRedacted !== true
                      ) {
                        return variable;
                      }
                      const saved = envReferences.get(
                        providerEnvSecretName(instanceId, variable.name),
                      );
                      if (saved === undefined) return variable;
                      const { valueRedacted: _omit, ...rest } = variable;
                      return { ...rest, value: saved, sensitive: true };
                    }),
                  },
            ]),
          ) as ServerSettings["providerInstances"],
        };
  return withEchoedMcpSecretReferences(current, withEnvironment);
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

/**
 * `next` with every secret reference to a secret provider that `current` has and `next` dropped
 * unset: credential fields become empty, provider environment variables holding one are removed,
 * and MCP server variables/OAuth secrets clear their `secret` reference.
 */
export function withoutRemovedSecretProviderReferences(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const removed = new Set(
    Object.keys(current.secretProviders).filter((id) => !Object.hasOwn(next.secretProviders, id)),
  );
  if (removed.size === 0) return next;
  const isRemoved = (value: unknown) => isSecretReference(value) && removed.has(value.provider);
  const fields = mapSettingsSecretValues(next, (value) => (isRemoved(value) ? "" : value));
  const cleanedProviders: ServerSettings = {
    ...fields,
    providerInstances: Object.fromEntries(
      Object.entries(fields.providerInstances).map(([instanceId, instance]) => [
        instanceId,
        instance.environment?.some((variable) => isRemoved(variable.value))
          ? {
              ...instance,
              environment: instance.environment.filter((variable) => !isRemoved(variable.value)),
            }
          : instance,
      ]),
    ) as ServerSettings["providerInstances"],
  };
  return withoutRemovedMcpSecretProviderReferences(cleanedProviders, removed);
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
    if (isSecretReference(variable.value)) {
      destinations.set(key, `ref:${variable.value.provider}:${variable.value.reference}`);
      continue;
    }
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
  const kept = (secret: unknown, saved: unknown) =>
    secret === SECRET_REDACTED ||
    (isSecretReference(secret) &&
      isSecretReference(saved) &&
      secret.provider === saved.provider &&
      secret.reference === saved.reference);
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
      kept(fields[secret], saved[secret])
      ? { ...entry, [secret]: "" }
      : entry;
  };
  const clearKeptProviderSecrets = (
    instance: ProviderInstanceConfig,
    previous: ProviderInstanceConfig,
  ): ProviderInstanceConfig => {
    let nextConfig = instance.config;
    if (Predicate.isObject(instance.config) && Predicate.isObject(previous.config)) {
      const secretFields = providerSecretFields.get(instance.driver) ?? [];
      if (secretFields.length > 0) {
        const fields = { ...(instance.config as Record<string, unknown>) };
        const saved = previous.config as Readonly<Record<string, unknown>>;
        let changed = false;
        for (const field of secretFields) {
          if (field in fields && kept(fields[field], saved[field])) {
            fields[field] = "";
            changed = true;
          }
        }
        if (changed) nextConfig = fields;
      }
    }
    const previousEnvByName = new Map(
      (previous.environment ?? []).map((variable) => [variable.name, variable]),
    );
    const nextEnvironment = instance.environment?.map((variable) => {
      if (!variable.sensitive) return variable;
      const saved = previousEnvByName.get(variable.name);
      const keptLocal =
        typeof variable.value === "string" &&
        variable.value.length === 0 &&
        variable.valueRedacted === true;
      const keptRef =
        isSecretReference(variable.value) &&
        saved !== undefined &&
        isSecretReference(saved.value) &&
        variable.value.provider === saved.value.provider &&
        variable.value.reference === saved.value.reference;
      if (!keptLocal && !keptRef) return variable;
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
            ? clearKeptProviderSecrets(instance, previous)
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
