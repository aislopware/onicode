import { ZIP_ERROR_CODES } from "@onicode/client-runtime/zip/error";
import { zipErrorText } from "@onicode/client-runtime/zip/error-messages";
import { File } from "expo-file-system";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { useContentBottomInset, useContentTopInset } from "../../components/ui/useBarInset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { FilePasswordPrompt } from "./FilePasswordPrompt";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import {
  EPUB_PREVIEW_MAX_BYTES,
  EPUB_ZOOM,
  epubChapterOptions,
  epubPreviewBaseUrl,
  epubPreviewBytes,
  epubPreviewCall,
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
  const messages = useMessages();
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
  const [locked, setLocked] = useState<{ incorrect: boolean } | null>(null);
  const [narration, setNarration] = useState({ available: false, playing: false, failed: false });
  const [zoom, setZoom] = useState(1);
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
  const failureFor = (code: string | null) => {
    if (code === "epub-drm")
      return { message: gt("This ebook requires a reader that supports its DRM."), retry: false };
    const zipCode = ZIP_ERROR_CODES.find((known) => known === code);
    return zipCode ? { message: zipErrorText(zipCode, messages), retry: false } : unrendered();
  };
  const call = (...args: Parameters<typeof epubPreviewCall>) =>
    webView.current?.injectJavaScript(epubPreviewCall(...args));
  const changeZoom = (next: number) => {
    setZoom(next);
    call("zoom", next);
  };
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
  const go = (location: EpubLocation) => call("show", location.index, location.anchor ?? null);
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
      {page !== null ? (
        <View className="flex-row items-center justify-end gap-2 border-b border-border px-3 py-2">
          <ControlPill
            icon="minus"
            accessibilityLabel={gt("Decrease reading size")}
            disabled={zoom <= EPUB_ZOOM.min}
            onPress={() => changeZoom(zoom - EPUB_ZOOM.step)}
          />
          <Text className="min-w-10 text-center text-xs text-foreground-muted tabular-nums">
            {`${Math.round(zoom * 100)}%`}
          </Text>
          <ControlPill
            icon="plus"
            accessibilityLabel={gt("Increase reading size")}
            disabled={zoom >= EPUB_ZOOM.max}
            onPress={() => changeZoom(zoom + EPUB_ZOOM.step)}
          />
          <ControlPill
            icon="arrow.counterclockwise"
            accessibilityLabel={gt("Reset reading size")}
            disabled={zoom === 1}
            onPress={() => changeZoom(1)}
          />
        </View>
      ) : null}
      {page !== null && narration.available ? (
        <View className="flex-row items-center gap-2 border-b border-border px-3 py-2">
          <ControlPill
            variant="pill"
            icon={narration.playing ? "pause" : "headphones"}
            label={narration.playing ? gt("Pause narration") : gt("Read aloud")}
            onPress={() => call("narrate")}
          />
          {narration.failed ? (
            <Text
              accessibilityLiveRegion="polite"
              className="min-w-0 flex-1 text-xs text-foreground-muted"
            >
              {gt("Could not play narration.")}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View className="flex-1">
        <WebView
          ref={webView}
          source={source}
          originWhitelist={["*"]}
          accessibilityLabel={props.name}
          allowsInlineMediaPlayback
          // Narration starts from a native button; a book's own media gets no autoplay or script.
          mediaPlaybackRequiresUserAction={false}
          allowFileAccess={false}
          setSupportMultipleWindows={false}
          textZoom={100}
          onMessage={(event) => {
            const message = epubPreviewMessage(event.nativeEvent.data);
            if (message?.type === "book") {
              setBook(message);
              applyTheme();
              call("zoom", zoom);
            } else if (message?.type === "page") setPage(message);
            else if (message?.type === "password") setLocked({ incorrect: message.incorrect });
            else if (message?.type === "narration")
              setNarration({
                available: message.available,
                playing: message.playing,
                failed: message.failed,
              });
            else if (message?.type === "bytes") void sendBytes();
            else if (message?.type === "link") void tryOpenWebLink(message.url, "file-preview");
            else if (message?.type === "error") {
              setFailure(message.code === "file-too-large" ? tooLarge() : failureFor(message.code));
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
        {locked !== null ? (
          <View className="absolute inset-0 bg-sheet">
            <FilePasswordPrompt
              incorrect={locked.incorrect}
              onSubmit={(password) => {
                setLocked(null);
                call("unlock", password);
              }}
            />
          </View>
        ) : page === null ? (
          <View className="absolute inset-0">
            <FilePreviewLoading message={gt("Loading file…")} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
