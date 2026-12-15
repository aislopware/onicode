import type { AssetResource, EnvironmentId } from "@onicode/contracts";
import { useGT } from "gt-react";
import { use, useEffect, useRef, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { FileIcon } from "~/icons";

import { ContextChip, ContextChipLabel } from "../ContextChip";
import { WorkspaceMutationIdContext } from "../chat/ChatMarkdownMedia";
import { middleTruncateAttachmentName } from "../composerInlineChip";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";
import { useVoiceSource } from "./voiceWaveform";

export function InlineAudioPreview(props: {
  readonly name: string;
  readonly mimeType?: string;
  readonly environmentId?: EnvironmentId | undefined;
  readonly resource?: AssetResource | undefined;
  readonly voiceDuration?: number | null;
  readonly file?: File | null;
  readonly onRemove?: (() => void) | undefined;
  readonly src?: string;
  readonly copyMarkdown?: string;
  readonly onOpen?: (() => void) | undefined;
  readonly variant?: "chip" | "bubble";
  readonly workspaceMutationId?: string | null | undefined;
}) {
  const gt = useGT();
  const mimeType =
    props.mimeType ?? (props.resource?._tag === "attachment" ? props.resource.mimeType : undefined);
  const playable = browserCanPlayAudio({
    name: props.name,
    ...(mimeType === undefined ? {} : { mimeType }),
  });
  const container = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const threadWorkspaceMutationId = use(WorkspaceMutationIdContext);
  const workspaceMutationId = props.workspaceMutationId ?? threadWorkspaceMutationId;
  const resource = props.resource;
  const asset = useAssetUrlState(
    playable && visible ? (props.environmentId ?? null) : null,
    playable && visible ? (resource ?? null) : null,
    // Its own revision, so opening the file preview still re-mints and the chip sees a file
    // replaced outside a turn.
    workspaceMutationId !== undefined &&
      (resource?._tag === "media-file" ||
        resource?._tag === "workspace-file" ||
        resource?._tag === "draft-workspace-file")
      ? JSON.stringify(["inline-audio", workspaceMutationId])
      : undefined,
  );
  const fileRevision = asset._tag === "Success" ? asset.fileRevision : undefined;
  // A replaced file gets a new revision; it goes in the URL since two mints in the same
  // millisecond sign identical URLs.
  const src = !visible
    ? undefined
    : asset._tag !== "Success"
      ? props.src
      : fileRevision === undefined
        ? asset.url
        : `${asset.url}${asset.url.includes("?") ? "&" : "?"}file-revision=${encodeURIComponent(fileRevision)}`;
  const source = useVoiceSource(props.name, props.voiceDuration, props.file, src);
  const failed = asset._tag === "Failure" || (source.url !== undefined && failedSrc === source.url);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- IntersectionObserver defers loading the audio until the element scrolls into view
  useEffect(() => {
    if (!playable) return;
    const element = container.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [playable]);

  if (!playable) {
    const label = middleTruncateAttachmentName(props.name);
    const chipContent = (
      <>
        <FileIcon aria-hidden className="size-[1em] shrink-0" />
        <ContextChipLabel className={props.variant === "bubble" ? "flex-1" : "max-w-72"}>
          {label}
        </ContextChipLabel>
      </>
    );
    return (
      <span data-markdown-copy={props.copyMarkdown}>
        {props.onOpen ? (
          <ContextChip
            kind="file"
            {...(props.variant === "bubble" ? { shape: "bubble" as const } : {})}
            render={<button type="button" />}
            onClick={props.onOpen}
            aria-label={gt`Preview ${{ name: props.name }}`}
            title={props.name}
          >
            {chipContent}
          </ContextChip>
        ) : props.src ? (
          <ContextChip
            kind="file"
            {...(props.variant === "bubble" ? { shape: "bubble" as const } : {})}
            render={
              <a href={props.src} target="_blank" rel="noopener noreferrer" download={props.name} />
            }
            aria-label={gt`Open ${{ name: props.name }}`}
            title={props.name}
          >
            {chipContent}
          </ContextChip>
        ) : (
          <ContextChip
            kind="file"
            {...(props.variant === "bubble" ? { shape: "bubble" as const } : {})}
            title={props.name}
          >
            {chipContent}
          </ContextChip>
        )}
      </span>
    );
  }

  return (
    <span
      ref={container}
      data-markdown-copy={props.copyMarkdown}
      className={props.voiceDuration ? "inline-flex max-w-full" : undefined}
    >
      <AudioPreview
        compact
        voice={
          props.voiceDuration
            ? { duration: props.voiceDuration, peaks: source.peaks, remove: props.onRemove }
            : undefined
        }
        variant={props.variant ?? "chip"}
        name={props.name}
        src={source.url ?? ""}
        revision={
          props.resource
            ? JSON.stringify([props.environmentId, props.resource, fileRevision ?? null])
            : (props.src ?? null)
        }
        failed={failed}
        onOpen={props.onOpen}
        onRetry={() => setFailedSrc(null)}
        onError={() => setFailedSrc(source.url ?? null)}
      />
    </span>
  );
}
