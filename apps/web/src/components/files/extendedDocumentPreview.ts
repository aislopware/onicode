import { pipe } from "effect/Function";
import { IMAGE_DIMENSIONS_HEADER_BYTES } from "@onicode/shared/imageDimensions";
import { notebookOutputGroups, notebookStreamText } from "@onicode/shared/notebookOutput";
import { decodeHTMLAttribute } from "entities";
import { terminalOutputPlainText } from "@onicode/shared/terminalOutput";

import { base64Bytes } from "../../lib/base64";
import { officeXmlDecoder, type OfficeArchive } from "./officeArchive";
import { type OfficeWorkerResult, type NotebookCell } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";
import { isSignedNumberDisplay } from "./office/sheet-cells";
import {
  archivePath,
  escape,
  find,
  imageFits,
  parseXml,
  repeat,
  text,
  type XmlNode,
} from "./documentPreviewXml";

const TABLE_PREVIEW_MAX_ROWS = 500;
const TABLE_PREVIEW_MAX_COLUMNS = 50;
// Window-title (OSC) controls, ended by BEL or 7- or 8-bit ST; terminalOutputPlainText strips only CSI.
const NOTEBOOK_OSC_PATTERN =
  /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c\u009d]*(?:\u0007|\u001b\\|\u009c)/gu;
const notebookPlainText = (text: string) =>
  terminalOutputPlainText(text.replaceAll(NOTEBOOK_OSC_PATTERN, ""));

function base64ImageFits(base64: string) {
  if (
    !/^[a-z\d+/]*={0,2}$/i.test(base64) ||
    base64.length % 4 === 1 ||
    (base64.endsWith("=") && base64.length % 4 !== 0)
  )
    return false;
  const prefix = base64.slice(0, 4 * Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3));
  const header = base64Bytes(prefix);
  if (imageFits(header)) return true;
  // A JPEG frame header can follow any amount of metadata, past the prefix.
  return (
    prefix.length < base64.length &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    imageFits(base64Bytes(base64))
  );
}
function htmlImagesFit(html: string) {
  // HTML attribute entities can obscure a data URL until the client parses it.
  for (const match of decodeHTMLAttribute(html).matchAll(
    /(?<=[\t\n\f\r "'/])src[\t\n\f\r ]*=[\t\n\f\r ]*(["'])[\t\n\f\r ]*data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/\t\n\f\r ]*(?:=[\t\n\f\r ]*){0,2})\1|data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/]*={0,2})/gi,
  ))
    if (!base64ImageFits(match[2]?.replaceAll(/[\t\n\f\r ]/g, "") ?? match[3]!)) return false;
  return true;
}
async function imageData(archive: OfficeArchive, path: string | null): Promise<string> {
  if (!path) return "";
  const mime = (
    { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp" } as Record<string, string>
  )[path.split(".").at(-1)?.toLowerCase() ?? ""];
  const bytes = archive.get(path);
  if (!mime || typeof bytes !== "object") return "";
  if (bytes.length > 4 * 1024 * 1024 || !imageFits(bytes)) return "";
  reserveMarkup(4 * Math.ceil(bytes.length / 3) + 100);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return `data:image/${mime};base64,${btoa(binary)}`;
}
let markupBytes = 0;
const odfNotes: string[] = [];
let odfSlide = 0;
let odfPageName = "";
// Impress marks a layer hidden on screen once in styles.xml; its objects only name the layer.
let odfHiddenLayers = new Set<string>();
function reserveMarkup(size: number) {
  markupBytes += size;
  if (markupBytes > 16 * 1024 * 1024) throw new PreviewError({ code: "rendered-too-large" });
}
function boundedMarkup(value: string): string {
  reserveMarkup(value.length);
  return value;
}
function odfListStart(node: XmlNode | undefined): number | undefined {
  const start = node?.attrs["text:start-value"]?.trim();
  if (!start || !/^[+-]?\d+$/.test(start)) return undefined;
  const value = Number(start);
  return value >= 0 && value <= 2_147_483_647 ? value : undefined;
}
const odfMarkerlessItem = (item: XmlNode) =>
  item.name === "text:list-item" &&
  item.children.some((child) => child.name === "text:list") &&
  !item.children.some((child) => child.name === "text:p" || child.name === "text:h");
// Writer hides text whose style sets text:display="none" (paragraph styles hide their paragraph),
// and Calc hides a sheet whose table style sets table:display="false". A style without the flag
// inherits from its parent, a common style per ODF 1.3 Part 3 §19.510; a span whose styles set
// nothing inherits from the enclosing span.
function odfStyleHidden(
  styles: Map<string, XmlNode>,
  family: "text" | "paragraph" | "table",
  name = "",
): boolean | undefined {
  const [properties, attribute, hidden] =
    family === "table"
      ? ["style:table-properties", "table:display", "false"]
      : ["style:text-properties", "text:display", "none"];
  let style = styles.get(`auto\n${family}\n${name}`) ?? styles.get(`common\n${family}\n${name}`);
  for (const seen = new Set<XmlNode>(); style && !seen.has(style);) {
    seen.add(style);
    const display = find(style, properties)[0]?.attrs[attribute]?.trim();
    if (display === hidden || display === "true") return display === hidden;
    style = styles.get(`common\n${family}\n${style.attrs["style:parent-style-name"] ?? ""}`);
  }
  return undefined;
}
// Common styles live in styles.xml; a bad part only loses numbering and hidden content.
function odfStylesRoot(archive: OfficeArchive): XmlNode | null {
  const styles = archive.get("styles.xml");
  try {
    if (styles?.length)
      return parseXml(
        typeof styles === "string" ? styles : officeXmlDecoder(styles).decode(styles),
      );
  } catch (cause) {
    if (!isPreviewError(cause) && !(cause instanceof RangeError)) throw cause;
  }
  return null;
}
function odfCommonStyles(archive: OfficeArchive): XmlNode[] {
  const stylesRoot = odfStylesRoot(archive);
  return stylesRoot ? find(stylesRoot, "office:styles") : [];
}
function addOdfStyles(
  styles: Map<string, XmlNode>,
  common: XmlNode[],
  root: XmlNode,
  families: readonly string[],
) {
  for (const [prefix, part] of [
    ...common.map((part) => ["common", part] as const),
    ["auto", root] as const,
  ])
    for (const style of find(part, "style:style", "office:body")) {
      const family = style.attrs["style:family"] ?? "";
      if (families.includes(family) && style.attrs["style:name"])
        styles.set(`${prefix}\n${family}\n${style.attrs["style:name"]}`, style);
    }
}
// Writer saves bold, italic, underline and strikethrough as character or paragraph style properties, like RTF's \b, \i, \ul and \strike.
// Impress keeps a shape's text formatting in its drawing (graphic) style, such as the bold Shapes style,
// and a placeholder's in its presentation style, whose bullet list has text properties of its own.
function odfStyleMarks(
  styles: Map<string, XmlNode>,
  family: "text" | "paragraph" | "graphic" | "presentation",
  name = "",
) {
  const found: Partial<Record<string, string>> = {};
  let style = styles.get(`auto\n${family}\n${name}`) ?? styles.get(`common\n${family}\n${name}`);
  for (const seen = new Set<XmlNode>(); style && !seen.has(style);) {
    seen.add(style);
    const properties = find(style, "style:text-properties", "text:list-style")[0]?.attrs ?? {};
    for (const key of [
      "fo:font-weight",
      "fo:font-style",
      "style:text-underline-style",
      "style:text-line-through-style",
      "style:text-position",
    ])
      found[key] ??= properties[key]?.trim();
    style = styles.get(`common\n${family}\n${style.attrs["style:parent-style-name"] ?? ""}`);
  }
  // Writer saves raised and lowered text as "super", "sub" or a signed percentage; "0%" is baseline.
  const position = found["style:text-position"];
  const raised = position?.startsWith("super")
    ? 1
    : position?.startsWith("sub")
      ? -1
      : Math.sign(parseFloat(position ?? "") || 0);
  const script: "sup" | "sub" | null | undefined =
    position === undefined ? undefined : raised > 0 ? "sup" : raised < 0 ? "sub" : null;
  const on = (key: string) => !!found[key] && found[key] !== "none" && found[key] !== "normal";
  const marks = [
    ...(/^(?:bold|[6-9]00)$/.test(found["fo:font-weight"] ?? "") ? ["strong"] : []),
    ...(on("fo:font-style") ? ["em"] : []),
    ...(on("style:text-underline-style") ? ["u"] : []),
    ...(on("style:text-line-through-style") ? ["s"] : []),
  ];
  return {
    marks,
    script,
    normalWeight: /^(?:normal|400)$/.test(found["fo:font-weight"] ?? ""),
    normalStyle: found["fo:font-style"] === "normal",
    off: (["u", "s"] as const).filter(
      (mark) =>
        found[mark === "u" ? "style:text-underline-style" : "style:text-line-through-style"] ===
        "none",
    ),
  };
}
// Writer recomputes hidden-text and hidden-paragraph fields from text:condition on load and ignores
// the saved text:is-hidden, so only a literal condition can be decided here; others stay undecided.
function odfFieldHidden(field: XmlNode): boolean | undefined {
  const condition = (field.attrs["text:condition"] ?? "")
    .trim()
    .replace(/^ooow:/, "")
    .trim();
  if (!condition || /^false$/i.test(condition)) return false;
  if (/^true$/i.test(condition)) return true;
  return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(condition) ? Number(condition) !== 0 : undefined;
}
// A frame or note anchored in a paragraph holds its own paragraphs, whose fields do not hide this one.
function odfParagraphHidden(paragraph: XmlNode): boolean {
  const ownFields = (parent: XmlNode): XmlNode[] =>
    parent.children.flatMap((child) =>
      child.name === "text:hidden-paragraph"
        ? [child]
        : child.name === "text:p" || child.name === "text:h"
          ? []
          : ownFields(child),
    );
  const fields = ownFields(paragraph);
  return fields.length > 0 && fields.every((field) => odfFieldHidden(field));
}
const odfSectionHidden = (node: XmlNode) =>
  node.name === "text:section" && node.attrs["text:display"]?.trim() === "none";
async function odfHtml(
  node: XmlNode,
  archive: OfficeArchive,
  listStyles: Map<string, XmlNode>,
  imageAlt = "",
  inRepeatedRow = false,
  list: [string, number] = ["", 0],
  orderedLevel?: XmlNode,
  listEnds = new Map<string, number>(),
  listIds = new Map<string, number>(),
  hidden = false,
  // Wraps text rather than the span, so an explicit baseline inside raised text can reset it.
  script: "sup" | "sub" | null = null,
  // CSS draws underline and strikethrough through every descendant, so they wrap text, letting a span turn them off.
  decorations: readonly ("u" | "s")[] = [],
): Promise<string> {
  const decorate = (value: string) =>
    decorations.reduceRight((inner, mark) => `<${mark}>${inner}</${mark}>`, value);
  // Impress saves slide fields as placeholders and shows an unnamed slide's "pageN" as "Slide N".
  const slideField = !odfSlide
    ? undefined
    : node.name === "text:page-number" && text(node) === "<number>"
      ? String(odfSlide)
      : (node.name === "loext:page-name" || node.name === "text:page-name") &&
          text(node) === "<slide-name>"
        ? odfPageName && odfPageName !== `page${odfSlide}`
          ? odfPageName
          : `Slide ${odfSlide}`
        : undefined;
  if (
    hidden &&
    (slideField !== undefined ||
      ["#text", "text:s", "text:tab", "text:line-break", "text:note", "draw:image"].includes(
        node.name,
      ))
  )
    return "";
  if (node.name === "#text" || slideField !== undefined)
    return pipe(
      slideField ?? text(node),
      escape,
      (value) => (value ? decorate(value) : value),
      (value) => (script && value ? `<${script}>${value}</${script}>` : value),
      boundedMarkup,
    );
  if (node.name === "text:s" || node.name === "text:tab") {
    const space =
      node.name === "text:tab" ? "&#9;" : " ".repeat(repeat(node.attrs["text:c"], 100, 0));
    return space && boundedMarkup(decorate(`<span data-odf-whitespace>${space}</span>`));
  }
  if (node.name === "text:line-break") return boundedMarkup("<br>");
  if (node.name === "text:hidden-text") {
    const value = node.attrs["text:string-value"];
    const fieldHidden = odfFieldHidden(node);
    if (fieldHidden) return "";
    if (fieldHidden === false && value !== undefined)
      return hidden ? "" : pipe(value, escape, decorate, boundedMarkup);
  }
  if ((node.name === "text:p" || node.name === "text:h") && odfParagraphHidden(node)) return "";
  if (node.name === "text:note") {
    const mark = `<sup>${escape(find(node, "text:note-citation", "text:note-body").map(text).join(""))}</sup>`;
    const [body] = find(node, "text:note-body");
    const html = body ? (await odfHtml(body, archive, listStyles)).trimStart() : "";
    const open = /^<p(?:\s[^>]*)?>/.exec(html);
    odfNotes.push(
      open
        ? `${open[0]}${boundedMarkup(mark)}${html.slice(open[0].length)}`
        : `${boundedMarkup(`<p>${mark}</p>`)}${html}`,
    );
    return boundedMarkup(decorate(mark));
  }
  if (node.name === "draw:image") {
    const src = await imageData(
      archive,
      archivePath("content.xml", node.attrs["xlink:href"] ?? ""),
    );
    return src ? `<img src="${src}" alt="${boundedMarkup(escape(imageAlt))}">` : "";
  }
  if (
    [
      "office:annotation",
      "presentation:notes",
      "svg:title",
      "svg:desc",
      "text:tracked-changes",
      "office:scripts",
      "draw:object",
      "draw:object-ole",
      "text:table-of-content-source",
      "text:illustration-index-source",
      "text:table-index-source",
      "text:object-index-source",
      "text:user-index-source",
      "text:alphabetical-index-source",
      "text:bibliography-source",
      "table:covered-table-cell",
    ].includes(node.name) ||
    odfSectionHidden(node) ||
    // LibreOffice marks objects hidden on screen "none", or "printer" when they still print.
    ["none", "printer"].includes(node.attrs["drawooo:display"]?.trim() ?? "") ||
    odfHiddenLayers.has(node.attrs["draw:layer"] ?? "")
  )
    return "";
  const childImageAlt =
    node.name === "draw:frame"
      ? ["svg:title", "svg:desc"]
          .map((name) => node.children.find((child) => child.name === name))
          .map((child) => (child ? text(child).trim() : ""))
          .filter(Boolean)
          .join(" ")
      : "";
  let children = "";
  const runs: [string, boolean][] = [];
  const paragraph = node.name === "text:p" || node.name === "text:h";
  const childHidden =
    node.name === "text:span" || paragraph
      ? (odfStyleHidden(
          listStyles,
          paragraph ? "paragraph" : "text",
          node.attrs["text:style-name"],
        ) ?? hidden)
      : hidden;
  const repeatedRow =
    node.name === "table:table-row"
      ? Number(node.attrs["table:number-rows-repeated"]) > 1
      : inRepeatedRow;
  // Sub-lists nest directly in list items; a list in a table cell, frame or note restarts at level 1.
  const nextList: [string, number] =
    node.name === "text:list"
      ? [node.attrs["text:style-name"] || list[0], list[1] + 1]
      : node.name === "text:list-item" || node.name === "text:list-header"
        ? list
        : ["", 0];
  const numberStyle =
    node.name === "text:list"
      ? listStyles
          .get(nextList[0])
          ?.children.find(
            (level) =>
              level.name === "text:list-level-style-number" &&
              level.attrs["text:level"] === String(nextList[1]) &&
              level.attrs["style:num-format"] !== undefined,
          )
      : undefined;
  const numberingLevel = numberStyle?.attrs["style:num-format"] ? numberStyle : undefined;
  // A list split by a paragraph continues the one it names, or the last one in its style and level.
  // Read before the children so a list nested inside this one cannot stand in for the one before it.
  const odpRun = "\nodp";
  const styleKey = `${nextList[0]}\n${nextList[1]}`;
  const odpList = odfSlide > 0 && node.name === "text:list" && nextList[1] === 1;
  const odpKey = `${odpRun}${["style:num-format", "style:num-prefix", "style:num-suffix"].map((name) => numberStyle?.attrs[name]).join("\n")}\n${odfListStart(numberStyle) ?? 1}`;
  const continueList = node.attrs["text:continue-list"];
  const continueNumbering = node.attrs["text:continue-numbering"];
  const continuedFrom = !numberingLevel
    ? undefined
    : continueList !== undefined
      ? listIds.get(continueList)
      : continueNumbering === "true"
        ? listEnds.get(styleKey)
        : odpList && continueNumbering === undefined
          ? listEnds.get(odpKey)
          : undefined;
  // A list in a table or shape can continue one before it, but its own numbering stays inside,
  // shared by the table's cells. A list named by its xml:id continues from anywhere.
  const childListEnds =
    node.name === "table:table" || node.name.startsWith("draw:") ? new Map(listEnds) : listEnds;
  const style =
    node.name === "text:span" || paragraph
      ? odfStyleMarks(listStyles, paragraph ? "paragraph" : "text", node.attrs["text:style-name"])
      : node.name.startsWith("draw:") && node.attrs["draw:style-name"]
        ? odfStyleMarks(listStyles, "graphic", node.attrs["draw:style-name"])
        : node.name.startsWith("draw:") && node.attrs["presentation:style-name"]
          ? odfStyleMarks(listStyles, "presentation", node.attrs["presentation:style-name"])
          : undefined;
  // A drawing drops the formatting of the text it is anchored in; its paragraphs inherit the shape's.
  const drawing = node.name.startsWith("draw:") && node.name !== "draw:text-box";
  const childScript = style?.script !== undefined ? style.script : drawing ? null : script;
  const inherited = drawing ? [] : decorations;
  const childDecorations = style
    ? (["u", "s"] as const).filter(
        (mark) =>
          !style.off.includes(mark) && (style.marks.includes(mark) || inherited.includes(mark)),
      )
    : inherited;
  const inline = paragraph || node.name === "text:span";
  // Impress counts a shape's or table cell's numbered lists as one run, over plain paragraphs, until a bullet
  // list or another number format or start value breaks it.
  const endOdpRun = () =>
    listEnds.forEach((_, key) => key.startsWith(odpRun) && listEnds.delete(key));
  if (odfSlide && (node.name.startsWith("draw:") || node.name === "table:table-cell")) endOdpRun();
  // Links render as their contents, so a frame inside one is still split out of these marks.
  for (const child of inline
    ? node.children.flatMap((item) => (item.name === "text:a" ? item.children : [item]))
    : node.children) {
    const html = await odfHtml(
      child,
      archive,
      listStyles,
      childImageAlt,
      repeatedRow,
      nextList,
      numberingLevel,
      childListEnds,
      listIds,
      childHidden,
      childScript,
      childDecorations,
    );
    children += html;
    // A frame's paragraphs keep their own style, as in Writer: inside <strong> the browser would rebuild
    // it around them, so frames sit outside the marks of the paragraph or span they are anchored in.
    // Writer gives a frame inside formatted text a span of its own.
    const frame =
      inline &&
      (child.name.startsWith("draw:") ||
        (child.name === "text:span" &&
          child.children.length > 0 &&
          child.children.every((item) => item.name.startsWith("draw:"))));
    const last = runs.at(-1);
    if (last && last[1] === frame) last[0] += html;
    else if (html) runs.push([html, frame]);
  }
  if (paragraph && childHidden && !children) return "";
  if (odfMarkerlessItem(node)) return children;
  const tags: Record<string, string> = {
    "text:p": "p",
    "text:h": "h2",
    "text:span": "span",
    "text:list": numberingLevel ? "ol" : "ul",
    "text:list-item": "li",
    "table:table": "table",
    "table:table-row": "tr",
    "table:table-cell": "td",
    "text:ruby": "ruby",
    "text:ruby-text": "rt",
  };
  const level = node.name === "text:h" ? Number(node.attrs["text:outline-level"]) : NaN;
  const tag =
    Number.isSafeInteger(level) && level >= 1 ? `h${Math.min(level, 6)}` : tags[node.name];
  if (tag === "span" && (childHidden || !children)) return children;
  const { marks, normalWeight, normalStyle } = style ?? {
    marks: [],
    normalWeight: false,
    normalStyle: false,
  };
  // Writer's heading styles are bold; a <strong> inside an already bold heading would render heavier.
  const wrap = (inner: string) =>
    marks
      .filter((mark) => mark === "em" || (mark === "strong" && node.name !== "text:h"))
      .reduceRight((value, mark) => `<${mark}>${value}</${mark}>`, inner);
  const content = runs.length
    ? runs.map(([html, frame]) => (frame ? html : wrap(html))).join("")
    : wrap(children);
  if (!tag) {
    reserveMarkup(content.length - children.length);
    return content;
  }
  const count =
    tag === "tr"
      ? repeat(node.attrs["table:number-rows-repeated"], TABLE_PREVIEW_MAX_ROWS)
      : tag === "td"
        ? repeat(node.attrs["table:number-columns-repeated"], TABLE_PREVIEW_MAX_COLUMNS)
        : 1;
  let start =
    continuedFrom === undefined
      ? odfListStart(tag === "li" && orderedLevel ? node : numberingLevel)
      : continuedFrom + 1;
  if (numberingLevel) {
    let seen = continuedFrom !== undefined;
    let last = (start ?? 1) - 1;
    for (const item of node.children) {
      if (item.name !== "text:list-item") continue;
      if (!odfMarkerlessItem(item)) last = odfListStart(item) ?? last + 1;
      else if (!seen) start = ++last + 1;
      seen = true;
    }
    listEnds.set(styleKey, last);
    if (odpList) {
      endOdpRun();
      listEnds.set(odpKey, last);
    }
    if (node.attrs["xml:id"]) listIds.set(node.attrs["xml:id"], last);
  }
  if (odpList && !numberingLevel) endOdpRun();
  let attributes = start === undefined ? "" : ` ${tag === "ol" ? "start" : "value"}="${start}"`;
  if (normalWeight) attributes += " data-odf-normal-weight";
  if (normalStyle) attributes += " data-odf-normal-style";
  if (numberStyle?.attrs["style:num-format"] === "") attributes += " data-odf-unmarked";
  const format = numberingLevel?.attrs["style:num-format"] ?? "";
  if (/^[aAiI]$/.test(format)) attributes += ` type="${format}"`;
  // Writer draws a level's own prefix and suffix around each number, as in "(i)" or "1)".
  const [prefix = "", suffix] = ["style:num-prefix", "style:num-suffix"].map(
    (name) => orderedLevel?.attrs[name],
  );
  if (tag === "li" && orderedLevel && (prefix || (suffix ?? ".") !== "."))
    attributes += ` data-odf-prefix="${escape(prefix)}" data-odf-suffix="${escape(suffix ?? "")}" data-odf-format="${escape(orderedLevel.attrs["style:num-format"] ?? "")}"`;
  // Spans on repeated cells or rows would multiply past the preview's table limits.
  if (tag === "td" && count === 1)
    for (const [name, attr, max] of [
      ["colspan", "table:number-columns-spanned", TABLE_PREVIEW_MAX_COLUMNS],
      ["rowspan", "table:number-rows-spanned", repeatedRow ? 1 : TABLE_PREVIEW_MAX_ROWS],
    ] as const) {
      const span = Number(node.attrs[attr]);
      if (max > 1 && Number.isSafeInteger(span) && span > 1)
        attributes += ` ${name}="${Math.min(span, max)}"`;
    }
  // Writer shows a paragraph with no text as a blank line, but hides one whose text is all hidden;
  // an empty <p> collapses into the margins around it.
  const blank = paragraph && !children && !text(node);
  const markup = `<${tag}${attributes}>${blank ? "<br>" : content}</${tag}>`;
  reserveMarkup(count * markup.length - children.length);
  return markup.repeat(count);
}
// Comments and shapes anchored to a cell float over the sheet, even inside its text; their text
// is not the cell's value.
const odsCellAside = (node: XmlNode) =>
  node.name === "office:annotation" || node.name.startsWith("draw:");
function odsCellParagraphs(node: XmlNode): XmlNode[] {
  return node.children.flatMap((child) =>
    odsCellAside(child) || odfSectionHidden(child)
      ? []
      : child.name === "text:p"
        ? odfParagraphHidden(child)
          ? []
          : [child]
        : odsCellParagraphs(child),
  );
}
function odsParagraphText(node: XmlNode): string {
  if (odsCellAside(node)) return "";
  if (node.name === "text:hidden-text") {
    const fieldHidden = odfFieldHidden(node);
    const value = node.attrs["text:string-value"];
    if (fieldHidden) return "";
    if (fieldHidden === false && value !== undefined) return value;
  }
  if (node.name === "text:ruby-text") {
    const reading = node.children.map(odsParagraphText).join("");
    return reading.trim() ? `(${reading})` : "";
  }
  return node.children.length ? node.children.map(odsParagraphText).join("") : text(node);
}
function odsCellText(cell: XmlNode): string {
  const paragraphs = odsCellParagraphs(cell).map(odsParagraphText);
  return paragraphs.some(Boolean) ? paragraphs.join("\n") : "";
}
function odsColumnRunEnd(node: XmlNode, start: number): number {
  const end = start + repeat(node.attrs["table:number-columns-repeated"], Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(end)) throw new PreviewError({ code: "repeated-content-invalid" });
  return end;
}

export type ParsedOdsWorkbook = {
  readonly type: "ods";
  readonly sheets: (Extract<OfficeWorkerResult, { type: "ods" }>["sheets"][number] & {
    /** Visible row and column offsets of signed numeric values. */
    readonly signedNumberColumns: Partial<Record<number, number[]>>;
  })[];
};

export async function openDocument(
  archive: OfficeArchive,
  kind: "odt" | "ods" | "odp",
): Promise<Extract<OfficeWorkerResult, { type: "document" }> | ParsedOdsWorkbook> {
  markupBytes = 0;
  odfNotes.length = 0;
  const content = archive.get("content.xml");
  if (!content?.length) throw new PreviewError({ code: "odf-no-content" });
  const root = parseXml(
    typeof content === "string" ? content : officeXmlDecoder(content).decode(content),
  );
  if (kind === "ods") {
    const tables = find(root, "table:table");
    if (!tables.length || tables.length > 100) throw new PreviewError({ code: "ods-sheet-count" });
    const tableStyles = new Map<string, XmlNode>();
    addOdfStyles(tableStyles, odfCommonStyles(archive), root, ["table"]);
    const visible = tables.filter(
      (table) => !odfStyleHidden(tableStyles, "table", table.attrs["table:style-name"]),
    );
    if (!visible.length) throw new PreviewError({ code: "ods-sheet-count" });
    let cellBytes = 0;
    return {
      type: "ods",
      sheets: visible.map((table) => {
        const rows: string[][] = [];
        const signedNumberColumns: Record<number, number[]> = {};
        const rowIndexes: number[] = [];
        let truncated = false;
        const pendingEmptyRows: number[] = [];
        // Calc hides rows and columns whose table:visibility is collapse or filter. The preview drops
        // them and labels the rest with their real positions, so addresses still match Calc.
        const shown = (node: XmlNode) =>
          !["collapse", "filter"].includes(node.attrs["table:visibility"]?.trim() ?? "");
        const columnIndexes: number[] = [];
        const omittedColumns: { start: number; end: number }[] = [];
        const addVisibleColumns = (start: number, end: number) => {
          while (start < end && columnIndexes.length < TABLE_PREVIEW_MAX_COLUMNS)
            columnIndexes.push(start++);
          if (start < end) omittedColumns.push({ start, end });
        };
        // Skip hidden runs without expanding them into individual columns.
        let sourceColumn = 0;
        let hidesColumns = false;
        for (const column of find(table, "table:table-column")) {
          const end = odsColumnRunEnd(column, sourceColumn);
          if (shown(column)) addVisibleColumns(sourceColumn, end);
          else hidesColumns = true;
          sourceColumn = end;
        }
        addVisibleColumns(sourceColumn, Number.MAX_SAFE_INTEGER);
        let sourceRow = 0;
        let hidesRows = false;
        for (const row of find(table, "table:table-row")) {
          const firstRow = sourceRow;
          sourceRow += repeat(row.attrs["table:number-rows-repeated"], Number.MAX_SAFE_INTEGER);
          if (!shown(row)) {
            hidesRows = true;
            continue;
          }
          const cells: string[] = [];
          const signedColumns: number[] = [];
          let column = 0;
          for (const cell of row.children.filter((child) =>
            ["table:table-cell", "table:covered-table-cell"].includes(child.name),
          )) {
            const display = odsCellText(cell);
            const value =
              cell.name === "table:covered-table-cell" ||
              // An empty display paragraph is how Calc stores a value its number format hides.
              (!display &&
                cell.children.some((child) => child.name === "text:p" && !child.children.length))
                ? ""
                : display ||
                  cell.attrs["office:value"] ||
                  cell.attrs["office:date-value"] ||
                  cell.attrs["office:time-value"] ||
                  cell.attrs["office:boolean-value"] ||
                  cell.attrs["office:string-value"] ||
                  "";
            const end = odsColumnRunEnd(cell, column);
            if ((columnIndexes[cells.length] ?? Infinity) < end && value.length > 10_000)
              throw new PreviewError({ code: "ods-cell-too-large" });
            const type = cell.attrs["office:value-type"];
            const signedNumber =
              (type === "float" || type === "percentage" || type === "currency") &&
              isSignedNumberDisplay(value);
            while ((columnIndexes[cells.length] ?? Infinity) < end) {
              if (signedNumber) signedColumns.push(cells.length);
              cells.push(value);
            }
            if (value && !truncated) {
              // Find the first omitted range whose exclusive end is after this run starts.
              let lower = 0;
              let upper = omittedColumns.length;
              while (lower < upper) {
                const middle = Math.floor((lower + upper) / 2);
                if (omittedColumns[middle]!.end <= column) lower = middle + 1;
                else upper = middle;
              }
              truncated = (omittedColumns[lower]?.start ?? Infinity) < end;
            }
            column = end;
          }
          while (cells.at(-1) === "") cells.pop();
          const count = Math.min(sourceRow - firstRow, TABLE_PREVIEW_MAX_ROWS + 1);
          if (!cells.length) {
            for (let i = 0; i < count && pendingEmptyRows.length <= TABLE_PREVIEW_MAX_ROWS; i++)
              pendingEmptyRows.push(firstRow + i);
            continue;
          }
          for (const index of pendingEmptyRows) {
            if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
            rows.push([]);
            rowIndexes.push(index);
          }
          pendingEmptyRows.length = 0;
          if (rows.length + count > TABLE_PREVIEW_MAX_ROWS) truncated = true;
          if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
          for (let i = 0; i < count && rows.length < TABLE_PREVIEW_MAX_ROWS; i++) {
            cellBytes += cells.reduce((size, cell) => size + cell.length, 0);
            if (cellBytes > 8 * 1024 * 1024) throw new PreviewError({ code: "ods-too-much-text" });
            if (signedColumns.length) signedNumberColumns[rows.length] = signedColumns;
            rows.push(cells);
            rowIndexes.push(firstRow + i);
          }
        }
        return {
          name: table.attrs["table:name"]?.trim() ? table.attrs["table:name"] : undefined,
          rows,
          signedNumberColumns,
          rowCount: rows.length,
          columns: rows.length && rows.reduce((columns, row) => Math.max(columns, row.length), 1),
          truncated,
          rowIndexes: hidesRows ? rowIndexes : undefined,
          columnIndexes: hidesColumns ? columnIndexes : undefined,
        };
      }),
    };
  }
  const pages = kind === "odp" ? find(root, "draw:page") : find(root, "office:text");
  if (!pages.length || pages.length > 500) throw new PreviewError({ code: "odf-page-count" });
  const listStyles = new Map<string, XmlNode>();
  const stylesRoot = odfStylesRoot(archive);
  const named = stylesRoot ? find(stylesRoot, "office:styles") : [];
  odfHiddenLayers = new Set();
  if (kind === "odp" && stylesRoot) {
    for (const layer of find(stylesRoot, "draw:layer")) {
      if (
        layer.attrs["draw:name"] &&
        ["none", "printer"].includes(layer.attrs["draw:display"]?.trim() ?? "")
      ) {
        odfHiddenLayers.add(layer.attrs["draw:name"]);
      }
    }
  }
  for (const style of [...named, root].flatMap((part) =>
    find(part, "text:list-style", "office:body"),
  ))
    if (style.attrs["style:name"]) listStyles.set(style.attrs["style:name"], style);
  addOdfStyles(listStyles, named, root, ["text", "paragraph", "graphic", "presentation"]);
  const rendered = [];
  for (const page of pages) {
    odfSlide = kind === "odp" ? rendered.length + 1 : 0;
    odfPageName = page.attrs["draw:name"]?.trim() ?? "";
    const html = await odfHtml(page, archive, listStyles);
    rendered.push({
      title: page.attrs["draw:name"]?.trim() ? page.attrs["draw:name"] : undefined,
      html: odfNotes.length
        ? `${html}${boundedMarkup("<hr>")}${odfNotes.splice(0).join("")}`
        : html,
    });
  }
  return { type: "document", navigation: kind === "odp" ? "slide" : "page", pages: rendered };
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const NOTEBOOK_TEXT_LIMIT = 256_000;
function notebookText(value: unknown, limit = NOTEBOOK_TEXT_LIMIT): string {
  const result =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.filter((part) => typeof part === "string").join("")
        : "";
  if (result.length > limit) throw new PreviewError({ code: "notebook-cell-too-large" });
  return result;
}
// IPython traceback frames carry ANSI SGR colors and may omit a final newline.
function tracebackLines(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const frames = value
    .filter((frame): frame is string => typeof frame === "string")
    .map(notebookPlainText);
  return frames.map((frame, index) =>
    index && !frames[index - 1]!.endsWith("\n") ? `\n${frame}` : frame,
  );
}
export function openNotebook(bytes: ArrayBuffer): OfficeWorkerResult {
  const notebook = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 500)
    throw new PreviewError({ code: "notebook-unsupported" });
  const metadata = record(notebook.metadata);
  const kernelspec = record(metadata.kernelspec);
  const languageName = (value: unknown) =>
    typeof value === "string" ? value.replaceAll(/[^a-z\d+#-]/gi, "").slice(0, 40) : "";
  const kernelName = typeof kernelspec.name === "string" ? kernelspec.name.toLowerCase() : "";
  // ipykernel names its kernel "python3"; IJulia writes "julia-<spec>-<debug>-<major>.<minor>".
  const language =
    languageName(record(metadata.language_info).name) ||
    languageName(kernelspec.language) ||
    (kernelName === "python3" ? "python" : /^julia(?:-|$)/.test(kernelName) ? "julia" : "text");
  const cells: NotebookCell[] = notebook.cells.map((value) => {
    const cell = record(value);
    // Count outputs as shown: consecutive stream records of one name join into one block.
    const groups = [];
    for (const group of notebookOutputGroups(
      Array.isArray(cell.outputs) ? cell.outputs : [],
      notebookText,
      NOTEBOOK_TEXT_LIMIT,
    )) {
      if (groups.length === 100) throw new PreviewError({ code: "notebook-too-many-outputs" });
      groups.push(group);
    }
    return {
      kind: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: notebookText(cell.source),
      outputs: groups
        .map((group) => {
          if (group.kind === "stream") {
            return {
              kind: "text" as const,
              // The cap applies to the merged stream, not to each saved record of it.
              text: notebookStreamText(notebookText(group.text), notebookPlainText),
            };
          }
          const output = record(group.output);
          const data = record(output.data);
          for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
            if (data[mime]) {
              const base64 = notebookText(data[mime], 4 * 1024 * 1024).replaceAll(/\s/g, "");
              if (base64ImageFits(base64))
                return { kind: "image" as const, text: `data:${mime};base64,${base64}` };
            }
          }
          const html = notebookText(data["text/html"]);
          if (html.trim() && htmlImagesFit(html)) return { kind: "html" as const, text: html };
          // Jupyter writes an empty or control-only text/plain beside the Markdown it renders.
          const plain = notebookPlainText(notebookText(data["text/plain"]));
          const plainIsBlank = !plain.trim();
          if (!plainIsBlank && output.text == null && output.output_type !== "stream") {
            return { kind: "text" as const, text: plain };
          }
          const raw = notebookText(
            output.text ??
              (plainIsBlank ? undefined : data["text/plain"]) ??
              data["text/markdown"] ??
              tracebackLines(output.traceback),
          );
          const text =
            output.output_type === "stream"
              ? notebookStreamText(raw, notebookPlainText)
              : notebookPlainText(raw);
          if (text.trim() || output.output_type !== "error") return { kind: "text" as const, text };
          const summary = [output.ename, output.evalue]
            .filter((part) => typeof part === "string")
            .map((part) => notebookPlainText(notebookText(part)))
            .filter((part) => part.trim().length > 0)
            .join(": ");
          return { kind: "text" as const, text: summary };
        })
        .filter((output) => output.text.trim().length > 0),
    };
  });
  return { type: "notebook", language, cells };
}

// Characters RTF writes as control symbols (`\~`) and control words (`\emspace`).
const RTF_CHARACTERS = new Map([
  ["~", "\u00a0"],
  ["_", "\u2011"],
  ["-", "\u00ad"],
  ["tab", "\t"],
  ["endash", "–"],
  // oxlint-disable-next-line onicode/no-em-dash-copy -- Preserve the RTF document's punctuation.
  ["emdash", "—"],
  ["bullet", "•"],
  ["lquote", "‘"],
  ["rquote", "’"],
  ["ldblquote", "“"],
  ["rdblquote", "”"],
  ["enspace", "\u2002"],
  ["emspace", "\u2003"],
  ["qmspace", "\u2005"],
  ["zwbo", "\u200b"],
  ["zwnbo", "\u2060"],
  ["zwnj", "\u200c"],
  ["zwj", "\u200d"],
  ["ltrmark", "\u200e"],
  ["rtlmark", "\u200f"],
]);

// LibreOffice writes Word's Symbol and Wingdings list bullets as private-use characters, which no
// system font draws. It does not always name the font in the marker, so the marker decides.
const RTF_LIST_BULLETS = new Map([
  [0xf0b7, "\u2022"],
  [0xf0a7, "\u25aa"],
]);

const RTF_UNDERLINE_WORD =
  /^(?:ul|uld|uldash|uldashd|uldashdd|uldb|ulhair|ulhwave|ulldash|ulth|ulthd|ulthdash|ulthdashd|ulthdashdd|ulthldash|ululdbwave|ulw|ulwave)$/;

const RTF_MAC_CYRILLIC = "x-mac-cyrillic";

// Code page decoders set ignoreBOM: each decode reads a text fragment that can begin with a
// literal U+FEFF.
const rtfCodePage = (value: number) =>
  (
    {
      0: "windows-1252",
      866: "ibm866",
      65001: "utf-8",
      932: "shift_jis",
      936: "gbk",
      949: "euc-kr",
      950: "big5",
      874: "windows-874",
      10000: "macintosh",
      10007: RTF_MAC_CYRILLIC,
      20866: "koi8-r",
      21866: "koi8-u",
      28591: "iso-8859-1",
      28592: "iso-8859-2",
      28593: "iso-8859-3",
      28594: "iso-8859-4",
      28595: "iso-8859-5",
      28596: "iso-8859-6",
      28597: "iso-8859-7",
      28598: "iso-8859-8",
      28599: "iso-8859-9",
      28603: "iso-8859-13",
      28605: "iso-8859-15",
      54936: "gb18030",
    } as Record<number, string>
  )[value] ?? `windows-${value}`;

export function openRtf(bytes: ArrayBuffer): OfficeWorkerResult {
  // Keep byte offsets intact for binary destinations and multibyte code pages.
  const input = new Uint8Array(bytes);
  let source = "";
  for (let offset = 0; offset < input.length; offset += 8192)
    source += String.fromCharCode(...input.subarray(offset, offset + 8192));
  if (!source.startsWith("{\\rtf")) throw new PreviewError({ code: "rtf-invalid" });
  let state = {
    skip: false,
    nestedTableProperties: false,
    deleted: false,
    hiddenText: false,
    inTable: false,
    // A text box in a cell resets its paragraphs with \pard but stays on the row.
    inCell: false,
    textBox: false,
    pageBreakBefore: false,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    script: null as "sup" | "sub" | null,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    listText: false,
    decoder: new TextDecoder("windows-1252"),
  };
  // A font's \cpg, else its \fcharset, encodes the bytes written in that font. A \cpg inside
  // \fontfile encodes the font's file name instead.
  const fontCodePages = new Map<number, TextDecoder>();
  const fonts = new Map<number, TextDecoder>();
  // Word writes its Symbol and Wingdings list bullets as bytes in a symbol font (\fcharset2).
  const symbolFonts = new Set<number>();
  let defaultFont = 0;
  const stack: (typeof state)[] = [];
  let html = "";
  const pages: { title: undefined; html: string }[] = [];
  let completedLength = 0;
  // Footnotes follow the page text, as in ODT previews; noteDepth marks the open footnote group.
  let notes = "";
  let noteCount = 0;
  let openedNotes = 0;
  let noteDepth: number | undefined;
  // The page text around the open footnote, with the row and text box marks that point into it.
  const noNoteParent = { html: "", nestedRowEnd: -1, textBoxEnd: -1, softSpace: false };
  let noteParent = noNoteParent;
  const finishPage = () => {
    if (pages.length >= 500) throw new PreviewError({ code: "rtf-too-many-pages" });
    pages.push({
      title: undefined,
      html: `<p data-rtf-whitespace>${html}</p>${notes && `<hr>${notes}`}`,
    });
    completedLength += html.length;
    html = notes = "";
    nestedRowEnd = -1;
    textBoxEnd = -1;
  };
  let nestedRowEnd = -1;
  let run = "";
  let fallback = 0;
  // \pagebb lasts until \pard or the end of its group, so a paragraph that still has it when its
  // first output arrives starts a page.
  let paragraphStarted = false;
  const startParagraph = () => {
    if (paragraphStarted || noteDepth !== undefined) return;
    paragraphStarted = true;
    if (html && state.pageBreakBefore) finishPage();
  };
  const endParagraph = () => {
    if (noteDepth === undefined) paragraphStarted = false;
  };
  const hidden = () => state.skip || state.deleted || state.hiddenText;
  const onRow = () => state.inTable || state.inCell;
  // A table cell's lines share its column, so the row stays on one line.
  const lineBreak = () => (onRow() ? " " : "<br>");
  // A text box holds its own paragraphs: its edges start a line, or space it from text on a row.
  let softSpace = false;
  // Where a text box ended its line, so a paragraph mark right after it adds no blank line.
  let textBoxEnd = -1;
  const textBoxEdge = (closing = false) => {
    if (hidden()) return;
    if (onRow()) softSpace = true;
    else {
      if (html && !html.endsWith("<br>")) html += "<br>";
      if (closing) textBoxEnd = html.length;
    }
  };
  // Only the first paragraph mark after a text box is the one the box already ended.
  const paragraphMark = () => {
    startParagraph();
    if (html.length === textBoxEnd) textBoxEnd = -1;
    else html += lineBreak();
    endParagraph();
  };
  const encoded = new Uint8Array(bytes.byteLength);
  let encodedLength = 0;
  const decodeBytes = () => {
    if (!encodedLength) return;
    const decoder = fontCodePages.get(state.font) ?? fonts.get(state.font) ?? state.decoder;
    const text = decoder.decode(encoded.subarray(0, encodedLength));
    // Microsoft CP10007 and the browser's Mac Cyrillic decoder differ at three byte values.
    run += escape(
      decoder.encoding === RTF_MAC_CYRILLIC
        ? text.replaceAll("Ґ", "¢").replaceAll("ґ", "∂").replaceAll("€", "¤")
        : text,
    );
    encodedLength = 0;
  };
  const checkSize = () => {
    if (completedLength + noteParent.html.length + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
  };
  const flush = () => {
    decodeBytes();
    checkSize();
    if (!run) return;
    if (softSpace && /^\S/.test(run) && html && !/(?:\s|<br>)$/.test(html)) html += " ";
    softSpace = false;
    let span = run;
    if (state.bold) span = `<strong>${span}</strong>`;
    if (state.italic) span = `<em>${span}</em>`;
    if (state.underline) span = `<u>${span}</u>`;
    if (state.strike) span = `<s>${span}</s>`;
    if (state.script) span = `<${state.script}>${span}</${state.script}>`;
    html += span;
    run = "";
  };
  const emit = (value: string, skip = hidden()) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (skip) return;
    startParagraph();
    decodeBytes();
    run += escape(value);
    checkSize();
  };
  const emitByte = (value: number) => {
    const bullet =
      state.listText && symbolFonts.has(state.font) && RTF_LIST_BULLETS.get(0xf000 + value);
    if (bullet) emit(bullet);
    else if (fallback > 0) fallback--;
    else if (!hidden()) {
      startParagraph();
      encoded[encodedLength++] = value;
    }
  };
  const nestedTablePropertiesHeader = /[\r\n]*\\\*[\r\n]*\\nesttableprops(?![A-Za-z])/y;
  // Control words are case-sensitive: \*\FOOTNOTE is an unknown destination, so it is skipped.
  const keptDestination = /\*[\r\n]*\\(?:shpinst|footnote)(?![a-zA-Z])/y;
  // \upr pairs an ANSI group with a {\*\ud} Unicode group; find where the Unicode text starts.
  const rtfToken = /[{}]|\\(?:bin(\d+) ?|[^])/g;
  const unicodeHeader = /[\r\n]*\{[\r\n]*\\\*[\r\n]*\\ud(?![A-Za-z]|-?\d) ?/y;
  // A MACROBUTTON field's text follows this header; (?![ \r\n]) keeps a failed match linear.
  const macroButtonHeader =
    /^ *MACROBUTTON +[^\s\\{}]+ [ \r\n]*(?![ \r\n])(?=(?:[^\\{}]|\\[^])*\}\})/;
  const unicodeBody = (start: number) => {
    let depth = 0;
    rtfToken.lastIndex = start;
    for (let token; (token = rtfToken.exec(source)) && (depth || token[0] === "{");) {
      if (token[0] === "{") depth++;
      else if (token[1]) rtfToken.lastIndex += Number(token[1]);
      else if (token[0] === "}" && !--depth) {
        unicodeHeader.lastIndex = rtfToken.lastIndex;
        return unicodeHeader.test(source) ? unicodeHeader.lastIndex : undefined;
      }
    }
  };
  const enterGroup = () => {
    if (stack.length > 100) throw new PreviewError({ code: "rtf-too-deep" });
    stack.push({ ...state });
  };
  for (let i = 0; i < source.length;) {
    const char = source[i++];
    if (char === "{") {
      flush();
      fallback = 0;
      enterGroup();
      // Only this destination's own row marker can render while its contents are skipped.
      nestedTablePropertiesHeader.lastIndex = i;
      state.nestedTableProperties = !state.skip && nestedTablePropertiesHeader.test(source);
    } else if (char === "}") {
      flush();
      fallback = 0;
      if (noteDepth === stack.length) {
        notes += `<p data-rtf-whitespace>${html}</p>`;
        completedLength += html.length;
        ({ html, nestedRowEnd, textBoxEnd, softSpace } = noteParent);
        noteParent = noNoteParent;
        noteDepth = undefined;
      }
      const parent = stack.pop();
      if (!parent) throw new PreviewError({ code: "rtf-damaged" });
      const textBox = state.textBox;
      state = parent;
      if (textBox && !state.textBox) textBoxEdge(true);
    } else if (char === "\\") {
      const next = source[i];
      if (next === "'") {
        const hex = source.slice(i + 1, i + 3);
        if (!/^[\da-f]{2}$/i.test(hex)) throw new PreviewError({ code: "rtf-byte-escape" });
        i += 3;
        emitByte(Number.parseInt(hex, 16));
        continue;
      }
      // An escaped character can be the trail byte of a double-byte character.
      if (next === "\\" || next === "{" || next === "}") {
        i++;
        emitByte(next.charCodeAt(0));
        continue;
      }
      // \u, \uc and skipped fallbacks change no formatting, so a character written as two \u
      // words stays in one run.
      if (fallback === 0 && !/^uc?-?\d/.test(source.slice(i, i + 4))) flush();
      if (next === "*") {
        // Optional destinations are skipped, but a text box or footnote keeps its text there.
        keptDestination.lastIndex = i;
        const keep = keptDestination.test(source);
        i++;
        if (fallback > 0) fallback--;
        else if (!keep) state.skip = true;
        continue;
      }
      const match = /^([a-z]+)(-?\d+)? ?/i.exec(source.slice(i));
      if (!match) {
        const character = RTF_CHARACTERS.get(next!);
        if (character) emit(character);
        // Any control symbol is one character of a Unicode fallback.
        else if (fallback > 0) fallback--;
        // A backslash before a line break is \par; TextEdit ends paragraphs this way.
        else if ((next === "\n" || next === "\r") && !hidden()) paragraphMark();
        i++;
        continue;
      }
      i += match[0].length;
      const word = match[1];
      const arg = match[2] === undefined ? 1 : Number(match[2]);
      if (word === "bin") {
        if (!Number.isSafeInteger(arg) || arg < 0 || arg > source.length - i)
          throw new PreviewError({ code: "rtf-binary-data" });
        i += arg;
      }
      if (fallback > 0) {
        fallback--;
        continue;
      }
      if (word === "fonttbl") {
        state.fontTable = true;
        state.skip = true;
      } else if (word === "deff") state.font = defaultFont = arg;
      else if (word === "f") {
        state.font = arg;
        if (state.fontTable) {
          fontCodePages.delete(arg);
          fonts.delete(arg);
          symbolFonts.delete(arg);
        }
      } else if (word === "fcharset" && state.fontTable) {
        const label = (
          {
            0: "windows-1252",
            77: "macintosh",
            89: RTF_MAC_CYRILLIC,
            128: "shift_jis",
            129: "euc-kr",
            134: "gbk",
            136: "big5",
            161: "windows-1253",
            162: "windows-1254",
            163: "windows-1258",
            177: "windows-1255",
            178: "windows-1256",
            186: "windows-1257",
            204: "windows-1251",
            222: "windows-874",
            238: "windows-1250",
            255: "ibm866",
          } as Record<number, string>
        )[arg];
        if (label) fonts.set(state.font, new TextDecoder(label, { ignoreBOM: true }));
        else if (arg === 1) fonts.delete(state.font);
        else if (arg === 2) symbolFonts.add(state.font);
      } else if (word === "fontfile") state.fontFile = true;
      else if (word === "upr") {
        const body = unicodeBody(i);
        // Skip the ANSI group and enter the Unicode group as if its header were read.
        if (body !== undefined) {
          enterGroup();
          i = body;
        }
      } else if (word === "cpg" && state.fontTable && !state.fontFile && arg !== 0) {
        try {
          fontCodePages.set(state.font, new TextDecoder(rtfCodePage(arg), { ignoreBOM: true }));
        } catch {
          // An unsupported font code page leaves the font's \fcharset in effect.
        }
      } else if (word === "fldinst") {
        state.skip = true;
        // LibreOffice saves a placeholder as a MACROBUTTON field with no result; Word and LibreOffice show its text.
        const button = macroButtonHeader.exec(source.slice(i, i + 4096));
        const field = stack.at(-1);
        if (button && field && !field.skip && !field.deleted && !field.hiddenText) {
          startParagraph();
          decodeBytes();
          state.skip = false;
          i += button[0].length;
        }
      } else if (
        [
          "colortbl",
          "stylesheet",
          "info",
          "pict",
          "object",
          // Shape properties, and the drawing that repeats a shape for older readers.
          "sp",
          "shprslt",
          "nonesttables",
          "header",
          "headerl",
          "headerr",
          "headerf",
          "footer",
          "footerl",
          "footerr",
          "footerf",
          "filetbl",
          "datastore",
          "themedata",
        ].includes(word!)
      )
        state.skip = true;
      else if (word === "mac") state.decoder = new TextDecoder("macintosh");
      else if (word === "ansicpg") {
        try {
          state.decoder = new TextDecoder(rtfCodePage(arg), { ignoreBOM: true });
        } catch {
          throw new PreviewError({ code: "rtf-code-page" });
        }
      } else if (word === "b") state.bold = arg !== 0;
      else if (word === "i") state.italic = arg !== 0;
      else if (RTF_UNDERLINE_WORD.test(word!)) state.underline = arg !== 0;
      else if (word === "ulnone") state.underline = false;
      else if (word === "strike" || word === "striked") state.strike = arg !== 0;
      else if (word === "super") state.script = "sup";
      else if (word === "sub") state.script = "sub";
      else if (word === "nosupersub") state.script = null;
      // \up and \dn raise or lower by half-points; LibreOffice writes them for x² and H₂O.
      else if (word === "up" || word === "dn")
        state.script = arg === 0 ? null : word === "up" ? "sup" : "sub";
      else if (word === "deleted") state.deleted = arg !== 0;
      else if (word === "v") state.hiddenText = arg !== 0;
      // \intbl is a paragraph property, so it lasts until \pard resets the paragraph.
      else if (word === "intbl" || word === "pard") {
        state.inTable = word === "intbl" && arg !== 0;
        if (word === "pard") state.pageBreakBefore = false;
      } else if (word === "shptxt") {
        state.inCell ||= state.inTable;
        state.textBox = true;
        textBoxEdge();
      } else if (word === "plain")
        state = {
          ...state,
          deleted: false,
          hiddenText: false,
          bold: false,
          italic: false,
          underline: false,
          strike: false,
          script: null,
          font: defaultFont,
        };
      else if (word === "uc") state.uc = Math.max(0, arg);
      // WordPad and older Word versions write list markers as \pntext.
      else if (word === "listtext" || word === "pntext") state.listText = true;
      else if (word === "u") {
        fallback = 0;
        const code = arg < 0 ? arg + 65536 : arg;
        // Chromium does not break lines at Unicode line and paragraph separators.
        if (code !== 0x2028 && code !== 0x2029)
          emit((state.listText && RTF_LIST_BULLETS.get(code)) || String.fromCharCode(code));
        else if (!hidden()) {
          flush();
          startParagraph();
          html += lineBreak();
          if (arg === 0x2029) endParagraph();
        }
        fallback = state.uc;
      } else if (word === "footnote") {
        if (hidden() || noteDepth !== undefined) state.skip = true;
        else {
          // The note's text sits below the page, apart from the table row that cites it.
          noteParent = { html, nestedRowEnd, textBoxEnd, softSpace };
          noteDepth = stack.length;
          html = "";
          nestedRowEnd = textBoxEnd = -1;
          softSpace = false;
          // A note without a citation in the text still takes the next number.
          noteCount = Math.max(noteCount, ++openedNotes);
          state = { ...state, inTable: false, inCell: false };
        }
      } else if (word === "chftn" && !hidden()) {
        startParagraph();
        html += `<sup>${noteDepth === undefined ? ++noteCount : noteCount}</sup>`;
      } else if (!hidden() && word === "page" && noteDepth === undefined) finishPage();
      // \pagebb starts the paragraph on a new page when its first output arrives, so a group that
      // closes first leaves the page alone; inside a footnote html holds the note, not the page.
      else if (word === "pagebb" && noteDepth === undefined) {
        state.pageBreakBefore = arg !== 0;
      } else if (word === "cell" || word === "nestcell") emit("\t", state.skip);
      else if (word === "nestrow" && (!state.skip || state.nestedTableProperties)) {
        html += "<br>";
        nestedRowEnd = html.length;
      } else if (!state.skip && word === "row") {
        // A cell holding only a nested table ends after the nested row's break; skip its empty line.
        if (nestedRowEnd >= 0 && /^\t*$/.test(html.slice(nestedRowEnd)))
          html = html.slice(0, nestedRowEnd);
        else html += "<br>";
        nestedRowEnd = -1;
        endParagraph();
      } else if (!hidden() && word === "par") paragraphMark();
      else if (!hidden() && word === "line") {
        startParagraph();
        html += lineBreak();
      }
      // Writers usually end the paragraph before these breaks; a second break would add a blank line.
      // A footnote has no page of its own, so its \page is one of these breaks.
      else if (!hidden() && (word === "sect" || word === "column" || word === "page")) {
        if (html && !html.endsWith("<br>")) html += "<br>";
        endParagraph();
      } else {
        const character = RTF_CHARACTERS.get(word!);
        if (character) emit(character);
      }
    } else if (char !== "\r" && char !== "\n" && char) emitByte(char.charCodeAt(0));
  }
  if (stack.length) throw new PreviewError({ code: "rtf-damaged" });
  flush();
  if (html || notes || !pages.length) finishPage();
  return { type: "document", navigation: "page", pages };
}
