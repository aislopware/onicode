import { observeResize } from "~/lib/observeResize";

import { localClockAt, skyEventsAt } from "./sky";
import {
  bodyVisibilityOf,
  paintSkyBackdrop,
  paintSkyBehindBody,
  paintSkyLife,
  SKY_HEIGHT,
  skyAtmosphereBackdropKey,
  skyControlColors,
  type SkyScene,
} from "./skyPaint";
import type { SkyAtmosphere } from "./skyWeatherModel";
import { sidebarSkyWeatherController } from "./skyWeatherService";

export interface SkyAtmosphereSource {
  readonly getAtmosphere: (now: Date) => SkyAtmosphere;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Paints the sky canvas for the current time and weather, stopping while hidden and keeping
 * unfocused windows or reduced motion at one static frame a minute.
 */
export function runSky(
  canvas: HTMLCanvasElement,
  controlsHost: HTMLElement,
  atmosphereSource: SkyAtmosphereSource = sidebarSkyWeatherController,
): () => void {
  const painter = canvas.getContext("2d");
  const backdrop = document.createElement("canvas");
  const backdropPainter = backdrop.getContext("2d", { willReadFrequently: true });
  const behindBody = document.createElement("canvas");
  const behindBodyPainter = behindBody.getContext("2d", { willReadFrequently: true });
  if (!painter || !backdropPainter || !behindBodyPainter) return () => {};

  const root = canvas.ownerDocument.documentElement;
  const view = canvas.ownerDocument.defaultView ?? window;
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  let timer: number | undefined;
  let onScreen = true;
  let focused = canvas.ownerDocument.hasFocus();
  let backdropKey = "";
  let behindBodyFill: CanvasPattern | string = "transparent";
  let controlColors: Record<string, string> = {};
  let holdingStill = false;

  const paint = () => {
    timer = undefined;
    const width = canvas.offsetWidth;
    if (width === 0 || !onScreen || canvas.ownerDocument.hidden) return;

    const now = new Date();
    const still = reducedMotion.matches || !focused;
    const minute = Math.floor(now.getTime() / 60_000);
    const scale = view.devicePixelRatio || 1;
    const atmosphere = atmosphereSource.getAtmosphere(now);
    const epochMs = still ? minute * 60_000 : now.getTime();
    const clock = localClockAt(epochMs, atmosphere.live ? atmosphere.utcOffsetSeconds : null);
    const scene: SkyScene = {
      width,
      dark: root.classList.contains("dark"),
      hour: clock.hour,
      epochMs,
      atmosphere,
      still,
    };

    const key = `${width}|${scale}|${scene.dark}|${minute}|${clock.offsetSeconds}|${skyAtmosphereBackdropKey(atmosphere)}`;
    const events = still ? [] : skyEventsAt(scene.epochMs / 1000, atmosphere);
    // A picture with nothing moving is looked at once a second and painted when something starts.
    if (!still && holdingStill && key === backdropKey && events.length === 0) {
      timer = view.setTimeout(paint, 1000);
      return;
    }
    if (key !== backdropKey) {
      backdropKey = key;
      const needsBehindBody = bodyVisibilityOf(atmosphere) > 0.04;
      for (const surface of needsBehindBody ? [canvas, backdrop, behindBody] : [canvas, backdrop]) {
        surface.width = Math.round(width * scale);
        surface.height = Math.round(SKY_HEIGHT * scale);
      }
      backdropPainter.setTransform(scale, 0, 0, scale, 0, 0);
      paintSkyBackdrop(backdropPainter, scene);
      if (needsBehindBody) {
        behindBodyPainter.setTransform(scale, 0, 0, scale, 0, 0);
        paintSkyBehindBody(behindBodyPainter, scene);
        const pattern = painter.createPattern(behindBody, "no-repeat");
        // The painter draws in points; the pattern's pixels are device pixels.
        pattern?.setTransform(new DOMMatrix().scale(1 / scale));
        behindBodyFill = pattern ?? "transparent";
      } else {
        behindBodyFill = "transparent";
      }
      // The host wraps the whole app, so a colour is written only when it changed.
      const colors = skyControlColors(scene);
      for (const [name, color] of Object.entries(colors)) {
        if (controlColors[name] !== color) controlsHost.style.setProperty(name, color);
      }
      controlColors = colors;
    }

    painter.setTransform(scale, 0, 0, scale, 0, 0);
    painter.clearRect(0, 0, width, SKY_HEIGHT);
    painter.drawImage(backdrop, 0, 0, width, SKY_HEIGHT);
    const framesPerSecond = paintSkyLife(painter, scene, events, behindBodyFill);
    holdingStill = !still && framesPerSecond === 0;
    const wait = still
      ? (minute + 1) * 60_000 - now.getTime()
      : holdingStill
        ? 1000
        : 1000 / framesPerSecond;
    timer = view.setTimeout(paint, wait);
  };

  const repaint = () => {
    view.clearTimeout(timer);
    backdropKey = "";
    paint();
  };

  const onWeatherChange = () => {
    view.clearTimeout(timer);
    holdingStill = false;
    paint();
  };

  const stopObservingSize = observeResize(canvas, repaint);
  const stopObservingWeather = atmosphereSource.subscribe(onWeatherChange);
  const themeObserver = new MutationObserver(repaint);
  themeObserver.observe(root, { attributes: true, attributeFilter: ["class"] });
  const screenObserver = new IntersectionObserver((entries) => {
    onScreen = entries.at(-1)?.isIntersecting ?? true;
    if (onScreen && timer === undefined) paint();
  });
  screenObserver.observe(canvas);
  const resume = () => {
    if (timer === undefined) paint();
  };
  const onFocus = () => {
    focused = true;
    view.clearTimeout(timer);
    timer = undefined;
    paint();
  };
  const onBlur = () => {
    focused = false;
    holdingStill = false;
    view.clearTimeout(timer);
    timer = undefined;
    if (backdropKey === "") {
      paint();
    } else if (onScreen && !canvas.ownerDocument.hidden) {
      const nowMs = Date.now();
      const nextMinuteMs = (Math.floor(nowMs / 60_000) + 1) * 60_000;
      timer = view.setTimeout(paint, Math.max(1000, nextMinuteMs - nowMs));
    }
  };
  canvas.ownerDocument.addEventListener("visibilitychange", resume);
  view.addEventListener("focus", onFocus);
  view.addEventListener("blur", onBlur);
  reducedMotion.addEventListener("change", repaint);

  return () => {
    view.clearTimeout(timer);
    stopObservingSize();
    stopObservingWeather();
    themeObserver.disconnect();
    screenObserver.disconnect();
    canvas.ownerDocument.removeEventListener("visibilitychange", resume);
    view.removeEventListener("focus", onFocus);
    view.removeEventListener("blur", onBlur);
    reducedMotion.removeEventListener("change", repaint);
    for (const name of Object.keys(controlColors)) controlsHost.style.removeProperty(name);
  };
}
