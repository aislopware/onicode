import * as Effect from "effect/Effect";

import type { CdpSession } from "../../cdp/CdpSession.ts";
import { stringAt } from "../../cdp/json.ts";
import { PAGE_SCRIPTS } from "../../pageScripts.generated.ts";

export type BlockKind =
  | "cloudflare"
  | "datadome"
  | "perimeterx"
  | "fastly"
  | "js-challenge"
  | "reddit"
  | "reddit-humanity"
  | "recaptcha"
  | "akamai"
  | "rate-limit";

const KNOWN_BLOCKS: ReadonlySet<string> = new Set<BlockKind>([
  "cloudflare",
  "datadome",
  "perimeterx",
  "fastly",
  "js-challenge",
  "reddit",
  "reddit-humanity",
  "recaptcha",
  "akamai",
  "rate-limit",
]);

export const isTransientBlock = (kind: BlockKind): boolean =>
  kind === "js-challenge" || kind === "reddit";

export const detectBlock = Effect.fn("Perception.detectBlock")(function* (
  session: CdpSession,
  timeoutMs = 3_000,
) {
  const reply = yield* session
    .evalIsolated(PAGE_SCRIPTS.pageDetectBlock, {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const raw = stringAt(reply, "result", "value");
  if (raw === undefined || !KNOWN_BLOCKS.has(raw)) return undefined;
  return raw as BlockKind;
});

export const remediationLadder = (
  kind: BlockKind,
  options?: { readonly attached?: boolean; readonly headless?: boolean },
): string => {
  switch (kind) {
    case "cloudflare":
      return options?.attached === true
        ? "Cloudflare challenge detected. Wait briefly or let the user complete the verification in the visible browser."
        : "Cloudflare challenge detected. Do not bypass anti-bot challenges; report the block to the user or switch to a visible browser session so the user can complete it.";
    case "datadome":
      return "DataDome challenge detected. Do not attempt to bypass it; report the block so the user can verify directly.";
    case "perimeterx":
      return "PerimeterX challenge detected. Do not attempt to bypass it; report the block so the user can verify directly.";
    case "fastly":
      return "Fastly client challenge detected. Wait briefly for automatic completion, or report the block if a CAPTCHA is shown.";
    case "js-challenge":
      return "Transient JavaScript verification page detected; waiting for automatic redirect.";
    case "reddit":
      return "Reddit network-security interstitial detected; a single reload or short pause usually clears it.";
    case "reddit-humanity":
    case "recaptcha":
      return "reCAPTCHA verification wall detected. Stop and ask the user to complete the verification directly in the browser.";
    case "akamai":
      return "Akamai access denied page detected. Report the block to the user.";
    case "rate-limit":
      return "Origin rate-limit wall (HTTP 429) detected. Back off and wait before retrying.";
  }
};
