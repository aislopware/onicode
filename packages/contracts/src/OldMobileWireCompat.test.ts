import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { describe, expect, it } from "vite-plus/test";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  LegacyClientSettings,
  splitStoredClientSettings,
  StoredClientSettingsSchema,
} from "./settings.ts";

// Frozen pre-migration client settings keys (pinned inline so future contract changes cannot drop
// retired keys still present in older desktop/mobile/browser client settings files).
const FrozenLegacyClientSettings = Schema.Struct({
  githubStarPromptDismissed: Schema.optionalKey(Schema.Boolean),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
});

const decodeFrozenLegacyClientSettings = Schema.decodeUnknownSync(FrozenLegacyClientSettings);
const decodeLegacyClientSettings = Schema.decodeUnknownSync(LegacyClientSettings);
const decodeStoredClientSettings = Schema.decodeUnknownSync(StoredClientSettingsSchema);
const encodeStoredClientSettings = Schema.encodeSync(StoredClientSettingsSchema);

describe("Old-Mobile / Legacy ClientSettings wire-shape compatibility", () => {
  it("keeps LegacyClientSettings fields as a superset of the frozen retired key list", () => {
    const frozenKeys = Struct.keys(FrozenLegacyClientSettings.fields);
    const liveStructKeys = new Set<string>(Struct.keys(LegacyClientSettings.fields));
    const liveObjectKeys = new Set<string>(Object.keys(LegacyClientSettings.fields));

    for (const key of frozenKeys) {
      expect(liveStructKeys.has(key), `LegacyClientSettings missing frozen key "${key}"`).toBe(
        true,
      );
      expect(
        liveObjectKeys.has(key),
        `LegacyClientSettings.fields missing frozen key "${key}"`,
      ).toBe(true);
    }
  });

  it("decodes a realistic old-client payload and preserves legacy and unknown keys cleanly", () => {
    const codexWork = ProviderInstanceId.make("codex_work");
    const claudePersonal = ProviderInstanceId.make("claude_personal");
    const oldClientPayload = {
      timestampFormat: "12-hour",
      wordWrap: false,
      confirmQuit: true,
      githubStarPromptDismissed: true,
      favorites: [
        { provider: codexWork, model: "gpt-5.6" },
        { provider: claudePersonal, model: "claude-sonnet-4-6" },
      ],
      providerModelPreferences: {
        [codexWork]: { hiddenModels: ["gpt-4.1"], modelOrder: ["gpt-5.6"] },
        [claudePersonal]: { hiddenModels: ["claude-3-5-haiku"] },
      },
      futureClientPreference: { mode: "compact" },
    };

    const frozenDecoded = decodeFrozenLegacyClientSettings(oldClientPayload);
    const liveLegacyDecoded = decodeLegacyClientSettings(oldClientPayload);

    expect(liveLegacyDecoded).toEqual(frozenDecoded);
    expect(liveLegacyDecoded).toEqual({
      githubStarPromptDismissed: true,
      favorites: [
        { provider: codexWork, model: "gpt-5.6" },
        { provider: claudePersonal, model: "claude-sonnet-4-6" },
      ],
      providerModelPreferences: {
        [codexWork]: { hiddenModels: ["gpt-4.1"], modelOrder: ["gpt-5.6"] },
        [claudePersonal]: { hiddenModels: ["claude-3-5-haiku"], modelOrder: [] },
      },
    });

    const stored = decodeStoredClientSettings(oldClientPayload);
    const split = splitStoredClientSettings(stored);
    expect(split.settings.timestampFormat).toBe("12-hour");
    expect(split.settings.wordWrap).toBe(false);
    expect(split.settings.confirmQuit).toBe("hold");
    expect(split.legacy).toEqual(liveLegacyDecoded);
    expect(split.unknown).toEqual({ futureClientPreference: { mode: "compact" } });

    const reEncoded = encodeStoredClientSettings({ ...stored, wordWrap: true }) as Record<
      string,
      unknown
    >;
    expect(reEncoded.wordWrap).toBe(true);
    expect(reEncoded.githubStarPromptDismissed).toBe(true);
    expect(reEncoded.favorites).toEqual(liveLegacyDecoded.favorites);
    expect(reEncoded.providerModelPreferences).toEqual(liveLegacyDecoded.providerModelPreferences);
    expect(reEncoded.futureClientPreference).toEqual({ mode: "compact" });
  });

  it("preserves explicit empty legacy collections distinct from omitted keys", () => {
    const clearedPayload = {
      githubStarPromptDismissed: false,
      favorites: [],
      providerModelPreferences: {},
    };

    const frozenDecoded = decodeFrozenLegacyClientSettings(clearedPayload);
    const liveDecoded = decodeLegacyClientSettings(clearedPayload);
    expect(liveDecoded).toEqual(frozenDecoded);
    expect(liveDecoded).toEqual({
      githubStarPromptDismissed: false,
      favorites: [],
      providerModelPreferences: {},
    });

    const split = splitStoredClientSettings(decodeStoredClientSettings(clearedPayload));
    expect(split.legacy).toEqual(clearedPayload);
  });
});
