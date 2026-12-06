import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { OpMeta, OpRuns } from "./CodeModeRegistry.ts";
import * as OniAttachments from "./OniAttachments.ts";

export const OniAttachmentsStageInput = Schema.Struct({ path: Schema.String });
export type OniAttachmentsStageInput = typeof OniAttachmentsStageInput.Type;

/** Staging reads a workspace file under `Read` rules; only a later send makes it visible. */
export const ONI_ATTACHMENT_OPS: ReadonlyArray<OpMeta> = [
  {
    op: "oni.attachments.stage",
    tool: "oni.attachments.stage",
    server: "onicode",
    access: "read",
    taint: "none",
    directOnly: false,
    directEquivalent: "Read",
    inputSchema: OniAttachmentsStageInput,
  },
];

export const makeRuns = Effect.gen(function* () {
  const attachments = yield* OniAttachments.OniAttachments;
  return {
    "oni.attachments.stage": (ctx, args) =>
      attachments.stage(ctx, args as OniAttachmentsStageInput),
  } satisfies OpRuns;
});
