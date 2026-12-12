import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  ClaudeSettings,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ProviderInstanceId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { createModelSelection } from "@onicode/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { processProbeSource } from "../testUtils/processProbe.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "@onicode/provider-core/server/textGenerationUtils";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { buildTranscriptionPostProcessingPrompt } from "./TranscriptionPostProcessing.ts";
import { writeFakeCli } from "@onicode/provider-testing/fakeCli";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "onicode-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string, lifecyclePort?: number) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source:
        lifecyclePort === undefined
          ? source
          : `process.on("SIGTERM", () => {}); ${processProbeSource(lifecyclePort)}`,
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    rejectsNoSessionPersistence?: boolean;
    lifecyclePort?: number;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    expectedTools?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    stdinMustNotContain?: ReadonlyArray<string>;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    entrypointMustBe?: string;
    cwdMustNotBe?: string;
    settingsLog?: string;
    claudeConfig?: Partial<ClaudeSettings>;
    environment?: NodeJS.ProcessEnv;
    routeModelCatalog?: Parameters<typeof makeClaudeTextGeneration>[3];
    usesApiCredentials?: boolean;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir, input.lifecyclePort);
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      ONICODE_FAKE_CLAUDE_OUTPUT: input.output,
      ONICODE_FAKE_CLAUDE_REJECTS_NO_SESSION_PERSISTENCE: input.rejectsNoSessionPersistence
        ? "1"
        : undefined,
      ONICODE_FAKE_CLAUDE_EXIT_CODE:
        input.exitCode === undefined ? undefined : String(input.exitCode),
      ONICODE_FAKE_CLAUDE_STDERR: input.stderr,
      ONICODE_FAKE_CLAUDE_EXPECTED_TOOLS: input.expectedTools,
      ONICODE_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      ONICODE_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      ONICODE_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      ONICODE_FAKE_CLAUDE_STDIN_MUST_NOT_CONTAIN:
        input.stdinMustNotContain === undefined
          ? undefined
          : JSON.stringify(input.stdinMustNotContain),
      ONICODE_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      ONICODE_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      ONICODE_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      ONICODE_FAKE_CLAUDE_SETTINGS_LOG: input.settingsLog,
      ONICODE_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
      ONICODE_FAKE_CLAUDE_ENTRYPOINT_MUST_BE: input.entrypointMustBe,
    };
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("ONICODE_FAKE_CLAUDE_")),
      ),
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      ...input.environment,
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
    };

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      input.routeModelCatalog,
      Effect.succeed(input.usesApiCredentials === true),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const reviewGuideInput = {
  number: 12,
  title: "Review a change",
  description: "",
  baseBranch: "main",
  baseCommit: "base",
  settledReview: "",
  modelSelection: createModelSelection(
    ProviderInstanceId.make("claudeAgent"),
    SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  ),
};

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it.effect("reads a relative settings path for a review guide from the project folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-claude-guide-" });
      const project = path.join(root, "project");
      const checkout = path.join(root, "checkout");
      for (const [directory, origin] of [
        [project, "project"],
        [checkout, "checkout"],
      ] as const) {
        yield* fs.makeDirectory(path.join(directory, ".claude-home"), { recursive: true });
        yield* fs.writeFileString(
          path.join(directory, "claude.json"),
          JSON.stringify({ env: { ORIGIN: origin } }),
        );
        // A pull request can carry a settings file where a relative config dir points.
        yield* fs.writeFileString(
          path.join(directory, ".claude-home", "settings.json"),
          JSON.stringify({ env: { USER_SETTINGS: origin } }),
        );
      }
      const settingsLog = path.join(root, "settings.json");
      const routedFrom: Array<string> = [];
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { stops: [] } }),
          expectedTools: "Read,Grep,Glob,Bash",
          settingsLog,
          claudeConfig: { launchArgs: "--settings claude.json" },
          environment: { CLAUDE_CONFIG_DIR: ".claude-home" },
          configDirMustBe: path.join(project, ".claude-home"),
          routeModelCatalog: (catalog, cwd) =>
            Effect.sync(() => {
              routedFrom.push(cwd);
              return catalog;
            }),
        },
        (textGeneration) =>
          textGeneration.generateReviewGuide({
            ...reviewGuideInput,
            cwd: checkout,
            projectCwd: project,
          }),
      );
      expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
        env: { USER_SETTINGS: "project", ORIGIN: "project" },
        disableAllHooks: true,
      });
      expect(routedFrom).toEqual([project]);
    }),
  );

  it.effect("gives a review guide the user's settings without their pre-approved tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-claude-guide-" });
      const home = path.join(root, "home");
      yield* fs.makeDirectory(home);
      yield* fs.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({
          env: { ENDPOINT: "user", SHARED: "user" },
          permissions: { allow: ["Bash(touch:*)"], deny: ["Read(./private/**)"] },
        }),
      );
      const settingsLog = path.join(root, "settings.json");
      const launchSettings = JSON.stringify({
        env: { SHARED: "launch" },
        permissions: { allow: ["Bash(npm test:*)"], deny: ["Read(./keys/**)"] },
      });
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { stops: [] } }),
          // The CLI loads no settings file of its own.
          argsMustContain: "--setting-sources  --disable-slash-commands",
          argsMustNotContain: "ENDPOINT",
          expectedTools: "Read,Grep,Glob,Bash",
          settingsLog,
          claudeConfig: { homePath: home, launchArgs: `--settings '${launchSettings}'` },
        },
        (textGeneration) =>
          textGeneration.generateReviewGuide({
            ...reviewGuideInput,
            cwd: process.cwd(),
            projectCwd: process.cwd(),
          }),
      );
      expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
        env: { ENDPOINT: "user", SHARED: "launch" },
        permissions: { deny: ["Read(./private/**)", "Read(./keys/**)"] },
        disableAllHooks: true,
      });
    }),
  );

  it.effect(
    "keeps canonical built-in capabilities when a custom model collides with its alias",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Improve orchestration flow",
              body: "Body",
            },
          }),
          argsMustContain: `--model ${SYNTHETIC_CLAUDE_CAPABLE_MODEL}[expanded] --effort max --settings {"disableAllHooks":true,"fastMode":true}`,
          claudeConfig: { customModels: [SYNTHETIC_CLAUDE_COLLIDING_ALIAS] },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generatePrContent({
              cwd: process.cwd(),
              baseBranch: "main",
              headBranch: "feature/claude-effect",
              commitSummary: "Improve orchestration",
              diffSummary: "1 file changed",
              diffPatch: "diff --git a/README.md b/README.md",
              modelSelection: {
                ...createModelSelection(
                  ProviderInstanceId.make("claudeAgent"),
                  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
                  [
                    { id: "effort", value: "max" },
                    { id: "fastMode", value: true },
                  ],
                ),
              },
            });

            expect(generated.title).toBe("Improve orchestration flow");
          }),
      ),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, hooks, and settings files disabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-claude-title-" });
        const home = path.join(root, "home");
        yield* fs.makeDirectory(home);
        yield* fs.writeFileString(
          path.join(home, "settings.json"),
          JSON.stringify({
            env: { ENDPOINT: "user" },
            permissions: { allow: ["Bash(touch:*)"] },
          }),
        );
        const settingsLog = path.join(root, "settings.json");
        yield* withFakeClaudeEnv(
          {
            output: JSON.stringify({
              structured_output: {
                title:
                  '  "Reconnect failures after restart because the session state does not recover"  ',
              },
            }),
            cwdMustNotBe: process.cwd(),
            stdinMustContain: "/call-script",
            // CLAUDE.md and settings files above the title folder stay out.
            argsMustContain: "--setting-sources  --disable-slash-commands",
            argsMustNotContain: "ENDPOINT",
            settingsLog,
            claudeConfig: { homePath: home },
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const generated = yield* textGeneration.generateThreadTitle({
                cwd: process.cwd(),
                message: "/call-script",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
                },
              });

              expect(generated.title).toBe(
                sanitizeThreadTitle(
                  '"Reconnect failures after restart because the session state does not recover"',
                ),
              );
            }),
        );
        expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
          env: { ENDPOINT: "user" },
          disableAllHooks: true,
          includeGitInstructions: false,
        });
      }),
  );

  it.effect("sends thread title instructions to the provider prompt", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        stdinMustContain: "Title instructions from the user:\nUse two to four words.",
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Investigate reconnect failures",
          instructions: "Use two to four words.",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
          },
        }),
    ),
  );

  const validPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const validJpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
    "base64",
  );
  const paddedValidJpeg = (marker: string, targetSize: number) => {
    const markerBytes = Buffer.from(marker, "ascii");
    const markerSeg = Buffer.concat([
      Buffer.from([0xff, 0xfe, 0x00, 2 + markerBytes.length]),
      markerBytes,
    ]);
    const chunks: Array<Buffer> = [validJpeg.subarray(0, 2), markerSeg];
    let remaining = targetSize - validJpeg.length - markerSeg.length;
    while (remaining > 0) {
      // Split remaining bytes into valid COM segments (each 4..65535 bytes total, leaving >=4 if more follow).
      const segTotal =
        remaining <= 65535 ? remaining : remaining - 65535 < 4 ? remaining - 4 : 65535;
      const seg = Buffer.alloc(segTotal);
      seg[0] = 0xff;
      seg[1] = 0xfe;
      seg.writeUInt16BE(segTotal - 2, 2);
      chunks.push(seg);
      remaining -= segTotal;
    }
    chunks.push(validJpeg.subarray(2));
    return Buffer.concat(chunks);
  };

  // With --json-schema enforcing the shape, also asking for a JSON object makes Haiku put
  // a JSON string inside the "transcription" field.
  it.effect("does not ask for a JSON object in voice cleanup when the schema enforces it", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: { transcription: "Did anything cause this reboot?" },
        }),
        argsMustContain: "--json-schema",
        stdinMustContain: "did anything cause this reboot",
        stdinMustNotContain: ["Return only a JSON object"],
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateTranscriptionPostProcessing({
            cwd: process.cwd(),
            prompt: buildTranscriptionPostProcessingPrompt(
              DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
              "did anything cause this reboot",
              { text: "", selection: { start: 0, end: 0 } },
            ),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(generated.transcription).toBe("Did anything cause this reboot?");
        }),
    ),
  );

  it.effect.each([
    {
      mimeType: "IMAGE/PNG",
      bytes: validPng,
      sentAs: "image/png",
    },
    { mimeType: "image/heic", bytes: validJpeg, sentAs: "image/jpeg" },
  ])(
    "sends an image declared $mimeType to Claude as $sentAs, not only its metadata",
    ({ mimeType, bytes, sentAs }) =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            type: "result",
            structured_output: { branch: "fix/login-button" },
          }),
          stdinMustContain: `"media_type":"${sentAs}","data":"${bytes.toString("base64")}"`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachment = {
              type: "image" as const,
              id: "thread-1-claude-attachment",
              name: "screen.png",
              mimeType,
              sizeBytes: bytes.length,
            };
            const imagePath = resolveAttachmentPath({ attachmentsDir, attachment })!;
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, bytes);

            yield* textGeneration
              .generateBranchName({
                cwd: process.cwd(),
                message: "fix this",
                attachments: [attachment],
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
                },
              })
              .pipe(Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)));
          }),
      ),
  );

  it.effect("leaves out images Claude cannot take or that overflow the request budget", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          type: "result",
          structured_output: { branch: "fix/login-button" },
        }),
        // base64 prefix of each image's JPEG SOI + COM marker: "one", "two", "six".
        stdinMustContain: `"data":"${paddedValidJpeg("two", PROVIDER_SEND_TURN_MAX_IMAGE_BYTES).subarray(0, 9).toString("base64")}`,
        stdinMustNotContain: [
          '"media_type":"image/svg+xml"',
          `"data":"${paddedValidJpeg("six", PROVIDER_SEND_TURN_MAX_IMAGE_BYTES).subarray(0, 9).toString("base64")}`,
          '"data":"AAAAGGZ0eXBoZWlj',
        ],
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          const imageSize = PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
          const images = [
            {
              id: "thread-1-claude-vector",
              mimeType: "image/svg+xml",
              bytes: Buffer.from("<svg/>"),
              size: 6,
            },
            // HEIC bytes under a PNG type: Claude rejects the block and keeps it in the session.
            {
              id: "thread-1-claude-heic",
              mimeType: "image/png",
              bytes: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic")]),
              size: 12,
            },
            {
              id: "thread-1-claude-one",
              mimeType: "image/png",
              bytes: paddedValidJpeg("one", imageSize),
              size: imageSize,
            },
            {
              id: "thread-1-claude-two",
              mimeType: "image/png",
              bytes: paddedValidJpeg("two", imageSize),
              size: imageSize,
            },
            {
              id: "thread-1-claude-six",
              mimeType: "image/png",
              bytes: paddedValidJpeg("six", imageSize),
              size: imageSize,
            },
          ];
          const extension = (mimeType: string) => (mimeType === "image/png" ? "png" : "svg");
          const paths = images.map((image) =>
            path.join(attachmentsDir, `${image.id}.${extension(image.mimeType)}`),
          );
          for (const [index, image] of images.entries()) {
            yield* fs.writeFile(paths[index]!, image.bytes);
          }

          const result = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: images.map((image) => ({
                type: "image" as const,
                id: image.id,
                name: `${image.id}.${extension(image.mimeType)}`,
                mimeType: image.mimeType,
                sizeBytes: image.size,
              })),
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            })
            .pipe(
              Effect.ensuring(
                Effect.forEach(paths, (imagePath) => fs.remove(imagePath)).pipe(Effect.ignore),
              ),
            );
          expect(result.branch).toBe("fix/login-button");
        }),
    ),
  );

  const streamJsonResult = JSON.stringify({
    type: "result",
    structured_output: { branch: "fix/login-button" },
  });
  // One image attachment switches Claude to stream-json input and output.
  const generateBranchNameWithImage = (
    textGeneration: TextGeneration.TextGeneration["Service"],
    cwd = process.cwd(),
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const attachmentId = "thread-1-claude-stream-json";
      const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
      yield* fs.makeDirectory(attachmentsDir, { recursive: true }).pipe(Effect.orDie);
      yield* fs.writeFile(imagePath, validPng).pipe(Effect.orDie);
      return yield* textGeneration
        .generateBranchName({
          cwd,
          message: "fix this",
          attachments: [
            {
              type: "image",
              id: attachmentId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: validPng.length,
            },
          ],
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
          },
        })
        .pipe(Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)));
    });

  it.effect.each([
    [
      "a later system message",
      [
        streamJsonResult,
        JSON.stringify({
          type: "system",
          subtype: "session_writes_lost",
          error_code: "EDQUOT",
          lost: ["global_config"],
        }),
      ],
    ],
    ["a line that is not JSON", ["Using the global credential file.", streamJsonResult]],
    [
      "an untyped error line",
      [JSON.stringify({ is_error: true, result: "retrying" }), streamJsonResult],
    ],
  ] as const)("reads the stream-json result past %s", ([, lines]) =>
    withFakeClaudeEnv(
      { output: lines.join("\n"), argsMustContain: "stream-json" },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* generateBranchNameWithImage(textGeneration);
          expect(result.branch).toBe("fix/login-button");
        }),
    ),
  );

  it.effect.each([
    ["the exit code without output", [], "Claude CLI command failed with code 1."],
    [
      "plain-text stdout",
      [JSON.stringify({ type: "system", subtype: "init" }), "Error: wrapper says no"],
      "Claude CLI command failed: Error: wrapper says no",
    ],
    [
      "an untyped error line",
      [JSON.stringify({ is_error: true, result: "quota exceeded" })],
      "Claude CLI command failed: quota exceeded",
    ],
    [
      "an earlier error result over a blank one",
      [
        JSON.stringify({ type: "result", is_error: true, errors: ["quota exceeded"] }),
        JSON.stringify({ type: "result", is_error: true, result: " " }),
      ],
      "Claude CLI command failed: quota exceeded",
    ],
  ] as const)("reports %s when a stream-json run fails", ([, lines, expected]) =>
    withFakeClaudeEnv(
      { output: lines.join("\n"), exitCode: 1, argsMustContain: "stream-json" },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(generateBranchNameWithImage(textGeneration));
          expect(error.detail).toBe(expected);
        }),
    ),
  );

  it.effect.each([
    // A model that cannot take images is remembered, so later calls go straight to text only.
    { rejection: "Image inputs are not supported by this model", imageAttempts: 1 },
    // A rejection of this request's images says nothing about the model.
    {
      rejection:
        "At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels",
      imageAttempts: 2,
    },
    // A vision model can still reject one image's format.
    { rejection: "Unsupported image format: image/heic", imageAttempts: 2 },
    // Another project's settings can route the same model id to an endpoint that takes images.
    {
      rejection: "Image inputs are not supported by this model",
      imageAttempts: 2,
      secondCallInOtherProject: true,
    },
  ])(
    "still generates text when images are rejected: $rejection",
    ({ rejection, imageAttempts, secondCallInOtherProject }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-claude-image-log-" });
        const imageAttemptLog = path.join(logDir, "image-attempts.log");
        return yield* withFakeClaudeEnv(
          {
            output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
            imageRejection: rejection,
            imageAttemptLog,
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const first = yield* generateBranchNameWithImage(textGeneration);
              const second = yield* generateBranchNameWithImage(
                textGeneration,
                secondCallInOtherProject ? logDir : undefined,
              );
              expect(first.branch).toBe("fix/login-button");
              expect(second.branch).toBe("fix/login-button");
              const attempts = yield* fs.readFileString(imageAttemptLog);
              expect(attempts.trim().split("\n")).toHaveLength(imageAttempts);
            }),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("reports the retry's failure when the run without images fails too", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ type: "result", is_error: true, result: "quota exceeded" }),
        exitCode: 1,
        imageRejection: "Image inputs are not supported by this model",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(generateBranchNameWithImage(textGeneration));
          expect(error.detail).toBe("Claude CLI command failed: quota exceeded");
        }),
    ),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("keeps the SDK's entrypoint for a Console login, as turns do", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Console login" } }),
        environment: { CLAUDE_CODE_ENTRYPOINT: "onicode" },
        usesApiCredentials: true,
        entrypointMustBe: "",
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "thread title",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
          },
        }),
    ),
  );

  it.effect("passes --settings from the instance launch args to Claude text generation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-claude-title-" });
      const settingsLog = path.join(root, "settings.json");
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use instance settings",
            },
          }),
          settingsLog,
          claudeConfig: {
            homePath: path.join(root, "home"),
            launchArgs: `--settings '{"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}}'`,
          },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use instance settings"));
          }),
      );
      expect(JSON.parse(yield* fs.readFileString(settingsLog))).toMatchObject({
        env: { ANTHROPIC_VERTEX_PROJECT_ID: "vertex-project-a" },
      });
    }),
  );

  it.effect("retries without --no-session-persistence when the Claude CLI rejects it", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        rejectsNoSessionPersistence: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Investigate reconnect failures",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Reconnect failures");
        }),
    ),
  );

  it.effect.each([
    { verbose: false, label: "normal" },
    { verbose: true, label: "verbose" },
  ])("unwraps a JSON title in $label Claude output", ({ verbose }) => {
    const result = {
      type: "result",
      structured_output: { title: '{"title": "Refresh ev-stg APP ASG instances"}' },
    };
    return withFakeClaudeEnv(
      { output: JSON.stringify(verbose ? [result] : result) },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG instances");
        }),
    );
  });

  it.effect.each([
    { previousTitle: undefined, label: "generating" },
    { previousTitle: "Old thread title", label: "regenerating" },
  ])("reads the result from verbose Claude output when $label a title", ({ previousTitle }) =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify([
          { type: "system", subtype: "init" },
          { type: "assistant", message: { content: [] } },
          { type: "user", message: { content: [] } },
          { type: "rate_limit_event" },
          {
            type: "result",
            subtype: "success",
            result: '{"title":"Refresh ev-stg APP ASG Instances"}',
            structured_output: { title: "Refresh ev-stg APP ASG Instances" },
          },
        ]),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            previousTitle,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
        }),
    ),
  );

  it.effect.each([
    ["empty message array", []],
    ["missing result", [{ type: "assistant", structured_output: { title: "Not a result" } }]],
    ["invalid title", [{ type: "result", structured_output: { title: 42 } }]],
    [
      "final result without structured output",
      [
        { type: "result", structured_output: { title: "Earlier result" } },
        { type: "result", subtype: "error_max_structured_output_retries" },
      ],
    ],
  ] as const)("rejects verbose Claude output with %s", ([, output]) =>
    withFakeClaudeEnv({ output: JSON.stringify(output) }, (textGeneration) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          }),
        );

        expect(error._tag).toBe("TextGenerationError");
      }),
    ),
  );

  const apiError = "API Error: 400 Model blocked by guardrail: 4 endpoints excluded";
  const wrapperNotice = "Using the OpenRouter credential from the global credential file.";
  const structuredOutputError = "Failed to provide valid structured output after 5 attempts";
  const structuredOutputFailure = {
    type: "result",
    subtype: "error_max_structured_output_retries",
    is_error: true,
    errors: [structuredOutputError],
  };
  it.effect.each([
    [
      "the errors list of a result with no result text",
      JSON.stringify(structuredOutputFailure),
      structuredOutputError,
    ],
    [
      "the errors list from verbose output",
      JSON.stringify([{ type: "system", subtype: "init" }, structuredOutputFailure]),
      structuredOutputError,
    ],
    [
      "the errors list without CLI telemetry",
      JSON.stringify({
        ...structuredOutputFailure,
        subtype: "error_during_execution",
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a", apiError],
      }),
      apiError,
    ],
    [
      "the stdout error over a stderr notice",
      JSON.stringify({ is_error: true, api_error_status: 400, result: apiError }),
      apiError,
    ],
    [
      "the verbose stdout error over a stderr notice",
      JSON.stringify([
        { type: "system", subtype: "init" },
        { type: "result", is_error: true, result: apiError },
        { type: "result", is_error: true, result: " " },
      ]),
      apiError,
    ],
    ["stderr when stdout has no error", "not json", wrapperNotice],
    [
      "a stdout error naming --no-session-persistence without retrying",
      JSON.stringify({
        is_error: true,
        result: "error: unknown option '--no-session-persistence'",
      }),
      "error: unknown option '--no-session-persistence'",
    ],
    [
      "a stdout error with its credential redacted",
      JSON.stringify({ is_error: true, result: "Request rejected: api_key=abc123" }),
      "Request rejected: api_key=[REDACTED]",
    ],
  ] as const)("reports %s when the Claude CLI fails", ([, output, expected]) =>
    withFakeClaudeEnv({ output, stderr: wrapperNotice, exitCode: 1 }, (textGeneration) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          }),
        );

        expect(error.detail).toBe(`Claude CLI command failed: ${expected}`);
      }),
    ),
  );

  it.effect("does not report the raw result JSON when a failed run writes nothing to stderr", () =>
    withFakeClaudeEnv(
      { output: JSON.stringify(structuredOutputFailure), exitCode: 1 },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            }),
          );

          expect(error.detail).toBe(`Claude CLI command failed: ${structuredOutputError}`);
        }),
    ),
  );
});
