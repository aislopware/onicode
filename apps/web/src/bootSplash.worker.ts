import {
  createOniSplashScene,
  ONI_SPLASH_EXIT_STEP_MS,
  ONI_SPLASH_EXIT_STEPS,
  ONI_SPLASH_IDLE_MS,
  ONI_SPLASH_REVEAL_STEPS,
  ONI_SPLASH_STEP_MS,
  oniSplashIntroFrame,
  oniSplashSettled,
  type OniSplashFrame,
} from "@onicode/shared/oniSplashScene";

export type BootSplashRequest =
  | {
      readonly type: "start";
      readonly canvas: OffscreenCanvas;
      readonly unit: number;
      readonly reducedMotion: boolean;
    }
  | {
      readonly type: "resize";
      readonly width: number;
      readonly height: number;
      readonly unit: number;
    }
  | { readonly type: "mounted" };
export type BootSplashEvent = "painted" | "done";

// How long the finished scene stays before it dissolves, when the app was ready before the intro
// ended. The intro then stops after the scene has bloomed: the app is not kept waiting for the hop
// and the wordmark.
const SETTLED_HOLD_MS = 166;

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes no targetOrigin
const emit = (event: BootSplashEvent) => self.postMessage(event);
let onMounted = () => {};
let onResize = (_size: { width: number; height: number; unit: number }) => {};
let mounted = false;

function play(canvas: OffscreenCanvas, unit: number, reducedMotion: boolean) {
  const context = canvas.getContext("2d");
  if (!context) return emit("done");
  let { width, height } = canvas;
  let scene = createOniSplashScene({ width, height, unit });
  let image = context.createImageData(width, height);
  let pixels = new Uint32Array(image.data.buffer);
  let drawn = false;
  let shown = oniSplashSettled();
  onResize = (size) => {
    ({ width, height } = size);
    canvas.width = width;
    canvas.height = height;
    scene = createOniSplashScene(size);
    image = context.createImageData(width, height);
    pixels = new Uint32Array(image.data.buffer);
    if (drawn) draw(shown);
  };
  const draw = (frame: OniSplashFrame) => {
    shown = frame;
    for (let y = 0, i = 0; y < height; y += 1)
      for (let x = 0; x < width; x += 1, i += 1) pixels[i] = scene.pixel(x, y, frame);
    context.putImageData(image, 0, 0);
    if (drawn) return;
    drawn = true;
    // The page keeps its own first frame until the canvas shows this one, two frames on at most.
    requestAnimationFrame(() => requestAnimationFrame(() => emit("painted")));
  };

  if (reducedMotion) {
    draw(oniSplashSettled());
    onMounted = () => emit("done");
    if (mounted) onMounted();
    return;
  }

  const start = performance.now();
  let phase: "intro" | "idle" | "exit" = "intro";
  let idleSteps = 0;
  let exitStep = 0;
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    let wait: number = ONI_SPLASH_STEP_MS;
    if (phase === "intro") {
      const step = Math.floor((performance.now() - start) / ONI_SPLASH_STEP_MS);
      const frame = mounted && step >= ONI_SPLASH_REVEAL_STEPS ? null : oniSplashIntroFrame(step);
      if (frame) draw(frame);
      else {
        draw(oniSplashSettled());
        phase = "idle";
        wait = SETTLED_HOLD_MS;
      }
    } else if (phase === "idle" && !mounted) {
      idleSteps += 1;
      draw({ ...oniSplashSettled(), twinkle: idleSteps, open: idleSteps % 9 === 8 });
      wait = ONI_SPLASH_IDLE_MS;
    } else {
      phase = "exit";
      exitStep += 1;
      if (exitStep > ONI_SPLASH_EXIT_STEPS) return emit("done");
      draw({ ...oniSplashSettled(), exit: exitStep / ONI_SPLASH_EXIT_STEPS });
      wait = ONI_SPLASH_EXIT_STEP_MS;
    }
    timer = setTimeout(tick, wait);
  };
  onMounted = () => {
    if (phase !== "idle") return;
    clearTimeout(timer);
    tick();
  };
  tick();
}

self.addEventListener("message", (event: MessageEvent<BootSplashRequest>) => {
  const request = event.data;
  if (request.type === "start") return play(request.canvas, request.unit, request.reducedMotion);
  if (request.type === "resize") return onResize(request);
  mounted = true;
  onMounted();
});
