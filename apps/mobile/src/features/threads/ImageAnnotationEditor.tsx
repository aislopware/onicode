import {
  addStrokePoint,
  openStrokePath,
  startStroke,
  type StrokeGeometry,
} from "@onicode/shared/annotationStroke";
import { Paths } from "expo-file-system";
import { useGT } from "gt-react-native";
import { memo, useEffect, useRef, useState } from "react";
import {
  type GestureResponderEvent,
  type LayoutChangeEvent,
  Modal,
  PixelRatio,
  Platform,
  Pressable,
  Image as RNImage,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Image as SvgImage, Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { resolveOwnedComposerAttachmentFileUri } from "../../lib/composerAttachmentFiles";
import { discardRenderedImage } from "../../lib/composerImageFit";
import type { FileBackedComposerAttachment } from "../../lib/composerImages";
import {
  type AnnotationImage,
  encodeAnnotatedImage,
  prepareAnnotationImage,
} from "../../lib/imageAnnotation";
import { loadResizeImageAttachments } from "../../state/preferences";
import { storeDrawnComposerDraftImage } from "../../state/use-composer-drafts";

/** A drawn-on copy of the image, ready to replace it. The file is the receiver's to delete. */
interface AnnotatedImage {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
}

interface DrawnStroke {
  readonly id: number;
  readonly color: string;
  readonly width: number;
  readonly path: string;
}

interface ActiveStroke {
  readonly color: string;
  readonly width: number;
  readonly geometry: StrokeGeometry;
  readonly closedPaths: string[];
}

interface LiveStroke {
  readonly color: string;
  readonly width: number;
  readonly path: string;
}

interface SaveAttempt {
  readonly controller: AbortController;
  readonly loadTimeout: ReturnType<typeof setTimeout>;
  captureStarted: boolean;
}

// The desktop Draw tool paints 4 screen pixels wide; a finger draws a little wider.
const STROKE_SCREEN_WIDTH = 5;
// react-native-svg's Image reports no load failure on either platform. A probe through the same
// loaders (RCTImageLoader, Fresco) fails fast; this is the last resort for a copy that never draws.
const CAPTURE_LOAD_TIMEOUT_MS = 20_000;
const STROKE_COLORS = ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#ffffff", "#000000"];

const StrokeLayer = memo(function StrokeLayer(props: {
  readonly strokes: ReadonlyArray<DrawnStroke>;
}) {
  return props.strokes.map((stroke) => (
    <Path
      key={stroke.id}
      d={stroke.path}
      stroke={stroke.color}
      strokeWidth={stroke.width}
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="none"
    />
  ));
});

function fitImage(
  image: { readonly width: number; readonly height: number },
  area: { readonly width: number; readonly height: number },
) {
  if (image.width <= 0 || image.height <= 0 || area.width <= 0 || area.height <= 0) return null;
  const scale = Math.min(area.width / image.width, area.height / image.height);
  return { width: image.width * scale, height: image.height * scale };
}

function abandonSave(attempt: { current: SaveAttempt | null }) {
  const save = attempt.current;
  attempt.current = null;
  if (!save) return;
  clearTimeout(save.loadTimeout);
  save.controller.abort();
}

/**
 * Full-screen freehand drawing over a draft image. Done flattens the strokes onto the image's own
 * pixels: an off-screen SVG copy at the image's size is captured, then stored as the original's type.
 */
function ImageAnnotationEditor(props: {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly onCancel: () => void;
  /** Rejects when the image could not be stored; `signal` aborts when the editor closes. */
  readonly onSave: (image: AnnotatedImage, signal: AbortSignal) => Promise<void>;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [image, setImage] = useState<AnnotationImage | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [area, setArea] = useState<{ width: number; height: number } | null>(null);
  const [color, setColor] = useState(STROKE_COLORS[0]!);
  const [strokes, setStrokes] = useState<ReadonlyArray<DrawnStroke>>([]);
  const [history, setHistory] = useState<ReadonlyArray<ReadonlyArray<DrawnStroke>>>([]);
  const [liveStroke, setLiveStroke] = useState<LiveStroke | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState<"load" | "save" | null>(null);
  const activeRef = useRef<ActiveStroke | null>(null);
  const nextStrokeId = useRef(0);
  const captureRef = useRef<Svg>(null);
  const preparedUri = useRef<string | null>(null);
  const saveAttempt = useRef<SaveAttempt | null>(null);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- renders an upright PNG copy of the image to draw on, and deletes it and abandons a save in flight when the editor closes
  useEffect(() => {
    let closed = false;
    prepareAnnotationImage(props.uri).then(
      (prepared) => {
        if (closed || prepared.width <= 0 || prepared.height <= 0) {
          void discardRenderedImage(prepared.uri);
          if (!closed) setLoadFailed(true);
          return;
        }
        preparedUri.current = prepared.uri;
        setImage(prepared);
      },
      () => {
        if (!closed) setLoadFailed(true);
      },
    );
    return () => {
      closed = true;
      abandonSave(saveAttempt);
      if (preparedUri.current) void discardRenderedImage(preparedUri.current);
    };
  }, [props.uri]);

  const fitted = image && area ? fitImage(image, area) : null;
  // Image pixels per screen point, so a stroke looks the same width at any image size.
  const scale = image && fitted ? image.width / fitted.width : 1;

  const commit = (next: ReadonlyArray<DrawnStroke>) => {
    setHistory((current) => [...current, strokes]);
    setStrokes(next);
  };

  const undo = () => {
    const previous = history.at(-1);
    if (!previous || saving) return;
    setHistory(history.slice(0, -1));
    setStrokes(previous);
  };

  const pointOf = (event: GestureResponderEvent) => ({
    x: Math.round(event.nativeEvent.locationX * scale * 10) / 10,
    y: Math.round(event.nativeEvent.locationY * scale * 10) / 10,
  });

  const begin = (event: GestureResponderEvent) => {
    activeRef.current = {
      color,
      width: STROKE_SCREEN_WIDTH * scale,
      geometry: startStroke(pointOf(event)),
      closedPaths: [],
    };
    setLiveStroke(null);
  };

  const move = (event: GestureResponderEvent) => {
    const active = activeRef.current;
    if (!active) return;
    const closedPath = addStrokePoint(active.geometry, pointOf(event));
    if (closedPath) active.closedPaths.push(closedPath);
    setLiveStroke({
      color: active.color,
      width: active.width,
      path: [...active.closedPaths, openStrokePath(active.geometry)].join(" "),
    });
  };

  const end = () => {
    const active = activeRef.current;
    activeRef.current = null;
    setLiveStroke(null);
    if (!active || active.geometry.points.length < 2) return;
    nextStrokeId.current += 1;
    commit([
      ...strokes,
      {
        id: nextStrokeId.current,
        color: active.color,
        width: active.width,
        path: [...active.closedPaths, openStrokePath(active.geometry)].join(" "),
      },
    ]);
  };

  const failSave = (signal: AbortSignal, reason: "load" | "save" = "save") => {
    if (saveAttempt.current?.controller.signal !== signal) return;
    abandonSave(saveAttempt);
    setSaving(false);
    setSaveFailed(reason);
  };

  const cancel = () => {
    abandonSave(saveAttempt);
    props.onCancel();
  };

  // Runs once the off-screen copy has drawn the image.
  const capture = (signal: AbortSignal) => {
    const svg = captureRef.current;
    if (signal.aborted) return;
    if (!svg || !image) return failSave(signal);
    // iOS draws the copy at its own size and the screen scale, Android at the requested pixels.
    const pixels = Platform.OS === "ios" ? 1 : PixelRatio.get();
    try {
      svg.toDataURL(
        (base64?: string) => {
          if (signal.aborted) return;
          if (!base64) return failSave(signal);
          // iOS wraps the encoding in line feeds.
          void encodeAnnotatedImage(base64.replace(/\s/g, ""), {
            name: props.name,
            mimeType: props.mimeType,
          })
            .then((encoded) =>
              signal.aborted ? discardRenderedImage(encoded.uri) : props.onSave(encoded, signal),
            )
            .catch((error: unknown) => {
              if (signal.aborted) return;
              console.warn("[composer-images] could not store a drawn-on image", error);
              failSave(signal);
            });
        },
        {
          width: Math.round((image.width / PixelRatio.get()) * pixels),
          height: Math.round((image.height / PixelRatio.get()) * pixels),
        },
      );
    } catch {
      failSave(signal);
    }
  };

  const captureLoaded = () => {
    const save = saveAttempt.current;
    if (!save || save.captureStarted) return;
    save.captureStarted = true;
    clearTimeout(save.loadTimeout);
    requestAnimationFrame(() => capture(save.controller.signal));
  };

  const done = () => {
    if (saving || activeRef.current || !image) return;
    if (strokes.length === 0) {
      props.onCancel();
      return;
    }
    const controller = new AbortController();
    const attempt: SaveAttempt = {
      controller,
      loadTimeout: setTimeout(() => failSave(controller.signal), CAPTURE_LOAD_TIMEOUT_MS),
      captureStarted: false,
    };
    saveAttempt.current = attempt;
    void RNImage.getSize(image.uri).catch(() => {
      if (!attempt.captureStarted) failSave(controller.signal, "load");
    });
    setSaveFailed(null);
    setSaving(true);
  };

  return (
    <Modal
      animationType="slide"
      presentationStyle="fullScreen"
      supportedOrientations={["portrait", "portrait-upside-down", "landscape"]}
      onRequestClose={cancel}
      statusBarTranslucent
      navigationBarTranslucent
    >
      {/* Behind the editor rather than transparent: Android loads an SVG image only once it draws. */}
      {saving && image ? (
        <View
          pointerEvents="none"
          style={[
            styles.captureCopy,
            { width: image.width / PixelRatio.get(), height: image.height / PixelRatio.get() },
          ]}
        >
          <Svg
            ref={captureRef}
            width="100%"
            height="100%"
            viewBox={`0 0 ${image.width} ${image.height}`}
          >
            <SvgImage
              href={{ uri: image.uri }}
              width={image.width}
              height={image.height}
              preserveAspectRatio="none"
              onLoad={captureLoaded}
            />
            <StrokeLayer strokes={strokes} />
          </Svg>
        </View>
      ) : null}
      <View
        className="flex-1 bg-card"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <SheetHeader
          presentation="inline"
          title={gt({ context: "title of the screen for drawing on an image" })`Draw`}
          subtitle={props.name}
          onCancel={cancel}
          confirm={{ label: gt`Done`, onPress: done, loading: saving, disabled: image === null }}
          actions={[
            {
              accessibilityLabel: gt`Undo`,
              icon: "arrow.uturn.backward",
              disabled: history.length === 0 || saving,
              onPress: undo,
            },
            {
              accessibilityLabel: gt`Clear drawing`,
              icon: "trash",
              disabled: strokes.length === 0 || saving,
              onPress: () => commit([]),
            },
          ]}
        />
        <View
          className="flex-1 items-center justify-center overflow-hidden"
          onLayout={(event: LayoutChangeEvent) => {
            const { width, height } = event.nativeEvent.layout;
            setArea({ width, height });
          }}
        >
          {loadFailed ? (
            <Text className="px-6 text-center text-foreground-muted">
              {gt`This image could not be loaded.`}
            </Text>
          ) : image && fitted ? (
            <View
              accessible
              accessibilityLabel={gt`Draw on ${{ name: props.name }}`}
              style={fitted}
              onStartShouldSetResponder={() => !saving}
              onMoveShouldSetResponder={() => !saving}
              onResponderTerminationRequest={() => false}
              onResponderGrant={begin}
              onResponderMove={move}
              onResponderRelease={end}
              onResponderTerminate={end}
            >
              <RNImage source={{ uri: image.uri }} style={StyleSheet.absoluteFill} />
              <Svg
                pointerEvents="none"
                style={StyleSheet.absoluteFill}
                viewBox={`0 0 ${image.width} ${image.height}`}
              >
                <StrokeLayer strokes={strokes} />
                {liveStroke ? (
                  <Path
                    d={liveStroke.path}
                    stroke={liveStroke.color}
                    strokeWidth={liveStroke.width}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    fill="none"
                  />
                ) : null}
              </Svg>
            </View>
          ) : (
            <AppActivityIndicator />
          )}
        </View>
        {saveFailed ? (
          <Text accessibilityRole="alert" className="px-4 pt-2 text-center text-danger-foreground">
            {saveFailed === "load"
              ? gt`The image could not be loaded, so the drawing was not saved. Try again or cancel.`
              : gt`The drawing could not be saved. Try again or cancel.`}
          </Text>
        ) : null}
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={gt`Stroke color`}
          className="flex-row items-center justify-center gap-3 py-3"
        >
          {STROKE_COLORS.map((swatch) => (
            <Pressable
              key={swatch}
              accessibilityRole="radio"
              accessibilityState={{ checked: color === swatch }}
              accessibilityLabel={strokeColorLabel(gt, swatch)}
              hitSlop={6}
              onPress={() => setColor(swatch)}
              className={
                color === swatch
                  ? "size-9 items-center justify-center rounded-full border-2 border-foreground"
                  : "size-9 items-center justify-center rounded-full border-2 border-transparent"
              }
            >
              <View
                className="size-6 rounded-full border border-foreground/20"
                style={{ backgroundColor: swatch }}
              />
            </Pressable>
          ))}
        </View>
      </View>
    </Modal>
  );
}

/** Draws on a draft's stored image and puts the drawn-on copy in its place. */
export function DraftImageAnnotationEditor(props: {
  readonly draftKey: string;
  readonly attachment: FileBackedComposerAttachment;
  readonly onClose: () => void;
}) {
  const { draftKey, attachment, onClose } = props;
  return (
    <ImageAnnotationEditor
      uri={
        resolveOwnedComposerAttachmentFileUri(attachment.fileUri, Paths.document.uri) ??
        attachment.fileUri
      }
      name={attachment.name}
      mimeType={attachment.mimeType}
      onCancel={onClose}
      onSave={async (image, signal) => {
        const resizeImages = await loadResizeImageAttachments();
        await storeDrawnComposerDraftImage(
          draftKey,
          attachment.id,
          { ...image, resizeImages },
          signal,
        );
        if (!signal.aborted) onClose();
      }}
    />
  );
}

function strokeColorLabel(gt: ReturnType<typeof useGT>, swatch: string): string {
  switch (swatch) {
    case "#ef4444":
      return gt({ context: "stroke color" })`Red`;
    case "#f59e0b":
      return gt({ context: "stroke color" })`Orange`;
    case "#22c55e":
      return gt({ context: "stroke color" })`Green`;
    case "#3b82f6":
      return gt({ context: "stroke color" })`Blue`;
    case "#ffffff":
      return gt({ context: "stroke color" })`White`;
    default:
      return gt({ context: "stroke color" })`Black`;
  }
}

const styles = StyleSheet.create({
  captureCopy: { position: "absolute", left: 0, top: 0 },
});
