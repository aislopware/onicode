import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-wire-defect-cause", {
  filename: "packages/contracts/src/environment.ts",
});

const LEGACY_WIRE_DEFECT_CEILING: Readonly<Record<string, number>> = {
  "acpRegistry.ts": 1,
  "agentSessions.ts": 1,
  "agentSignIn.ts": 1,
  "agentTools.ts": 1,
  "assets.ts": 9,
  "chatAttachment.ts": 1,
  "checkpointDiff.ts": 2,
  "codeMode.ts": 1,
  "device.ts": 4,
  "editor.ts": 1,
  "filesystem.ts": 1,
  "git.ts": 4,
  "instructions.ts": 1,
  "issue.ts": 3,
  "keybindings.ts": 1,
  "mcpApps.ts": 1,
  "orchestrationDispatch.ts": 1,
  "orchestrationV2.ts": 11,
  "peerLink.ts": 4,
  "preview.ts": 3,
  "previewAutomation.ts": 6,
  "profileSync.ts": 1,
  "project.ts": 6,
  "provider.ts": 1,
  "providerSession.ts": 1,
  "providerSetup.ts": 1,
  "pullRequest.ts": 2,
  "readAloud.ts": 1,
  "scheduledTask.ts": 1,
  "secretRequest.ts": 1,
  "server.ts": 3,
  "settings.ts": 1,
  "skills.ts": 1,
  "sourceControl.ts": 3,
  "terminal.ts": 5,
  "threadSearch.ts": 1,
  "usage.ts": 1,
  "vcs.ts": 5,
  "workspaceFolders.ts": 1,
};

describe("onicode/no-wire-defect-cause", () => {
  harness.valid(
    "allows structured bounded error fields without Schema.Defect()",
    `
      import * as Schema from "effect/Schema";
      export class DiagnosticsError extends Schema.TaggedError<DiagnosticsError>()(
        "DiagnosticsError",
        { message: Schema.String },
      ) {}
    `,
  );

  harness.invalid(
    "rejects Schema.Defect() inside a wire contract error",
    `
      import * as Schema from "effect/Schema";
      export class DiagnosticsError extends Schema.TaggedError<DiagnosticsError>()(
        "DiagnosticsError",
        { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
      ) {}
    `,
  );

  harness.invalid(
    "rejects Schema.ErrorInstance(), aliased namespace, and named Defect import",
    `
      import * as S from "effect/Schema";
      import { Defect } from "effect/Schema";
      export const a = S.ErrorInstance();
      export const b = Defect();
    `,
  );

  // Legacy allowlisted files in vite.config.ts cannot add new Schema.Defect() / Schema.ErrorInstance() fields;
  // lower a count here when removing legacy uses, and delete the exclude entry once a file hits 0.
  it.layer(NodeServices.layer)(
    "ratchets legacy wire-defect counts in packages/contracts/src",
    (it) => {
      it.effect("never increases Schema.Defect / Schema.ErrorInstance counts", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const contractsDir = path.resolve(import.meta.dirname, "../../packages/contracts/src");
          const entries = (yield* fs.readDirectory(contractsDir))
            .filter(
              (file) =>
                file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".spec.ts"),
            )
            .sort();

          const violations: Array<string> = [];
          for (const file of entries) {
            const source = yield* fs.readFileString(path.join(contractsDir, file));
            const count = (source.match(/\b(?:Schema\.)?(?:Defect|ErrorInstance)\s*\(/g) ?? [])
              .length;
            const ceiling = LEGACY_WIRE_DEFECT_CEILING[file] ?? 0;
            if (count > ceiling) {
              violations.push(`${file}: ${count} > ceiling ${ceiling}`);
            }
          }
          expect(violations).toEqual([]);
        }),
      );
    },
  );
});
