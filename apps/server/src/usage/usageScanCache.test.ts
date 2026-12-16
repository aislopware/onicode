import { describe, expect, it } from "@effect/vitest";

import {
  decodeCachedFilePayload,
  decodeScanCache,
  encodeCachedFilePayload,
  makeScanCacheWriter,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@onicode/provider-core/server/usage";

import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";
import { initialCodexScanState, parseCodexLine } from "../provider/Drivers/codexUsage.ts";

const parse = (parts: Iterable<string>) => JSON.parse([...parts].join(""));

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    state: null,
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      provider: "claude",
      records,
      tailRecords: [],
      malformedRecords: [],
      position: position(),
    });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it("restores cached history unchanged except for Claude local placeholders", () => {
    const original = cacheWith([
      [
        "/a.jsonl",
        100,
        [
          record(),
          record({
            dedupeKey: "msg_2:",
            model: "claude-opus-5-5",
            speed: "fast",
            cacheCreation1hTokens: 8,
          }),
        ],
      ],
      [
        "/b.jsonl",
        200,
        [
          record({
            sessionId: "session-b",
            reportedCostUsd: 1.5,
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
          }),
        ],
      ],
    ]);
    original.set("/grok.jsonl", {
      size: 40,
      malformedRecords: [1, 2],
      mtimeMs: 300,
      provider: "grok",
      records: [
        record({
          provider: "grok",
          model: "grok-4.5-build",
          modelCalls: 8,
          dedupeKey: "s:p:grok-4.5-build",
        }),
        record({ provider: "grok", model: "<synthetic>", dedupeKey: "s:p:<synthetic>" }),
      ],
      tailRecords: [record({ provider: "grok", model: "<synthetic>", dedupeKey: null })],
      position: position({ fileId: "2049:131", resumeOffset: 30, guardLength: 30, guardHash: 123 }),
    });
    const state = initialCodexScanState();
    for (const line of [
      { type: "session_meta", payload: { id: "session-c", model_provider: "openai" } },
      { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "native-turn" } },
      {
        type: "event_msg",
        timestamp: "2026-08-01T10:00:00Z",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 1, output_tokens: 2 } },
        },
      },
    ])
      parseCodexLine(JSON.stringify(line), state);
    const pending = {
      ...record({
        provider: "codex",
        model: "gpt-6-astra",
        sessionId: "session-c",
        dedupeKey: null,
      }),
      unresolvedServiceTierTurnId: "native-turn",
    };
    const pendingTail = { ...pending, unresolvedServiceTierTurnId: "native-tail" };
    original.set("/codex.jsonl", {
      size: 80,
      malformedRecords: [1, 2, 3],
      mtimeMs: 400,
      provider: "codex",
      records: [
        record({
          provider: "codex",
          model: "gpt-6-astra",
          rateModel: "gpt-6",
          dedupeKey: null,
          speed: "ultrafast",
        }),
        pending,
      ],
      tailRecords: [pendingTail],
      position: position({ state }),
    });

    original.set("/a.jsonl", {
      ...original.get("/a.jsonl")!,
      tailRecords: [record({ dedupeKey: "msg_tail:" })],
    });
    const claude = original.get("/a.jsonl")!;
    const cached = new Map(original);
    cached.set("/a.jsonl", {
      ...claude,
      records: [...claude.records, record({ model: "<synthetic>" })],
      tailRecords: [
        ...claude.tailRecords,
        record({ model: "<synthetic>", dedupeKey: "msg_tail:" }),
      ],
    });
    const restored = decodeScanCache(parse(makeScanCacheWriter()(cached, {})), TEST_FORMAT_MAP);

    expect(restored.size).toBe(4);
    expect(restored).toEqual(original);
    const encoded = parse(makeScanCacheWriter()(original, {}));
    const { mt: _dates, ...undated } = encoded.files["/codex.jsonl"]!;
    const reparsed = decodeScanCache(
      { ...encoded, files: { ...encoded.files, "/codex.jsonl": undated } },
      TEST_FORMAT_MAP,
    ).get("/codex.jsonl")!;
    expect(reparsed.size).toBe(-1);
    expect(reparsed.position.resumeOffset).toBe(0);
    expect(reparsed.records).toEqual(original.get("/codex.jsonl")!.records);
    expect(reparsed.malformedRecords).toEqual([]);
  });

  it.each([5, 6, 7, 8, 10, 11, 12, 13])(
    "retains v%s history and compatible positions but invalidates obsolete state",
    (version) => {
      const original = cacheWith([["/gone.jsonl", 100, [record({ speed: "fast" })]]]);
      original.set("/gone-codex.jsonl", {
        ...original.get("/gone.jsonl")!,
        provider: "codex",
        malformedRecords: [1],
        records: [record({ provider: "codex", speed: "fast", dedupeKey: null })],
        position: position({
          state: {
            ...(version >= 6 ? initialCodexScanState() : {}),
            model: "gpt-6-astra",
            speed: "fast",
            sessionId: "session-a",
            lastUsageSignature: null,
            sawSessionMeta: true,
            suppressingForkCopies: false,
            forkCopyAnchorMs: 0,
          },
        }),
      });
      original.set("/gone-pi.jsonl", {
        ...original.get("/gone.jsonl")!,
        size: 256,
        provider: "pi",
        records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
        malformedRecords: [1, 2, 3],
        position: position({ state: { sessionId: "session-a" } }),
      });
      const cleanCodex = {
        ...original.get("/gone-codex.jsonl")!,
        malformedRecords: [],
      };
      original.set("/clean-codex.jsonl", cleanCodex);
      const encoded = parse(makeScanCacheWriter()(original, {}));
      const entry = encoded.files["/gone.jsonl"]!;
      const legacy = {
        ...encoded,
        version,
        files: {
          ...encoded.files,
          "/gone.jsonl": {
            s: entry.s,
            m: entry.m,
            p: entry.p,
            r: entry.r,
            t: entry.t,
            o: entry.o,
            gl: entry.gl,
            gh: entry.gh,
            cs: entry.cs,
          },
        },
      };

      const restored = decodeScanCache(JSON.parse(JSON.stringify(legacy)), TEST_FORMAT_MAP);
      expect(restored.get("/gone.jsonl")).toEqual({
        ...original.get("/gone.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/gone-codex.jsonl")).toEqual({
        ...original.get("/gone-codex.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/clean-codex.jsonl")).toEqual({
        ...cleanCodex,
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/gone-pi.jsonl")).toEqual(
        version >= 6
          ? original.get("/gone-pi.jsonl")
          : {
              ...original.get("/gone-pi.jsonl"),
              size: -1,
              position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
            },
      );
    },
  );

  it("re-parses v14 Codex entries with and without skipped records", () => {
    const codex = (malformedRecords: readonly number[]): CachedFile => ({
      size: 10,
      mtimeMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      malformedRecords,
      position: position({
        state: { ...initialCodexScanState(), model: "gpt-6-astra", sessionId: "session-a" },
      }),
    });
    const original: ScanCache = new Map([
      ["/skipped-codex.jsonl", codex([1])],
      ["/clean-codex.jsonl", codex([])],
    ]);
    const v14 = { ...parse(makeScanCacheWriter()(original, {})), version: 14 };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(v14)), TEST_FORMAT_MAP);
    expect(restored.get("/skipped-codex.jsonl")).toEqual({
      ...codex([1]),
      size: -1,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    expect(restored.get("/clean-codex.jsonl")).toEqual({
      ...codex([]),
      size: -1,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    // The migrated entries persist without a state and load again under the current version.
    expect(decodeScanCache(parse(makeScanCacheWriter()(restored, {})), TEST_FORMAT_MAP)).toEqual(
      restored,
    );
  });

  it("re-parses a Codex entry whose totals a v15 reducer could have billed twice", () => {
    const request = {
      input_tokens: 100,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      total_tokens: 120,
    };
    const entry: CachedFile = {
      size: 10,
      mtimeMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      malformedRecords: [],
      position: position({
        state: {
          ...initialCodexScanState(),
          model: "gpt-6-astra",
          lastCumulativeUsage: request,
          latestCumulativeAtMs: 1_786_000_000_000,
        },
      }),
    };
    const current = parse(makeScanCacheWriter()(new Map([["/codex.jsonl", entry]]), {}));

    const reset = { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null };
    const stale = { ...entry, position: reset };
    // v16 and v17 kept unchanged v15 entries, without their state, instead of re-parsing them.
    const carried = parse(makeScanCacheWriter()(new Map([["/codex.jsonl", stale]]), {}));
    for (const [document, version] of [
      [current, 15],
      [carried, 17],
    ] as const) {
      expect(
        decodeScanCache({ ...document, version }, TEST_FORMAT_MAP).get("/codex.jsonl"),
      ).toEqual({
        ...entry,
        size: -1,
        position: reset,
      });
    }
    // A v16 or v17 parse saved its state, so its totals stay served.
    expect(
      decodeScanCache({ ...current, version: 17 }, TEST_FORMAT_MAP).get("/codex.jsonl"),
    ).toEqual(entry);
    expect(decodeScanCache(current, TEST_FORMAT_MAP).get("/codex.jsonl")).toEqual(entry);
  });

  it("saves the skipped-record dates a Codex scan state holds once", () => {
    const entry: CachedFile = {
      size: 10,
      mtimeMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      // The last date is the unterminated tail's, which the saved state does not hold.
      malformedRecords: [5, 6, 7],
      position: position({
        state: {
          ...initialCodexScanState(),
          model: "gpt-6-astra",
          malformedRecords: 2,
          malformedRecordTimestamps: [5, 6],
        },
      }),
    };
    const document = parse(
      makeScanCacheWriter(TEST_FORMAT_MAP)(new Map([["/codex.jsonl", entry]]), {}),
    );

    const saved = document.files["/codex.jsonl"]!;
    expect([saved.mt, saved.mx, saved.cs.malformedRecordTimestamps]).toEqual([
      undefined,
      [7],
      [5, 6],
    ]);
    expect(decodeScanCache(document, TEST_FORMAT_MAP).get("/codex.jsonl")).toEqual(entry);
  });

  it.each(["s:p:grok-4.5", "s:p:1786000000000:grok-4.5"])(
    "re-parses v16 Grok transcripts with key %s",
    (dedupeKey) => {
      const original = cacheWith([
        ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5", dedupeKey })]],
      ]);
      original.set("/grok/updates.jsonl", {
        ...original.get("/grok/updates.jsonl")!,
        provider: "grok",
      });
      const encoded = parse(makeScanCacheWriter()(original, {}));
      const restored = decodeScanCache({ ...encoded, version: 16 }, TEST_FORMAT_MAP);
      expect(restored.get("/grok/updates.jsonl")).toEqual({
        ...original.get("/grok/updates.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
        records: [
          record({ provider: "grok", model: "grok-4.5", dedupeKey: "s:p:1786000000000:grok-4.5" }),
        ],
      });
    },
  );

  it("re-parses v20 Grok transcripts and keeps their saved usage", () => {
    const original = cacheWith([
      ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5" })]],
    ]);
    original.set("/grok/updates.jsonl", {
      ...original.get("/grok/updates.jsonl")!,
      provider: "grok",
    });
    const encoded = parse(makeScanCacheWriter()(original, {}));
    expect(decodeScanCache({ ...encoded, version: 20 }, TEST_FORMAT_MAP)).toEqual(
      new Map([
        [
          "/grok/updates.jsonl",
          {
            ...original.get("/grok/updates.jsonl"),
            size: -1,
            position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
          },
        ],
      ]),
    );
    expect(decodeScanCache(encoded, TEST_FORMAT_MAP)).toEqual(original);
  });

  it("rewrites only changed entries and still restores the whole cache", () => {
    const write = makeScanCacheWriter();
    const cache = cacheWith([
      ["/a.jsonl", 100, [record()]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b" })]],
    ]);
    cache.set("/b.jsonl", { ...cache.get("/b.jsonl")!, malformedRecords: [1, 2] });
    const sources = { "claude\u0000/projects": { dir: "/projects", volumeId: "1:2" } };
    expect(decodeScanCache(parse(write(cache, { sources })), TEST_FORMAT_MAP)).toEqual(cache);

    cache.set("/b.jsonl", {
      ...cache.get("/b.jsonl")!,
      size: 30,
      malformedRecords: [1, 2, 3, 4],
      records: [record({ sessionId: "session-c", model: "claude-opus-5-5", dedupeKey: "msg_3:" })],
    });
    const document = parse(write(cache, { sources }));
    expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
    expect(document.sources).toEqual(sources);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    expect(decodeScanCache(null, TEST_FORMAT_MAP).size).toBe(0);
    expect(decodeScanCache("nonsense", TEST_FORMAT_MAP).size).toBe(0);
    expect(
      decodeScanCache({ version: 999, models: [], sessions: [], files: {} }, TEST_FORMAT_MAP).size,
    ).toBe(0);
  });

  it("round-trips individual file payloads losslessly and rejects corrupt or mismatched payloads", () => {
    const entry: CachedFile = {
      size: 512,
      mtimeMs: 1_786_000_000_000,
      provider: "claude",
      records: [
        record({
          model: "claude-opus-5-5",
          rateModel: "claude-opus-5",
          speed: "fast",
          cacheCreation1hTokens: 8,
          reportedCostUsd: 0.123,
          modelCalls: 3,
          dedupeKey: "msg_a:req_a",
        }),
      ],
      tailRecords: [record({ dedupeKey: "msg_tail:req_tail" })],
      malformedRecords: [1_786_000_000_123],
      position: position({ fileId: "99:42", resumeOffset: 500, guardLength: 64, guardHash: 77 }),
    };

    const payload = encodeCachedFilePayload(entry, TEST_FORMAT_MAP);
    expect(decodeCachedFilePayload(payload, TEST_FORMAT_MAP, "claude")).toEqual(entry);
    expect(decodeCachedFilePayload(payload, TEST_FORMAT_MAP, "codex")).toBeNull();
    expect(decodeCachedFilePayload("{broken", TEST_FORMAT_MAP, "claude")).toBeNull();
    expect(
      decodeCachedFilePayload(
        JSON.stringify({ version: 999, models: [], sessions: [], file: {} }),
        TEST_FORMAT_MAP,
      ),
    ).toBeNull();
  });
});
