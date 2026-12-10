import * as Effect from "effect/Effect";

import type { CdpSession } from "../../cdp/CdpSession.ts";
import { stringAt } from "../../cdp/json.ts";
import { PAGE_SCRIPTS } from "../../pageScripts.generated.ts";
import { JS_PREAMBLE } from "./capture.ts";

const DEFAULT_CONTENT_BUDGET = 8_000;

const replaceLiteral = (source: string, token: string, value: string): string =>
  source.replaceAll(token, () => value);

const clampBudget = (budget: number | undefined): number =>
  Math.max(200, Math.min(200_000, Math.trunc(budget ?? DEFAULT_CONTENT_BUDGET)));

export const captureContent = Effect.fn("Perception.captureContent")(function* (
  session: CdpSession,
  budget?: number,
) {
  const safeBudget = clampBudget(budget);
  const expr = replaceLiteral(PAGE_SCRIPTS.pageContentText, "__BUDGET__", String(safeBudget));
  const reply = yield* session.evalIsolated(expr, {
    returnByValue: true,
    awaitPromise: false,
    timeoutMs: 8_000,
  });
  return stringAt(reply, "result", "value") ?? "";
});

export const captureMarkdown = Effect.fn("Perception.captureMarkdown")(function* (
  session: CdpSession,
  budget?: number,
) {
  const safeBudget = clampBudget(budget);
  const expr = replaceLiteral(
    replaceLiteral(
      replaceLiteral(PAGE_SCRIPTS.pageMarkdown, "__BUDGET__", String(safeBudget)),
      "__SCOPE_FLAG__",
      "false",
    ),
    "__SCOPE_MAIN__",
    "findMain(document)",
  );
  const reply = yield* session.evalIsolated(expr, {
    returnByValue: true,
    awaitPromise: false,
    timeoutMs: 8_000,
  });
  return stringAt(reply, "result", "value") ?? "";
});

const buildScopedMarkdownExpr = (scopeSelector: string, safeBudget: number): string => {
  const scopeExpr = `document.querySelector(${JSON.stringify(scopeSelector)})`;
  return replaceLiteral(
    replaceLiteral(
      replaceLiteral(PAGE_SCRIPTS.pageMarkdown, "__BUDGET__", String(safeBudget)),
      "__SCOPE_FLAG__",
      "true",
    ),
    "__SCOPE_MAIN__",
    scopeExpr,
  );
};

export const captureMarkdownScoped = Effect.fn("Perception.captureMarkdownScoped")(function* (
  session: CdpSession,
  scopeSelector: string,
  budget?: number,
) {
  const safeBudget = clampBudget(budget);
  const expr = buildScopedMarkdownExpr(scopeSelector, safeBudget);
  const reply = yield* session.evalIsolated(expr, {
    returnByValue: true,
    awaitPromise: false,
    timeoutMs: 8_000,
  });
  return stringAt(reply, "result", "value") ?? "";
});

export const captureOutline = Effect.fn("Perception.captureOutline")(function* (
  session: CdpSession,
  maxItems = 120,
) {
  const safeMax = Math.max(10, Math.min(500, Math.trunc(maxItems)));
  const expr =
    `(()=>{${JS_PREAMBLE}${PAGE_SCRIPTS.pageReadTree}` +
    `const lines=[];` +
    `walkReadTree(document.body||document.documentElement,function(n){` +
    `if(lines.length>=${safeMax})return false;` +
    `if(n.nodeType!==1)return;` +
    `const tag=(n.tagName||'').toUpperCase();` +
    `if(/^H[1-6]$/.test(tag)){` +
    `const level=Number(tag[1]);const txt=(n.innerText||n.textContent||'').replace(/\\s+/g,' ').trim().slice(0,140);` +
    `if(txt)lines.push('#'.repeat(level)+' '+txt);return;}` +
    `const elRole=(n.getAttribute&&n.getAttribute('role'))||landmarkOf(n)||'';` +
    `if(elRole==='main'||elRole==='nav'||elRole==='navigation'||elRole==='banner'||elRole==='footer'||elRole==='contentinfo'||elRole==='aside'||elRole==='complementary'||elRole==='dialog'||elRole==='region'){` +
    `const nm=(name(n,false)||'').trim().slice(0,80);` +
    `lines.push('['+elRole+(nm?': '+nm:'')+']');}` +
    `});return lines.join('\\n');})()`;

  const reply = yield* session.evalIsolated(expr, {
    returnByValue: true,
    awaitPromise: false,
    timeoutMs: 6_000,
  });
  return stringAt(reply, "result", "value") ?? "";
});
