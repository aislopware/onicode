// oxlint-disable effecttsgo/node-builtin-import -- verifies generated page scripts against disk and node:vm syntax.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import {
  assembleAutoExtractScript,
  assemblePagePreamble,
  assembleStealthScript,
  buildPageScripts,
  computePageScriptsSha256,
  renderGenerated,
  validatePageScripts,
} from "../scripts/page-scripts.ts";
import { PAGE_SCRIPTS, PAGE_SCRIPTS_SHA256, type PageScriptName } from "./pageScripts.generated.ts";

const generatedFilePath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "pageScripts.generated.ts",
);

describe("page scripts", () => {
  it("matches a fresh build of src/page-js; run `vp run obu:scripts` when it does not", () => {
    const fresh = buildPageScripts();
    expect(PAGE_SCRIPTS_SHA256).toBe(fresh.sha256);
    expect(PAGE_SCRIPTS).toEqual(fresh.scripts);

    const onDisk = NodeFS.readFileSync(generatedFilePath, "utf8");
    expect(onDisk).toBe(renderGenerated(fresh));
    expect(/^[\x0a\x20-\x7e]+$/u.test(onDisk)).toBe(true);
  });

  it("exports non-empty scripts and excludes dropped assets", () => {
    const entries = Object.entries(PAGE_SCRIPTS);
    expect(entries.length).toBe(41);
    for (const [key, source] of entries) {
      expect(key.length).toBeGreaterThan(0);
      expect(source.trim().length).toBeGreaterThan(0);
    }

    const keys = Object.keys(PAGE_SCRIPTS);
    expect(keys.some((key) => /webdriver|parseSearch|parseThread|domCollect/iu.test(key))).toBe(
      false,
    );

    const sampleKeys = [
      "actionUploadReadback",
      "adaptersJsonld",
      "pageDetectBlock",
      "stealthCore",
      "stealthTail",
      "toolsAutoExtract",
    ] as const satisfies ReadonlyArray<PageScriptName>;
    expect(sampleKeys.length).toBe(6);
  });

  it("preserves SHA-256 integrity across the full script set", () => {
    expect(PAGE_SCRIPTS_SHA256).toMatch(/^[0-9a-f]{64}$/u);
    expect(computePageScriptsSha256(PAGE_SCRIPTS)).toBe(PAGE_SCRIPTS_SHA256);

    const mutated = {
      ...PAGE_SCRIPTS,
      stealthCore: `${PAGE_SCRIPTS.stealthCore}\n`,
    };
    expect(computePageScriptsSha256(mutated)).not.toBe(PAGE_SCRIPTS_SHA256);
  });

  it("parses assembled stealth, capture, and extraction bundles via vm.Script", () => {
    expect(() => validatePageScripts(PAGE_SCRIPTS)).not.toThrow();

    const minimalStealth = assembleStealthScript(PAGE_SCRIPTS, { full: false });
    const fullStealth = assembleStealthScript(PAGE_SCRIPTS, { full: true });
    expect(() => {
      void new NodeVM.Script(minimalStealth, { filename: "stealth-minimal.js" });
      void new NodeVM.Script(fullStealth, { filename: "stealth-full.js" });
    }).not.toThrow();

    const captureExpr = `(()=>{${assemblePagePreamble(PAGE_SCRIPTS)}return deepAll(document,sel).length;})()`;
    expect(() => {
      void new NodeVM.Script(`(${captureExpr}\n)`, { filename: "capture.js" });
    }).not.toThrow();

    const autoExtract = assembleAutoExtractScript(PAGE_SCRIPTS, true);
    const autoExtractDomOnly = assembleAutoExtractScript(PAGE_SCRIPTS, false);
    expect(() => {
      void new NodeVM.Script(`(${autoExtract}\n)`, { filename: "auto-extract.js" });
      void new NodeVM.Script(`(${autoExtractDomOnly}\n)`, { filename: "auto-extract-dom.js" });
    }).not.toThrow();

    expect(() =>
      validatePageScripts({
        ...PAGE_SCRIPTS,
        pageDetectBlock: "(() => { const x = ; })()",
      }),
    ).toThrow(/Invalid JS syntax/u);
  });
});
