import { mSource } from "gt-react";
import {
  type ConnectionCatalogEntry,
  type ConnectionTarget,
  signInMcpUrl,
} from "@onicode/client-runtime/connection";
import { publicAccessStatusText } from "@onicode/client-runtime/public-access-status";
import type { PublicAccessStatus } from "@onicode/contracts";

import type { MessageResolver } from "../../i18n/messages";

export type McpUrlRowState =
  | { readonly _tag: "hidden" }
  | { readonly _tag: "pending"; readonly description: string }
  | { readonly _tag: "public"; readonly url: string }
  | { readonly _tag: "environment"; readonly url: string };

const HIDDEN: McpUrlRowState = { _tag: "hidden" };
const STARTING: PublicAccessStatus = { _tag: "starting" };

/**
 * What the MCP URL row offers. With public agents on, only the Funnel address is the one hosted
 * agents need, so the row waits for it rather than offering a route address.
 */
export function mcpUrlRowState(
  input: {
    readonly entry: ConnectionCatalogEntry;
    readonly connectedTarget: ConnectionTarget | null;
    /** Null for servers without public access. */
    readonly publicAccess: {
      readonly agents: boolean;
      readonly status: PublicAccessStatus | null;
    } | null;
  },
  resolve: MessageResolver = mSource,
): McpUrlRowState {
  const { publicAccess } = input;
  if (publicAccess?.agents === true) {
    const { status } = publicAccess;
    if (status === null) return HIDDEN;
    if (status._tag === "on") return { _tag: "public", url: `${status.origin}/mcp` };
    // Right after public agents turn on, Funnel still reports off until it starts.
    const description = publicAccessStatusText(status._tag === "off" ? STARTING : status, resolve);
    return description === null ? HIDDEN : { _tag: "pending", description };
  }
  const url = signInMcpUrl({ entry: input.entry, connectedTarget: input.connectedTarget });
  return url === null ? HIDDEN : { _tag: "environment", url };
}
