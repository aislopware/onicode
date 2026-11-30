import type {
  ReportedHookContext,
  Reporter,
  TestCase,
  TestModule,
  TestProject,
} from "vite-plus/test/node";

// Test and hook timeouts are timers on the page's main thread, and Chromium answers Vitest's
// heartbeat pings off it, so a page stuck in a loop hangs the run until CI kills the job.
// A browser test file that reports nothing for this long is frozen.
const FROZEN_AFTER_MS = 90_000;

interface PausedEvent {
  readonly callFrames: ReadonlyArray<{
    readonly functionName: string;
    readonly location: {
      readonly scriptId: string;
      readonly lineNumber: number;
      readonly columnNumber: number;
    };
  }>;
}

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  on(event: "Debugger.paused", listener: (event: PausedEvent) => void): void;
  on(
    event: "Debugger.scriptParsed",
    listener: (event: { readonly scriptId: string; readonly url: string }) => void,
  ): void;
}

interface ProviderPage {
  context(): { newCDPSession(page: ProviderPage): Promise<CdpSession> };
  frames(): ReadonlyArray<{ url(): string }>;
}

const isProviderPage = (value: unknown): value is ProviderPage =>
  typeof value === "object" && value !== null && "context" in value && "frames" in value;

const providerPages = (project: TestProject): ReadonlyArray<ProviderPage> => {
  const provider = project.browser?.provider;
  const pages: unknown = provider && "pages" in provider ? provider.pages : undefined;
  return pages instanceof Map ? [...pages.values()].filter(isProviderPage) : [];
};

const withinMs = <A>(promise: Promise<A>, ms: number) =>
  Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(resolve, ms))]);

// Vitest runs each test file in an iframe whose URL names the file.
const runsFile = (page: ProviderPage, moduleId: string) =>
  page.frames().some((frame) => URL.parse(frame.url())?.searchParams.get("iframeId") === moduleId);

interface PageSession {
  readonly cdp: CdpSession;
  // Chromium leaves a call frame's `url` empty; only `scriptParsed` names its script.
  readonly scriptUrls: Map<string, string>;
}

/** Fails a run whose browser page froze, with the stack it is stuck in, instead of hanging it. */
export class FrozenBrowserWatchdog implements Reporter {
  readonly #modules = new Map<TestModule, { at: number; test: string | undefined }>();
  // Only interrupt commands reach a frozen page, and pausing needs the debugger enabled first.
  readonly #sessions = new Map<ProviderPage, Promise<PageSession | undefined>>();
  #timer: NodeJS.Timeout | undefined;

  onTestModuleStart(module: TestModule) {
    const { browser, inspector } = module.project.config;
    // A headed or inspected page may sit at a breakpoint on purpose.
    if (!browser.enabled || !browser.headless || inspector.enabled) return;
    this.#modules.set(module, { at: Date.now(), test: undefined });
    for (const page of providerPages(module.project)) {
      if (this.#sessions.has(page)) continue;
      const session = page
        .context()
        .newCDPSession(page)
        .then(async (cdp) => {
          const scriptUrls = new Map<string, string>();
          cdp.on("Debugger.scriptParsed", ({ scriptId, url }) => {
            if (url !== "") scriptUrls.set(scriptId, url);
          });
          // Without a cache limit the inspector keeps every script of the shard's files.
          await cdp.send("Debugger.enable", { maxScriptsCacheSize: 0 });
          // A `debugger` statement must not pause the run.
          await cdp.send("Debugger.setBreakpointsActive", { active: false });
          return { cdp, scriptUrls };
        })
        .catch(() => undefined);
      this.#sessions.set(page, session);
    }
    this.#timer ??= setInterval(() => void this.#check(), 10_000).unref();
  }

  onTestCaseReady(test: TestCase) {
    this.#touch(test.module, test.fullName);
  }

  onTestCaseResult(test: TestCase) {
    this.#touch(test.module);
  }

  onHookStart(hook: ReportedHookContext) {
    this.#touch(hook.entity.type === "module" ? hook.entity : hook.entity.module);
  }

  onHookEnd(hook: ReportedHookContext) {
    this.onHookStart(hook);
  }

  onTestModuleEnd(module: TestModule) {
    this.#modules.delete(module);
  }

  onTestRunEnd() {
    // A cancelled run can leave modules that never ended.
    this.#modules.clear();
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #touch(module: TestModule, test?: string) {
    const entry = this.#modules.get(module);
    if (!entry) return;
    entry.at = Date.now();
    if (test !== undefined) entry.test = test;
  }

  async #check() {
    const now = Date.now();
    const frozen = [...this.#modules].filter(([, entry]) => now - entry.at > FROZEN_AFTER_MS);
    if (frozen.length === 0) return;
    clearInterval(this.#timer);
    const lines = frozen.map(
      ([module, entry]) =>
        `${module.moduleId} reported nothing for ${Math.round((now - entry.at) / 1000)}s` +
        (entry.test ? `, in "${entry.test}"` : ""),
    );
    // Another page is idle or running a healthy file, and its stack would only mislead.
    const running = [...this.#sessions.keys()].filter((page) =>
      frozen.some(([module]) => runsFile(page, module.moduleId)),
    );
    for (const page of running.length > 0 ? running : this.#sessions.keys()) {
      const session = await this.#sessions.get(page);
      const file = [...this.#modules.keys()].find((module) => runsFile(page, module.moduleId));
      lines.push(`Page running ${file?.moduleId ?? "no known test file"}:`);
      if (!session) {
        lines.push("    no debugger session");
        continue;
      }
      const { cdp, scriptUrls } = session;
      const paused = new Promise<PausedEvent>((resolve) => cdp.on("Debugger.paused", resolve));
      void cdp.send("Debugger.pause").catch(() => undefined);
      // A page busy in script pauses at once; one blocked in layout, a native dialog or a
      // synchronous request never does, and an idle one pauses in the next script it runs.
      const event = await withinMs(paused, 5_000);
      if (!event) {
        lines.push("    did not pause within 5s: idle, or blocked outside JavaScript");
        continue;
      }
      lines.push(
        ...event.callFrames.slice(0, 40).map((frame) => {
          const { scriptId, lineNumber, columnNumber } = frame.location;
          const url = scriptUrls.get(scriptId) ?? `<script ${scriptId} with no URL>`;
          return `    at ${frame.functionName || "<anonymous>"} (${url}:${lineNumber + 1}:${columnNumber + 1})`;
        }),
      );
    }
    console.error(`\n[frozen-browser] ${lines.join("\n")}\n`);
    process.exit(1);
  }
}
