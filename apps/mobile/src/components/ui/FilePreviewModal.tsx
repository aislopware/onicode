import * as Dialog from "./Dialog";
import { requireNativeModule } from "expo";
import { type M, useMessages, msg, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import type {
  FilePreviewImage,
  FilePreviewModalProps,
  FilePreviewViewerProps,
} from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";

export type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";

type PresentFilesOptions = readonly [
  labels?: Readonly<Record<string, string>>,
  drawableIndexes?: readonly number[],
];

const NativeControls = requireNativeModule<{
  presentFile(
    uri: string,
    name: string,
    sourceIdentifier: string,
    identifier: string,
  ): Promise<void>;
  /** Resolves with the index of the image the user chose to draw on, if they did. */
  presentFiles(
    uris: readonly (string | null)[],
    names: readonly string[],
    selectedIndex: number,
    sourceIdentifiers: readonly string[],
    identifier: string,
    ...options: PresentFilesOptions
  ): Promise<number | null | undefined>;
  /** Absent on native builds whose `presentFiles` refuses the labels. */
  readonly presentFilesTakesLabels?: boolean;
  /** Absent on native builds whose `presentFiles` refuses drawable indexes. */
  readonly presentFilesTakesDrawable?: boolean;
  updateFile(identifier: string, index: number, uri: string | null): Promise<void>;
  dismissFile(identifier: string): Promise<void>;
  /** Absent on native builds older than this JS; their viewers then read as still open. */
  isFilePreviewFinished?(identifier: string): boolean;
}>("OniNativeControls");

function imageViewerLabels(m: M) {
  return {
    loadFailed: m(msg("This image could not be loaded.")),
    retry: m(msg("Try Again")),
    save: m(msg("Save to Photos")),
    saved: m(msg("Saved to Photos")),
    saveFailedTitle: m(msg("Could not save image")),
    saveFailed: m(msg("Photos could not save this image.")),
    saveNotAllowed: m(msg`Allow ${{ app: "Onicode" }} to add photos in Settings.`),
    ok: m(msg("OK")),
    close: m(msg("Close")),
    share: m(msg({ context: "verb, opens the system share sheet" })`Share`),
    position: m(msg`${{ position: "{position}" }} of ${{ total: "{total}" }}`),
    draw: m(msg("Draw on image")),
  };
}

// Null tells the viewer an image failed; undefined means its URL has not arrived yet.
const nativeUri = (image: FilePreviewImage) => (image.failed ? null : image.uri);

function NativeFilePreview(props: FilePreviewViewerProps) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const gt = useGT();
  const identifier = useId();
  // Later URLs reach the native presentation through updateFile instead of presenting again.
  const [presented] = useState(props.source);
  const delivered = useRef<(string | null | undefined)[]>([]);
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const onPresent = useEffectEvent((isFinished: () => boolean) => props.onPresent?.(isFinished));
  const onDraw = useEffectEvent((index: number) => props.onDraw?.(index));
  const [drawable] = useState(() => props.onDraw !== undefined);
  const onOpenError = useEffectEvent((error: unknown) => {
    if (props.onOpenError) props.onOpenError(error);
    else
      Dialog.alert(gt`Could not open preview`, gt`The file could not be loaded. Please try again.`);
  });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- presents the native file preview and dismisses it on cleanup
  useEffect(() => {
    let canceled = false;
    let presentation: Promise<number | null | undefined | void>;
    // Images hand over before every URL resolves; other files must download first so Quick Look can refuse them.
    if (presented.kind === "image") {
      const { images, selectedIndex } = presented;
      delivered.current = images.map((image) => image.uri);
      const drawableIndexes = images.flatMap((image, index) => (image.drawable ? [index] : []));
      const labels: PresentFilesOptions = !NativeControls.presentFilesTakesLabels
        ? []
        : drawable && NativeControls.presentFilesTakesDrawable && drawableIndexes.length > 0
          ? [imageViewerLabels(readMessages()), drawableIndexes]
          : [imageViewerLabels(readMessages())];
      presentation = NativeControls.presentFiles(
        images.map((image) => image.uri ?? null),
        images.map(
          (image) =>
            image.name ?? readMessages()(msg({ context: "noun, preview window title" })`Preview`),
        ),
        selectedIndex,
        images.map((image) => image.sourceIdentifier ?? ""),
        identifier,
        ...labels,
      );
    } else {
      const { uri, name, sourceIdentifier } = presented;
      presentation = NativeControls.presentFile(
        uri,
        name ?? readMessages()(msg({ context: "noun, preview window title" })`Preview`),
        sourceIdentifier ?? "",
        identifier,
      );
    }
    onPresent(() => NativeControls.isFilePreviewFinished?.(identifier) ?? false);
    void presentation.then(
      (drawIndex) => {
        if (canceled) return;
        if (typeof drawIndex === "number") onDraw(drawIndex);
        else onRequestClose();
      },
      (error: unknown) => {
        if (canceled) return;
        onOpenError(error);
        onRequestClose();
      },
    );
    return () => {
      canceled = true;
      void NativeControls.dismissFile(identifier).catch(() => undefined);
    };
  }, [presented, identifier, drawable]);

  const images = props.source.kind === "image" ? props.source.images : undefined;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- hands image URLs that resolve after opening to the native viewer
  useEffect(() => {
    images?.forEach((image, index) => {
      const uri = nativeUri(image);
      if (uri === undefined || delivered.current[index] === uri) return;
      delivered.current[index] = uri;
      void NativeControls.updateFile(identifier, index, uri).catch(() => undefined);
    });
  }, [images, identifier]);

  return null;
}

/** Shows images, PDFs and documents full screen in the native viewer (Android: FilePreviewModal.android.tsx). */
export function FilePreviewModal(props: FilePreviewModalProps) {
  return <FilePreviewSession {...props} progressiveGallery Viewer={NativeFilePreview} />;
}
