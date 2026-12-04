import { msg, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { MarkdownStyle } from "react-native-enriched-markdown";

import { Menu } from "../components/ui/Menu";
import { CopyTextButton } from "../features/threads/CopyTextButton";
import { useMarkdownCodeHighlight } from "../features/threads/markdownCodeHighlightState";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import type { HighlightedLines, HighlightedToken, HighlightScheme } from "../lib/highlights";
import { themeColorWithAlpha } from "../lib/mobileTheme";
import { CodeBlockFrame, CodeBlockHeaderButton } from "./CodeBlockFrame";
import { fencedCodeMarkdown } from "./codeBlockMarkdown";
import type { NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";

// Header names from enriched-markdown's CodeBlockLanguages.cpp that are not the fence capitalized.
const FENCE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  cc: "C++",
  cpp: "C++",
  cxx: "C++",
  cs: "C#",
  csharp: "C#",
  graphql: "GraphQL",
  md: "Markdown",
  objc: "Objective-C",
  objectivec: "Objective-C",
  php: "PHP",
  rb: "Ruby",
  scss: "SCSS",
  sql: "SQL",
  toml: "TOML",
  xml: "XML",
};

/** Tokens keyed by their character offset, with `null` for each line break. */
function keyedTokens(lines: HighlightedLines) {
  const tokens: Array<{ readonly key: number; readonly token: HighlightedToken | null }> = [];
  let offset = 0;
  for (const [lineIndex, line] of lines.entries()) {
    if (lineIndex > 0) tokens.push({ key: offset++, token: null });
    for (const token of line) {
      tokens.push({ key: offset, token });
      offset += token.content.length;
    }
  }
  return tokens;
}

// The native block's long-press menu, with its labels and iOS symbols.
const CODE_MENU_ACTIONS = [
  {
    id: "copy-code",
    title: msg({ context: "verb, copies the code" })`Copy`,
    image: "doc.on.doc",
  },
  { id: "copy-markdown", title: msg("Copy as Markdown"), image: "doc.text" },
];

/** A fence drawn like its native block: code the library cannot colour, or a previewable one. */
export function HighlightedCodeBlock(props: {
  readonly code: string;
  readonly fence: string;
  readonly language: string;
  /** False while a streaming reply has not closed this fence yet; highlighting waits for it. */
  readonly complete: boolean;
  readonly scheme: HighlightScheme;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly codeStyle: NonNullable<MarkdownStyle["codeBlock"]>;
  /** A rendered view of the code, offered by a header toggle once the fence closes. */
  readonly preview?: () => ReactNode;
}) {
  const { code, codeStyle, textStyle } = props;
  const gt = useGT();
  const resolve = useMessages();
  const [wrapped, setWrapped] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const previewing = showPreview && props.complete && props.preview !== undefined;
  const previewLabel = previewing ? gt`Show markdown source` : gt`Show rendered markdown`;
  const lines = useMarkdownCodeHighlight({
    code,
    language: props.language,
    theme: props.scheme,
    enabled: props.complete,
  });
  const fence = props.fence.toLowerCase();
  const text = (
    // Not selectable: as in the native block, a long-press opens the copy menu instead.
    <Text
      style={{
        color: codeStyle.color,
        fontFamily: codeStyle.fontFamily,
        fontSize: codeStyle.fontSize,
        lineHeight: codeStyle.lineHeight,
      }}
    >
      {lines
        ? keyedTokens(lines).map(({ key, token }) =>
            token === null ? (
              "\n"
            ) : (
              <Text key={key} style={token.color ? { color: token.color } : undefined}>
                {token.content}
              </Text>
            ),
          )
        : code}
    </Text>
  );
  // Inside the scroller: on iOS an ancestor JS responder disables a ScrollView's panning.
  const content = (
    <Menu
      shouldOpenOnLongPress
      actions={CODE_MENU_ACTIONS.map((action) => ({ ...action, title: resolve(action.title) }))}
      style={{ flexGrow: 1 }}
      onPressAction={({ nativeEvent }) => {
        copyTextWithHaptic(
          nativeEvent.event === "copy-markdown" ? fencedCodeMarkdown(code, props.fence) : code,
        );
      }}
    >
      <Pressable style={{ padding: codeStyle.padding }}>{text}</Pressable>
    </Menu>
  );
  return (
    <CodeBlockFrame
      label={FENCE_DISPLAY_NAMES[fence] ?? fence.charAt(0).toUpperCase() + fence.slice(1)}
      textStyle={textStyle}
      actions={
        <>
          {props.preview && props.complete ? (
            <CodeBlockHeaderButton
              icon={previewing ? "chevron.left.forwardslash.chevron.right" : "eye"}
              label={previewLabel}
              textStyle={textStyle}
              onPress={() => setShowPreview((value) => !value)}
            />
          ) : null}
          {previewing ? null : (
            <CodeBlockHeaderButton
              icon="text.alignleft"
              label={wrapped ? gt`Disable line wrap` : gt`Wrap lines`}
              textStyle={textStyle}
              active={wrapped}
              onPress={() => setWrapped((value) => !value)}
            />
          )}
          <CopyTextButton
            accessibilityLabel={gt`Copy code`}
            text={code}
            buttonSize={18}
            iconSize={14}
            tintColor={themeColorWithAlpha(textStyle.codeColor, 0.6)}
            copiedTintColor={textStyle.codeColor}
          />
        </>
      }
    >
      {previewing ? (
        <View style={{ padding: codeStyle.padding }}>{props.preview?.()}</View>
      ) : wrapped ? (
        content
      ) : (
        <ScrollView
          horizontal
          // As in the thread feed: with the keyboard open, the first long-press reaches the copy menu.
          keyboardShouldPersistTaps="always"
          contentContainerStyle={{ flexGrow: 1 }}
        >
          {content}
        </ScrollView>
      )}
    </CodeBlockFrame>
  );
}
