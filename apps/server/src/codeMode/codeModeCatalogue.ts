import { CODE_MODE_OP_ROW_METAS } from "./codeModeOps.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import { MEDIA_OPS } from "./mediaOps.ts";
import { ONI_ATTACHMENT_OPS } from "./oniAttachmentOps.ts";
import { SECRET_OPS } from "./secretOps.ts";
import { EXEC_OPS } from "./ops/execOps.ts";
import { STATE_OPS } from "./ops/stateOps.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";

/** Every op the runtime, the docs and "covers" know, with no run. */
export const CODE_MODE_OP_CATALOGUE: ReadonlyArray<OpMeta> = [
  ...CODE_MODE_OP_ROW_METAS,
  ...ONI_ATTACHMENT_OPS,
  ...MEDIA_OPS,
  ...SECRET_OPS,
  ...EXEC_OPS,
  ...STATE_OPS,
  ...UI_SURFACES.flatMap((surface) => surface.ops),
];

const ONICODE_RULE_PREFIX = "mcp__onicode__";

/** Each op's tool, plus `t` for each `directEquivalent` `mcp__onicode__<t>`. */
export const coveredTools = (ops: ReadonlyArray<OpMeta>): ReadonlySet<string> =>
  new Set(
    ops.flatMap((op) =>
      op.directEquivalent?.startsWith(ONICODE_RULE_PREFIX) === true
        ? [op.tool, op.directEquivalent.slice(ONICODE_RULE_PREFIX.length)]
        : [op.tool],
    ),
  );

export const CODE_MODE_COVERED_TOOLS: ReadonlySet<string> = coveredTools(CODE_MODE_OP_CATALOGUE);
