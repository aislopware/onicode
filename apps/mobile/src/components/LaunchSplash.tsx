import {
  ONI_MARK_HEIGHT,
  ONI_MARK_OPEN_ROWS,
  ONI_MARK_ROWS,
  ONI_MARK_WIDTH,
  ONI_WORDMARKS,
  oniPixelPath,
} from "@onicode/shared/oniMark";
import {
  ONI_SPLASH_COLORS,
  ONI_SPLASH_EXIT_STEP_MS,
  ONI_SPLASH_EXIT_STEPS,
  ONI_SPLASH_HOP,
  ONI_SPLASH_INTRO_STEPS,
  ONI_SPLASH_NEAR_DROP,
  ONI_SPLASH_REVEAL_EDGE,
  ONI_SPLASH_REVEAL_STEPS,
  ONI_SPLASH_RISE_DROP,
  ONI_SPLASH_STEP_MS,
  ONI_SPLASH_WORD,
  oniSplashReveal,
} from "@onicode/shared/oniSplashScene";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useEffect, useState } from "react";
import { StyleSheet, View, type ViewProps } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";

import { OniWordmark } from "./OniMark";

interface PixelSceneProps extends ViewProps {
  readonly pixelSize: number;
  readonly layers: ReadonlyArray<{ readonly image: string; readonly drops: ReadonlyArray<number> }>;
  readonly reveal: ReadonlyArray<number>;
  readonly revealEdge: number;
  readonly stepMs: number;
  readonly hiddenColor: number;
  readonly dissolveSteps: number;
  readonly dissolveStepMs: number;
  readonly dissolving: boolean;
  readonly onRevealEnd: () => void;
  readonly onDissolveEnd: () => void;
}

function resolvePixelScene() {
  try {
    if (!requireOptionalNativeModule("OniPixelScene")) return null;
    return requireNativeView<PixelSceneProps>("OniPixelScene");
  } catch {
    return null;
  }
}
const PixelScene = resolvePixelScene();

/** False on a build whose native side cannot draw the scene; the native splash then hides alone. */
export const LAUNCH_SPLASH_SUPPORTED = PixelScene !== null;

// Points per scene pixel. The oni's cell is two scene pixels, which makes it 96 points wide: the
// size the native splash image shows it at, so the hand-over does not move it.
const PIXEL = 3;
const CELL = 2 * PIXEL;
const WORD_CELL = PIXEL;
const WORD_WIDTH = ONI_WORDMARKS.onicode.width * WORD_CELL;
// The wordmark starts four cells under the ground the oni stands on.
const WORD_TOP = (ONI_MARK_HEIGHT / 2 + 4) * CELL;
const SETTLED_HOLD_MS = 166;

// The landscape, back to front. The layers are drawn by `vp run icons:export`.
const LAYERS = [
  { image: "oni_splash_sky", drops: [] },
  { image: "oni_splash_back", drops: ONI_SPLASH_RISE_DROP.map((rows) => rows * 2) },
  { image: "oni_splash_mid", drops: ONI_SPLASH_RISE_DROP },
  { image: "oni_splash_front", drops: ONI_SPLASH_NEAR_DROP },
];
const REVEAL = Array.from({ length: ONI_SPLASH_REVEAL_STEPS }, (_, step) => oniSplashReveal(step));
const HIDDEN_COLOR = Number.parseInt(ONI_SPLASH_COLORS.hidden.slice(1), 16);

// The squashed oni loses its top row and sits one cell lower.
const SQUASHED_ROWS = ONI_MARK_ROWS.map((row, y) => (y === 0 ? ".".repeat(row.length) : row));
const SPRITES = {
  rest: ONI_MARK_ROWS,
  open: ONI_MARK_OPEN_ROWS,
  squashed: SQUASHED_ROWS,
} as const;
type Pose = keyof typeof SPRITES;
const POSES = Object.keys(SPRITES) as Pose[];
const SPRITE_PATHS = Object.fromEntries(
  POSES.map((pose) => [
    pose,
    { body: oniPixelPath(SPRITES[pose], "#"), eyes: oniPixelPath(SPRITES[pose], "e") },
  ]),
) as Record<Pose, { body: string; eyes: string }>;

const HOP_FROM = ONI_SPLASH_HOP.from;
const HOP_HEIGHTS: number[] = [...ONI_SPLASH_HOP.heights];
const SQUASH_AT: number[] = [...ONI_SPLASH_HOP.squashAt];
const WORD_FROM = ONI_SPLASH_WORD.from;
const WORD_COLUMNS = ONI_SPLASH_WORD.columnsPerStep;

function poseAt(step: number): Pose {
  "worklet";
  if (SQUASH_AT.includes(step)) return "squashed";
  return step >= HOP_FROM && step < HOP_FROM + HOP_HEIGHTS.length ? "open" : "rest";
}

function Sprite(props: { readonly pose: Pose; readonly step: SharedValue<number> }) {
  const { pose, step } = props;
  const style = useAnimatedStyle(() => ({
    opacity: poseAt(Math.floor(step.value)) === pose ? 1 : 0,
  }));
  return (
    <Animated.View style={[StyleSheet.absoluteFill, style]}>
      <Svg
        width={ONI_MARK_WIDTH * CELL}
        height={ONI_MARK_HEIGHT * CELL}
        viewBox={`0 0 ${ONI_MARK_WIDTH} ${ONI_MARK_HEIGHT}`}
      >
        <Path d={SPRITE_PATHS[pose].body} fill="#fff" />
        <Path d={SPRITE_PATHS[pose].eyes} fill={ONI_SPLASH_COLORS.eye} />
      </Svg>
    </Animated.View>
  );
}

/**
 * Takes over from the native splash on the same backdrop, and dissolves over the app once `ready`.
 * One UI-thread clock drives every step, so a busy JS thread cannot stall it. A ready app is not
 * kept waiting for the hop and the wordmark: the splash leaves once the scene has bloomed.
 */
export function LaunchSplash(props: {
  readonly ready: boolean;
  /** The splash covers the screen: the native one can go. */
  readonly onShown: () => void;
  readonly onDone: () => void;
}) {
  const step = useSharedValue(0);
  const sprites = useSharedValue(1);
  const [revealed, setRevealed] = useState(false);
  const [dissolving, setDissolving] = useState(false);
  const leaving = revealed && props.ready;

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- starts the splash's UI-thread clock when it mounts
  useEffect(() => {
    step.set(
      withTiming(ONI_SPLASH_INTRO_STEPS, {
        duration: ONI_SPLASH_INTRO_STEPS * ONI_SPLASH_STEP_MS,
        easing: Easing.linear,
      }),
    );
    return () => cancelAnimation(step);
  }, [step]);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- times the hold of the finished scene before the native view dissolves it
  useEffect(() => {
    if (!leaving) return;
    step.set(ONI_SPLASH_INTRO_STEPS);
    const timer = setTimeout(() => {
      setDissolving(true);
      // The oni and the wordmark go halfway through the dissolve, in one step like the rest.
      sprites.set(
        withDelay(
          (ONI_SPLASH_EXIT_STEPS / 2) * ONI_SPLASH_EXIT_STEP_MS,
          withTiming(0, { duration: 0 }),
        ),
      );
    }, SETTLED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [leaving, sprites, step]);

  const spritesStyle = useAnimatedStyle(() => ({ opacity: sprites.value }));
  const oniStyle = useAnimatedStyle(() => {
    const now = Math.floor(step.value);
    const hop = now >= HOP_FROM ? (HOP_HEIGHTS[now - HOP_FROM] ?? 0) : 0;
    return { transform: [{ translateY: ((SQUASH_AT.includes(now) ? 1 : 0) - hop) * CELL }] };
  });
  const wordStyle = useAnimatedStyle(() => ({
    width: Math.min(
      WORD_WIDTH,
      Math.max(0, Math.floor(step.value) - WORD_FROM + 1) * WORD_COLUMNS * WORD_CELL,
    ),
  }));

  if (!PixelScene) return null;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={props.onShown}
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, !revealed && styles.unrevealed]}
    >
      <PixelScene
        dissolveStepMs={ONI_SPLASH_EXIT_STEP_MS}
        dissolveSteps={ONI_SPLASH_EXIT_STEPS}
        dissolving={dissolving}
        hiddenColor={HIDDEN_COLOR}
        layers={LAYERS}
        onDissolveEnd={props.onDone}
        onRevealEnd={() => setRevealed(true)}
        pixelSize={PIXEL}
        reveal={REVEAL}
        revealEdge={ONI_SPLASH_REVEAL_EDGE}
        stepMs={ONI_SPLASH_STEP_MS}
        style={StyleSheet.absoluteFill}
      />
      <Animated.View style={[StyleSheet.absoluteFill, styles.centered, spritesStyle]}>
        <Animated.View style={[styles.oni, oniStyle]}>
          {POSES.map((pose) => (
            <Sprite key={pose} pose={pose} step={step} />
          ))}
        </Animated.View>
        <View style={styles.word}>
          <Animated.View style={[styles.wordClip, wordStyle]}>
            <OniWordmark
              color={ONI_SPLASH_COLORS.word}
              mutedColor={ONI_SPLASH_COLORS.wordMuted}
              dotColor={ONI_SPLASH_COLORS.dot}
              unit={WORD_CELL}
            />
          </Animated.View>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  unrevealed: { backgroundColor: ONI_SPLASH_COLORS.hidden },
  centered: { alignItems: "center", justifyContent: "center" },
  oni: { width: ONI_MARK_WIDTH * CELL, height: ONI_MARK_HEIGHT * CELL },
  // Out of the flow, so the oni alone is what the screen centres.
  word: { position: "absolute", top: "50%", marginTop: WORD_TOP, width: WORD_WIDTH },
  wordClip: { overflow: "hidden" },
});
