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
const PROCESS_SAMPLE_MS = 1_000;
const CDP_DIAGNOSTIC_TIMEOUT_MS = 3_000;
const MAX_TRACE_EVENTS = 20_000;
const TRACE_CATEGORIES = [
  "toplevel",
  "blink",
  "cc",
  "v8",
  "ipc",
  "disabled-by-default-devtools.timeline",
];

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

export interface ProcessInfo {
  readonly type: string;
  readonly id: number;
  readonly cpuTime: number;
}

export interface TraceEvent {
  readonly name?: string;
  readonly cat?: string;
  readonly ph?: string;
  readonly pid?: number;
  readonly tid?: number;
  readonly ts?: number;
  readonly dur?: number;
}

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  on(event: "Debugger.paused", listener: (event: PausedEvent) => void): void;
  on(
    event: "Debugger.scriptParsed",
    listener: (event: { readonly scriptId: string; readonly url: string }) => void,
  ): void;
}

export interface BrowserCdpSession {
  send(method: string, params?: object): Promise<unknown>;
  on(event: string, listener: (payload: unknown) => void): void;
  off?(event: string, listener: (payload: unknown) => void): void;
  detach?(): Promise<void>;
}

interface ProviderBrowser {
  newBrowserCDPSession(): Promise<BrowserCdpSession>;
}

interface ProviderPage {
  context(): {
    newCDPSession(page: ProviderPage): Promise<CdpSession>;
    browser?: () => ProviderBrowser | null;
  };
  frames(): ReadonlyArray<{ url(): string }>;
}

const isProviderPage = (value: unknown): value is ProviderPage =>
  typeof value === "object" && value !== null && "context" in value && "frames" in value;

const isProviderBrowser = (value: unknown): value is ProviderBrowser =>
  typeof value === "object" &&
  value !== null &&
  "newBrowserCDPSession" in value &&
  typeof value.newBrowserCDPSession === "function";

const providerPages = (project: TestProject): ReadonlyArray<ProviderPage> => {
  const provider = project.browser?.provider;
  const pages: unknown = provider && "pages" in provider ? provider.pages : undefined;
  return pages instanceof Map ? [...pages.values()].filter(isProviderPage) : [];
};

const providerBrowser = (
  page: ProviderPage,
  project: TestProject | undefined,
): ProviderBrowser | null => {
  const fromContext = page.context().browser?.();
  if (isProviderBrowser(fromContext)) return fromContext;
  const provider = project?.browser?.provider;
  const fromProvider: unknown = provider && "browser" in provider ? provider.browser : undefined;
  return isProviderBrowser(fromProvider) ? fromProvider : null;
};

const withinMs = <A>(promise: Promise<A>, ms: number): Promise<A | undefined> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const parseProcessInfo = (value: unknown): ReadonlyArray<ProcessInfo> | null => {
  if (typeof value !== "object" || value === null || !("processInfo" in value)) return null;
  const raw = (value as { readonly processInfo?: unknown }).processInfo;
  if (!Array.isArray(raw)) return null;
  const parsed: ProcessInfo[] = [];
  for (const item of raw) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as { type?: unknown }).type === "string" &&
      typeof (item as { id?: unknown }).id === "number" &&
      typeof (item as { cpuTime?: unknown }).cpuTime === "number"
    ) {
      parsed.push({
        type: (item as ProcessInfo).type,
        id: (item as ProcessInfo).id,
        cpuTime: (item as ProcessInfo).cpuTime,
      });
    }
  }
  return parsed;
};

const parseTraceEvents = (value: unknown): ReadonlyArray<TraceEvent> => {
  if (typeof value !== "object" || value === null || !("value" in value)) return [];
  const raw = (value as { readonly value?: unknown }).value;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is TraceEvent => typeof item === "object" && item !== null);
};

export function formatProcessCpuSample(
  before: ReadonlyArray<ProcessInfo>,
  after: ReadonlyArray<ProcessInfo>,
  sampleMs: number,
): ReadonlyArray<string> {
  const beforeById = new Map(before.map((info) => [info.id, info]));
  const sampleSeconds = Math.max(sampleMs / 1_000, 0.001);
  const rows = after
    .map((info) => {
      const previous = beforeById.get(info.id);
      const deltaCpu = previous ? Math.max(0, info.cpuTime - previous.cpuTime) : 0;
      const ratio = deltaCpu / sampleSeconds;
      const state = ratio >= 0.25 ? "busy" : ratio >= 0.05 ? "active" : "idle";
      return { ...info, deltaCpu, state };
    })
    .toSorted((left, right) => {
      if (right.deltaCpu !== left.deltaCpu) return right.deltaCpu - left.deltaCpu;
      const leftRenderer = left.type === "renderer" ? 1 : 0;
      const rightRenderer = right.type === "renderer" ? 1 : 0;
      if (rightRenderer !== leftRenderer) return rightRenderer - leftRenderer;
      return right.cpuTime - left.cpuTime;
    });
  if (rows.length === 0) return ["    process CPU: no processes reported"];
  return [
    `    process CPU over ${sampleSeconds.toFixed(1)}s:`,
    ...rows
      .slice(0, 10)
      .map(
        (row) =>
          `      ${row.type} pid=${row.id} total=${row.cpuTime.toFixed(2)}s delta=+${row.deltaCpu.toFixed(2)}s (${row.state})`,
      ),
  ];
}

export function summarizeTraceEvents(
  events: ReadonlyArray<TraceEvent>,
  totalReceived: number,
  completed: boolean,
): ReadonlyArray<string> {
  if (events.length === 0) {
    return [`    trace: 0 events captured (complete=${completed})`];
  }
  const byName = new Map<string, { count: number; totalDurUs: number }>();
  const openScopes = new Map<string, Array<{ readonly name: string; readonly ts: number }>>();
  const record = (name: string, durUs: number) => {
    const entry = byName.get(name) ?? { count: 0, totalDurUs: 0 };
    entry.count += 1;
    entry.totalDurUs += Math.max(0, durUs);
    byName.set(name, entry);
  };
  for (const event of events) {
    const threadKey = `${event.pid ?? "?"}:${event.tid ?? "?"}`;
    // Chromium/Perfetto duration-end (`E`) events routinely omit `name` and pop the top `B` frame.
    if (event.ph === "E") {
      const stack = openScopes.get(threadKey);
      const started = stack?.pop();
      if (started) {
        const durUs = event.ts !== undefined && started.ts > 0 ? event.ts - started.ts : 0;
        record(started.name, durUs);
      }
      continue;
    }
    const name = event.name;
    if (!name) continue;
    if (event.ph === "X") {
      record(name, event.dur ?? 0);
    } else if (event.ph === "B") {
      const stack = openScopes.get(threadKey) ?? [];
      stack.push({ name, ts: event.ts ?? 0 });
      openScopes.set(threadKey, stack);
    } else if (event.ph === "I" || event.ph === "i") {
      record(name, 0);
    }
  }
  const topEvents = [...byName.entries()]
    .toSorted((left, right) => {
      if (right[1].totalDurUs !== left[1].totalDurUs) {
        return right[1].totalDurUs - left[1].totalDurUs;
      }
      return right[1].count - left[1].count;
    })
    .slice(0, 8);
  const unclosed = [...openScopes.entries()]
    .flatMap(([threadKey, stack]) => stack.map((scope) => `${threadKey} ${scope.name}`))
    .slice(0, 6);
  const lines = [
    `    trace: ${totalReceived} events (analyzed=${events.length}, complete=${completed})`,
    ...topEvents.map(
      ([name, stats]) =>
        `      ${name}: count=${stats.count} total=${(stats.totalDurUs / 1_000).toFixed(1)}ms`,
    ),
  ];
  if (unclosed.length > 0) {
    lines.push(`    trace unclosed scopes: ${unclosed.join(", ")}`);
  }
  return lines;
}

export async function collectBrowserStallDiagnostics(
  cdp: BrowserCdpSession,
  options?: {
    readonly sampleMs?: number;
    readonly rpcTimeoutMs?: number;
    readonly maxTraceEvents?: number;
    readonly wait?: (ms: number) => Promise<void>;
  },
): Promise<ReadonlyArray<string>> {
  const sampleMs = options?.sampleMs ?? PROCESS_SAMPLE_MS;
  const rpcTimeoutMs = options?.rpcTimeoutMs ?? CDP_DIAGNOSTIC_TIMEOUT_MS;
  const maxTraceEvents = options?.maxTraceEvents ?? MAX_TRACE_EVENTS;
  const wait = options?.wait ?? waitMs;

  const collected: TraceEvent[] = [];
  let totalReceived = 0;
  let resolveTraceComplete!: () => void;
  const traceCompleted = new Promise<boolean>((resolve) => {
    resolveTraceComplete = () => resolve(true);
  });
  const onDataCollected = (payload: unknown) => {
    const batch = parseTraceEvents(payload);
    totalReceived += batch.length;
    if (collected.length < maxTraceEvents) {
      collected.push(...batch.slice(0, maxTraceEvents - collected.length));
    }
  };
  const onTracingComplete = () => resolveTraceComplete();

  cdp.on("Tracing.dataCollected", onDataCollected);
  cdp.on("Tracing.tracingComplete", onTracingComplete);

  let tracingStarted = false;
  const lines: string[] = [];
  try {
    const startResult = await withinMs(
      cdp
        .send("Tracing.start", {
          transferMode: "ReportEvents",
          traceConfig: {
            recordMode: "recordUntilFull",
            traceBufferSizeInKb: 8192,
            includedCategories: TRACE_CATEGORIES,
          },
        })
        .then(() => true)
        .catch(() => false),
      rpcTimeoutMs,
    );
    tracingStarted = startResult === true;

    const beforeRaw = await withinMs(
      cdp.send("SystemInfo.getProcessInfo").catch(() => undefined),
      rpcTimeoutMs,
    );
    const before = parseProcessInfo(beforeRaw);

    await wait(sampleMs);

    const afterRaw = await withinMs(
      cdp.send("SystemInfo.getProcessInfo").catch(() => undefined),
      rpcTimeoutMs,
    );
    const after = parseProcessInfo(afterRaw);

    if (before && after) {
      lines.push(...formatProcessCpuSample(before, after, sampleMs));
    } else {
      lines.push("    process CPU: SystemInfo.getProcessInfo unavailable or timed out");
    }

    if (tracingStarted) {
      await withinMs(
        cdp.send("Tracing.end").catch(() => undefined),
        rpcTimeoutMs,
      );
      const completed = (await withinMs(traceCompleted, rpcTimeoutMs)) === true;
      lines.push(...summarizeTraceEvents(collected, totalReceived, completed));
    } else {
      lines.push("    trace: Tracing.start unavailable or timed out");
    }
  } finally {
    cdp.off?.("Tracing.dataCollected", onDataCollected);
    cdp.off?.("Tracing.tracingComplete", onTracingComplete);
    await withinMs(cdp.detach?.().catch(() => undefined) ?? Promise.resolve(), 1_000);
  }
  return lines;
}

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
    const sampledBrowsers = new Set<ProviderBrowser>();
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
        const browser = providerBrowser(page, file?.project ?? frozen[0]?.[0].project);
        if (browser && !sampledBrowsers.has(browser)) {
          sampledBrowsers.add(browser);
          let timedOut = false;
          const sessionPromise = browser.newBrowserCDPSession().then(
            (session) => {
              if (timedOut) {
                void session.detach?.().catch(() => undefined);
                return undefined;
              }
              return session;
            },
            () => undefined,
          );
          const browserCdp = await withinMs(sessionPromise, CDP_DIAGNOSTIC_TIMEOUT_MS);
          if (browserCdp) {
            lines.push(...(await collectBrowserStallDiagnostics(browserCdp)));
          } else {
            timedOut = true;
            lines.push("    browser CDP session unavailable or timed out");
          }
        }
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
