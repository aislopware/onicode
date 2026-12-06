// @effect-diagnostics nodeBuiltinImport:off - file fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type OniError, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  testExecContext,
  testLiveThreadLayer,
  testScope,
  testThreadId,
} from "./codeModeTestkit.ts";
import * as HubPolicy from "./HubPolicy.ts";
import * as OniAttachments from "./OniAttachments.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const failureOf = <A>(exit: Exit.Exit<A, OniError>) => {
  const failure = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  if (failure?._tag !== "Fail") throw new Error("expected the call to fail");
  return failure.error;
};

const withStage = <A, E>(
  body: (input: {
    readonly root: string;
    readonly stage: OniAttachments.OniAttachments["Service"]["stage"];
    readonly owners: PendingUploadOwners.PendingUploadOwners["Service"];
    readonly attachmentsDir: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const root = NodeFS.realpathSync(yield* files.makeTempDirectoryScoped({ prefix: "oni-att-" }));
    NodeFS.writeFileSync(NodePath.join(root, "shot.png"), PNG_1X1);
    NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "# Notes\n");
    NodeFS.writeFileSync(NodePath.join(root, "empty.txt"), "");
    NodeFS.mkdirSync(NodePath.join(root, "dir"));
    const big = NodePath.join(root, "big.png");
    NodeFS.writeFileSync(big, Buffer.from(PNG_SIGNATURE));
    NodeFS.truncateSync(big, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1);
    const layer = OniAttachments.layer.pipe(
      Layer.provide(HubPolicy.layer),
      Layer.provideMerge(PendingUploadOwners.layer),
      Layer.provideMerge(ClaudeRuleCache.layer),
      Layer.provide(GitVcsDriver.layer),
      Layer.provide(testLiveThreadLayer()),
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(
        ServerConfig.layerTest(root, { prefix: "oni-att-state" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      yield* ClaudeRuleCache.ClaudeRuleCache.use((cache) =>
        cache.refresh(testThreadId, Effect.succeed({ rules: [] })),
      );
      const { stage } = yield* OniAttachments.OniAttachments;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      return yield* body({ root, stage, owners, attachmentsDir });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("OniAttachments.stage", () => {
  it.effect("stages an image by its bytes and any other file, owned by the calling thread", () =>
    withStage(({ root, stage, owners, attachmentsDir }) =>
      Effect.gen(function* () {
        const ctx = testExecContext("return 1;", { cwd: root });
        const image = yield* stage(ctx, { path: "shot.png" });
        assert.deepInclude(image, {
          type: "image",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: PNG_1X1.byteLength,
        });
        const file = yield* stage(ctx, { path: "notes.md" });
        assert.deepInclude(file, { type: "file", name: "notes.md", sizeBytes: 8 });
        for (const staged of [image, file]) {
          const stored = resolveAttachmentPathById({ attachmentsDir, attachmentId: staged.id });
          assert.isTrue(stored !== null && NodeFS.existsSync(stored), staged.id);
          assert.isTrue(owners.owns(staged.id, McpInvocationContext.pendingUploadOwner(testScope)));
        }
      }),
    ),
  );

  it.effect("refuses what it cannot send: empty, a directory, an image over 10 MiB", () =>
    withStage(({ root, stage }) =>
      Effect.gen(function* () {
        const ctx = testExecContext("return 1;", { cwd: root });
        const refused = (path: string) =>
          stage(ctx, { path }).pipe(Effect.exit, Effect.map(failureOf));
        assert.strictEqual((yield* refused("empty.txt")).code, "invalid_arguments");
        assert.strictEqual((yield* refused("dir")).code, "invalid_arguments");
        assert.deepInclude(yield* refused("big.png"), {
          code: "invalid_arguments",
          reason: "image_too_large",
        });
        assert.strictEqual((yield* refused("absent.txt")).code, "not_found");
      }),
    ),
  );

  it.effect("reads only where HubPolicy's read rules allow", () =>
    withStage(({ root, stage }) =>
      Effect.gen(function* () {
        const outside = NodePath.dirname(root);
        const refused = failureOf(
          yield* stage(testExecContext("return 1;", { cwd: root }), {
            path: NodePath.join(outside, "elsewhere.txt"),
          }).pipe(Effect.exit),
        );
        assert.deepInclude(refused, { code: "permission_denied", reason: "outside_roots" });
      }),
    ),
  );
});
