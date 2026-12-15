import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
  ProfileSyncError,
  ProjectId,
  type ServerSettings,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as MemoryStore from "../memory/MemoryStore.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import {
  backfillCursorKey,
  backfillMemoryScope,
  backfillRepoInstructions,
  backfillRepoSettings,
  reconcileLocalDrift,
  screenBackfillInstruction,
} from "./ProfileBackfill.ts";
import { generateMemberKeys } from "./ProfileCrypto.ts";
import { openProfileLedger } from "./ProfileLedger.ts";
import { decodeEntryJsonPayload, encodeEntryJsonPayload } from "./ProfileProjector.ts";

const makeInitializedLedger = Effect.fn("Test.makeInitializedLedger")(function* () {
  const ledger = yield* openProfileLedger(":memory:");
  const keys = generateMemberKeys();
  const profileId = ProfileId.make("prof-backfill-test");
  const memberId = ProfileMemberId.make("mem-backfill-1");
  const replicaId = ProfileReplicaId.make("rep-backfill-1");
  const wallNowMs = yield* Clock.currentTimeMillis;
  yield* ledger.initializeProfile({
    profileId,
    founderMemberId: memberId,
    memberId,
    replicaId,
    wallNowMs,
  });
  return { ledger, keys, profileId, memberId, wallNowMs };
});

describe("ProfileBackfill", () => {
  it("P2-12: namespaces backfillCursorKey by explicit kind so scopes cannot collide", () => {
    const profileId = ProfileId.make("prof-1");
    const memoryKey = backfillCursorKey("memory", profileId, "instructions:repo:github.com/o/r");
    const instructionsKey = backfillCursorKey("instructions", profileId, "repo:github.com/o/r");
    const repoSettingsKey = backfillCursorKey("repo-settings", profileId, "github.com/o/r");
    const memoryCollidingSettings = backfillCursorKey(
      "memory",
      profileId,
      "repo-settings:github.com/o/r",
    );

    expect(memoryKey).toBe("backfill:v1:memory:prof-1:instructions:repo:github.com/o/r");
    expect(instructionsKey).toBe("backfill:v1:instructions:prof-1:repo:github.com/o/r");
    expect(repoSettingsKey).toBe("backfill:v1:repo-settings:prof-1:github.com/o/r");
    expect(memoryKey).not.toBe(instructionsKey);
    expect(memoryCollidingSettings).not.toBe(repoSettingsKey);
  });

  it.effect(
    "P1-1: screens repo instructions with stripInvisible + findSecret, holding secrets without authoring or clearing project rows",
    () =>
      Effect.gen(function* () {
        const { ledger, keys, profileId } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);
        const p1 = ProjectId.make("proj-secret-1");
        const p2 = ProjectId.make("proj-secret-2");
        const repoKey = "github.com/acme/secret-repo";

        // Zero-width joiner inside a GitHub PAT must still be caught after stripInvisible.
        const projectRows = new Map<ProjectId, string>([
          [p1, "Use token ghp_\u200b1234567890abcdefghijklmnopqrstuvwxyz1234"],
          [p2, "Use token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234"],
        ]);
        const repoRows = new Map<string, string>();
        const sentMetrics: Array<{
          readonly name: string;
          readonly value: number;
          readonly attributes: Record<string, string>;
        }> = [];
        const metricSink: FeatureMetrics.SentryMetricsApi = {
          count: (name, value, { attributes }) => sentMetrics.push({ name, value, attributes }),
          distribution: () => {},
        };

        const heldResult = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: repoKey,
          boundProjectIds: [p1, p2],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink));

        expect(heldResult).toEqual({
          outcome: "held",
          movedProjects: 0,
          leftLocalProjects: 2,
        });
        // Ledger must NOT contain the secret instruction, and per-project rows must stay intact.
        expect(yield* ledger.getEntry("instructions", `repo/${repoKey}`)).toBeNull();
        expect(projectRows.get(p1)).toBeDefined();
        expect(projectRows.get(p2)).toBeDefined();
        expect(repoRows.get(repoKey)).toBeUndefined();
        // Cursor is marked complete and attention + held metric are recorded.
        expect(
          yield* ledger.getCursor(backfillCursorKey("instructions", profileId, `repo:${repoKey}`)),
        ).toBeGreaterThan(0);
        const attention = yield* ledger.listAttention();
        expect(
          attention.some(
            (item) =>
              item.id === `instructions_secret_held:repo/${repoKey}` &&
              item.kind === "instructions_updated",
          ),
        ).toBe(true);
        expect(
          sentMetrics.some(
            (m) =>
              m.name === "profile_sync.backfill" &&
              m.attributes.ns === "instructions" &&
              m.attributes.outcome === "held",
          ),
        ).toBe(true);

        // Benign instruction with invisible bidi characters gets stripped before authoring.
        const cleanRepoKey = "github.com/acme/clean-repo";
        const pClean = ProjectId.make("proj-clean-1");
        projectRows.set(pClean, "Always\u200b run tests\u202e");
        const cleanResult = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: cleanRepoKey,
          boundProjectIds: [pClean],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(cleanResult).toEqual({
          outcome: "authored",
          movedProjects: 1,
          leftLocalProjects: 0,
        });
        const authoredEntry = yield* ledger.getEntry("instructions", `repo/${cleanRepoKey}`);
        expect(decodeEntryJsonPayload(authoredEntry?.value ?? null)).toEqual({
          text: "Always run tests",
        });
        expect(repoRows.get(cleanRepoKey)).toBe("Always run tests");
        expect(projectRows.has(pClean)).toBe(false);
        expect(screenBackfillInstruction("\u200b\u202e  ")).toEqual({ ok: false, reason: "empty" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "P2-13: present repo instructions clear matching project rows, while differing text keeps project rows and leaves cursor unset",
    () =>
      Effect.gen(function* () {
        const { ledger, keys, profileId } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);

        // Case A: local repo scope already has IDENTICAL text -> clears project rows and sets cursor.
        const matchingRepo = "github.com/acme/match-repo";
        const pMatch = ProjectId.make("proj-match-1");
        const projectRows = new Map<ProjectId, string>([[pMatch, "Use Effect.fn"]]);
        const repoRows = new Map<string, string>([[matchingRepo, "Use Effect.fn  "]]);

        const matchRes = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: matchingRepo,
          boundProjectIds: [pMatch],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(matchRes).toEqual({ outcome: "present", movedProjects: 1, leftLocalProjects: 0 });
        expect(projectRows.has(pMatch)).toBe(false);
        expect(
          yield* ledger.getCursor(
            backfillCursorKey("instructions", profileId, `repo:${matchingRepo}`),
          ),
        ).toBeGreaterThan(0);

        // Case B: local repo scope has DIFFERENT text -> preserves project rows and does NOT set cursor.
        const diffRepo = "github.com/acme/diff-repo";
        const pDiff = ProjectId.make("proj-diff-1");
        projectRows.set(pDiff, "Local checkout rules");
        repoRows.set(diffRepo, "Peer shared repo rules");

        const diffRes = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: diffRepo,
          boundProjectIds: [pDiff],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(diffRes).toEqual({ outcome: "present", movedProjects: 0, leftLocalProjects: 1 });
        expect(projectRows.get(pDiff)).toBe("Local checkout rules");
        expect(
          yield* ledger.getCursor(backfillCursorKey("instructions", profileId, `repo:${diffRepo}`)),
        ).toBe(0);

        // Once the conflicting repo instruction is cleared, a subsequent run without `force: true` succeeds.
        repoRows.delete(diffRepo);
        const followUpRes = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: diffRepo,
          boundProjectIds: [pDiff],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(followUpRes).toEqual({
          outcome: "authored",
          movedProjects: 1,
          leftLocalProjects: 0,
        });
        expect(projectRows.has(pDiff)).toBe(false);
        expect(repoRows.get(diffRepo)).toBe("Local checkout rules");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "P2-14: tombstoned repo instructions do NOT set a permanent completion cursor so un-tombstone can still run backfill",
    () =>
      Effect.gen(function* () {
        const { ledger, keys, profileId, wallNowMs } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);
        const repoKey = "github.com/acme/tomb-repo";
        const p1 = ProjectId.make("proj-tomb-1");
        const projectRows = new Map<ProjectId, string>([[p1, "Shared repo rule"]]);
        const repoRows = new Map<string, string>();

        // Pre-author a tombstone for the repo instruction.
        yield* ledger.authorBatch({
          items: [{ ns: "instructions", key: `repo/${repoKey}`, value: null, deleted: 1 }],
          wallNowMs,
          signPrivDer: keys.signPrivDer,
        });

        const tombRes = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: repoKey,
          boundProjectIds: [p1],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(tombRes).toEqual({ outcome: "tombstoned", movedProjects: 0, leftLocalProjects: 1 });
        expect(projectRows.get(p1)).toBe("Shared repo rule");
        // Cursor MUST remain 0 on tombstone.
        expect(
          yield* ledger.getCursor(backfillCursorKey("instructions", profileId, `repo:${repoKey}`)),
        ).toBe(0);

        // Later un-tombstone with matching live text -> subsequent run without force clears project row and completes cursor!
        yield* ledger.authorBatch({
          items: [
            {
              ns: "instructions",
              key: `repo/${repoKey}`,
              value: encodeEntryJsonPayload({ text: "Shared repo rule" }),
            },
          ],
          wallNowMs: wallNowMs + 1_000,
          signPrivDer: keys.signPrivDer,
        });
        const afterUntombstone = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: repoKey,
          boundProjectIds: [p1],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(afterUntombstone).toEqual({
          outcome: "present",
          movedProjects: 1,
          leftLocalProjects: 0,
        });
        expect(projectRows.has(p1)).toBe(false);
        expect(repoRows.get(repoKey)).toBe("Shared repo rule");
        expect(
          yield* ledger.getCursor(backfillCursorKey("instructions", profileId, `repo:${repoKey}`)),
        ).toBeGreaterThan(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "P2-15: backfillMemoryScope clash preserves local body as an LWW loser revision snapshot and converges live note to peer winner",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-backfill-mem-clash-" });
        const memoryStore = yield* MemoryStore.make(path.join(tmp, "memory"));
        const { ledger, keys, profileId, wallNowMs } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);

        // Local disk has one version of `global/coding-style`.
        yield* memoryStore.write(
          MemoryStore.GLOBAL_SCOPE,
          {
            name: "coding-style",
            type: "feedback",
            title: "Local Style",
            description: "Local coding style",
            writer: "user",
            body: "Local body that must be preserved in revision history",
          },
          "save",
        );

        // Ledger already has a differing peer version of `global/coding-style`.
        yield* ledger.authorBatch({
          items: [
            {
              ns: "memory",
              key: `${MemoryStore.GLOBAL_SCOPE}/coding-style`,
              value: encodeEntryJsonPayload({
                scope: MemoryStore.GLOBAL_SCOPE,
                name: "coding-style",
                note: {
                  name: "coding-style",
                  type: "feedback",
                  title: "Peer Style",
                  description: "Peer coding style",
                  writer: "user",
                  body: "Peer winning body",
                },
              }),
            },
          ],
          wallNowMs,
          signPrivDer: keys.signPrivDer,
        });

        const res = yield* backfillMemoryScope({
          profileId,
          scope: MemoryStore.GLOBAL_SCOPE,
          ledger,
          signPrivDer: keys.signPrivDer,
          memoryStore,
          publishSemaphore,
        });

        expect(res.present).toBe(1);
        expect(res.clashes).toBe(1);
        expect(res.authored).toBe(0);

        // Live note converges to peer winner; local body is NOT orphaned — saved as an LWW loser revision!
        const live = yield* memoryStore.read(MemoryStore.GLOBAL_SCOPE, "coding-style");
        expect(live?.body).toBe("Peer winning body");

        const revs = yield* memoryStore.revisions(MemoryStore.GLOBAL_SCOPE, "coding-style");
        expect(revs.length).toBeGreaterThanOrEqual(1);
        const loserRev = yield* memoryStore.readRevision(
          MemoryStore.GLOBAL_SCOPE,
          "coding-style",
          revs[0]!.id,
        );
        expect(loserRev?.body).toBe("Local body that must be preserved in revision history");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "backfillRepoSettings skips promoting local projectSettingsOverrides when promoteLocalOverrides is false",
    () =>
      Effect.gen(function* () {
        const { ledger, keys, profileId } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);
        const repoKey = "github.com/acme/clean-join-repo";
        const p1 = ProjectId.make("proj-clean-join");
        let reprojectedCount = 0;

        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [p1]: {
              defaultAutoPull: true,
              defaultProjectScripts: [
                {
                  id: "lint",
                  name: "Lint",
                  command: "vp run check",
                  icon: "lint",
                  runOnWorktreeCreate: false,
                },
              ],
            },
          },
        };

        const res = yield* backfillRepoSettings({
          profileId,
          repoScopeKey: repoKey,
          boundProjectIds: [p1],
          promoteLocalOverrides: false,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          getServerSettings: () => Effect.succeed(settings),
          clearHashesAndReprojectFirst: () =>
            Effect.sync(() => {
              reprojectedCount += 1;
            }),
        });

        expect(reprojectedCount).toBe(1);
        expect(res).toEqual({ authored: 0, present: 0, tombstoned: 0 });
        expect(yield* ledger.getEntry("repo-settings", repoKey)).toBeNull();
        expect(yield* ledger.getEntry("repo-exec", `${repoKey}/defaultProjectScripts`)).toBeNull();
        expect(
          yield* ledger.getCursor(backfillCursorKey("repo-settings", profileId, repoKey)),
        ).toBeGreaterThan(0);

        // Opus R2 P1-1: once completion cursor is set, routine backfill does NOT clear hashes or reproject.
        const secondRes = yield* backfillRepoSettings({
          profileId,
          repoScopeKey: repoKey,
          boundProjectIds: [p1],
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          getServerSettings: () => Effect.succeed(settings),
          clearHashesAndReprojectFirst: () =>
            Effect.sync(() => {
              reprojectedCount += 1;
            }),
        });
        expect(secondRes).toEqual({ authored: 0, present: 0, tombstoned: 0 });
        expect(reprojectedCount).toBe(1);

        // Explicit bind (`force: true`) still clears hashes and reprojects.
        yield* backfillRepoSettings({
          profileId,
          repoScopeKey: repoKey,
          boundProjectIds: [p1],
          force: true,
          promoteLocalOverrides: false,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          getServerSettings: () => Effect.succeed(settings),
          clearHashesAndReprojectFirst: () =>
            Effect.sync(() => {
              reprojectedCount += 1;
            }),
        });
        expect(reprojectedCount).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "CR M7DVMK7 + M7DVMK0: backfillRepoInstructions propagates applyRepoInstruction failures and preserves concurrently edited project rows",
    () =>
      Effect.gen(function* () {
        const { ledger, keys, profileId } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);

        // M7DVMK7: applyRepoInstruction failure preserves project rows and leaves cursor unset.
        const failRepoKey = "github.com/acme/apply-fail";
        const pFail = ProjectId.make("proj-apply-fail");
        const projectRows = new Map<ProjectId, string>([[pFail, "Keep me until applied"]]);
        const repoRows = new Map<string, string>();
        let shouldFailApply = true;

        const failedErr = yield* Effect.flip(
          backfillRepoInstructions({
            profileId,
            repoScopeKey: failRepoKey,
            boundProjectIds: [pFail],
            explicitJoinOrBind: true,
            ledger,
            signPrivDer: keys.signPrivDer,
            publishSemaphore,
            readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
            clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
            readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
            applyRepoInstruction: (key, text) =>
              shouldFailApply
                ? Effect.fail(
                    new ProfileSyncError({
                      reason: "storage_error",
                      detail: "simulated disk write failure",
                    }),
                  )
                : Effect.sync(() => void repoRows.set(key, text)),
          }),
        );
        expect(failedErr.reason).toBe("storage_error");
        expect(projectRows.get(pFail)).toBe("Keep me until applied");
        expect(repoRows.has(failRepoKey)).toBe(false);
        expect(
          yield* ledger.getCursor(
            backfillCursorKey("instructions", profileId, `repo:${failRepoKey}`),
          ),
        ).toBe(0);

        // Retry once applyRepoInstruction succeeds: materializes, clears project row, and sets cursor.
        shouldFailApply = false;
        const retryRes = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: failRepoKey,
          boundProjectIds: [pFail],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) => Effect.sync(() => void repoRows.set(key, text)),
        });
        expect(retryRes).toEqual({ outcome: "present", movedProjects: 1, leftLocalProjects: 0 });
        expect(projectRows.has(pFail)).toBe(false);
        expect(repoRows.get(failRepoKey)).toBe("Keep me until applied");
        expect(
          yield* ledger.getCursor(
            backfillCursorKey("instructions", profileId, `repo:${failRepoKey}`),
          ),
        ).toBeGreaterThan(0);

        // M7DVMK0: concurrent edit to pEdited during applyRepoInstruction skips clearing pEdited while clearing pUnchanged.
        const raceRepoKey = "github.com/acme/race-edit";
        const pEdited = ProjectId.make("proj-race-edited");
        const pUnchanged = ProjectId.make("proj-race-unchanged");
        projectRows.set(pEdited, "Original shared text");
        projectRows.set(pUnchanged, "Original shared text");

        const raceRes = yield* backfillRepoInstructions({
          profileId,
          repoScopeKey: raceRepoKey,
          boundProjectIds: [pEdited, pUnchanged],
          explicitJoinOrBind: true,
          ledger,
          signPrivDer: keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (id) => Effect.succeed(projectRows.get(id) ?? ""),
          clearProjectInstruction: (id) => Effect.sync(() => void projectRows.delete(id)),
          readRepoInstruction: (key) => Effect.succeed(repoRows.get(key) ?? ""),
          applyRepoInstruction: (key, text) =>
            Effect.sync(() => {
              repoRows.set(key, text);
              // Simulate a concurrent user edit to pEdited right before clearing.
              projectRows.set(pEdited, "User edited concurrently");
            }),
        });
        expect(raceRes).toEqual({
          outcome: "authored",
          movedProjects: 1,
          leftLocalProjects: 1,
        });
        expect(repoRows.get(raceRepoKey)).toBe("Original shared text");
        expect(projectRows.get(pEdited)).toBe("User edited concurrently");
        expect(projectRows.has(pUnchanged)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("CR M7DVMKs: backfillMemoryScope skips exportSyncableNotes on empty scopes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-backfill-empty-scope-" });
      const rawStore = yield* MemoryStore.make(path.join(tmp, "memory"));
      let exportCalls = 0;
      const spyStore: MemoryStore.MemoryStore["Service"] = {
        ...rawStore,
        exportSyncableNotes: () => {
          exportCalls += 1;
          return rawStore.exportSyncableNotes();
        },
      };
      const { ledger, keys, profileId } = yield* makeInitializedLedger();
      const publishSemaphore = yield* Semaphore.make(1);

      const res = yield* backfillMemoryScope({
        profileId,
        scope: MemoryStore.repoScope("github.com/acme/empty-repo"),
        ledger,
        signPrivDer: keys.signPrivDer,
        memoryStore: spyStore,
        publishSemaphore,
      });
      expect(res.authored).toBe(0);
      expect(exportCalls).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "CR M7DVnCW: backfillMemoryScope never overwrites a newer projected winner B with captured winner A",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-backfill-clash-race-" });
        const rawStore = yield* MemoryStore.make(path.join(tmp, "memory"));
        const { ledger, keys, profileId } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);
        const scope = MemoryStore.GLOBAL_SCOPE;
        const nowMs = Date.UTC(2026, 11, 12, 12, 0, 0);

        // Local disk holds loser L; ledger initially holds winner A.
        yield* rawStore.write(
          scope,
          {
            name: "race-note",
            type: "project",
            title: "Local L",
            description: "Local version L",
            body: "Local body L",
            writer: "user",
            updatedAt: "2026-12-12T10:00:00.000Z",
          },
          "save",
        );
        yield* ledger.authorBatch({
          items: [
            {
              ns: "memory",
              key: `${scope}/race-note`,
              value: encodeEntryJsonPayload({
                scope,
                name: "race-note",
                note: {
                  name: "race-note",
                  type: "project",
                  title: "Peer A",
                  description: "Peer version A",
                  body: "Peer body A",
                  writer: "user",
                  updatedAt: "2026-12-12T11:00:00.000Z",
                },
              }),
            },
          ],
          wallNowMs: nowMs,
          signPrivDer: keys.signPrivDer,
        });

        // Simulate peer winner B arriving and getting projected right before backfill applies clashes.
        let injectedB = false;
        const racingStore: MemoryStore.MemoryStore["Service"] = {
          ...rawStore,
          applySyncedBatch: (entries) =>
            Effect.gen(function* () {
              if (!injectedB) {
                injectedB = true;
                yield* ledger
                  .authorBatch({
                    items: [
                      {
                        ns: "memory",
                        key: `${scope}/race-note`,
                        value: encodeEntryJsonPayload({
                          scope,
                          name: "race-note",
                          note: {
                            name: "race-note",
                            type: "project",
                            title: "Peer B",
                            description: "Newer peer version B",
                            body: "Newer peer body B",
                            writer: "user",
                            updatedAt: "2026-12-12T11:30:00.000Z",
                          },
                        }),
                      },
                    ],
                    wallNowMs: nowMs + 1000,
                    signPrivDer: keys.signPrivDer,
                  })
                  .pipe(Effect.orDie);
                yield* rawStore.applySyncedBatch([
                  {
                    scope,
                    name: "race-note",
                    deleted: 0,
                    note: {
                      name: "race-note",
                      type: "project",
                      title: "Peer B",
                      description: "Newer peer version B",
                      body: "Newer peer body B",
                      writer: "user",
                      updatedAt: "2026-12-12T11:30:00.000Z",
                    },
                  },
                ]);
              }
              return yield* rawStore.applySyncedBatch(entries);
            }),
        };

        const res = yield* backfillMemoryScope({
          profileId,
          scope,
          ledger,
          signPrivDer: keys.signPrivDer,
          memoryStore: racingStore,
          publishSemaphore,
        });
        expect(res.clashes).toBe(1);

        // Live disk must still hold newer winner B (NOT stale A!), while local loser L is archived.
        const finalLive = yield* rawStore.read(scope, "race-note");
        expect(finalLive?.body).toBe("Newer peer body B");
        const revisions = yield* rawStore.revisions(scope, "race-note");
        expect(revisions.some((rev) => rev.title === "Local L")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Wave 1: backfills repo-exec MCP transports and reconciles local drift (unpublished edits, origin-only provider upgrade, orphaned self-owned schedules + empty-store breaker)",
    () =>
      Effect.gen(function* () {
        const { ledger, keys, profileId, memberId, wallNowMs } = yield* makeInitializedLedger();
        const publishSemaphore = yield* Semaphore.make(1);
        const repoScopeKey = "github.com/acme/onicode";
        const projectId = ProjectId.make("proj-1");

        // Bug #4: backfillRepoSettings publishes repo-exec/<repo>/mcp/<name> for project MCP transport.
        const settingsWithRepoMcp: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [projectId]: {
              mcpServers: {
                ["local-linear" as keyof ServerSettings["mcpServers"]]: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [{ name: "X-Custom", value: "1", sensitive: false }],
                  },
                },
              },
            },
          },
        };
        const repoBackfill = yield* backfillRepoSettings({
          profileId,
          repoScopeKey,
          boundProjectIds: [projectId],
          ledger,
          signPrivDer: keys.signPrivDer,
          getServerSettings: () => Effect.succeed(settingsWithRepoMcp),
          clearHashesAndReprojectFirst: () => Effect.void,
          publishSemaphore,
        });
        expect(repoBackfill.authored).toBeGreaterThanOrEqual(1);
        const repoExecEntries = yield* ledger.listEntries("repo-exec");
        expect(
          repoExecEntries.some(
            (entry) => entry.key === `${repoScopeKey}/mcp/local-linear` && entry.deleted === 0,
          ),
        ).toBe(true);

        // Drift reconciliation:
        // 1) Seed an applied ledger entry for `favorites` matching old applied hash, then mutate local `favorites`.
        const oldFavs = encodeEntryJsonPayload([]);
        const favWritten = yield* ledger.authorBatch({
          items: [{ ns: "settings", key: "favorites", value: oldFavs }],
          wallNowMs: wallNowMs + 100,
          signPrivDer: keys.signPrivDer,
        });
        const oldFavEntry = favWritten[0]!;
        yield* ledger.setAppliedProjectionHash({
          ns: "settings",
          key: "favorites",
          entryId: oldFavEntry.entryId,
          contentHash: oldFavEntry.contentHash,
        });

        // 2) Seed two legacy 0.40.0 `provider` entries lacking `desiredEnabled`:
        //    - one authored by THIS member (should upgrade!)
        //    - one authored by a REMOTE peer (must NOT be overwritten by passive receiver!)
        const ownLegacy = yield* ledger.authorBatch({
          items: [
            {
              ns: "provider",
              key: "antigravity-2",
              value: encodeEntryJsonPayload({
                driver: "antigravity",
                displayName: "Agy 2",
              }),
            },
          ],
          wallNowMs: wallNowMs + 110,
          signPrivDer: keys.signPrivDer,
        });
        expect(ownLegacy).toHaveLength(1);

        // 3) Seed 3 self-owned live schedules in the ledger (`<memberId>/<scheduleId>`);
        //    only `sched-live` remains in liveScheduleIds -> 2 orphans tombstoned after empty-store breaker check.
        yield* ledger.authorBatch({
          items: [
            {
              ns: "schedule",
              key: `${memberId}/sched-live`,
              value: encodeEntryJsonPayload({ title: "Live" }),
            },
            {
              ns: "schedule",
              key: `${memberId}/sched-ghost-1`,
              value: encodeEntryJsonPayload({ title: "Ghost 1" }),
            },
            {
              ns: "schedule",
              key: `${memberId}/sched-ghost-2`,
              value: encodeEntryJsonPayload({ title: "Ghost 2" }),
            },
          ],
          wallNowMs: wallNowMs + 120,
          signPrivDer: keys.signPrivDer,
        });

        const driftedSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          favorites: [{ provider: "claude" as never, model: "claude-opus-4-6" }],
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            ["antigravity-2" as never]: {
              driver: "antigravity" as never,
              displayName: "Agy 2",
              enabled: true,
              usageAccess: "allowed",
              config: { enabled: true },
            },
          },
        };

        // First test empty-store circuit breaker: liveScheduleIds empty with 3 ledger schedules must NOT mass-delete!
        const breakerRes = yield* reconcileLocalDrift({
          profileId,
          localMemberId: memberId,
          ledger,
          signPrivDer: keys.signPrivDer,
          getServerSettings: () => Effect.succeed(driftedSettings),
          listLocalScheduleIds: () => Effect.succeed(new Set<string>()),
          publishSemaphore,
          force: true,
        });
        expect(breakerRes.scheduleBreakerBlocked).toBe(true);
        expect(breakerRes.tombstonedSchedules).toBe(0);
        // Favorites & own legacy provider WERE repaired!
        expect(breakerRes.publishedSettings).toBeGreaterThanOrEqual(2);
        const upgradedAgy2 = yield* ledger.getEntry("provider", "antigravity-2");
        expect(decodeEntryJsonPayload(upgradedAgy2!.value!)).toMatchObject({
          desiredEnabled: true,
          usageAccess: "allowed",
        });

        // Now with liveScheduleIds containing `sched-live`, both ghosts ARE tombstoned cleanly!
        const normalRes = yield* reconcileLocalDrift({
          profileId,
          localMemberId: memberId,
          ledger,
          signPrivDer: keys.signPrivDer,
          getServerSettings: () => Effect.succeed(driftedSettings),
          listLocalScheduleIds: () => Effect.succeed(new Set<string>(["sched-live"])),
          publishSemaphore,
          force: true,
        });
        expect(normalRes.scheduleBreakerBlocked).toBe(false);
        expect(normalRes.tombstonedSchedules).toBe(2);
        const ghostEntry = yield* ledger.getEntry("schedule", `${memberId}/sched-ghost-1`);
        expect(ghostEntry?.deleted).toBe(1);
        const liveEntry = yield* ledger.getEntry("schedule", `${memberId}/sched-live`);
        expect(liveEntry?.deleted).toBe(0);

        // Regression: null providerModelPreferences default MUST NOT wipe self-authored model-pref entries,
        // and even a 1-schedule store MUST trigger scheduleBreakerBlocked when liveScheduleIds is empty.
        yield* ledger.authorBatch({
          items: [
            {
              ns: "model-pref",
              key: "claude/claude-opus-4-6",
              value: encodeEntryJsonPayload({ effort: "high" }),
            },
          ],
          wallNowMs: wallNowMs + 200,
          signPrivDer: keys.signPrivDer,
        });
        const emptyDefaultRes = yield* reconcileLocalDrift({
          profileId,
          localMemberId: memberId,
          ledger,
          signPrivDer: keys.signPrivDer,
          getServerSettings: () =>
            Effect.succeed({
              ...driftedSettings,
              providerModelPreferences: DEFAULT_SERVER_SETTINGS.providerModelPreferences,
            }),
          listLocalScheduleIds: () => Effect.succeed(new Set<string>()),
          publishSemaphore,
          force: true,
        });
        expect(emptyDefaultRes.scheduleBreakerBlocked).toBe(true);
        expect(emptyDefaultRes.tombstonedSchedules).toBe(0);
        const prefEntry = yield* ledger.getEntry("model-pref", "claude/claude-opus-4-6");
        expect(prefEntry?.deleted).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
