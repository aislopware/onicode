import { ONI_MARK_HEIGHT } from "@onicode/shared/oniMark";
import { createOniSplashScene } from "@onicode/shared/oniSplashScene";

import type { BootSplashEvent, BootSplashRequest } from "./bootSplash.worker";

/**
 * Plays the splash that index.html laid out: the scene blooms out of the dark first frame, the
 * oni hops, the wordmark types in. It idles until React replaces `#boot-shell`, then dissolves
 * over the app. A worker draws it, because the app's own start-up keeps this thread busy for most
 * of the intro and would drop its frames.
 */
function playBootSplash(splash: HTMLElement, canvas: HTMLCanvasElement) {
  if (!Number(splash.dataset.pixel) || !("transferControlToOffscreen" in canvas))
    return splash.remove();

  // Covers the window from the layout index.html wrote into the splash's dataset. Even sizes keep
  // the scene's centre, where the oni stands, on the first frame's oni.
  const measure = () => {
    const unit = Number(splash.dataset.unit);
    const pixel = Number(splash.dataset.pixel);
    const width = 2 * Math.ceil((window.innerWidth / pixel + 1) / 2);
    const height = 2 * Math.ceil((window.innerHeight / pixel + 1) / 2);
    const { layout } = createOniSplashScene({ width, height, unit });
    Object.assign(canvas.style, {
      width: `${width * pixel}px`,
      height: `${height * pixel}px`,
      left: `${Number(splash.dataset.x) - layout.oniX * pixel}px`,
      top: `${Number(splash.dataset.y) - (layout.crest - ONI_MARK_HEIGHT * unit) * pixel}px`,
    });
    return { width, height, unit };
  };
  const size = measure();

  const worker = new Worker(new URL("./bootSplash.worker.ts", import.meta.url), {
    type: "module",
  });
  const send = (request: BootSplashRequest, transfer: Transferable[] = []) =>
    worker.postMessage(request, transfer);
  // The desktop shell maximizes a window it restores as maximized only after this has laid out.
  const resize = () => send({ type: "resize", ...measure() });
  window.addEventListener("resize", resize);
  const finish = () => {
    window.removeEventListener("resize", resize);
    observer.disconnect();
    worker.terminate();
    splash.remove();
  };
  let painted = false;
  let told = false;
  const observer = new MutationObserver(() => {
    if (document.getElementById("boot-error")) return finish();
    if (told || document.getElementById("boot-shell")) return;
    // An app that mounted before the first frame was drawn needs no splash.
    if (!painted) return finish();
    told = true;
    // The canvas covers the window by now, and has to show the app through what dissolves.
    splash.style.background = "none";
    send({ type: "mounted" });
  });
  observer.observe(document.getElementById("root") ?? document.body, {
    childList: true,
    subtree: true,
  });
  worker.addEventListener("error", finish);
  worker.addEventListener("message", (event: MessageEvent<BootSplashEvent>) => {
    if (event.data === "done") return finish();
    painted = true;
    document.getElementById("boot-splash-mark")?.remove();
  });

  canvas.width = size.width;
  canvas.height = size.height;
  const offscreen = canvas.transferControlToOffscreen();
  send(
    {
      type: "start",
      canvas: offscreen,
      unit: size.unit,
      reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    },
    [offscreen],
  );
}

const splash = document.getElementById("boot-splash");
const canvas = document.getElementById("boot-splash-scene");
if (splash && canvas instanceof HTMLCanvasElement) playBootSplash(splash, canvas);
