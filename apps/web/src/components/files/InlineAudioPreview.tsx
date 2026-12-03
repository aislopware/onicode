import type { AssetResource, EnvironmentId } from "@onicode/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { FileIcon } from "~/icons";

import { ContextChip, ContextChipLabel } from "../ContextChip";
import { middleTruncateAttachmentName } from "../composerInlineChip";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";

export function InlineAudioPreview(props: {
  readonly name: string;
  readonly mimeType?: string;
  readonly environmentId?: EnvironmentId;
  readonly resource?: AssetResource;
  readonly src?: string;
  readonly copyMarkdown?: string;
  readonly onOpen?: () => void;
  readonly variant?: "chip" | "bubble";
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
  const asset = useAssetUrlState(
    playable && visible ? (props.environmentId ?? null) : null,
    playable && visible ? (props.resource ?? null) : null,
  );
  const src = visible ? (asset._tag === "Success" ? asset.url : props.src) : undefined;
  const failed = asset._tag === "Failure" || (src !== undefined && failedSrc === src);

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
            aria-label={gt("Preview {name}", { name: props.name })}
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
            aria-label={gt("Open {name}", { name: props.name })}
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
    <span ref={container} data-markdown-copy={props.copyMarkdown}>
      <AudioPreview
        compact
        variant={props.variant ?? "chip"}
        name={props.name}
        src={src ?? ""}
        revision={
          props.resource
            ? JSON.stringify([props.environmentId, props.resource])
            : (props.src ?? null)
        }
        failed={failed}
        onOpen={props.onOpen}
        onRetry={() => setFailedSrc(null)}
        onError={() => setFailedSrc(src ?? null)}
      />
    </span>
  );
}
