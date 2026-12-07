import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  CodeModeCard,
  CodeModeManifestEntry,
  decodeRunCodeInput,
  ExecStatus,
  RunCodeEnvelope,
} from "./codeMode.ts";
import { OrchestrationV2TurnItem } from "./orchestrationV2.ts";
import { StorageCleanupReport } from "./settings.ts";

/** The card as a 3.0 client decodes it. */
const CodeModeCardV30 = Schema.Struct({
  script: Schema.String,
  manifest: Schema.Array(CodeModeManifestEntry),
  manifestTruncated: Schema.optional(Schema.Boolean),
});

const decodeOldCard = Schema.decodeUnknownSync(CodeModeCardV30);
const decodeCard = Schema.decodeUnknownSync(CodeModeCard);
const decodeTurnItem = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2TurnItem));
const decodeEnvelope = Schema.decodeUnknownSync(RunCodeEnvelope);
const decodeStatus = Schema.decodeUnknownSync(ExecStatus);
/** The storage report as a client from before script state decodes it. */
const decodeOldReport = Schema.decodeUnknownSync(
  StorageCleanupReport.mapFields(Struct.omit(["codeModeState", "codeModeSpills"])),
);
const decodeReport = Schema.decodeUnknownSync(StorageCleanupReport);

const card = {
  script: "return 1;",
  manifest: [
    {
      op: "oni.fetch.read",
      tool: "oni.fetch.read",
      access: "read",
      disposition: "ask",
      origin: "https://example.com",
    },
  ],
  background: true,
  hydrated: {
    from: "exec-1",
    names: ["rows"],
    declarations: [{ name: "parse", execId: "exec-1" }],
  },
  packages: [{ name: "yaml", version: "2.8.0", integrity: "sha512-abc" }],
  taint: { sources: ["oni.issues.read"], sinks: ["oni.issues.comment"] },
};

describe("code mode wire", () => {
  it("a card with a manifest, saved state and packages still decodes", () => {
    const old = decodeOldCard(card);
    assert.strictEqual(old.script, "return 1;");
    assert.deepEqual<unknown>(decodeCard(card), card);
  });

  it("a card from a server without manifests decodes on old and new clients", () => {
    const current = { script: "return 1;", manifest: [] };
    assert.deepEqual(decodeOldCard(current), current);
    assert.deepEqual(decodeCard(current), current);
    assert.deepEqual(decodeCard({ script: "return 1;" }), { script: "return 1;" });
  });

  it("a card whose call does or decides something this client doesn't know still decodes", () => {
    const entry = { ...card.manifest[0]!, access: "network", disposition: "review" };
    assert.deepEqual(decodeCard({ ...card, manifest: [entry] }).manifest, [entry]);
  });

  it("an older client decodes a storage report that counts script state", () => {
    const report = {
      trigger: "automatic",
      startedAt: "2026-12-06T00:00:00.000Z",
      finishedAt: "2026-12-06T00:00:01.000Z",
      entries: [],
      counts: { removed: 0, kept: 0, failed: 0 },
      omittedCount: 0,
      bytesFreed: 0,
      codeModeState: { bytes: 4096, threads: 2, blobs: 3 },
    };
    assert.strictEqual(decodeOldReport(report).trigger, "automatic");
    assert.deepEqual(decodeReport(report).codeModeState, {
      bytes: 4096,
      threads: 2,
      blobs: 3,
    });
  });

  it("a background script's item is an ordinary dynamic_tool item", () => {
    const at = "2026-12-06T00:00:00.000Z";
    const item = decodeTurnItem({
      id: "exec-item:exec-1",
      threadId: "thread-1",
      runId: "run-1",
      nodeId: "exec-node:exec-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: { driver: "claudeAgent", nativeId: "exec:exec-1", strength: "strong" },
      parentItemId: null,
      ordinal: 3,
      status: "running",
      title: "Script: poll CI",
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      type: "dynamic_tool",
      toolName: "run_code",
      input: { code: "return 1;", background: true },
      output: { execId: "exec-1", status: "running", callCount: 4, startedAt: 0 },
    });
    assert.strictEqual(item.type, "dynamic_tool");
    assert.strictEqual(item.nativeItemRef?.nativeId, "exec:exec-1");
  });

  it("the envelope and status carry the background fields", () => {
    const envelope = { ok: true, execId: "exec-1", status: "queued", detached: true };
    assert.deepEqual<unknown>(decodeEnvelope(envelope), envelope);
    const status = {
      execId: "exec-1",
      status: "completed",
      callCount: 2,
      startedAt: 1,
      endedAt: 2,
    };
    assert.deepEqual<unknown>(decodeStatus(status), status);
  });

  it.effect("run_code reads a null field as left out and drops the old state fields", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* decodeRunCodeInput({ code: "return 1;", background: null }), {
        code: "return 1;",
      });
      assert.deepEqual(
        yield* decodeRunCodeInput({ code: "return 1;", from: "exec-1", fresh: true }),
        { code: "return 1;" },
      );
      const missing = yield* Effect.flip(decodeRunCodeInput({ code: null }));
      assert.include(missing.message, "code");
    }),
  );
});
