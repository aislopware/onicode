import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@onicode/contracts";
import { classifyMarkdownImageSource } from "@onicode/client-runtime/markdown-images";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import type { Nodes } from "hast";
import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from "react";

import {
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
  renderedMarkdownFragmentId,
  SANITIZED_FRAGMENT_PREFIX,
} from "~/components/chat/markdownFragments";
import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { serverEnvironment } from "~/state/server";
import { type MarkdownExtensions, wordsHast } from "~/markdown/wordsHast";
import {
  type MarkdownFileLinkMeta,
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
} from "~/markdown-links";
import { FileMarkdownPreview, fileMarkdownBaseDir } from "./FileMarkdownPreview";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";
import { selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";
import { LineCappedText, useMoreCharactersLabel } from "./shownText";
import { createPositionMemory, previewPositionKey } from "./previewPosition";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@onicode/shared/fileLinks";
import { maskMarkdownFrontmatter } from "@onicode/shared/markdownFrontmatter";
import { chatMarkdownImageSource } from "@onicode/shared/markdownHast";
import {
  isMarkdownFileLinkLabel,
  shouldRenderMarkdownImageAsFileLink,
} from "@onicode/shared/markdownLinks";
import { mediaKindFromPath } from "@onicode/shared/mediaPreview";
import { isWindowsDrivePath } from "@onicode/shared/path";
import { THREAD_FIND_BLOCK_TAGS } from "@onicode/shared/threadFindBlockTags";
import {
  buildMarkdownFootnotesSection,
  findFootnoteRefChunkIndex,
  joinMarkdownChunks,
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  markdownHeadingPiece,
  type MarkdownChunk,
  type MarkdownFootnotes,
  type MarkdownFootnotesSection,
  prepareMarkdownChunk,
} from "@onicode/shared/markdownChunks";

const ESTIMATED_LINE_PX = 24;
const FOOTNOTE_TARGET_ID = /^fn-(\d+)$/;
const FOOTNOTE_REF_ID = /^fnref-(\d+)(?:-(\d+))?$/;
const HEADING_TAG = /^h[1-6]$/;

const CHUNK_FOOTNOTES_OMIT: MarkdownExtensions = { footnotes: "omit" };
const CHUNK_FOOTNOTES_OMIT_SEEDED: MarkdownExtensions = { footnotes: "omit-seeded" };
const CHUNK_FOOTNOTES_ONLY: MarkdownExtensions = { footnotes: "only" };

const NO_EXTENSIONS: MarkdownExtensions = {};

interface LinkBase {
  readonly cwd: string;
  readonly dir: string;
  readonly windowsDrivePaths?: boolean | undefined;
  readonly homeDirectory?: string | undefined;
}

function plainText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" && node.type !== "root") return "";
  return node.children.map(plainText).join("");
}

/** The file a link, image or inline code span links to, as ChatMarkdown renders it as a chip. */
function fileChipMeta(node: Nodes, base: LinkBase): MarkdownFileLinkMeta | null {
  if (node.type !== "element") return null;
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    const href = normalizeMarkdownLinkHrefKey(node.properties.href);
    return href ? resolveMarkdownFileLinkMeta(href, base.cwd, base.dir, base.homeDirectory) : null;
  }
  if (node.tagName === "code" && node.properties.dataInlineCode != null) {
    const meta = resolveInlineCodeFileLinkMeta(
      plainText(node),
      base.cwd,
      base.dir,
      base.homeDirectory,
    );
    // ChatMarkdown keeps inline `C:\x` as code on a host that cannot open drive paths.
    return base.windowsDrivePaths === false && meta && isWindowsDrivePath(meta.filePath)
      ? null
      : meta;
  }
  if (node.tagName === "img") {
    const source = chatMarkdownImageSource(node.properties);
    if (!source) return null;
    const image = classifyMarkdownImageSource(source.classifiedSrc, base.dir);
    return shouldRenderMarkdownImageAsFileLink(image, mediaKindFromPath(source.classifiedSrc))
      ? resolveMarkdownFileLinkMeta(source.authoredSrc, base.cwd, base.dir, base.homeDirectory)
      : null;
  }
  return null;
}

/**
 * The text ChatMarkdown shows for `markdown`, as find reads it from the DOM. Blocks are joined by
 * "\0", not whitespace, so query spaces never match across blocks. File chips are included; other
 * labels components add are missing, and a mounted piece's own count corrects that.
 */
export function renderedMarkdownText(
  markdown: string,
  math: boolean,
  base: LinkBase,
  extensions = NO_EXTENSIONS,
): string {
  const root = wordsHast(markdown, {
    math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions,
  });
  const chips = new Map<Nodes, MarkdownFileLinkMeta>();
  const collect = (node: Nodes) => {
    const meta = fileChipMeta(node, base);
    if (meta) chips.set(node, meta);
    if (node.type === "element" || node.type === "root") node.children.forEach(collect);
  };
  collect(root);
  const parentSuffixByPath = buildFileLinkParentSuffixByPath(
    [...chips.values()].map((meta) => meta.filePath),
  );
  const chipLabel = (meta: MarkdownFileLinkMeta) =>
    fileLinkLabel(
      {
        path: meta.filePath,
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        ...(meta.column !== undefined ? { column: meta.column } : {}),
        ...(meta.endLine !== undefined ? { endLine: meta.endLine } : {}),
      },
      parentSuffixByPath,
    );

  const blocks: string[] = [];
  let text = "";
  const flush = () => {
    if (text) blocks.push(text);
    text = "";
  };
  const visit = (node: Nodes, inPre: boolean, inLink = false) => {
    if (node.type === "text") {
      if (inPre) text += node.value;
      else {
        const value = node.value.replace(/[ \t\n\r\f]+/g, " ");
        text += text.endsWith(" ") && value.startsWith(" ") ? value.slice(1) : value;
      }
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    if (tag === "svg") return;
    // Text only screen readers get, such as the footnotes heading, is not shown, so find skips it.
    const className = node.type === "element" ? node.properties.className : undefined;
    if (Array.isArray(className) && className.includes("sr-only")) {
      flush();
      return;
    }
    const meta = chips.get(node);
    if (meta && node.type === "element") {
      if (tag === "img" && inLink) {
        // A chip inside a link would nest links, so ChatMarkdown shows the alt text instead.
        text += String(node.properties.alt ?? "") || meta.basename;
        return;
      }
      if (tag === "code" || tag === "img") {
        text += chipLabel(meta);
        return;
      }
      const href = String(node.properties.href);
      // Path, blank, and image-only labels are a chip; any other label is the link itself.
      if (isMarkdownFileLinkLabel(plainText(node), normalizeMarkdownLinkHrefKey(href))) {
        text += chipLabel(meta);
      } else {
        for (const child of node.children) visit(child, inPre, true);
      }
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.children) visit(child, inPre || tag === "pre", inLink || tag === "a");
    if (block) flush();
  };
  visit(root, false);
  flush();
  return blocks.join("\0");
}

// A piece's shown text for find, parsed once. Splitting a file again makes new chunk and
// footnote objects, so entries for old text are dropped with them.
const findTextByPiece = new WeakMap<object, string>();

const savedPositions = createPositionMemory<{
  readonly index: number;
  readonly viewOffset: number;
}>();

type ChunkItem =
  | {
      readonly kind: "chunk";
      readonly index: number;
      readonly start: number;
      readonly chunk: MarkdownChunk;
    }
  | {
      readonly kind: "footnotes";
      readonly index: number;
      readonly section: MarkdownFootnotesSection;
    };

interface HeadingTarget {
  readonly index: number;
  readonly id: string;
}

export function chunkedMarkdownFragmentIds(href: string, hasDocumentFootnotes: boolean) {
  const decodedId = decodeMarkdownFragmentId(href);
  const fallbackId = legacyMarkdownFragmentId(decodedId);
  const noteMatch = hasDocumentFootnotes ? FOOTNOTE_TARGET_ID.exec(fallbackId) : null;
  const isFootnoteTarget = noteMatch !== null;
  const refMatch =
    hasDocumentFootnotes && !isFootnoteTarget ? FOOTNOTE_REF_ID.exec(fallbackId) : null;
  // wordsHast adds the first prefix to footnote links and IDs; sanitization prefixes the IDs again.
  const id = isFootnoteTarget || refMatch ? SANITIZED_FRAGMENT_PREFIX + fallbackId : decodedId;
  return { decodedId, id, fallbackId, isFootnoteTarget, noteMatch, refMatch };
}

/**
 * Resolves a `#fragment` link to its virtualized piece and rendered id using O(text) heading
 * lookup. Footnote routes are claimed only when that note or backlink exists in the file, and
 * exact rendered ids win over legacy `user-content-` aliases.
 */
export function resolveChunkedMarkdownTarget(input: {
  readonly href: string;
  readonly chunks: readonly MarkdownChunk[];
  readonly footnotes?: MarkdownFootnotes | undefined;
  readonly footnotesIndex: number | null;
}): HeadingTarget | null {
  const { href, chunks, footnotes, footnotesIndex } = input;
  const ids = chunkedMarkdownFragmentIds(href, Boolean(footnotes));
  if (!ids.id) return null;
  if (footnotes) {
    if (ids.noteMatch !== null && footnotesIndex !== null) {
      if (findFootnoteRefChunkIndex(footnotes, Number(ids.noteMatch[1]), 1) !== null) {
        return { index: footnotesIndex, id: ids.id };
      }
    }
    if (ids.refMatch !== null) {
      const refIndex = findFootnoteRefChunkIndex(
        footnotes,
        Number(ids.refMatch[1]),
        Number(ids.refMatch[2] ?? 1),
      );
      if (refIndex !== null) return { index: refIndex, id: ids.id };
    }
  }
  const exact = markdownHeadingPiece(chunks, ids.decodedId);
  if (exact !== null) return exact;
  if (ids.fallbackId === "") return null;
  return markdownHeadingPiece(
    chunks,
    (fileId) => legacyMarkdownFragmentId(fileId) === ids.fallbackId,
  );
}

function findScopedFragmentTarget(container: Element, normalizedId: string): HTMLElement | null {
  for (const element of container.querySelectorAll<HTMLElement>("[id]")) {
    if (renderedMarkdownFragmentId(element.id) === normalizedId) return element;
  }
  return null;
}

function mountedPiece(root: HTMLElement, target: HeadingTarget): Element | null {
  return root.querySelector(`[data-markdown-piece="${target.index}"]`);
}

function pieceHeading(piece: Element, target: HeadingTarget): HTMLElement | null {
  const exact = findScopedFragmentTarget(piece, target.id);
  if (exact !== null) return exact;
  const fallbackId = legacyMarkdownFragmentId(target.id);
  if (fallbackId === "") return null;
  for (const element of piece.querySelectorAll<HTMLElement>("[id]")) {
    if (legacyMarkdownFragmentId(element.id) === fallbackId) return element;
  }
  return null;
}

/**
 * The virtualized list mounts only some pieces, so a selection that holds all of it copies the
 * file's source in its place, keeping any selected text around it.
 */
function copyEnclosedMarkdown(event: ClipboardEvent, container: HTMLElement, markdown: string) {
  const list = container.firstElementChild;
  const { ownerDocument } = container;
  const selection = ownerDocument.getSelection();
  if (!list || !event.clipboardData || selection?.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const listRange = ownerDocument.createRange();
  listRange.selectNode(list);
  type Point = readonly [Node, number];
  const listStart: Point = [listRange.startContainer, listRange.startOffset];
  const listEnd: Point = [listRange.endContainer, listRange.endOffset];
  const selectionStart: Point = [range.startContainer, range.startOffset];
  const selectionEnd: Point = [range.endContainer, range.endOffset];
  // A span whose end comes before its start collapses to no text.
  const span = (from: Point, to: Point) => {
    const part = ownerDocument.createRange();
    part.setStart(...from);
    part.setEnd(...to);
    return part;
  };
  const startsOutside = range.compareBoundaryPoints(Range.START_TO_START, listRange) <= 0;
  const endsOutside = range.compareBoundaryPoints(Range.END_TO_END, listRange) >= 0;
  // A page-wide Select All in Chromium can end in the last row's text instead of past the list,
  // so a side inside the list counts only if it leaves none of the list's text out. A selection
  // wholly inside the list is left to the rendered pieces.
  if (
    !(startsOutside || endsOutside) ||
    !range.intersectsNode(list) ||
    (!startsOutside && span(listStart, selectionStart).toString().trim()) ||
    (!endsOutside && span(selectionEnd, listEnd).toString().trim())
  ) {
    return;
  }
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  // Selection text keeps the page's line breaks between blocks; Range.toString drops them.
  const textOf = (part: Range) => {
    selection.removeAllRanges();
    selection.addRange(part);
    return selection.toString();
  };
  const text = [
    textOf(span(selectionStart, listStart)),
    markdown,
    textOf(span(listEnd, selectionEnd)),
  ]
    .filter((part) => part.trim())
    .join("\n");
  if (anchorNode && focusNode) {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  event.preventDefault();
  // A rendered piece's own handler may already have written just its part.
  event.clipboardData.clearData();
  event.clipboardData.setData("text/plain", text);
}

// LegendList unmounts rows that leave its draw distance, which moves the start of a selection
// dragged past them. Keep the selected rows, and every row between them, mounted.
function useSelectedRowIndices(container: HTMLElement | null) {
  const [span, setSpan] = useState<readonly [number, number] | null>(null);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes to document selectionchange to track which rows a native selection covers
  useEffect(() => {
    if (!container) return;
    const { ownerDocument } = container;
    const update = () => {
      const selection = ownerDocument.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      let first = Infinity;
      let last = -Infinity;
      if (range?.intersectsNode(container)) {
        for (const row of container.querySelectorAll<HTMLElement>("[data-markdown-find-row]")) {
          if (!range.intersectsNode(row)) continue;
          const index = Number(row.dataset.markdownFindRow);
          first = Math.min(first, index);
          last = Math.max(last, index);
        }
      }
      setSpan((current) =>
        first > last
          ? null
          : current?.[0] === first && current[1] === last
            ? current
            : [first, last],
      );
    };
    ownerDocument.addEventListener("selectionchange", update);
    return () => {
      ownerDocument.removeEventListener("selectionchange", update);
      setSpan(null);
    };
  }, [container]);
  return span ? Array.from({ length: span[1] - span[0] + 1 }, (_, i) => span[0] + i) : undefined;
}

/** Renders Markdown pieces in a virtualized list; task offsets are file offsets. */
export function ChunkedMarkdown(props: {
  readonly chunks: readonly MarkdownChunk[];
  /** Link definitions from the whole file, so references resolve across pieces. */
  readonly definitions: string;
  /** Document-wide footnotes, so references and definitions resolve across pieces. */
  readonly footnotes?: MarkdownFootnotes | undefined;
  /** Shows a spinner after the last chunk while more of the file streams in. */
  readonly loading?: boolean;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { chunks, footnotes, onTaskListChange } = props;
  const more = useMoreCharactersLabel();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<LegendListRef | null>(null);
  const positionKey = previewPositionKey(
    props.threadRef.environmentId,
    props.threadRef.threadId,
    props.cwd,
    props.relativePath,
  );
  // A linked heading in a piece the list has not mounted, revealed once it mounts. It belongs to
  // the file and thread it was clicked in, which a caller may swap without remounting it.
  const [pendingLink, setPendingLink] = useState<{
    readonly positionKey: string;
    readonly target: HeadingTarget;
  } | null>(null);
  const pendingHeading = pendingLink?.positionKey === positionKey ? pendingLink.target : null;
  const setPendingHeading = (target: HeadingTarget | null) =>
    setPendingLink(target === null ? null : { positionKey, target });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- waits for the virtualized list to mount the piece holding a linked heading
  useEffect(() => {
    const root = rootRef.current;
    if (pendingHeading === null || !root) return;
    // A mounted piece already holds its headings; a cut or plain-text piece never will.
    const reveal = () => {
      const piece = mountedPiece(root, pendingHeading);
      if (piece === null) return;
      pieceHeading(piece, pendingHeading)?.scrollIntoView({ block: "start" });
      setPendingLink(null);
    };
    const view = root.ownerDocument.defaultView ?? window;
    const observer = new MutationObserver(reveal);
    observer.observe(root, { childList: true, subtree: true });
    const frame = view.requestAnimationFrame(reveal);
    return () => {
      observer.disconnect();
      view.cancelAnimationFrame(frame);
    };
  }, [pendingHeading]);
  const dropPendingHeading = () => setPendingHeading(null);
  // Pieces past the draw distance are not mounted, so a heading link finds its piece in the text.
  const revealLinkedHeading = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const anchor = isElementOfAnyWindow(event.target)
      ? event.target.closest<HTMLAnchorElement>('a[href^="#"]')
      : null;
    const href = anchor?.getAttribute("href");
    if (!href) return;
    const ids = chunkedMarkdownFragmentIds(href, Boolean(footnotes));
    if (!ids.id) return;

    // Mounted ids match the link as written, so an authored non-heading `id="fn-2"` wins over footnote routing.
    const pieceElement = anchor?.closest<HTMLElement>(".chat-markdown") ?? null;
    const local =
      (pieceElement && findScopedFragmentTarget(pieceElement, ids.decodedId)) ??
      findScopedFragmentTarget(event.currentTarget, ids.decodedId);
    if (local && !HEADING_TAG.test(local.tagName.toLowerCase())) {
      event.preventDefault();
      event.stopPropagation();
      local.scrollIntoView({ block: "start" });
      setPendingHeading(null);
      return;
    }

    const target = resolveChunkedMarkdownTarget({ href, chunks, footnotes, footnotesIndex });
    if (target === null) {
      if (!local) return;
      event.preventDefault();
      event.stopPropagation();
      local.scrollIntoView({ block: "start" });
      setPendingHeading(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const piece = mountedPiece(event.currentTarget, target);
    if (piece !== null) {
      pieceHeading(piece, target)?.scrollIntoView({ block: "start" });
      setPendingHeading(null);
      return;
    }
    setPendingHeading(target);
    void listRef.current?.scrollToIndex({ index: target.index, viewPosition: 0, animated: false });
  };
  const items: ChunkItem[] = [];
  let start = 0;
  let lines = 0;
  for (const [index, chunk] of chunks.entries()) {
    items.push({ kind: "chunk", index, start, chunk });
    lines += chunk.lines;
    start += chunk.text.length + 1;
  }
  const footnotesSection = buildMarkdownFootnotesSection(props.definitions, footnotes);
  const footnotesIndex = footnotesSection === null ? null : items.length;
  if (footnotesSection !== null) {
    items.push({ kind: "footnotes", index: items.length, section: footnotesSection });
  }
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const selectedRows = useSelectedRowIndices(container);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.threadRef.environmentId));
  const homeDirectory = config?.homeDirectory;
  const saved = savedPositions.get(positionKey);
  // The list applies its initial index once, so wait for the saved chunk to stream in.
  const awaitingSaved = props.loading && saved !== undefined && saved.index >= items.length;
  const spinner = (
    <div className="flex justify-center py-4">
      <Spinner size="md" tone="muted" />
    </div>
  );
  if (awaitingSaved) return spinner;
  // Mirrors what renderItem shows for the piece; links resolve as FileMarkdownPreview's do.
  const linkBase: LinkBase = {
    cwd: props.cwd,
    dir: fileMarkdownBaseDir(props.cwd, props.relativePath),
    windowsDrivePaths: config?.environment.capabilities.windowsDrivePaths,
    homeDirectory,
  };
  const findText = (row: number) => {
    const item = items[row];
    const piece = item?.kind === "footnotes" ? footnotes : item?.chunk;
    if (!item || !piece) return "";
    let text = findTextByPiece.get(piece);
    if (text !== undefined) return text;
    if (item.kind === "footnotes") {
      text = renderedMarkdownText(item.section.text, math, linkBase, CHUNK_FOOTNOTES_ONLY);
    } else if (item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      text = item.chunk.text;
    } else {
      const prepared = prepareMarkdownChunk(
        item.chunk.text,
        item.index,
        props.definitions,
        footnotes,
      );
      text = renderedMarkdownText(
        maskMarkdownFrontmatter(prepared.text),
        math,
        linkBase,
        prepared.footnotesMode === "omit-seeded"
          ? CHUNK_FOOTNOTES_OMIT_SEEDED
          : prepared.footnotesMode === "omit"
            ? CHUNK_FOOTNOTES_OMIT
            : undefined,
      );
    }
    findTextByPiece.set(piece, text);
    return text;
  };

  const list = (
    <div
      ref={(node) => {
        rootRef.current = node;
        setContainer(node);
        if (!node) return;
        // Native Select All selects the whole page, so the copy event fires outside the preview.
        const { ownerDocument } = node;
        const copyWholeFile = (event: ClipboardEvent) =>
          copyEnclosedMarkdown(event, node, joinMarkdownChunks(chunks));
        ownerDocument.addEventListener("copy", copyWholeFile);
        return () => ownerDocument.removeEventListener("copy", copyWholeFile);
      }}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={selectRenderedContentOnSelectAll}
      onClickCapture={revealLinkedHeading}
      // Scrolling or other input drops a heading still waiting for its piece.
      onWheelCapture={dropPendingHeading}
      onTouchStartCapture={dropPendingHeading}
      onPointerDownCapture={dropPendingHeading}
      onKeyDownCapture={dropPendingHeading}
    >
      <LegendList<ChunkItem>
        // The initial index only applies on mount, so another file or thread needs a new list.
        key={positionKey}
        ref={listRef}
        data={items}
        {...(saved && {
          initialScrollIndex: {
            index: Math.min(saved.index, Math.max(items.length - 1, 0)),
            viewOffset: saved.viewOffset,
          },
        })}
        onScroll={() => {
          const list = listRef.current?.getState();
          if (!list) return;
          savedPositions.set(positionKey, {
            index: list.start,
            viewOffset: list.positionAtIndex(list.start) - list.scroll,
          });
        }}
        // Rows re-render only when this changes; a new workspace revision re-mints their images.
        extraData={`${props.workspaceMutationId ?? ""}\0${
          footnotes
            ? `${props.definitions}\0${footnotes.stubs}\0${footnotes.definitions}\0${footnotes.chunkRefs.map((refs) => refs.join(",")).join("|")}`
            : props.definitions
        }`}
        {...(selectedRows && { alwaysRender: { indices: selectedRows } })}
        keyExtractor={(item) => (item.kind === "footnotes" ? "footnotes" : String(item.index))}
        estimatedItemSize={(lines / Math.max(items.length, 1)) * ESTIMATED_LINE_PX}
        drawDistance={800}
        recycleItems={false}
        // Keyboard scrolling only moves the focused element, and clicks keep Select All inside
        // the preview; F6 and opening the file (from the tree too) land here.
        tabIndex={-1}
        aria-keyshortcuts="Space Shift+Space"
        data-workspace-focus-default
        data-file-content-focus
        className="h-full scrollbar-gutter-both outline-none"
        contentContainerClassName="py-5"
        ListFooterComponent={props.loading ? spinner : null}
        renderItem={({ item }) => {
          if (item.kind === "footnotes") {
            return (
              <div
                className="pb-5"
                data-markdown-piece={item.index}
                data-markdown-find-row={item.index}
              >
                <FileMarkdownPreview
                  text={item.section.text}
                  cwd={props.cwd}
                  relativePath={props.relativePath}
                  threadRef={props.threadRef}
                  workspaceMutationId={props.workspaceMutationId}
                  className="mx-auto max-w-4xl px-6"
                  extensions={CHUNK_FOOTNOTES_ONLY}
                  onTaskListChange={
                    onTaskListChange &&
                    ((input) => {
                      const markerOffset = item.section.fileOffset(input.markerOffset);
                      if (markerOffset !== null) {
                        onTaskListChange({ markerOffset, checked: input.checked });
                      }
                    })
                  }
                />
              </div>
            );
          }
          if (item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
            return (
              <div
                className="pb-5"
                data-markdown-piece={item.index}
                data-markdown-find-row={item.index}
              >
                {/* One block this long (a huge fence or HTML block) is too slow to parse. */}
                <pre className="mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre">
                  <LineCappedText
                    text={item.chunk.text}
                    more={more}
                    total={Number.POSITIVE_INFINITY}
                  />
                </pre>
              </div>
            );
          }
          const prepared = prepareMarkdownChunk(
            item.chunk.text,
            item.index,
            props.definitions,
            footnotes,
          );
          return (
            <div
              className="pb-5"
              data-markdown-piece={item.index}
              data-markdown-find-row={item.index}
            >
              <FileMarkdownPreview
                text={item.chunk.text}
                definitions={prepared.prefix}
                cwd={props.cwd}
                relativePath={props.relativePath}
                threadRef={props.threadRef}
                workspaceMutationId={props.workspaceMutationId}
                className="mx-auto max-w-4xl px-6"
                extensions={
                  prepared.footnotesMode === "omit-seeded"
                    ? CHUNK_FOOTNOTES_OMIT_SEEDED
                    : prepared.footnotesMode === "omit"
                      ? CHUNK_FOOTNOTES_OMIT
                      : undefined
                }
                onTaskListChange={
                  onTaskListChange &&
                  ((input) =>
                    onTaskListChange({
                      markerOffset: item.start + input.markerOffset - prepared.offsetShift,
                      checked: input.checked,
                    }))
                }
              />
            </div>
          );
        }}
      />
    </div>
  );

  return (
    <RenderedMarkdownFind
      fileKey={positionKey}
      content={chunks}
      rowCount={items.length}
      rowText={findText}
      loading={props.loading === true}
      showRow={(row) =>
        listRef.current?.scrollToIndex({ index: row, viewPosition: 0, animated: false })
      }
    >
      {list}
    </RenderedMarkdownFind>
  );
}
