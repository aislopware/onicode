import { File } from "expo-file-system";
import { useGT } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { ControlPill } from "../../components/ui/ControlPill";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { useContentBottomInset, useContentTopInset } from "../../components/ui/useBarInset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import {
  EPUB_PREVIEW_GLOBAL,
  EPUB_PREVIEW_MAX_BYTES,
  epubChapterOptions,
  epubPreviewBaseUrl,
  epubPreviewBytes,
  epubPreviewDocument,
  epubPreviewMessage,
  epubPreviewTheme,
  epubSelectedOption,
  isLocalEpubUri,
  type EpubBook,
  type EpubLocation,
} from "./epub-preview-document";

let epubPreviewScript: string | undefined;

// About 1 MB of desktop parser code: read on the first book opened, not at app start.
function loadEpubPreviewScript(): string {
  if (epubPreviewScript === undefined) {
    const script: unknown = require("@onicode/mobile-epub-preview");
    epubPreviewScript = typeof script === "string" ? script : "";
  }
  return epubPreviewScript;
}

/** A local book as page scripts, or null when it is past the preview limit. */
async function localEpubScripts(uri: string): Promise<ReadonlyArray<string> | null> {
  const file = new File(uri);
  if (file.size > EPUB_PREVIEW_MAX_BYTES) return null;
  return epubPreviewBytes(await file.base64());
}

/** Reads an EPUB, remote or local, with the desktop's renderer, one chapter at a time. */
export function EpubFilePreview(props: {
  readonly uri: string | null;
  readonly name: string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const header = useContentTopInset();
  const bottom = useContentBottomInset();
  const background = String(useUniwindTheme()["--color-sheet"]);
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const webView = useRef<WebView<object>>(null);
  const [book, setBook] = useState<EpubBook | null>(null);
  const [page, setPage] = useState<{
    index: number;
    title: string | null;
    anchor?: string | null;
  } | null>(null);
  const [failure, setFailure] = useState<{ message: string; retry: boolean } | null>(null);
  const uri = props.uri;
  const baseUrl = uri ? epubPreviewBaseUrl(uri) : null;
  const local = uri !== null && isLocalEpubUri(uri);
  // Later theme changes restyle the page in place, so the reader keeps its chapter.
  const [initialTheme] = useState({ dark, background });
  const source = useMemo(
    () =>
      uri && baseUrl
        ? {
            html: epubPreviewDocument(
              loadEpubPreviewScript(),
              { src: local ? null : uri, dark: initialTheme.dark },
              initialTheme.background,
            ),
            baseUrl,
          }
        : null,
    [uri, baseUrl, local, initialTheme],
  );
  const applyTheme = () =>
    webView.current?.injectJavaScript(epubPreviewTheme({ dark, background }));
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- Restyles the reader page, which lives outside React, when the theme changes.
  useEffect(() => {
    webView.current?.injectJavaScript(epubPreviewTheme({ dark, background }));
  }, [dark, background]);
  const tooLarge = () => ({ message: gt("Preview limited to files under 50 MB."), retry: false });
  const unrendered = () => ({ message: gt("The file could not be rendered."), retry: true });
  const sendBytes = () => {
    const view = webView.current;
    if (!view || !uri) return;
    localEpubScripts(uri).then(
      (scripts) => {
        if (webView.current !== view) return;
        if (scripts === null) {
          setFailure(tooLarge());
          return;
        }
        for (const script of scripts) view.injectJavaScript(script);
      },
      () => {
        if (webView.current === view) setFailure(unrendered());
      },
    );
  };
  if (!uri) return <FilePreviewLoading message={gt("Loading file…")} />;
  if (!source || failure !== null) {
    return (
      <View
        className="flex-1 items-center justify-center bg-sheet px-6"
        style={{ paddingTop: header }}
      >
        <EmptyState
          title={gt("No preview for this file")}
          detail={failure?.message ?? gt("The file could not be rendered.")}
          {...(failure?.retry ? { actionLabel: gt("Try again"), onAction: props.onRetry } : {})}
        />
      </View>
    );
  }
  const index = page?.index ?? book?.first ?? 0;
  const chapterLabel = (chapter: number) =>
    book?.chapters[chapter]?.title ??
    (chapter === index ? page?.title : null) ??
    gt("Chapter {number}", { number: String(chapter + 1) });
  const options = book ? epubChapterOptions(book, chapterLabel) : [];
  const selected = epubSelectedOption(options, { index, anchor: page?.anchor ?? null });
  const previous = book?.chapters.findLastIndex((chapter, i) => i < index && chapter.linear) ?? -1;
  const next = book?.chapters.findIndex((chapter, i) => i > index && chapter.linear) ?? -1;
  const go = (location: EpubLocation) =>
    webView.current?.injectJavaScript(
      `window.${EPUB_PREVIEW_GLOBAL}?.show(${location.index},${JSON.stringify(location.anchor ?? null)});true;`,
    );
  // A right-to-left book puts Previous on the right, pointing right, as desktop does.
  const previousIcon = book?.rtl ? "chevron.right" : "chevron.left";
  const nextIcon = book?.rtl ? "chevron.left" : "chevron.right";
  return (
    <View className="flex-1 bg-sheet" style={{ paddingTop: header, paddingBottom: bottom }}>
      {options.length > 1 ? (
        <View
          className={`${book?.rtl ? "flex-row-reverse" : "flex-row"} items-center gap-2 border-b border-border px-3 py-2`}
        >
          <ControlPill
            icon={previousIcon}
            accessibilityLabel={gt("Previous chapter")}
            disabled={previous < 0}
            onPress={() => go({ index: previous })}
          />
          <View className="min-w-0 flex-1 items-center">
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={gt("Chapter", { $context: "noun, book chapter picker" })}
              actions={options.map((option, i) => ({
                id: String(i),
                title: option.title,
                state: i === selected ? ("on" as const) : ("off" as const),
              }))}
              onPressAction={({ nativeEvent }) => {
                const option = options[Number(nativeEvent.event)];
                if (option) go(option);
              }}
            >
              <ControlPill variant="pill" label={options[selected]?.title ?? chapterLabel(index)} />
            </Menu>
          </View>
          <ControlPill
            icon={nextIcon}
            accessibilityLabel={gt("Next chapter")}
            disabled={next < 0}
            onPress={() => go({ index: next })}
          />
        </View>
      ) : null}
      <View className="flex-1">
        <WebView
          ref={webView}
          source={source}
          originWhitelist={["*"]}
          accessibilityLabel={props.name}
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction
          allowFileAccess={false}
          setSupportMultipleWindows={false}
          textZoom={100}
          onMessage={(event) => {
            const message = epubPreviewMessage(event.nativeEvent.data);
            if (message?.type === "book") {
              setBook(message);
              applyTheme();
            } else if (message?.type === "page") setPage(message);
            else if (message?.type === "bytes") void sendBytes();
            else if (message?.type === "link") void tryOpenWebLink(message.url, "file-preview");
            else if (message?.type === "error") {
              setFailure(message.code === "file-too-large" ? tooLarge() : unrendered());
            }
          }}
          // Chapters load in a srcdoc frame; a link the book holds goes through `link` instead.
          onShouldStartLoadWithRequest={(request) =>
            request.url === source.baseUrl ||
            request.url === "about:srcdoc" ||
            request.url === "about:blank"
          }
          onError={() => setFailure(unrendered())}
          style={{ flex: 1, backgroundColor: "transparent" }}
        />
        {page === null ? (
          <View className="absolute inset-0">
            <FilePreviewLoading message={gt("Loading file…")} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
