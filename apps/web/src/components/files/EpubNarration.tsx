import { useGT } from "gt-react";
import { HeadphonesIcon, PauseIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "~/components/ui/button";
import type { EpubNarrationCue } from "./officePreviewProtocol";
import { epubNarrationPlayer, type EpubNarrationState } from "./epubNarrationPlayer";

export function EpubNarration(props: {
  readonly cues: readonly EpubNarrationCue[];
  readonly frame: RefObject<HTMLIFrameElement | null>;
}) {
  const gt = useGT();
  const audio = useRef<HTMLAudioElement>(null);
  const player = useRef<ReturnType<typeof epubNarrationPlayer>>(null);
  const [state, setState] = useState<EpubNarrationState>({ playing: false, failed: false });
  const { cues, frame } = props;

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- Owns the audio element's narration playback and cancels it when the chapter is replaced.
  useEffect(() => {
    const element = audio.current;
    if (!element) return;
    const narration = epubNarrationPlayer({
      audio: element,
      cues,
      document: () => frame.current?.contentDocument,
      onChange: setState,
    });
    player.current = narration;
    return () => {
      player.current = null;
      narration.dispose();
    };
  }, [cues, frame]);

  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-1">
      <Button size="sm-touch" variant="outline" onClick={() => player.current?.toggle()}>
        {state.playing ? <PauseIcon /> : <HeadphonesIcon />}
        {state.playing ? gt("Pause narration") : gt("Read aloud")}
      </Button>
      {state.failed ? (
        <span role="status" className="text-xs">
          {gt("Could not play narration.")}
        </span>
      ) : null}
      <audio ref={audio} preload="none" />
    </div>
  );
}
