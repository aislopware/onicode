import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Flag from "effect/cli/Flag";

import type { GlobalCliFlags } from "../argv.ts";

export class GlobalFlags extends Context.Service<GlobalFlags, GlobalCliFlags>()(
  "@onicode/farm/commands/rootFlags/GlobalFlags",
) {}

export const sharedGlobalFlags = {
  hub: Flag.String("hub").pipe(
    Flag.optional,
    Flag.withMetavar("URL"),
    Flag.withDescription("Target hub URL (overrides FARM_HUB and config)"),
  ),
  profile: Flag.String("profile").pipe(
    Flag.optional,
    Flag.withMetavar("NAME"),
    Flag.withDescription("Configured hub profile name or 'local'"),
  ),
  token: Flag.String("token").pipe(
    Flag.optional,
    Flag.withMetavar("TOKEN"),
    Flag.withDescription("Bearer token (overrides FARM_TOKEN and saved profile)"),
  ),
  local: Flag.Boolean("local").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Force targeting the embedded local daemon"),
  ),
  noAutoStart: Flag.Boolean("no-auto-start").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Do not auto-start the local daemon when targeting local"),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Emit machine-readable JSON output"),
  ),
};

interface ParsedSharedGlobalFlags {
  readonly hub: Option.Option<string>;
  readonly profile: Option.Option<string>;
  readonly token: Option.Option<string>;
  readonly local: boolean;
  readonly noAutoStart: boolean;
  readonly json: boolean;
}

export const toGlobalCliFlags = (parsed: ParsedSharedGlobalFlags): GlobalCliFlags => ({
  ...(Option.isSome(parsed.hub) ? { hub: parsed.hub.value } : {}),
  ...(Option.isSome(parsed.profile) ? { profile: parsed.profile.value } : {}),
  ...(Option.isSome(parsed.token) ? { token: parsed.token.value } : {}),
  local: parsed.local,
  noAutoStart: parsed.noAutoStart,
  json: parsed.json,
});
