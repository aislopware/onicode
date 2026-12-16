import type { ScopedThreadRef } from "@onicode/contracts";

import ChatMarkdown from "~/components/ChatMarkdown";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { resolvePathLinkTarget } from "@onicode/shared/fileLinks";
import { withMarkdownDefinitions } from "@onicode/shared/markdownChunks";
import { isWindowsAbsolutePath } from "@onicode/shared/path";
import { maskMarkdownFrontmatter } from "@onicode/shared/markdownFrontmatter";
import { lineCutMarkdown, useMoreCharactersLabel } from "./shownText";

/** The folder a Markdown file's relative links and images resolve from. */
export function fileMarkdownBaseDir(cwd: string, relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const lastSeparator = isWindowsAbsolutePath(cwd)
    ? Math.max(slash, relativePath.lastIndexOf("\\"))
    : slash;
  return lastSeparator >= 0
    ? resolvePathLinkTarget(relativePath.slice(0, lastSeparator + 1), cwd)
    : cwd;
}

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly className?: string;
  /** Link definitions shared from elsewhere in the file; never laid out, so never cut. */
  readonly definitions?: string;
  readonly extensions?: MarkdownExtensions | undefined;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const more = useMoreCharactersLabel();
  const imageBaseDir = fileMarkdownBaseDir(props.cwd, props.relativePath);

  const masked = maskMarkdownFrontmatter(props.text);
  const text = lineCutMarkdown(masked, more);
  return (
    <ChatMarkdown
      text={props.definitions ? withMarkdownDefinitions(text, props.definitions) : text}
      cwd={props.cwd}
      imageBaseDir={imageBaseDir}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
      className={props.className ?? "mx-auto max-w-4xl px-6 py-5"}
      {...(props.extensions ? { extensions: props.extensions } : {})}
      // Task offsets point into the shown text, which no longer matches a file with a cut line.
      onTaskListChange={text === masked ? props.onTaskListChange : undefined}
    />
  );
}
