import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP, type TaintClass } from "../taint.ts";

/** What the prelude's `oni.fetch(url, init)` sends: a text body, or bytes as base64. */
export const FetchInput = Schema.Struct({
  url: Schema.String,
  method: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
  body: Schema.optional(Schema.String),
  bodyBase64: Schema.optional(Schema.String),
});
export type FetchInput = typeof FetchInput.Type;

const fetchOp = (op: string, access: OpMeta["access"], taint: TaintClass): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access,
  taint,
  directOnly: false,
  inputSchema: FetchInput,
});

/**
 * `oni.fetch` stands in for the provider's own `curl` (canon 42): no MCP tool and no direct
 * equivalent, so the `mcp__onicode__*` pre-allow is not its consent. The analyser picks the op
 * per call site from its `init`; the prelude picks it per call from the method.
 */
export const FETCH_OPS: ReadonlyArray<OpMeta> = [
  // A loopback-literal origin is neither (`taint.ts`); a remote answer is someone else's text.
  fetchOp(FETCH_READ_OP, "read", "source"),
  fetchOp(FETCH_WRITE_OP, "write", "both"),
];
