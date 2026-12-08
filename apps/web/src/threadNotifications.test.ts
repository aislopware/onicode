import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0, resumes: 0, contexts: 0, initialState: "running" };

class FakeAudioContext {
  state = audio.initialState;
  destination = {};
  constructor() {
    audio.contexts += 1;
  }
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    audio.resumes += 1;
    if (this.state === "suspended") this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  audio.resumes = 0;
  audio.contexts = 0;
  audio.initialState = "running";
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("resumes a suspended AudioContext before playing after sleep/wake or device switch", async () => {
    let resumeCalls = 0;
    let instance: FakeAudioContext | undefined;
    class SleepyAudioContext extends FakeAudioContext {
      constructor() {
        super();
        this.state = "running";
        instance = this;
      }
      override resume() {
        resumeCalls += 1;
        this.state = "running";
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", SleepyAudioContext);
    const mod = await import("./threadNotifications");
    mod.unlockNotificationAudio();
    instance!.state = "suspended";
    const beforeResumes = resumeCalls;
    await mod.playNotificationSound("completion", () => true);
    expect(resumeCalls).toBeGreaterThan(beforeResumes);
    expect(audio.started).toBe(1);
  });

  it("recreates a closed AudioContext on Electron when resume cannot recover it", async () => {
    let instance: FakeAudioContext | undefined;
    class FlakyAudioContext extends FakeAudioContext {
      constructor() {
        super();
        this.state = "running";
        instance = this;
      }
      override resume() {
        if (this.state === "interrupted") return Promise.resolve();
        this.state = "running";
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", FlakyAudioContext);
    vi.stubGlobal("window", { desktopBridge: {} });
    const mod = await import("./threadNotifications");
    mod.unlockNotificationAudio();
    instance!.state = "interrupted";
    const beforeContexts = audio.contexts;
    await mod.playNotificationSound("input", () => true);
    expect(audio.contexts).toBeGreaterThan(beforeContexts);
    expect(audio.started).toBe(1);
  });

  it("does not close a sibling caller's recreated AudioContext on concurrent Electron resume failures", async () => {
    const instances: Array<{ state: string; closed: boolean }> = [];
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    class RacingAudioContext extends FakeAudioContext {
      closed = false;
      constructor() {
        super();
        this.state = instances.length === 0 ? "interrupted" : "running";
        instances.push(this);
      }
      override resume() {
        if (this === instances[0]) {
          return resumeGate;
        }
        this.state = "running";
        return Promise.resolve();
      }
      override close() {
        this.closed = true;
        this.state = "closed";
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", RacingAudioContext);
    vi.stubGlobal("window", { desktopBridge: {} });
    const mod = await import("./threadNotifications");
    const first = mod.playNotificationSound("completion", () => true);
    const second = mod.playNotificationSound("input", () => true);
    releaseResume();
    await Promise.all([first, second]);
    expect(instances).toHaveLength(2);
    expect(instances[1]?.closed).toBe(false);
    expect(audio.started).toBe(2);
  });
});
