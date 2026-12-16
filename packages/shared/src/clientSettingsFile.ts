import { LegacyClientSettings, StoredClientSettingsSchema } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const LEGACY_CLIENT_SETTINGS_KEYS = Struct.keys(LegacyClientSettings.fields);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(StoredClientSettingsSchema);

/** Decodes the file's `{ settings: {...} }` document or its flat legacy shape. */
export const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  if (!Object.hasOwn(document, "settings")) {
    return yield* decodeClientSettingsValue(document);
  }
  const wrapped = document.settings;
  if (!isPlainObject(wrapped)) {
    return yield* decodeClientSettingsValue(wrapped);
  }
  // Merge sibling top-level legacy keys without overwriting values inside `settings`.
  const merged: Record<string, unknown> = { ...wrapped };
  for (const key of LEGACY_CLIENT_SETTINGS_KEYS) {
    if (!Object.hasOwn(merged, key) && Object.hasOwn(document, key)) {
      merged[key] = document[key];
    }
  }
  return yield* decodeClientSettingsValue(merged);
});
