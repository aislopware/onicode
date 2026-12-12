// oxlint-disable effecttsgo/global-json-in-effect -- Results are the world's plain JSON, shown as text.
/**
 * A run_code script's `browser.*` ops, answered from the case's world as `browserDriver.ts`
 * answers obu's own tools, on the same driver state. Locator and `expect` ops run Onicode's
 * locator engine over a tree built from the world's page HTML, on a virtual clock, so a locator
 * that matches nothing fails with Onicode's error at once instead of after its real timeout.
 */
import { type ImageRef, type OniError, oniError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeURL from "node:url";

import { renderHtmlPng, renderUrlPng } from "./screenRender.ts";
import { predicateOf, toTextMatch } from "../../apps/server/src/codeMode/ui/uiShared.ts";
import * as LocatorEngine from "../../packages/locator-engine/src/engine/LocatorEngine.ts";
import type { UiAction, UiDriver } from "../../packages/locator-engine/src/engine/UiDriver.ts";
import type {
  AriaRole,
  LocatorExpr,
  Step,
  UiNode,
} from "../../packages/locator-engine/src/expression.ts";
import {
  evaluate,
  makeObservation,
  MAX_OBSERVED_NODES,
  nearestNodes,
  validateExpr,
} from "../../packages/locator-engine/src/match.ts";
import { elementTextOf, normalizeWhiteSpace } from "../../packages/locator-engine/src/text.ts";
import { makeTreeView, type TreeNode } from "../../packages/locator-engine/src/tree/view.ts";
import {
  type BrowserDriverState,
  type BrowserDriverTarget,
  type BrowserDriverWorld,
  browserDriverResult,
  hostNote,
  pageHtml,
  renderedText,
} from "./browserDriver.ts";

/** A script error as the VM's OniError carries it. */
export interface ScriptError {
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
  readonly tool?: string;
  readonly hint?: string;
  readonly data?: unknown;
}

/**
 * `pixels` draws the image the value refers to, only if the script looks at it; `toMachine` maps a
 * world path to the machine's copy.
 */
export type OpOutcome =
  | {
      readonly value: unknown;
      readonly pixels?: (
        toMachine: (path: string) => string,
      ) => Effect.Effect<Uint8Array | undefined>;
    }
  | { readonly error: ScriptError };

/** One `browser.*` op: its outcome, and the obu call it stands in for, as graders read calls. */
export interface BrowserOpAnswer {
  readonly outcome: OpOutcome;
  /** The obu tool that does what the op did: `act`, `see`, `state` or `vision`. */
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly text: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const scriptError = (error: OniError): ScriptError => ({
  code: error.code,
  message: error.message,
  ...(error.reason === undefined ? {} : { reason: error.reason }),
  ...(error.tool === undefined ? {} : { tool: error.tool }),
  ...(error.hint === undefined ? {} : { hint: error.hint }),
  ...(error.data === undefined ? {} : { data: error.data }),
});

const VOID = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
// Their content is never page text.
const RAW = new Set(["script", "style", "head", "title", "template", "noscript"]);
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const decode = (text: string) =>
  text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) =>
    name.startsWith("#x") || name.startsWith("#X")
      ? String.fromCodePoint(Number.parseInt(name.slice(2), 16))
      : name.startsWith("#")
        ? String.fromCodePoint(Number(name.slice(1)))
        : (ENTITIES[name.toLowerCase()] ?? entity),
  );

interface Element {
  readonly tag: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly parent: number;
  /** Child element indexes and text runs, in order. */
  readonly kids: Array<number | string>;
}

const TAG =
  /<!--[\s\S]*?-->|<![^>]*>|<\/([a-z][\w-]*)\s*>|<([a-z][\w-]*)([^>]*?)(\/?)>|([^<]+)|</gi;
const ATTR = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/** Elements in document order under one `#document` root, which no close tag pops. */
const parseHtml = (html: string): ReadonlyArray<Element> => {
  const elements: Array<Element> = [{ tag: "#document", attrs: new Map(), parent: -1, kids: [] }];
  const open: Array<number> = [0];
  TAG.lastIndex = 0;
  for (let match = TAG.exec(html); match !== null; match = TAG.exec(html)) {
    const [, close, tag, rawAttrs = "", selfClosing, text] = match;
    if (text !== undefined || match[0] === "<") {
      elements[open.at(-1)!]!.kids.push(decode(text ?? "<"));
      continue;
    }
    if (close !== undefined) {
      const at = open.findLastIndex((index) => elements[index]?.tag === close.toLowerCase());
      if (at > 0) open.length = at;
      continue;
    }
    if (tag === undefined) continue;
    const name = tag.toLowerCase();
    if (RAW.has(name)) {
      const end = html.toLowerCase().indexOf(`</${name}`, TAG.lastIndex);
      TAG.lastIndex = end < 0 ? html.length : html.indexOf(">", end) + 1 || html.length;
      continue;
    }
    const attrs = new Map<string, string>();
    ATTR.lastIndex = 0;
    for (let attr = ATTR.exec(rawAttrs); attr !== null; attr = ATTR.exec(rawAttrs)) {
      attrs.set(attr[1]!.toLowerCase(), decode(attr[2] ?? attr[3] ?? attr[4] ?? ""));
    }
    const parent = open.at(-1)!;
    elements.push({ tag: name, attrs, parent, kids: [] });
    const index = elements.length - 1;
    elements[parent]!.kids.push(index);
    if (selfClosing !== "/" && !VOID.has(name)) open.push(index);
  }
  return elements;
};

const HEADING = /^h([1-6])$/;
const IMPLICIT_ROLES: Readonly<Record<string, AriaRole>> = {
  article: "article",
  aside: "complementary",
  button: "button",
  dialog: "dialog",
  footer: "contentinfo",
  form: "form",
  header: "banner",
  hr: "separator",
  li: "listitem",
  main: "main",
  nav: "navigation",
  ol: "list",
  option: "option",
  p: "paragraph",
  progress: "progressbar",
  select: "combobox",
  table: "table",
  td: "cell",
  textarea: "textbox",
  th: "columnheader",
  tr: "row",
  ul: "list",
};
const INPUT_ROLES: Readonly<Record<string, AriaRole>> = {
  button: "button",
  checkbox: "checkbox",
  radio: "radio",
  range: "slider",
  reset: "button",
  search: "searchbox",
  submit: "button",
};
// Roles whose accessible name comes from their content.
const NAME_FROM_CONTENT = new Set<string>(
  "button cell checkbox columnheader heading link menuitem option radio row rowheader switch tab tooltip".split(
    " ",
  ),
);

const roleOf = (element: Element): AriaRole | "" => {
  const explicit = element.attrs.get("role")?.trim().split(/\s+/)[0];
  if (explicit) return explicit as AriaRole;
  const { tag, attrs } = element;
  if (HEADING.test(tag)) return "heading";
  if (tag === "a") return attrs.has("href") ? "link" : "";
  if (tag === "img") return attrs.get("alt") === "" ? "presentation" : "img";
  if (tag === "section") return attrs.has("aria-label") ? "region" : "";
  if (tag === "input") {
    const type = attrs.get("type")?.toLowerCase() ?? "text";
    return type === "hidden" ? "" : (INPUT_ROLES[type] ?? "textbox");
  }
  return IMPLICIT_ROLES[tag] ?? "";
};

/** The world's page as the tree Onicode's locator engine reads, with `css` for the browser. */
const pageTree = (html: string) => {
  const elements = parseHtml(html);
  const text = (index: number): string =>
    (elements[index]?.kids ?? [])
      .map((kid) => (typeof kid === "string" ? kid : text(kid)))
      .join("");
  const byId = new Map(
    elements.flatMap((element, index) => {
      const id = element.attrs.get("id");
      return id === undefined ? [] : [[id, index] as const];
    }),
  );
  const labelOf = (index: number) => {
    const element = elements[index]!;
    const id = element.attrs.get("id");
    const forIt = elements.findIndex(
      (candidate) =>
        candidate.tag === "label" && id !== undefined && candidate.attrs.get("for") === id,
    );
    if (forIt >= 0) return text(forIt);
    for (let up = element.parent; up >= 0; up = elements[up]!.parent) {
      if (elements[up]!.tag === "label") return text(up);
    }
    return undefined;
  };
  const visible: Array<boolean> = [];
  const nodes = elements.map((element, index): TreeNode => {
    const { tag, attrs } = element;
    const role = roleOf(element);
    const style = attrs.get("style") ?? "";
    visible[index] =
      (element.parent < 0 || visible[element.parent] === true) &&
      !attrs.has("hidden") &&
      !/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style) &&
      !(tag === "input" && attrs.get("type")?.toLowerCase() === "hidden");
    const labelled = attrs.get("aria-labelledby");
    const name = normalizeWhiteSpace(
      attrs.get("aria-label") ??
        (labelled === undefined
          ? undefined
          : labelled
              .split(/\s+/)
              .map((id) => (byId.has(id) ? text(byId.get(id)!) : ""))
              .join(" ")) ??
        (tag === "img" ? attrs.get("alt") : undefined) ??
        (["input", "textarea", "select"].includes(tag) ? labelOf(index) : undefined) ??
        (NAME_FROM_CONTENT.has(role) ? text(index) : undefined) ??
        attrs.get("title") ??
        attrs.get("placeholder") ??
        "",
    );
    const level = HEADING.exec(tag)?.[1];
    const checkable = role === "checkbox" || role === "radio";
    const editable =
      (tag === "input" && !checkable && role !== "button") ||
      tag === "textarea" ||
      attrs.get("contenteditable") === "true";
    const value = tag === "textarea" ? text(index) : attrs.get("value");
    return {
      h: String(index),
      parent: element.parent,
      role,
      name,
      ownText: element.kids.filter((kid) => typeof kid === "string").join(""),
      ...(value === undefined ? {} : { value }),
      ...(attrs.has("placeholder") ? { placeholder: attrs.get("placeholder")! } : {}),
      ...(attrs.has("data-testid") ? { testId: attrs.get("data-testid")! } : {}),
      ...(checkable ? { checked: attrs.has("checked") } : {}),
      ...(level === undefined ? {} : { level: Number(level) }),
      disabled: attrs.has("disabled"),
      visible: visible[index]!,
      editable,
      hidden: !visible[index] || attrs.get("aria-hidden") === "true",
      box: [0, index * 24, 1280, 24],
    };
  });
  const tree = makeTreeView(nodes);
  // DOM text: every text run under the element, as `textContent` reads it.
  const textOf = (index: number) => elementTextOf(text(index));
  const matchesCompound = (index: number, compound: string) => {
    const element = elements[index];
    if (element === undefined || element.tag === "#document") return false;
    const parts = compound.match(/^[a-z*][\w-]*|[#.][\w-]+|\[[^\]]+\]/gi) ?? [];
    if (parts.join("") !== compound) throw new Error(`Unsupported CSS selector: ${compound}`);
    return parts.every((part) => {
      if (part.startsWith("#")) return element.attrs.get("id") === part.slice(1);
      if (part.startsWith(".")) {
        return (element.attrs.get("class") ?? "").split(/\s+/).includes(part.slice(1));
      }
      if (part.startsWith("[")) {
        const [, key = "", value] =
          /^\[\s*([^\s=~^$*|]+)\s*(?:=\s*["']?([^"'\]]*)["']?)?\s*\]$/.exec(part) ?? [];
        return value === undefined
          ? element.attrs.has(key.toLowerCase())
          : element.attrs.get(key.toLowerCase()) === value;
      }
      return part === "*" || element.tag === part.toLowerCase();
    });
  };
  const matchesSelector = (index: number, selector: string) => {
    const chain = selector
      .trim()
      .replace(/\s*>\s*/g, " > ")
      .split(/\s+/);
    const test = (at: number, end: number): boolean => {
      if (!matchesCompound(at, chain[end]!)) return false;
      if (end === 0) return true;
      const child = chain[end - 1] === ">";
      const next = child ? end - 2 : end - 1;
      if (next < 0) throw new Error(`Unsupported CSS selector: ${selector}`);
      for (let up = elements[at]!.parent; up >= 0; up = elements[up]!.parent) {
        if (test(up, next)) return true;
        if (child) return false;
      }
      return false;
    };
    return test(index, chain.length - 1);
  };
  const view = {
    ...tree,
    text: textOf,
    textChildren: function* (index: number) {
      for (const kid of elements[index]?.kids ?? []) if (typeof kid === "number") yield textOf(kid);
    },
    css: function* (scope: number | null, selector: string) {
      const alternatives = selector.split(",").filter((part) => part.trim() !== "");
      for (const index of tree.elements(scope)) {
        if (alternatives.some((part) => matchesSelector(index, part))) yield index;
      }
    },
  };
  const toUiNode = (index: number): UiNode => ({
    ...tree.toUiNode(index),
    text: textOf(index).normalized,
  });
  return {
    view,
    textAt: (h: string) => text(Number(h)),
    innerTextAt: (h: string) =>
      renderedText<number | string>(Number(h), {
        tag: (node) => (typeof node === "string" ? undefined : elements[node]!.tag),
        text: (node) => (typeof node === "string" ? node : ""),
        kids: (node) => (typeof node === "string" ? [] : elements[node]!.kids),
        hidden: (node) => typeof node === "number" && !visible[node],
      }),
    node: (h: string) => nodes[Number(h)],
    locate: (expr: LocatorExpr, nearest: boolean) => {
      const invalid = validateExpr(expr, "browser");
      if (invalid !== undefined) return { invalid };
      const matches = evaluate(view, expr);
      return makeObservation({
        total: matches.length,
        nodes: matches.slice(0, MAX_OBSERVED_NODES).map(toUiNode),
        ...(nearest && matches.length === 0 ? { nearest: nearestNodes(view, expr) } : {}),
      });
    },
  };
};

const TAB = "tab-1";
const SHOT_SIZE = /^(\d+)x(\d+)(?:@([\d.]+))?$/i;
let shots = 0;

/** An ImageRef for a capture of `width` x `height`, as Onicode's media store hands one out. */
export const imageRef = (width: number, height: number, mimeType = "image/png"): ImageRef => {
  shots++;
  return {
    id: `img-eval-${shots}`,
    mimeType,
    width,
    height,
    bytes: Math.round((width * height) / 10),
    sha256: shots.toString(16).padStart(64, "0"),
  };
};

const shotOf = (args: Readonly<Record<string, unknown>>, mimeType?: string) => {
  const size = SHOT_SIZE.exec(typeof args.size === "string" ? args.size : "");
  const scale = Number(size?.[3] ?? 1);
  return imageRef(
    Number(size?.[1] ?? 1280) * scale,
    (args.full === true ? 4200 : Number(size?.[2] ?? 800)) * scale,
    mimeType,
  );
};

const titleOf = (html: string | undefined) =>
  normalizeWhiteSpace(decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html ?? "")?.[1] ?? ""));

/** Runs locator and `expect` effects on a clock that jumps ahead whenever they wait. */
const virtualClock = (start: number): Clock.Clock => {
  let now = start;
  return {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    sleep: (duration) =>
      Effect.sync(() => {
        now += Duration.toMillis(duration);
      }),
  };
};

/**
 * The engine's port over the world's current page. The page never changes, so an observe that
 * would wait for a change only moves the clock on.
 */
const uiDriver = (html: string | undefined): UiDriver => {
  const tree = pageTree(html ?? "");
  return {
    observe: Effect.fn("evaluateMcpToolUse.browserObserve")(function* (
      expr: LocatorExpr,
      options: Parameters<UiDriver["observe"]>[1],
    ) {
      const observation = tree.locate(expr, options.nearest === true);
      if ("invalid" in observation) {
        return yield* oniError("invalid_arguments", observation.invalid, {
          reason: "bad_locator",
        });
      }
      if (options.sinceRev !== observation.rev) return observation;
      yield* Effect.sleep(options.waitMs);
      return { rev: observation.rev, unchanged: true as const };
    }),
    perform: (_expr, _h, action: UiAction, args) =>
      Effect.succeed(
        action === "selectOption" && isRecord(args) && Array.isArray(args.values)
          ? {
              readback: args.values.map((value: unknown) =>
                isRecord(value) && typeof value.s === "string" ? value.s : String(value),
              ),
            }
          : {},
      ),
    read: (h, what) =>
      Effect.sync(() => {
        const node = tree.node(h);
        switch (what) {
          case "textContent":
            return tree.textAt(h);
          case "innerText":
            return tree.innerTextAt(h);
          case "inputValue":
            return node?.value ?? "";
          case "checked":
            return node?.checked === true;
          case "boundingBox": {
            const [x, y, width, height] = node?.box ?? [0, 0, 0, 0];
            return { x, y, width, height };
          }
        }
      }),
    screenshot: (target) =>
      Effect.succeed(
        target.h === undefined
          ? imageRef(1280, target.fullPage === true ? 4200 : 800)
          : imageRef(1280, 24),
      ),
    withSurfaceLane: (_root, effect) => effect,
    withWaitsLane: (effect) => effect,
  };
};

const SEE_REFUSED = ["url", "block", "clear"];
const VISION_REFUSED = ["url", "path"];
const VISION_FORMATS: Readonly<Record<string, string>> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

const isLocatorRead = (op: string) =>
  op.startsWith("browser.locator.") && op.slice("browser.locator.".length) in READS;

const READS: Readonly<Record<string, true>> = {
  textContent: true,
  innerText: true,
  allTextContents: true,
  inputValue: true,
  isChecked: true,
  isEnabled: true,
  isVisible: true,
  count: true,
  all: true,
  boundingBox: true,
};

const STATE_OPS = new Set([
  "browser.info",
  "browser.tabs",
  "browser.page.url",
  "browser.page.title",
]);

/**
 * The obu tool an op stands in for by what it does, not its permission rule (`directEquivalent`
 * files a page screenshot under `state`): a capture is `vision`, a read or assertion `see`.
 */
const obuToolOf = (op: string) =>
  op.endsWith(".screenshot") || op === "browser.obu.vision"
    ? "vision"
    : STATE_OPS.has(op) || op === "browser.obu.state" || op === "browser.obu.setState"
      ? "state"
      : op === "browser.obu.see" || op.startsWith("browser.expect.") || isLocatorRead(op)
        ? "see"
        : "act";

const timeoutOf = (args: ReadonlyArray<unknown>) => {
  for (const arg of args) {
    if (isRecord(arg) && typeof arg.timeout === "number") return { timeoutMs: arg.timeout };
  }
  return {};
};

/** obu's `perform` arguments for an action, as Onicode's browser runs build them. */
const performArgs = (verb: string, args: ReadonlyArray<unknown>) => {
  const [first] = args;
  switch (verb) {
    case "fill":
      return { value: first };
    case "pressSequentially":
      return { text: first };
    case "press":
      return { key: first };
    case "selectOption":
      return {
        values: (Array.isArray(first) ? first : [first]).map((value) =>
          toTextMatch(value as Parameters<typeof toTextMatch>[0]),
        ),
      };
    case "setInputFiles":
      return { files: Array.isArray(first) ? first : [first] };
    default:
      return {};
  }
};

const EVALUATE_RESULT_CAP = 1024 * 1024;
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Answers one `browser.*` op. `input` is what the VM sent: `{ root, args }` for page ops,
 * `{ expr, args }` for locators, `{ expr, not, args }` for `expect`, `{ args }` for the root's.
 */
export const answerBrowserOp = Effect.fn("evaluateMcpToolUse.answerBrowserOp")(function* (
  state: BrowserDriverState,
  target: BrowserDriverTarget,
  op: string,
  input: unknown,
  world: BrowserDriverWorld,
) {
  const fields = isRecord(input) ? input : {};
  const args = Array.isArray(fields.args) ? (fields.args as ReadonlyArray<unknown>) : [];
  const options = isRecord(args[0]) ? args[0] : {};
  const tool = obuToolOf(op);
  const ok = (value: unknown, text: string, call: Readonly<Record<string, unknown>> = {}) =>
    ({ outcome: { value }, tool, input: { op, ...call }, text }) satisfies BrowserOpAnswer;
  /** A capture of the page the tab shows now, drawn by Chromium when the script looks at it. */
  const shot = (
    value: unknown,
    ref: ImageRef,
    text: string,
    call: Readonly<Record<string, unknown>>,
  ) => {
    const url = state.url;
    const html = url === undefined ? undefined : pageHtml(world, url);
    const size = { width: ref.width ?? 1280, height: ref.height ?? 800 };
    return {
      ...ok(value, text, call),
      outcome: {
        value,
        pixels: (toMachine: (path: string) => string) =>
          html !== undefined
            ? renderHtmlPng(html, size)
            : url !== undefined && /^(?:file|https?):/.test(url)
              ? renderUrlPng(
                  url.startsWith("file:")
                    ? NodeURL.pathToFileURL(toMachine(NodeURL.fileURLToPath(url))).href +
                        (new URL(url).search ?? "")
                    : url,
                  size,
                )
              : Effect.undefined,
      },
    } satisfies BrowserOpAnswer;
  };
  const failed = (error: OniError, call: Readonly<Record<string, unknown>> = {}) =>
    ({
      outcome: { error: scriptError(error) },
      tool,
      input: { op, ...call },
      text: error.message,
    }) satisfies BrowserOpAnswer;
  /** What obu's own tool would show for the same request, on the shared driver state. */
  const obu = (tool: string, call: Readonly<Record<string, unknown>>) =>
    browserDriverResult(state, target, tool, call, world);
  const obuFailure = (text: string) =>
    oniError("upstream_error", text.replace(/^[\s\S]*?✗ error: /, ""), {
      data: { driverCode: "TOOL_ERROR" },
    });
  const page = () => ({
    url: state.url ?? "about:blank",
    title: titleOf(state.url === undefined ? undefined : pageHtml(world, state.url)),
  });
  const refused = (tool: string, keys: ReadonlyArray<string>) => {
    const key = keys.find((name) => options[name] !== undefined);
    return key === undefined
      ? undefined
      : oniError("invalid_arguments", `browser.obu.${tool} does not take ${key}.`, {
          reason: "unsupported_argument",
        });
  };
  const navigate = Effect.fnUntraced(function* (call: Readonly<Record<string, unknown>>) {
    const result = yield* obu("act", call);
    return result.isError ? failed(obuFailure(result.text), call) : ok(page(), result.text, call);
  });

  switch (op) {
    case "browser.info": {
      const value = { target, note: hostNote(target) };
      return ok(value, JSON.stringify(value));
    }
    case "browser.tabs": {
      const value = [{ id: TAB, ...page(), active: true }];
      return ok(value, JSON.stringify(value));
    }
    case "browser.newPage": {
      // One tab: obu's state has one page, which a new tab's URL replaces.
      if (typeof args[0] !== "string") return ok({ tab: TAB }, `ok: tab ${TAB}`);
      const opened = yield* navigate({ action: "navigate", url: args[0] });
      return "error" in opened.outcome ? opened : { ...opened, outcome: { value: { tab: TAB } } };
    }
    case "browser.page.goto":
      return yield* navigate({ action: "navigate", url: String(args[0] ?? "") });
    case "browser.page.reload":
    case "browser.page.goBack":
    case "browser.page.goForward":
      return yield* navigate({ action: op.slice("browser.page.".length) });
    case "browser.page.url":
      return ok(page().url, page().url);
    case "browser.page.title":
      return ok(page().title, page().title);
    case "browser.page.close":
    case "browser.page.setDialogPolicy": {
      const call = { action: op === "browser.page.close" ? "close" : "dialog" };
      return ok(null, (yield* obu("act", call)).text, call);
    }
    case "browser.page.screenshot": {
      const call = options.fullPage === true ? { full: true } : {};
      const mimeType = options.type === "jpeg" ? "image/jpeg" : "image/png";
      const ref = shotOf(call, mimeType);
      return shot(ref, ref, (yield* obu("vision", call)).text, call);
    }
    case "browser.obu.see": {
      const refusal = refused("see", SEE_REFUSED);
      if (refusal !== undefined) return failed(refusal, options);
      const result = yield* obu("see", options);
      return result.isError
        ? failed(obuFailure(result.text), options)
        : ok({ text: result.text, images: [] }, result.text, options);
    }
    case "browser.obu.vision": {
      const refusal = refused("vision", VISION_REFUSED);
      if (refusal !== undefined) return failed(refusal, options);
      const format = options.format ?? "png";
      const mimeType = typeof format === "string" ? VISION_FORMATS[format] : undefined;
      if (mimeType === undefined) {
        return failed(
          oniError(
            "invalid_arguments",
            `browser.obu.vision does not write ${String(format)} images.`,
            {
              reason: "unsupported_argument",
            },
          ),
          options,
        );
      }
      const result = yield* obu("vision", options);
      return result.isError
        ? failed(obuFailure(result.text), options)
        : (() => {
            const ref = shotOf(options, mimeType);
            return shot({ text: result.text, images: [ref] }, ref, result.text, options);
          })();
    }
    case "browser.obu.state":
    case "browser.obu.setState": {
      const result = yield* obu("state", options);
      return result.isError
        ? failed(obuFailure(result.text), options)
        : ok({ text: result.text, images: [] }, result.text, options);
    }
    case "browser.obu.evaluate": {
      const js = String(args[0] ?? "");
      if (js.length === 0) return ok(null, "null", { action: "eval", js: "" });
      if (js.length > EVALUATE_RESULT_CAP) {
        return failed(
          oniError("invalid_arguments", "browser.obu.evaluate code exceeds 1 MiB.", {
            reason: "unsupported_argument",
          }),
          { action: "eval", js },
        );
      }
      const call = { action: "eval", js, format: "json" };
      const result = yield* obu("act", call);
      if (result.isError) return failed(obuFailure(result.text), call);
      // Matches @onicode/obu-core's ObuEvaluate ({ value, notes }) contract: clean JSON value,
      // 1 MiB cap, never wrapped in legacy `{ data, note }` or 8 KB artifact chunks.
      const body = result.text.replace(`note: ${hostNote(target)}\n`, "").trim();
      if (Buffer.byteLength(body, "utf8") > EVALUATE_RESULT_CAP) {
        return failed(
          oniError("result_too_large", "evaluate result exceeds 1 MiB.", {
            data: { driverCode: "RESULT_TOO_LARGE", dispatched: "yes" },
          }),
          call,
        );
      }
      const parsed =
        body === "" || body === "undefined"
          ? null
          : Option.getOrElse(decodeJsonText(body), () => result.text);
      const value =
        isRecord(parsed) && "value" in parsed && Array.isArray(parsed.notes)
          ? parsed.value
          : parsed;
      return ok(value, result.text, call);
    }
  }

  if (op.startsWith("browser.page.keyboard.")) {
    const call = { action: op.slice("browser.page.keyboard.".length), key: String(args[0] ?? "") };
    return ok(null, (yield* obu("act", call)).text, call);
  }

  // Locators and `expect`: the engine over the page as it is now.
  const scriptExpr = isRecord(fields.expr) ? fields.expr : undefined;
  if (scriptExpr === undefined || !Array.isArray(scriptExpr.steps)) {
    return failed(oniError("internal", `${op} has no implementation.`, { tool: op }));
  }
  const expr: LocatorExpr = {
    surface: "browser",
    root: { kind: "page", threadId: "eval", tab: TAB },
    steps: scriptExpr.steps as ReadonlyArray<Step<LocatorExpr>>,
  };
  const call = { locator: scriptExpr.steps, args };
  const driver = uiDriver(state.url === undefined ? undefined : pageHtml(world, state.url));
  const [kind, verb = ""] = op.slice("browser.".length).split(".");
  const run =
    kind === "expect"
      ? Effect.gen(function* () {
          const { predicate, options: waits } = predicateOf(
            verb as Parameters<typeof predicateOf>[0],
            args,
          );
          const timeout =
            isRecord(waits) && typeof waits.timeout === "number" ? waits.timeout : undefined;
          yield* LocatorEngine.make.expect(driver, expr, predicate, {
            ...(timeout === undefined ? {} : { timeoutMs: timeout }),
            not: fields.not === true,
          });
          return null;
        })
      : verb === "screenshot"
        ? LocatorEngine.make.screenshot(driver, expr)
        : verb in READS
          ? LocatorEngine.make.read(driver, expr, verb as LocatorEngine.ReadKind)
          : LocatorEngine.make
              .act(driver, expr, verb as UiAction, performArgs(verb, args), timeoutOf(args))
              .pipe(Effect.map((value) => ({ value, dialog: null })));
  const clock = virtualClock(yield* Clock.currentTimeMillis);
  const result = yield* run.pipe(Effect.provideService(Clock.Clock, clock), Effect.result);
  if (result._tag === "Failure") return failed(result.failure, call);
  const value = result.success;
  // A read shows what the page holds; an action is the `act` obu would have run.
  const text =
    kind === "expect"
      ? `passed: ${verb}`
      : verb === "screenshot"
        ? (yield* obu("vision", {})).text
        : verb in READS
          ? typeof value === "string"
            ? value
            : JSON.stringify(value)
          : (yield* obu("act", { action: verb })).text;
  return ok(value, text, call);
});
