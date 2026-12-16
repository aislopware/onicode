import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { type ClaudeSettings, TextGenerationError } from "@onicode/contracts";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import { deepMerge } from "@onicode/shared/Struct";

import {
  boundedRedactedText,
  MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
} from "@onicode/provider-core/server/failure";
import * as TextGenerationOperations from "@onicode/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@onicode/provider-core/server/textGenerationUtils";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@onicode/shared/model";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import {
  hasClaudeManagedMcpConfig,
  makeClaudeEnvironment,
  withoutOnicodeEntrypoint,
} from "../provider/Drivers/ClaudeHome.ts";
import {
  CLAUDE_ATTACHMENT_MAX_BYTES,
  claudeImageBlockBytes,
  claudeImageMediaType,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { readClaudeLaunchArgSettings } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { readClaudeUserSettings } from "../provider/Drivers/ClaudeSkills.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

const CLAUDE_TIMEOUT_MS = 180_000;
/** `--tools` takes bare names; patterns go in the allow list. */
const CLAUDE_INVESTIGATION_TOOLS = "Read,Grep,Glob,Bash";
/** In dontAsk mode every call outside this list, Bash included, is refused; isolatedSettings keeps settings from adding to it. */
const CLAUDE_INVESTIGATION_ALLOWED = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
].join(",");
// Denies override allows; block git --output/-o because allowed trailing args can otherwise write anywhere.
const CLAUDE_INVESTIGATION_DENIED = ["Bash(git * --output*)", "Bash(git * -o *)"].join(",");

/**
 * Settings for a run with `--setting-sources ""`: the user's settings file and the launch
 * argument's settings as Claude Code would merge them, keeping from `permissions` only the deny
 * rules. Allow rules, extra directories and a default mode would approve calls beyond the run's
 * own tool list.
 */
function isolatedSettings(
  userSettings: Record<string, unknown> | undefined,
  launchArgSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const { permissions: _, ...settings } = deepMerge(userSettings ?? {}, launchArgSettings ?? {});
  const deny = [userSettings, launchArgSettings].flatMap((source) => {
    const permissions = source?.permissions;
    return Predicate.isObject(permissions) && Array.isArray(permissions.deny)
      ? permissions.deny
      : [];
  });
  return deny.length > 0 ? { ...settings, permissions: { deny: [...new Set(deny)] } } : settings;
}

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
// Claude Code before 2.0.63 exits with this on stderr; those runs retry without the flag.
const NO_SESSION_PERSISTENCE_REJECTED = `error: unknown option '${NO_SESSION_PERSISTENCE}'`;
// Only a rejection of images as such marks a model text-only, not a size, count or format limit.
const IMAGES_UNSUPPORTED =
  /image[^\n]*(?:not support|unsupported)|(?:not support|unsupported)[^\n]*image/i;
const IMAGE_FORMAT_REJECTION = /format|media.?type|mime/i;

const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  structured_output: Schema.optionalKey(Schema.Unknown),
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

// Only `success` results carry `result`; error subtypes such as
// error_max_structured_output_retries report through `errors` instead.
const ClaudeErrorResult = Schema.Struct({
  is_error: Schema.Literal(true),
  result: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isClaudeErrorResult = Schema.is(ClaudeErrorResult);
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeResultLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ type: Schema.Literal("result") }), ClaudeErrorResult]),
  ),
);

// Claude reports JSON errors on stdout; stderr may contain only wrapper notices.
function claudeErrorResult(stdout: string): string | undefined {
  const output = Option.getOrUndefined(decodeJsonOption(stdout));
  const messages: ReadonlyArray<unknown> = Array.isArray(output) ? output : [output];
  return messages
    .filter(isClaudeErrorResult)
    .map((message) =>
      (
        message.result ??
        // error_during_execution mixes CLI telemetry into the list.
        message.errors?.filter((error) => !error.startsWith("[ede_diagnostic]")).join("\n") ??
        ""
      ).trim(),
    )
    .findLast((result) => result.length > 0);
}

// Quota, auth and other failures would fail again without the images, so only this one retries.
const IMAGE_REJECTION = /\bimages?\b/i;

function claudeFailureDetail(result: {
  readonly stdout: string;
  readonly stdoutText: string;
  readonly stderr: string;
}): string {
  const stderrDetail = result.stderr.trim();
  return (
    claudeErrorResult(result.stdout.trim()) ??
    (stderrDetail.length > 0 ? stderrDetail : result.stdoutText.trim())
  );
}

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
  routeModelCatalog: (
    catalog: ClaudeModelCatalog,
    cwd: string,
  ) => Effect.Effect<ClaudeModelCatalog> = Effect.succeed,
  /** A Console login, known only from the probe, keeps the SDK's entrypoint as turns do. */
  usesApiCredentials: Effect.Effect<boolean> = Effect.succeed(false),
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );
  // Models that failed with images and then succeeded without them; later runs skip the image attempt.
  // Keyed by cwd too: project settings can route the same model id to another endpoint.
  const textOnlyModels = new Set<string>();

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  // Images Claude cannot take or that overflow the request budget stay as the prompt's metadata lines.
  const readImageBlocks = Effect.fn("readImageBlocks")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
    prompt: string,
  ) {
    const blocks: Array<{
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }> = [];
    let remainingBytes = CLAUDE_ATTACHMENT_MAX_BYTES - Buffer.byteLength(prompt);
    for (const attachment of attachments ?? []) {
      if (attachment.type !== "image") continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) continue;
      // Stat first so an image that cannot fit is never read.
      const info = yield* fileSystem.stat(attachmentPath).pipe(Effect.option);
      if (Option.isNone(info) || claudeImageBlockBytes(Number(info.value.size)) > remainingBytes) {
        continue;
      }
      const bytes = yield* fileSystem
        .readFile(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!bytes) continue;
      const mediaType = claudeImageMediaType(bytes);
      if (mediaType === undefined) continue;
      const blockBytes = claudeImageBlockBytes(bytes.length);
      if (blockBytes > remainingBytes) continue;
      remainingBytes -= blockBytes;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: mediaType,
          data: Buffer.from(bytes).toString("base64"),
        },
      });
    }
    return blocks;
  });

  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    investigate,
    attachments,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"] | Scope.Scope
  > {
    const title = operation === "generateThreadTitle";
    // One fixed folder: Claude Code keeps a ~/.claude/projects entry for every cwd it runs in.
    const titleDirectory = path.join(serverConfig.providerStatusCacheDir, "claude-title");
    // A title loads no settings files, so CLAUDE.md and settings above its folder stay out.
    const isolated = investigate !== undefined || title;
    const workingDirectory = title
      ? yield* fileSystem.makeDirectory(titleDirectory, { recursive: true }).pipe(
          Effect.as(titleDirectory),
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to create title directory"),
          ),
        )
      : cwd;
    // The investigated checkout holds the change under review, not the user's files.
    const settingsCwd = investigate?.projectCwd ?? workingDirectory;
    const configDir = claudeEnvironment.CLAUDE_CONFIG_DIR?.trim();
    // The CLI would resolve a relative config dir in the folder it runs in.
    const configuredEnvironment = configDir
      ? { ...claudeEnvironment, CLAUDE_CONFIG_DIR: path.resolve(settingsCwd, configDir) }
      : claudeEnvironment;
    const runEnvironment = (yield* usesApiCredentials)
      ? withoutOnicodeEntrypoint(configuredEnvironment)
      : configuredEnvironment;
    const catalog = yield* routeModelCatalog(yield* scopedModelCatalog, settingsCwd);
    const resolvedModelSelection = {
      ...modelSelection,
      model: resolveClaudeModelSlug(catalog, modelSelection.model),
    };
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeCatalogModelCapabilities(catalog, resolvedModelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: resolvedModelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(resolvedModelSelection, "effort");
    const resolvedEffort = resolveClaudeCatalogEffort(
      catalog,
      resolvedModelSelection.model,
      rawEffortSelection,
    );
    const cliEffort = normalizeClaudeCatalogEffort(
      catalog,
      resolvedEffort,
      resolvedModelSelection.model,
    );
    const ultracode = findDescriptor("ultracode")?.currentValue;
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    // Only a chosen value; otherwise Claude Code's own default applies, as in chat turns.
    const thinking =
      thinkingDescriptor?.type === "boolean"
        ? getModelSelectionBooleanOptionValue(resolvedModelSelection, "thinking")
        : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const launchArgSettings = yield* readClaudeLaunchArgSettings({
      settings: claudeSettings,
      cwd: investigate?.projectCwd ?? cwd,
      fileSystem,
      path,
    }).pipe(
      Effect.mapError(
        (cause) => new TextGenerationError({ operation, detail: cause.message, cause }),
      ),
    );
    const settings = {
      ...(isolated
        ? isolatedSettings(
            yield* readClaudeUserSettings(claudeSettings, settingsCwd, runEnvironment).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
            launchArgSettings,
          )
        : launchArgSettings),
      disableAllHooks: true,
      // Also leaves out the git status snapshot of a repository above the title folder.
      ...(title ? { includeGitInstructions: false } : {}),
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      ...(fastMode ? { fastMode: true } : {}),
      ...(typeof ultracode === "boolean" ? { ultracode } : {}),
    };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );
    // The user's settings can hold credentials; a file keeps them out of the process list.
    const settingsArgument = isolated
      ? yield* fileSystem
          .makeTempFileScoped({ prefix: "onicode-claude-settings-", suffix: ".json" })
          .pipe(
            Effect.tap((filePath) => fileSystem.writeFileString(filePath, settingsJson)),
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to write Claude CLI settings"),
            ),
          )
      : settingsJson;

    // `claude -p` accepts images only as content blocks of a stream-json user message.
    const apiModelId = resolveClaudeCatalogApiModelId(catalog, resolvedModelSelection);
    const textOnlyKey = `${settingsCwd}\n${apiModelId}`;
    const imageBlocks = textOnlyModels.has(textOnlyKey)
      ? []
      : yield* readImageBlocks(attachments, prompt);
    const imageStdin =
      imageBlocks.length > 0
        ? `${yield* encodeJsonForOperation(
            operation,
            {
              type: "user",
              message: { role: "user", content: [{ type: "text", text: prompt }, ...imageBlocks] },
            },
            "Failed to encode Claude CLI input.",
          )}\n`
        : undefined;

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* (
      noSessionPersistence: boolean,
      withImages: boolean,
    ) {
      const streamJson = withImages && imageStdin !== undefined;
      const stdin = streamJson ? imageStdin : prompt;
      const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
      const spawnCommand = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        [
          "-p",
          ...(streamJson
            ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
            : ["--output-format", "json"]),
          "--json-schema",
          jsonSchemaStr,
          "--model",
          apiModelId,
          ...(cliEffort ? ["--effort", cliEffort] : []),
          "--settings",
          settingsArgument,
          ...(investigate
            ? [
                "--tools",
                CLAUDE_INVESTIGATION_TOOLS,
                "--allowedTools",
                CLAUDE_INVESTIGATION_ALLOWED,
                "--disallowedTools",
                CLAUDE_INVESTIGATION_DENIED,
              ]
            : ["--tools", ""]),
          ...(isolated ? ["--setting-sources", ""] : []),
          "--disable-slash-commands",
          ...(noSessionPersistence ? [NO_SESSION_PERSISTENCE] : []),
          // managed-mcp.json already isolates servers and makes Claude reject this flag.
          ...(managedMcpConfig ? [] : ["--strict-mcp-config"]),
          "--permission-mode",
          "dontAsk",
        ],
        { env: runEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: runEnvironment,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(stdin)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      // stream-json prints one message per line; keep the results and errors, as
      // `--output-format json --verbose` would list them, without the transcript around them.
      const lines = streamJson ? stdout.split("\n") : [];
      const resultLines = lines.filter((line) => Option.isSome(decodeClaudeResultLine(line)));
      return {
        stdout: streamJson ? (resultLines.length > 0 ? `[${resultLines.join(",")}]` : "") : stdout,
        // Plain text, such as a wrapper's own error, is what a failed run can still report.
        stdoutText: streamJson
          ? lines.filter((line) => Option.isNone(decodeJsonOption(line))).join("\n")
          : stdout,
        stderr,
        exitCode,
      };
    });

    const runClaudeAttempt = (withImages: boolean) =>
      runClaudeCommand(true, withImages).pipe(
        Effect.filterOrElse(
          (result) =>
            result.exitCode === 0 || !result.stderr.includes(NO_SESSION_PERSISTENCE_REJECTED),
          () => runClaudeCommand(false, withImages),
        ),
      );

    const rawStdout = yield* runClaudeAttempt(true).pipe(
      // Text-only models (custom models behind Anthropic-compatible endpoints) reject image blocks.
      Effect.filterOrElse(
        (result) =>
          result.exitCode === 0 ||
          imageStdin === undefined ||
          !IMAGE_REJECTION.test(claudeFailureDetail(result)),
        (imageResult) =>
          runClaudeAttempt(false).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                const imageFailure = claudeFailureDetail(imageResult);
                if (
                  result.exitCode === 0 &&
                  IMAGES_UNSUPPORTED.test(imageFailure) &&
                  !IMAGE_FORMAT_REJECTION.test(imageFailure)
                ) {
                  textOnlyModels.add(textOnlyKey);
                }
              }),
            ),
          ),
      ),
      Effect.flatMap((result) => {
        if (result.exitCode === 0) return Effect.succeed(result.stdout);
        const detail = boundedRedactedText(
          claudeFailureDetail(result),
          MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
        );
        return Effect.fail(
          new TextGenerationError({
            operation,
            detail:
              detail.length > 0
                ? `Claude CLI command failed: ${detail}`
                : `Claude CLI command failed with code ${result.exitCode}.`,
          }),
        );
      }),
      Effect.scoped,
      Effect.timeoutOption(investigate?.timeoutMs ?? CLAUDE_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    const output = yield* decodeClaudeOutput(rawStdout).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude CLI returned unexpected output format.",
              cause,
            }),
          ),
      }),
    );
    const envelope = isClaudeOutputEnvelope(output)
      ? output
      : output.findLast((message) => message.type === "result");

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  return TextGenerationOperations.fromRunner(
    "ClaudeTextGeneration",
    <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) =>
      Effect.scoped(runClaudeJson(request)),
    { enforcesOutputSchema: true },
  );
});
