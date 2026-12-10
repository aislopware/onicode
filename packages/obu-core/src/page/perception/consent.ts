import * as Effect from "effect/Effect";

import type { CdpSession } from "../../cdp/CdpSession.ts";
import { at, booleanAt, isJsonObject, stringAt } from "../../cdp/json.ts";

export type ConsentPolicy = "auto" | "reject" | "accept" | "off";

export interface ConsentOutcome {
  readonly dismissed: boolean;
  readonly action?: "reject" | "accept";
  readonly label?: string;
}

export const parseConsentPolicy = (raw: string | undefined): ConsentPolicy => {
  switch (raw?.trim().toLowerCase()) {
    case "off":
    case "0":
    case "false":
    case "none":
      return "off";
    case "accept":
      return "accept";
    case "reject":
      return "reject";
    default:
      return "auto";
  }
};

export const REJECT_SELECTORS: ReadonlyArray<string> = [
  "#onetrust-reject-all-handler",
  "button.onetrust-close-btn-handler",
  "#CybotCookiebotDialogBodyButtonDecline",
  "button[data-testid='reject-all']",
  "button[data-testid='cookie-reject']",
  "button[id*='reject' i]",
  "button[class*='reject' i]",
  "button[aria-label*='reject all' i]",
  "button[aria-label*='decline' i]",
  "[data-cookiefirst-action='reject']",
  ".fc-cta-do-not-consent",
  ".qc-cmp2-summary-buttons button[mode='secondary']",
  "#didomi-notice-disagree-button",
];

export const ACCEPT_SELECTORS: ReadonlyArray<string> = [
  "#onetrust-accept-btn-handler",
  "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
  "button[data-testid='accept-all']",
  "button[data-testid='cookie-accept']",
  "button[id*='accept-all' i]",
  ".fc-cta-consent",
  "#didomi-notice-agree-button",
  ".qc-cmp2-summary-buttons button[mode='primary']",
];

const REJECT_TEXT_RE =
  "^(?:reject all|decline all|deny all|refuse all|only necessary|essential only|use necessary cookies only|continue without accepting|reject non-essential|save & exit|disagree)$";
const ACCEPT_TEXT_RE =
  "^(?:accept all|accept cookies|allow all|agree|i agree|got it|accept & continue|allow all cookies)$";

const buildConsentScript = (policy: Exclude<ConsentPolicy, "off">): string => {
  const tryReject = policy === "auto" || policy === "reject";
  const tryAccept = policy === "auto" || policy === "accept";
  return (
    `(()=>{` +
    `const vis=function(el){if(!el)return false;const s=getComputedStyle(el);const r=el.getBoundingClientRect();` +
    `return s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'&&r.width>4&&r.height>4&&!el.disabled;};` +
    `const hasBanner=function(){` +
    `if(document.querySelector('#onetrust-banner-sdk,#CybotCookiebotDialog,#didomi-host,.fc-consent-root,.qc-cmp2-container,[id*="cookie" i][role="dialog"],[class*="cookie" i][role="dialog"],[aria-label*="cookie" i],[aria-label*="consent" i]'))return true;` +
    `return false;};` +
    `const clickSel=function(sels,action){` +
    `for(let i=0;i<sels.length;i++){const el=document.querySelector(sels[i]);if(el&&vis(el)){el.click();return {dismissed:true,action,label:(el.innerText||el.getAttribute('aria-label')||'').trim().slice(0,80)};}}return null;};` +
    `const clickText=function(reStr,action){` +
    `if(!hasBanner())return null;` +
    `const re=new RegExp(reStr,'i');const btns=document.querySelectorAll('button,[role="button"],a[role="button"]');` +
    `for(let i=0;i<btns.length&&i<200;i++){const el=btns[i];if(!vis(el))continue;` +
    `const txt=(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();` +
    `if(txt.length>0&&txt.length<48&&re.test(txt)){el.click();return {dismissed:true,action,label:txt};}}return null;};` +
    (tryReject
      ? `let r=clickSel(${JSON.stringify(REJECT_SELECTORS)},'reject')||clickText(${JSON.stringify(REJECT_TEXT_RE)},'reject');if(r)return r;`
      : "") +
    (tryAccept
      ? `let a=clickSel(${JSON.stringify(ACCEPT_SELECTORS)},'accept')||clickText(${JSON.stringify(ACCEPT_TEXT_RE)},'accept');if(a)return a;`
      : "") +
    `return {dismissed:false};` +
    `})()`
  );
};

export const dismissConsentDetailed = Effect.fn("Perception.dismissConsentDetailed")(function* (
  session: CdpSession,
  policy: ConsentPolicy = "auto",
) {
  if (policy === "off") return { dismissed: false } satisfies ConsentOutcome;
  const reply = yield* session
    .evalIsolated(buildConsentScript(policy), {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 2_500,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const value = at(reply, "result", "value");
  if (!isJsonObject(value) || booleanAt(value, "dismissed") !== true) {
    return { dismissed: false } satisfies ConsentOutcome;
  }
  const action = stringAt(value, "action");
  const label = stringAt(value, "label");
  const outcome: ConsentOutcome = {
    dismissed: true,
    ...(action === "reject" || action === "accept" ? { action } : {}),
    ...(label === undefined || label.length === 0 ? {} : { label }),
  };
  return outcome;
});

export const dismissConsent = Effect.fn("Perception.dismissConsent")(function* (
  session: CdpSession,
  policy: ConsentPolicy = "auto",
) {
  const result = yield* dismissConsentDetailed(session, policy);
  return result.dismissed;
});
