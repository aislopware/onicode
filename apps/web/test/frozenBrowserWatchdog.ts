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
    readonly url: string;
    readonly location: { readonly lineNumber: number; readonly columnNumber: number };
  }>;
}

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  once(event: "Debugger.paused", listener: (event: PausedEvent) => void): void;
}

interface ProviderPage {
  context(): { newCDPSession(page: ProviderPage): Promise<CdpSession> };
}

const isProviderPage = (value: unknown): value is ProviderPage =>
  typeof value === "object" && value !== null && "context" in value;

const providerPages = (project: TestProject): ReadonlyArray<ProviderPage> => {
  const provider = project.browser?.provider;
  const pages: unknown = provider && "pages" in provider ? provider.pages : undefined;
  return pages instanceof Map ? [...pages.values()].filter(isProviderPage) : [];
};

const withinMs = <A>(promise: Promise<A>, ms: number) =>
  Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(resolve, ms))]);

/** Fails a run whose browser page froze, with the stack it is stuck in, instead of hanging it. */
export class FrozenBrowserWatchdog implements Reporter {
  readonly #modules = new Map<TestModule, { at: number; test: string | undefined }>();
  // Only interrupt commands reach a frozen page, and pausing needs the debugger enabled first.
  readonly #sessions = new Map<ProviderPage, Promise<CdpSession | undefined>>();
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
          // Without a cache limit the inspector keeps every script of the shard's files.
          await cdp.send("Debugger.enable", { maxScriptsCacheSize: 0 });
          // A `debugger` statement must not pause the run.
          await cdp.send("Debugger.setBreakpointsActive", { active: false });
          return cdp;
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
    for (const session of this.#sessions.values()) {
      const cdp = await session;
      if (!cdp) continue;
      const paused = new Promise<PausedEvent>((resolve) => cdp.once("Debugger.paused", resolve));
      void cdp.send("Debugger.pause").catch(() => undefined);
      // An idle page pauses only when it next runs script; the frozen one pauses at once.
      const event = await withinMs(paused, 5_000);
      if (!event) continue;
      lines.push(
        "Page stack:",
        ...event.callFrames
          .slice(0, 40)
          .map(
            (frame) =>
              `    at ${frame.functionName || "<anonymous>"} (${frame.url}:${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1})`,
          ),
      );
    }
    console.error(`\n[frozen-browser] ${lines.join("\n")}\n`);
    process.exit(1);
  }
}
