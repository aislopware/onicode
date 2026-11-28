import type { EpubNarrationCue } from "./officePreviewProtocol";

export type EpubNarrationState = { readonly playing: boolean; readonly failed: boolean };

/**
 * Plays a chapter's media overlay through `audio` and marks each cue's text in the document.
 * Desktop and the mobile reader share it, so read-along behaves the same on both.
 */
export function epubNarrationPlayer(options: {
  readonly audio: HTMLAudioElement;
  readonly cues: readonly EpubNarrationCue[];
  readonly document: () => Document | null | undefined;
  readonly onChange: (state: EpubNarrationState) => void;
}) {
  const { audio: player, cues } = options;
  let state: EpubNarrationState = { playing: false, failed: false };
  let active = false;
  let index = 0;
  let request = 0;
  let highlight: Element | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  function update(next: Partial<EpubNarrationState>) {
    state = { ...state, ...next };
    options.onChange(state);
  }

  function mark(cue: EpubNarrationCue | undefined) {
    const doc = options.document();
    const target = cue?.anchor ? doc?.getElementById(cue.anchor) : null;
    if (target === highlight) return;
    highlight?.classList.remove("oni-epub-narration-active");
    highlight = target ?? null;
    if (!target || !doc?.defaultView) return;
    target.classList.add("oni-epub-narration-active");
    const rect = target.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > doc.defaultView.innerHeight)
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function pause() {
    active = false;
    request++;
    player.pause();
    update({ playing: false });
  }

  function finish() {
    pause();
    index = 0;
    player.removeAttribute("src");
    mark(undefined);
  }

  function fail() {
    finish();
    update({ failed: true });
  }

  function play(cue: EpubNarrationCue, resume: boolean) {
    const command = ++request;
    const sameSource = player.getAttribute("src") === cue.src;
    const reload = sameSource && player.error !== null;
    const start = resume && sameSource ? player.currentTime : cue.begin;
    if (!sameSource) player.src = cue.src;
    else if (reload) player.load();
    if (!resume || !sameSource || reload) player.currentTime = start;
    void player.play().catch(() => {
      if (command !== request) return;
      fail();
    });
  }

  function advance() {
    const previous = cues[index];
    const next = cues[++index];
    if (!next) return finish();
    if (
      player.ended ||
      previous?.src !== next.src ||
      previous.end === undefined ||
      Math.abs(next.begin - previous.end) > 0.02
    ) {
      play(next, false);
    }
  }

  function synchronize() {
    const cue = cues[index];
    if (!active || !cue) return;
    if (!player.seeking && cue.end !== undefined && player.currentTime >= cue.end) advance();
    if (active) mark(cues[index]);
  }

  const stopTimer = () => clearInterval(timer);
  const startTimer = () => {
    stopTimer();
    synchronize();
    timer = setInterval(synchronize, 50);
  };
  const failed = () => {
    if (!active || !player.error) return;
    fail();
  };
  const ended = () => {
    if (!active || !player.ended) return;
    advance();
  };
  player.addEventListener("timeupdate", synchronize);
  player.addEventListener("error", failed);
  player.addEventListener("ended", ended);
  player.addEventListener("playing", startTimer);
  player.addEventListener("pause", stopTimer);

  return {
    toggle() {
      if (active) return pause();
      const cue = cues[index];
      if (!cue) return;
      active = true;
      update({ playing: true, failed: false });
      play(cue, true);
    },
    dispose() {
      active = false;
      request++;
      stopTimer();
      player.removeEventListener("timeupdate", synchronize);
      player.removeEventListener("error", failed);
      player.removeEventListener("ended", ended);
      player.removeEventListener("playing", startTimer);
      player.removeEventListener("pause", stopTimer);
      player.pause();
      highlight?.classList.remove("oni-epub-narration-active");
    },
  };
}
