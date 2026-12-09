import { graphemeFloor } from "@onicode/shared/String";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";
import { Toolkit } from "effect/ai";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import * as ForgeRetryKeys from "../codeMode/ForgeRetryKeys.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit } from "./toolkits/device/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import * as MemoryHandlers from "./toolkits/memory/handlers.ts";
import { MemoryToolkit } from "./toolkits/memory/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as SkillsHandlers from "./toolkits/skills/handlers.ts";
import { SkillsToolkit } from "./toolkits/skills/tools.ts";
import * as SyncHandlers from "./toolkits/sync/handlers.ts";
import { SyncToolkit } from "./toolkits/sync/tools.ts";
import * as ThemeHandlers from "./toolkits/theme/handlers.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

export const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  return `${text.slice(0, graphemeFloor(text, max))}…`;
};

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
export const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

/** A built-in toolkit and its handlers, as `McpHttpServer` registers them. */
export interface BuiltInToolkit<Tools extends Record<string, Tool.Any>, EX, RX> {
  readonly toolkit: Toolkit.Toolkit<Tools>;
  readonly handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>;
}

const entry = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
): BuiltInToolkit<Tools, EX, RX> => ({ toolkit, handlers });

export const BUILT_IN_TOOLKITS = {
  attachment: entry(AttachmentToolkit, AttachmentHandlers.layer),
  deviceStandard: entry(DeviceStandardToolkit, DeviceHandlers.layerStandard),
  deviceScreenshot: entry(DeviceScreenshotToolkit, DeviceHandlers.layerScreenshot),
  environment: entry(EnvironmentToolkit, EnvironmentHandlers.layer),
  htmlRender: entry(HtmlRenderToolkit, HtmlHandlers.layerRender),
  htmlPreview: entry(HtmlPreviewToolkit, HtmlHandlers.layerPreview),
  issues: entry(IssuesToolkit, IssuesHandlers.layer),
  memory: entry(MemoryToolkit, MemoryHandlers.layer),
  message: entry(MessageToolkit, MessageHandlers.layer),
  orchestrator: entry(OrchestratorToolkit, OrchestratorHandlers.layer),
  previewStandard: entry(PreviewStandardToolkit, PreviewHandlers.layerStandard),
  previewSnapshot: entry(PreviewSnapshotToolkit, PreviewHandlers.layerSnapshot),
  previewControls: entry(PreviewControlsToolkit, PreviewControlsHandlers.layer),
  project: entry(ProjectToolkit, ProjectHandlers.layer),
  pullRequests: entry(PullRequestsToolkit, PullRequestsHandlers.layer),
  skills: entry(SkillsToolkit, SkillsHandlers.layer),
  sync: entry(SyncToolkit, SyncHandlers.layer),
  theme: entry(ThemeToolkit, ThemeHandlers.layer),
  thread: entry(ThreadToolkit, ThreadHandlers.layer),
  worktree: entry(WorktreeToolkit, WorktreeHandlers.layer),
};

const T = BUILT_IN_TOOLKITS;
const handlersOf = McpToolAccess.HandlersLayer.layer;

/** Every built-in handler layer: the same constants `McpHttpServer` provides, so built once. */
export const BUILT_IN_HANDLERS = Layer.mergeAll(
  handlersOf(T.attachment.handlers),
  handlersOf(T.deviceStandard.handlers),
  handlersOf(T.deviceScreenshot.handlers),
  handlersOf(T.environment.handlers),
  handlersOf(T.htmlRender.handlers),
  handlersOf(T.htmlPreview.handlers),
  handlersOf(T.issues.handlers),
  handlersOf(T.memory.handlers),
  handlersOf(T.message.handlers),
  handlersOf(T.orchestrator.handlers),
  handlersOf(T.previewStandard.handlers),
  handlersOf(T.previewSnapshot.handlers),
  handlersOf(T.previewControls.handlers),
  handlersOf(T.project.handlers),
  handlersOf(T.pullRequests.handlers),
  handlersOf(T.skills.handlers),
  handlersOf(T.sync.handlers),
  handlersOf(T.theme.handlers),
  handlersOf(T.thread.handlers),
  handlersOf(T.worktree.handlers),
);

/**
 * The services built-in tools need at call time, which `McpHttpServer` provides beside each
 * registration. Provided outside whatever captures call-time services, never onto the handlers.
 */
export const BUILT_IN_DEPS = Layer.mergeAll(
  OrchestratorMcpService.layer,
  ThreadMetadataMcpService.layer,
  ThreadCommandExecutor.layer,
  HtmlRender.layer,
  PendingUploadOwners.layer,
  ForgeRetryKeys.layer,
  PullRequestWatchService.layer,
  WorktreeMcpService.layer,
);
