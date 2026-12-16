import { settlePromise } from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { resolveMobileMarkdownMediaSource } from "../../lib/markdownMediaSource";
import { getBrowseDirectoryPath } from "@onicode/client-runtime/state/projects";
import { maskMarkdownFrontmatter } from "@onicode/shared/markdownFrontmatter";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { Platform, View } from "react-native";
import { LegendList } from "@legendapp/list/react-native";
import {
  cutSourceLines,
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  splitMarkdown,
} from "@onicode/shared/markdownChunks";
import { splitMarkdownFootnotes, splitMarkdownPiece } from "../../lib/markdownDocument";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { RefreshControl } from "../../components/ui/RefreshControl";

import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  ThreadMarkdownImage,
  ThreadMarkdownImageView,
  ThreadMarkdownImageUnavailable,
} from "../threads/ThreadMarkdownImage";
import { ThreadMarkdownVideo } from "../threads/ThreadMarkdownVideo";
import { markdownFileEmbedLabel, resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import {
  normalizeNativeMarkdownUrl,
  resolveMarkdownLinkPresentation,
} from "../../lib/markdownLinks";
import { AppText as Text } from "../../components/ui/AppText";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useMarkdownImageSource } from "../../native/useMarkdownImageSource";
import { useMarkdownImageRevision } from "../threads/markdownImageRevision";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type NativeMarkdownTextStyle,
} from "../../native/SelectableMarkdownText";
import {
  fileRoutePathSegments,
  resolveMarkdownFileLinkPath,
  resolveWorkspaceFilePath,
} from "./filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

interface PreviewPiece {
  readonly text: string;
  readonly source: boolean;
  /** The split's piece this renders, or none for the shared footnotes list. */
  readonly chunk?: number;
  readonly gapAfter: boolean;
  /** Rows it takes, for the list's size estimate; a long source line wraps into several. */
  readonly rows: number;
}

// About how many monospace characters one phone row holds before a source line wraps.
const SOURCE_ROW_CHARS = 48;

interface MarkdownPreviewStyles {
  readonly nativeTextStyle: NativeMarkdownTextStyle;
}

export function useMarkdownPreviewStyles(): MarkdownPreviewStyles {
  const { appearance, fontFamilies, monoFontFamily } = useAppearancePreferences();
  const nativeMarkdownTypography = resolveNativeMarkdownTypography(appearance.baseFontSize);
  const theme = useUniwindTheme();
  const body = theme["--color-md-body"];
  const strong = theme["--color-md-strong"];
  const link = theme["--color-md-link"];
  const blockquoteBorder = theme["--color-md-blockquote-border"];
  const codeBackground = theme["--color-md-code-bg"];
  const codeText = theme["--color-md-code-text"];
  const horizontalRule = theme["--color-md-hr"];
  const regularFontFamily = fontFamilies.regular;
  const boldFontFamily = fontFamilies.bold;

  return {
    nativeTextStyle: {
      color: body,
      strongColor: strong,
      mutedColor: body,
      linkColor: link,
      inlineCodeColor: codeText,
      codeColor: codeText,
      codeBackgroundColor: codeBackground,
      codeBlockBackgroundColor: codeBackground,
      fileTextColor: codeText,
      quoteMarkerColor: blockquoteBorder,
      dividerColor: horizontalRule,
      fontSize: nativeMarkdownTypography.fontSize,
      lineHeight: nativeMarkdownTypography.lineHeight,
      headingFontSizes: nativeMarkdownTypography.headingFontSizes,
      fontFamily: regularFontFamily,
      headingFontFamily: boldFontFamily,
      boldFontFamily,
      monoFontFamily,
    },
  };
}

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly captured?: boolean;
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly relativePath: string;
  readonly threadId: ThreadId | null;
  readonly onRefresh?: () => Promise<void> | void;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [expandedFile, setExpandedFile] = useState<FilePreviewSource | null>(null);
  const [expandedVideo, setExpandedVideo] = useState<VideoPreviewSource | null>(null);
  const handlePullToRefresh = async () => {
    if (!props.onRefresh) {
      return;
    }
    setIsPullRefreshing(true);
    // RefreshControl only needs the spinner cleared; the caller surfaces its own errors.
    await settlePromise(async () => props.onRefresh?.());
    setIsPullRefreshing(false);
  };
  const markdownDirectory = getBrowseDirectoryPath(
    resolveWorkspaceFilePath(props.cwd, props.relativePath),
  );
  const renderImage: MarkdownImageRenderer = (image) => {
    const media = resolveMobileMarkdownMediaSource(image.href, {
      threadId: props.threadId ?? undefined,
      workspaceRoot: markdownDirectory,
      imageEmbed: true,
    });
    const preview = resolveMarkdownMediaPreview(image.href, {
      environmentId: props.environmentId,
      threadId: props.threadId ?? undefined,
      workspaceRoot: markdownDirectory,
      captured: props.captured,
      imageEmbed: true,
      platform: Platform.OS,
    });
    const fileLink = resolveMarkdownLinkPresentation(image.href);
    if (
      (preview && preview.kind !== "image" && preview.kind !== "video") ||
      (!props.captured && fileLink.kind === "file" && fileLink.line !== undefined)
    ) {
      const name =
        preview?.source.name ?? (fileLink.kind === "file" ? fileLink.label : gt`Open file`);
      return (
        <Text
          accessibilityRole="link"
          accessibilityLabel={gt`Open ${{ name }}`}
          onPress={() => openMedia(image.href, true)}
          style={{ color: styles.nativeTextStyle.linkColor }}
        >
          {name}
        </Text>
      );
    }
    if (media?.access === "direct") {
      if (media.kind === "video") {
        return (
          <ThreadMarkdownVideo
            source={{
              type: "media",
              name: media.name,
              mimeType: media.mimeType,
              uri: normalizeNativeMarkdownUrl(media.uri),
              actionsSource: preview?.source.actionsSource,
            }}
            thumbnailVisible
          />
        );
      }
      return (
        <ThreadMarkdownImageView
          uri={normalizeNativeMarkdownUrl(media.uri)}
          sourceKey={media.uri}
          unavailable={false}
          alt={image.alt}
          format={media.mimeType === "image/svg+xml" ? "svg" : undefined}
          actionsSource={preview?.source.actionsSource}
          onPressPreview={setExpandedFile}
        />
      );
    }
    if (props.captured || media === null || media.access === "unavailable") {
      return <ThreadMarkdownImageUnavailable alt={image.alt} />;
    }
    if (media.kind === "video") {
      return preview?.kind === "video" ? (
        <ThreadMarkdownVideo source={preview.source} thumbnailVisible />
      ) : (
        <ThreadMarkdownImageUnavailable alt={image.alt} />
      );
    }
    return (
      <ThreadMarkdownImage
        environmentId={props.environmentId}
        resource={media.resource}
        alt={image.alt}
        srcFragment={media.srcFragment}
        actionsSource={preview?.source.actionsSource}
        onPressPreview={setExpandedFile}
      />
    );
  };
  const styles = useMarkdownPreviewStyles();
  const { mathRenderingEnabled } = useAppearancePreferences();
  const resolveImageSource = useMarkdownImageSource({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: markdownDirectory,
    captured: props.captured,
  });
  const imageRevision = useMarkdownImageRevision({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: markdownDirectory,
    captured: props.captured,
  });
  const openMedia = (href: string, imageEmbed = false) => {
    const media = resolveMarkdownMediaPreview(href, {
      environmentId: props.environmentId,
      threadId: props.threadId ?? undefined,
      workspaceRoot: markdownDirectory,
      captured: props.captured,
      imageEmbed,
      platform: Platform.OS,
    });
    if (!media || media.kind === "file") {
      const fileLink = resolveMarkdownLinkPresentation(href);
      if (props.captured || fileLink.kind !== "file") return false;
      const target = resolveMarkdownFileLinkPath(
        props.cwd,
        markdownDirectory,
        fileLink.path,
        appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
      );
      if (target === null) return false;
      const params = {
        environmentId: String(props.environmentId),
        path: fileRoutePathSegments(target),
        ...(fileLink.line ? { line: String(fileLink.line) } : {}),
      };
      if (props.threadId) {
        navigation.navigate("ThreadFile", { ...params, threadId: String(props.threadId) });
      } else {
        navigation.dispatch(StackActions.push("NewTaskFile", { ...params, cwd: props.cwd }));
      }
      return true;
    }
    if (media.kind === "video") setExpandedVideo(media.source);
    else setExpandedFile(media.source);
    return true;
  };
  const onImagePress = (href: string) => {
    openMedia(href, true);
  };
  const onLinkPress = (href: string) => {
    if (!openMedia(href)) void tryOpenWebLink(href, "markdown-link");
  };

  const refreshControl = props.onRefresh ? (
    <RefreshControl refreshing={isPullRefreshing} onRefresh={() => void handlePullToRefresh()} />
  ) : undefined;
  const renderMarkdown = (markdown: string) => (
    <SelectableMarkdownText
      markdown={markdown}
      fileEmbedLabel={(href) =>
        markdownFileEmbedLabel(
          href,
          {
            environmentId: props.environmentId,
            threadId: props.threadId ?? undefined,
            workspaceRoot: markdownDirectory,
            captured: props.captured,
            platform: Platform.OS,
          },
          false,
        )
      }
      onLinkPress={onLinkPress}
      renderImage={renderImage}
      resolveImageSource={resolveImageSource}
      imageRevision={imageRevision}
      onImagePress={onImagePress}
      textStyle={styles.nativeTextStyle}
    />
  );
  const modals = (
    <>
      <FilePreviewModal source={expandedFile} onRequestClose={() => setExpandedFile(null)} />
      <VideoPreviewModal source={expandedVideo} onRequestClose={() => setExpandedVideo(null)} />
    </>
  );
  // Only chunks near the viewport mount, so only they pay for the JS rewrites and native parse.
  // A piece this long (one huge fence or HTML block) is too slow to parse, so it shows as source,
  // in runs so no one text view lays out all of it.
  const { split, pieces } = useMemo(() => {
    const split = splitMarkdown(maskMarkdownFrontmatter(props.markdown), undefined, {
      complete: true,
      math: mathRenderingEnabled,
    });
    const pieces = split.chunks.flatMap((chunk, index): PreviewPiece[] => {
      if (chunk.text.length <= LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
        return [
          { text: chunk.text, source: false, chunk: index, gapAfter: true, rows: chunk.lines },
        ];
      }
      const runs = cutSourceLines(chunk.text);
      return runs.map((text, index) => ({
        text,
        source: true,
        gapAfter: index === runs.length - 1,
        rows: Math.max(text.split("\n").length, Math.ceil(text.length / SOURCE_ROW_CHARS)),
      }));
    });
    const notes = split.footnotes?.definitions;
    if (notes) {
      pieces.push({ text: notes, source: false, gapAfter: false, rows: notes.split("\n").length });
    }
    return { split, pieces };
  }, [props.markdown, mathRenderingEnabled]);
  return (
    <View className="flex-1 bg-sheet">
      <LegendList
        renderScrollComponent={NativeScrollView}
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={refreshControl}
        data={pieces}
        keyExtractor={(_piece, index) => String(index)}
        estimatedItemSize={
          (styles.nativeTextStyle.lineHeight *
            pieces.reduce((rows, piece) => rows + piece.rows, 0)) /
          pieces.length
        }
        recycleItems={false}
        contentContainerStyle={{ paddingHorizontal: 18, paddingVertical: 18 }}
        ItemSeparatorComponent={ChunkSeparator}
        renderItem={({ item }) => (
          <View className="mx-auto w-full max-w-[760px]">
            {item.source ? (
              <Text selectable className="font-mono text-xs leading-5 text-foreground">
                {item.text}
              </Text>
            ) : (
              renderMarkdown(
                item.chunk === undefined
                  ? (splitMarkdownFootnotes(split) ?? "")
                  : splitMarkdownPiece(split, item.chunk),
              )
            )}
          </View>
        )}
      />
      {modals}
    </View>
  );
}

function ChunkSeparator(props: { readonly leadingItem: PreviewPiece }) {
  return props.leadingItem.gapAfter ? <View className="h-5" /> : null;
}
