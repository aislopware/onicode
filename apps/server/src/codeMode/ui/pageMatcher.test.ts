// The page matcher's own checks (spec-ui §2.3–2.4) in a real Chromium: the `@onicode/locator-engine`
// bundle, evaluated as obu installs it, and a real mouse at the point its probe answers.
import { locatorBundle } from "@onicode/locator-engine/bundle";
import type { Step, StepsExpr } from "@onicode/locator-engine/expression";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, describe, expect, it } from "vite-plus/test";

let launched: Promise<Browser> | undefined;
const browser = () => (launched ??= chromium.launch({ headless: true }));

afterAll(async () => {
  if (launched !== undefined) await (await launched).close();
});

/** A page with `html`, the matcher installed, and the frames `frames` names loaded. */
const withPage = async <A>(
  html: string,
  body: (page: Page) => Promise<A>,
  options: { readonly frameReady?: string; readonly before?: string } = {},
): Promise<A> => {
  const page = await (await browser()).newPage({ viewport: { width: 800, height: 600 } });
  try {
    await page.setContent(html);
    if (options.frameReady !== undefined) await page.waitForFunction(options.frameReady);
    if (options.before !== undefined) await page.evaluate(options.before);
    await page.evaluate(locatorBundle.source);
    return await body(page);
  } finally {
    await page.close();
  }
};

type ProbeAnswer =
  | { readonly ok: true; readonly x: number; readonly y: number }
  | { readonly refusal: string; readonly by?: string }
  | { readonly total: number };

const probe = (page: Page, steps: ReadonlyArray<Step<StepsExpr>>, action: string) =>
  page.evaluate(`(async () => {
    const m = globalThis[Symbol.for("oni.m")];
    const seen = await m.observe({ id: "t", expr: { steps: ${JSON.stringify(steps)} }, waitMs: 0 });
    if (seen.total !== 1) return { total: seen.total };
    return m.probe({ h: seen.nodes[0].h, action: ${JSON.stringify(action)} });
  })()`) as Promise<ProbeAnswer>;

/** Probes a click, then clicks where the probe says; answers how many clicks the target took. */
const clickAtProbe = async (page: Page, steps: ReadonlyArray<Step<StepsExpr>>) => {
  const answer = await probe(page, steps, "click");
  if (!("ok" in answer)) return { answer, hits: 0 };
  await page.mouse.click(answer.x, answer.y);
  return { answer, hits: (await page.evaluate("globalThis.top.hits ?? 0")) as number };
};

const GO: ReadonlyArray<Step<StepsExpr>> = [{ k: "role", role: "button", name: { s: "Go" } }];
const BUTTON = `<button onclick="top.hits = (top.hits ?? 0) + 1" style="width:200px;height:100px">Go</button>`;

describe("page matcher probe", () => {
  it.each([
    [
      "half below the viewport's bottom edge",
      `<body style="margin:0"><div style="height:560px"></div>${BUTTON}<div style="height:2000px"></div></body>`,
    ],
    [
      "clipped by a scroller that shows in the viewport",
      `<body style="margin:0"><div style="height:200px;overflow:auto;border:1px solid">
        <div style="height:300px"></div>${BUTTON}</div><div style="height:300px">below</div></body>`,
    ],
    [
      "inside a scroller, wholly below its scrollport",
      `<body style="margin:0"><div style="height:200px;overflow:auto">
        <div style="height:600px"></div>${BUTTON}</div><div style="height:300px">below</div></body>`,
    ],
    [
      "absolutely placed outside an overflow:hidden parent that is not its containing block",
      `<body style="margin:0"><div style="position:relative"><div style="height:40px;overflow:hidden">
        <div style="position:absolute;top:60px;left:0">${BUTTON}</div></div></div></body>`,
    ],
  ])("clicks a target %s at a point inside its shown part", async (_name, html) => {
    const { answer, hits } = await withPage(html, (page) => clickAtProbe(page, GO));
    expect(answer).toMatchObject({ ok: true });
    expect(hits).toBe(1);
  });

  it.each([
    ["CSS zoom", "border:7px solid;padding:13px;width:400px;height:300px;zoom:2"],
    [
      "a scale transform",
      "border:3px solid;padding:5px;width:400px;height:300px;transform:scale(0.5)",
    ],
  ])("maps a same-origin frame under %s into the top viewport", async (_name, style) => {
    const inner = `<body style='margin:0'><div style='height:150px'></div><button onclick='top.hits=(top.hits??0)+1' style='width:120px;height:40px'>Go</button></body>`;
    const { answer, hits } = await withPage(
      `<body style="margin:0"><div style="height:20px"></div><iframe id="f" style="${style}" srcdoc="${inner}"></iframe></body>`,
      (page) => clickAtProbe(page, [{ k: "css", selector: "#f" }, { k: "frame" }, ...GO]),
      {
        frameReady: `document.getElementById("f").contentDocument?.querySelector("button") != null`,
      },
    );
    expect(answer).toMatchObject({ ok: true });
    expect(hits).toBe(1);
  });

  it("checks keys against focus, not the hit test, while a click stays refused", async () => {
    // A floating label over the field, as custom-styled inputs draw it.
    const html = `<body style="margin:0"><div style="position:relative;width:300px">
      <input aria-label="Email" style="width:300px;height:40px">
      <div style="position:absolute;inset:0;background:transparent">Email</div></div></body>`;
    const field: ReadonlyArray<Step<StepsExpr>> = [{ k: "role", role: "textbox" }];
    await withPage(html, async (page) => {
      for (const action of ["fill", "pressSequentially", "press"])
        expect(await probe(page, field, action), action).toMatchObject({ ok: true });
      expect(await probe(page, field, "click")).toMatchObject({ refusal: "COVERED" });
    });
  });
});

describe("page matcher observe", () => {
  // Page time is a counter the test moves, and each full-document locate costs it 50 ms, so the
  // count of locates in a quiet wait is exact.
  const FAKE_TIME = `(() => {
    let now = 0, next = 1;
    const timers = new Map();
    performance.now = () => now;
    const add = (fn, ms, every) => { const id = next++; timers.set(id, { fn, at: now + Math.max(0, ms ?? 0), every }); return id; };
    globalThis.setTimeout = (fn, ms) => add(fn, ms, 0);
    globalThis.setInterval = (fn, ms) => add(fn, ms, Math.max(1, ms));
    globalThis.clearTimeout = globalThis.clearInterval = (id) => { timers.delete(id); };
    globalThis.requestAnimationFrame = (fn) => add(() => fn(now), 16, 0);
    globalThis.cancelAnimationFrame = (id) => { timers.delete(id); };
    const all = Document.prototype.querySelectorAll;
    globalThis.locates = 0;
    Document.prototype.querySelectorAll = function (selector) {
      if (selector === "*") { globalThis.locates++; now += 50; }
      return all.call(this, selector);
    };
    globalThis.advance = (ms) => {
      const end = now + ms;
      for (;;) {
        let due;
        for (const [id, timer] of timers) if (timer.at <= end && (due === undefined || timer.at < due[1].at)) due = [id, timer];
        if (due === undefined) break;
        const [id, timer] = due;
        now = Math.max(now, timer.at);
        if (timer.every > 0) timer.at = now + timer.every; else timers.delete(id);
        timer.fn();
      }
      now = Math.max(now, end);
    };
  })()`;

  it("re-locates a quiet page no more often than four times a locate's cost", async () => {
    const locates = await withPage(
      `<body>${BUTTON}</body>`,
      (page) =>
        page.evaluate(`(async () => {
          const m = globalThis[Symbol.for("oni.m")];
          const expr = { steps: ${JSON.stringify(GO)} };
          const first = await m.observe({ id: "a", expr, waitMs: 0 });
          globalThis.locates = 0;
          const waiting = m.observe({ id: "b", expr, sinceRev: first.rev, waitMs: 3000 });
          globalThis.advance(3000);
          const result = await waiting;
          if (result.unchanged !== true) throw new Error("the page changed");
          return globalThis.locates;
        })()`) as Promise<number>,
      { before: FAKE_TIME },
    );
    // A 50 ms locate, then 200 ms idle: 3000 ms holds 12, where the 100 ms backstop alone ran 29.
    expect(locates).toBeLessThanOrEqual(13);
    expect(locates).toBeGreaterThan(0);
  });
});
