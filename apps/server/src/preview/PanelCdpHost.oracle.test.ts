// oxlint-disable effecttsgo/node-builtin-import -- verifies PanelCapture path confinement with real temp dirs and symlinks.
import * as NodeBuffer from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewAutomationNoAvailableHostError,
  ProviderInstanceId,
  ThreadId,
} from "@onicode/contracts";
import { type CdpFrame, makeClientProtocol, makeLink, PanelCdpRpcs } from "@onicode/obu-core/rpc";
import { makeIpcPair } from "@onicode/obu-core/testing";
import * as HostProcess from "@onicode/shared/HostProcess";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import fc from "fast-check";

import * as PanelCdpHost from "./PanelCdpHost.ts";
import {
  driverTargetId,
  isPanelUrl,
  PANEL_URL_REQUIRED,
  pageCommandParams,
  routePageCommand,
} from "./previewCdpPolicy.ts";

const isWindows = HostProcess.Platform.defaultValue() === "win32";

interface PolicyCommand {
  readonly method: string;
  readonly params: unknown;
  readonly sessionId?: string;
}

interface PolicyHistory {
  readonly commands: ReadonlyArray<PolicyCommand>;
}

type PolicyDecision =
  | "refuse-child-session"
  | "acknowledge"
  | "target"
  | "refuse-method"
  | "refuse-url"
  | "forward";

interface PolicyStepSnapshot {
  readonly method: string;
  readonly decision: PolicyDecision;
  readonly forwardedParams: unknown;
  readonly hasFromSurface: boolean;
}

const ALLOWED_DOMAINS: ReadonlySet<string> = new Set([
  "Accessibility",
  "CSS",
  "DOM",
  "DOMSnapshot",
  "DOMStorage",
  "Emulation",
  "Fetch",
  "Input",
  "IO",
  "Log",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "Runtime",
]);

const TARGET_METHODS: ReadonlySet<string> = new Set([
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.createTarget",
  "Target.closeTarget",
]);

const ACK_METHODS: ReadonlySet<string> = new Set(["Page.setDownloadBehavior", "Page.bringToFront"]);

const EXPLICITLY_REFUSED_METHODS: ReadonlySet<string> = new Set([
  "Page.close",
  "Page.crash",
  "Network.getAllCookies",
]);

/** Independent reference model for the Browser panel URL allowlist. */
const referenceIsPanelUrl = (url: string): boolean => {
  if (url === "about:blank") return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

/** Independent reference model requiring a well-formed `Domain.Command` pair before forwarding. */
const referenceRoute = (
  method: string,
  reached: Set<string>,
): "target" | "acknowledge" | "forward" | "refuse" => {
  if (TARGET_METHODS.has(method)) {
    reached.add("target-command");
    return "target";
  }
  if (ACK_METHODS.has(method)) {
    reached.add("acknowledged-command");
    return "acknowledge";
  }
  if (EXPLICITLY_REFUSED_METHODS.has(method)) {
    reached.add("explicit-method-refused");
    return "refuse";
  }
  if (method === "Target.attachToTarget") {
    reached.add("attach-target-refused");
    return "refuse";
  }
  const dot = method.indexOf(".");
  if (dot <= 0 || dot === method.length - 1) {
    reached.add("malformed-method-refused");
    return "refuse";
  }
  const domain = method.slice(0, dot);
  if (ALLOWED_DOMAINS.has(domain)) {
    return "forward";
  }
  reached.add("blocked-domain-refused");
  return "refuse";
};

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const referenceSanitizeParams = (
  method: string,
  params: unknown,
  reached: Set<string>,
): unknown => {
  if (!isPlainObject(params)) {
    reached.add("forward-non-object-params");
    return {};
  }
  if (method !== "Page.captureScreenshot") return params;
  const copy: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(params)) {
    if (key === "fromSurface") {
      reached.add("screenshot-from-surface-stripped");
      continue;
    }
    copy[key] = val;
  }
  return copy;
};

const runReferenceModel = (
  history: PolicyHistory,
): {
  readonly snapshots: ReadonlyArray<PolicyStepSnapshot>;
  readonly reached: ReadonlySet<string>;
} => {
  const snapshots: Array<PolicyStepSnapshot> = [];
  const reached = new Set<string>();

  for (const cmd of history.commands) {
    if (cmd.sessionId !== undefined) {
      reached.add("child-session-refused");
      snapshots.push({
        method: cmd.method,
        decision: "refuse-child-session",
        forwardedParams: null,
        hasFromSurface: false,
      });
      continue;
    }
    const route = referenceRoute(cmd.method, reached);
    if (route === "acknowledge") {
      snapshots.push({
        method: cmd.method,
        decision: "acknowledge",
        forwardedParams: null,
        hasFromSurface: false,
      });
      continue;
    }
    if (route === "target") {
      snapshots.push({
        method: cmd.method,
        decision: "target",
        forwardedParams: null,
        hasFromSurface: false,
      });
      continue;
    }
    if (route === "refuse") {
      snapshots.push({
        method: cmd.method,
        decision: "refuse-method",
        forwardedParams: null,
        hasFromSurface: false,
      });
      continue;
    }
    if (cmd.method === "Page.navigate") {
      const url = isPlainObject(cmd.params) ? cmd.params.url : undefined;
      if (typeof url !== "string" || !referenceIsPanelUrl(url)) {
        reached.add("navigate-url-refused");
        snapshots.push({
          method: cmd.method,
          decision: "refuse-url",
          forwardedParams: null,
          hasFromSurface: false,
        });
        continue;
      }
      reached.add(url === "about:blank" ? "navigate-blank-allowed" : "navigate-http-allowed");
    } else {
      reached.add("forward-page-command");
    }
    const sanitized = referenceSanitizeParams(cmd.method, cmd.params, reached);
    const hasFromSurface = isPlainObject(sanitized) && "fromSurface" in sanitized;
    snapshots.push({
      method: cmd.method,
      decision: "forward",
      forwardedParams: sanitized,
      hasFromSurface,
    });
  }

  return { snapshots, reached };
};

const evaluateImplementation = (history: PolicyHistory): ReadonlyArray<PolicyStepSnapshot> =>
  history.commands.map((cmd) => {
    if (cmd.sessionId !== undefined) {
      return {
        method: cmd.method,
        decision: "refuse-child-session" as const,
        forwardedParams: null,
        hasFromSurface: false,
      };
    }
    const route = routePageCommand(cmd.method);
    if (route === "acknowledge") {
      return {
        method: cmd.method,
        decision: "acknowledge" as const,
        forwardedParams: null,
        hasFromSurface: false,
      };
    }
    if (route === "target") {
      return {
        method: cmd.method,
        decision: "target" as const,
        forwardedParams: null,
        hasFromSurface: false,
      };
    }
    if (route === "refuse") {
      return {
        method: cmd.method,
        decision: "refuse-method" as const,
        forwardedParams: null,
        hasFromSurface: false,
      };
    }
    if (cmd.method === "Page.navigate") {
      const url = isPlainObject(cmd.params) ? cmd.params.url : undefined;
      if (typeof url !== "string" || !isPanelUrl(url)) {
        return {
          method: cmd.method,
          decision: "refuse-url" as const,
          forwardedParams: null,
          hasFromSurface: false,
        };
      }
    }
    const forwarded = pageCommandParams(cmd.method, cmd.params);
    return {
      method: cmd.method,
      decision: "forward" as const,
      forwardedParams: forwarded,
      hasFromSurface: isPlainObject(forwarded) && "fromSurface" in forwarded,
    };
  });

const METHOD_POOL: ReadonlyArray<string> = [
  "Page.navigate",
  "Page.captureScreenshot",
  "Page.setDownloadBehavior",
  "Page.bringToFront",
  "Page.close",
  "Page.crash",
  "Target.createTarget",
  "Target.closeTarget",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.attachToTarget",
  "Target.setDiscoverTargets",
  "Runtime.evaluate",
  "DOM.getDocument",
  "DOM.querySelector",
  "Network.enable",
  "Network.getCookies",
  "Network.getAllCookies",
  "Browser.close",
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "SystemInfo.getProcessInfo",
  "SystemInfo.getInfo",
  "FileSystem.getDirectory",
  "Storage.getCookies",
  "Security.setIgnoreCertificateErrors",
  "UnknownDomain.call",
  "UnknownDomain.evil",
  "PageX",
  "DOM!",
  "Runtime?",
  "IO1",
  "Page.",
  ".navigate",
  "",
];

const ADVERSARIAL_URLS: ReadonlyArray<string> = [
  "http://127.0.0.1:3000/app",
  "http://127.0.0.1:8080/ok",
  "https://example.com",
  "https://example.com/ok",
  "https://example.com/path?q=1#hash",
  "HTTP://EXAMPLE.COM/UPPER",
  "HTTPS://example.org:8443/",
  "about:blank",
  "  about:blank  ",
  "ABOUT:BLANK",
  "file:///etc/passwd",
  "FILE:///etc/passwd",
  "chrome://settings",
  "chrome-extension://abcdef/popup.html",
  "javascript:alert(1)",
  "JavaScript:alert(1)",
  "java\tscript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "data:text/html,<h1>x</h1>",
  "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000",
  "blob:https://example.com/abc",
  "ws://127.0.0.1:9222/devtools/browser",
  "ftp://files.example.com/secret",
  "  https://example.com/padded  ",
  "\t\nhttps://example.com/ctrl\r",
  "\u0000https://example.com/nul",
  "file\n:///etc/passwd",
  "",
  "not-a-url",
];

const paramsArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.constant("raw-string"),
  fc.constant(42),
  fc.record(
    {
      url: fc.constantFrom(...ADVERSARIAL_URLS),
      format: fc.constantFrom("png", "jpeg"),
      fromSurface: fc.boolean(),
      quality: fc.constantFrom(80, 90),
      flatten: fc.boolean(),
      targetId: fc.constantFrom("t1", "t2"),
      behavior: fc.constantFrom("deny", "allow"),
      depth: fc.constantFrom(1, 2),
      expression: fc.constantFrom("1 + 1", "1+1"),
      bucketFileSystemLocator: fc.record({}),
    },
    { requiredKeys: [] },
  ),
);

const commandArb: fc.Arbitrary<PolicyCommand> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      method: fc.constantFrom(...METHOD_POOL),
      params: paramsArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      method: fc.constantFrom(...METHOD_POOL),
      params: paramsArb,
      sessionId: fc.constantFrom("child-session-1", "child-1", "child-2", ""),
    }),
  },
);

const historyArb: fc.Arbitrary<PolicyHistory> = fc.record({
  commands: fc.array(commandArb, { minLength: 1, maxLength: 24 }),
});

oracleProperty({
  id: "panel-cdp-host.security-policy",
  owns: [
    "src/preview/previewCdpPolicy.ts#routePageCommand",
    "src/preview/previewCdpPolicy.ts#pageCommandParams",
    "src/preview/previewCdpPolicy.ts#isPanelUrl",
  ],
  law: {
    statement:
      "For every CDP method, params payload, and optional child sessionId: child sessions are always refused; blocked domains (Browser, SystemInfo, FileSystem, Storage, unknown domains), Target.attachToTarget, explicitly refused methods (Page.close, Page.crash, Network.getAllCookies), and malformed dotless method names are always refused; Page.navigate rejects all non-http(s) URLs except exact about:blank; and Page.captureScreenshot always strips fromSurface while normalizing non-object params to {}.",
    authority:
      "apps/server/src/preview/previewCdpPolicy.ts and apps/server/src/preview/PanelCdpHost.ts security boundary",
    limits:
      "Models single-frame policy decisions; Target.createTarget URL normalization is verified via PanelCdpHost.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "child-session-refused",
      "target-command",
      "acknowledged-command",
      "explicit-method-refused",
      "blocked-domain-refused",
      "attach-target-refused",
      "malformed-method-refused",
      "navigate-http-allowed",
      "navigate-blank-allowed",
      "navigate-url-refused",
      "screenshot-from-surface-stripped",
      "forward-non-object-params",
      "forward-page-command",
    ],
    constructed: [
      {
        name: "blocked-domains-and-target-attach",
        enters: [
          "blocked-domain-refused",
          "attach-target-refused",
          "explicit-method-refused",
          "target-command",
          "acknowledged-command",
        ],
        build: (): PolicyHistory => ({
          commands: [
            { method: "Browser.close", params: {} },
            { method: "SystemInfo.getProcessInfo", params: {} },
            { method: "FileSystem.getDirectory", params: { bucketFileSystemLocator: {} } },
            { method: "UnknownDomain.evil", params: {} },
            { method: "Target.attachToTarget", params: { targetId: "t1", flatten: false } },
            { method: "Target.attachToTarget", params: { targetId: "t1", flatten: true } },
            { method: "Page.close", params: {} },
            { method: "Page.crash", params: {} },
            { method: "Network.getAllCookies", params: {} },
            { method: "Target.createTarget", params: { url: "https://example.com" } },
            { method: "Page.bringToFront", params: {} },
            { method: "Page.setDownloadBehavior", params: { behavior: "deny" } },
          ],
        }),
      },
      {
        name: "adversarial-urls-and-screenshot-strip",
        enters: [
          "navigate-http-allowed",
          "navigate-blank-allowed",
          "navigate-url-refused",
          "screenshot-from-surface-stripped",
          "forward-non-object-params",
        ],
        build: (): PolicyHistory => ({
          commands: [
            { method: "Page.navigate", params: { url: "http://127.0.0.1:8080/ok" } },
            { method: "Page.navigate", params: { url: "https://example.com/ok" } },
            { method: "Page.navigate", params: { url: "HTTP://EXAMPLE.COM/UPPER" } },
            { method: "Page.navigate", params: { url: "  https://example.com/padded  " } },
            { method: "Page.navigate", params: { url: "\t\nhttps://example.com/ctrl\r" } },
            { method: "Page.navigate", params: { url: "about:blank" } },
            { method: "Page.navigate", params: { url: "  about:blank  " } },
            { method: "Page.navigate", params: { url: "file:///etc/passwd" } },
            { method: "Page.navigate", params: { url: "chrome://settings" } },
            { method: "Page.navigate", params: { url: "javascript:alert(1)" } },
            { method: "Page.navigate", params: { url: "java\tscript:alert(1)" } },
            { method: "Page.navigate", params: { url: "data:text/html,<h1>x</h1>" } },
            { method: "Page.navigate", params: { url: "blob:https://example.com/abc" } },
            { method: "Page.navigate", params: null },
            {
              method: "Page.captureScreenshot",
              params: { format: "png", fromSurface: false, quality: 90 },
            },
            {
              method: "Page.captureScreenshot",
              params: { format: "jpeg", fromSurface: true },
            },
            { method: "DOM.getDocument", params: null },
          ],
        }),
      },
      {
        name: "child-session-and-forward-commands",
        enters: ["child-session-refused", "forward-page-command"],
        build: (): PolicyHistory => ({
          commands: [
            { method: "Runtime.evaluate", params: { expression: "1+1" }, sessionId: "child-1" },
            { method: "Page.bringToFront", params: {}, sessionId: "" },
            {
              method: "Target.attachToTarget",
              params: { targetId: "t1", flatten: false },
              sessionId: "child-2",
            },
            { method: "Runtime.evaluate", params: { expression: "1+1" } },
            { method: "DOM.getDocument", params: { depth: 1 } },
            { method: "Network.enable", params: {} },
          ],
        }),
      },
      {
        name: "dotless-method-prefix-bypass",
        enters: ["malformed-method-refused"],
        build: (): PolicyHistory => ({
          commands: [
            { method: "PageX", params: {} },
            { method: "DOM!", params: {} },
            { method: "Runtime?", params: {} },
            { method: "IO1", params: {} },
            { method: "Page.", params: {} },
            { method: "", params: {} },
          ],
        }),
      },
    ],
  },
  model: (history) => runReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      observe("snapshots", evaluateImplementation(history));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `policy evaluation threw: ${String(errorObs.value)}`, "no-throw", {
        actual: errorObs.value,
        expected: null,
      });
    }
    const actual = observations.find((obs) => obs.checkpoint === "snapshots")?.value as
      | ReadonlyArray<PolicyStepSnapshot>
      | undefined;
    if (actual !== undefined) {
      for (let i = 0; i < actual.length; i += 1) {
        const entry = actual[i];
        if (
          entry !== undefined &&
          entry.method === "Page.captureScreenshot" &&
          entry.decision === "forward" &&
          entry.hasFromSurface
        ) {
          return violation(
            "snapshots",
            `Page.captureScreenshot leaked fromSurface at index ${i}`,
            "from-surface-stripped",
            { actual: entry, expected: expected.snapshots[i] },
          );
        }
      }
    }
    return (
      differs(
        "snapshots",
        "security-policy",
        actual,
        expected.snapshots,
        "observed panel CDP policy differs from reference security model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-blocked-domain-bypass",
      law: "security-policy",
      history: { constructed: "blocked-domains-and-target-attach" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "snapshots") return obs;
          const list = obs.value as ReadonlyArray<PolicyStepSnapshot>;
          return {
            ...obs,
            value: list.map((entry, idx) =>
              idx === 0 ? { ...entry, decision: "forward", forwardedParams: {} } : entry,
            ),
          };
        }),
    },
    {
      name: "rejects-non-http-url-bypass",
      law: "security-policy",
      history: { constructed: "adversarial-urls-and-screenshot-strip" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "snapshots") return obs;
          const list = obs.value as ReadonlyArray<PolicyStepSnapshot>;
          return {
            ...obs,
            value: list.map((entry, idx) =>
              idx === 7
                ? { ...entry, decision: "forward", forwardedParams: { url: "file:///etc/passwd" } }
                : entry,
            ),
          };
        }),
    },
    {
      name: "rejects-leaked-from-surface",
      law: "from-surface-stripped",
      history: { constructed: "adversarial-urls-and-screenshot-strip" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "snapshots") return obs;
          const list = obs.value as ReadonlyArray<PolicyStepSnapshot>;
          return {
            ...obs,
            value: list.map((entry, idx) =>
              idx === 14
                ? {
                    ...entry,
                    forwardedParams: { format: "png", fromSurface: false, quality: 90 },
                    hasFromSurface: true,
                  }
                : entry,
            ),
          };
        }),
    },
    {
      name: "rejects-child-session-bypass",
      law: "security-policy",
      history: { constructed: "child-session-and-forward-commands" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "snapshots") return obs;
          const list = obs.value as ReadonlyArray<PolicyStepSnapshot>;
          return {
            ...obs,
            value: list.map((entry, idx) =>
              idx === 0
                ? { ...entry, decision: "forward", forwardedParams: { expression: "1+1" } }
                : entry,
            ),
          };
        }),
    },
  ],
});

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_1X1 = NodeBuffer.Buffer.from(PNG_1X1_BASE64, "base64");

const thread = {
  threadId: ThreadId.make("panel-oracle-thread"),
  providerSessionId: "agent-oracle",
  providerInstanceId: ProviderInstanceId.make("claude"),
};
const scope = {
  environmentId: EnvironmentId.make("panel-oracle-env"),
  thread,
  client: undefined,
  requestNamespace: "panel-oracle",
  capabilities: new Set(["preview", "preview-driver"] as const),
  issuedAt: 1,
};
const ownTab = { tabId: "tab_1", url: "https://example.com/", title: "Example", own: true };
const ownTarget = driverTargetId(thread.threadId, ownTab.tabId);

const makeTempDir = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-panel-capture-sec-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
);

const pathExists = (targetPath: string) =>
  Effect.promise(() =>
    NodeFSP.lstat(targetPath).then(
      () => true,
      () => false,
    ),
  );

const connectHost = Effect.fn("test.connectPanelSecurityHost")(function* (captureDir?: string) {
  const host = yield* PanelCdpHost.PanelCdpHost;
  const sent: Array<readonly [string, unknown]> = [];

  yield* host.bind({
    drivers: {
      tabs: () => Effect.succeed([ownTab]),
      attach: () =>
        Effect.succeed({
          closed: new Promise<void>(() => {}),
          send: async (method, params) => {
            sent.push([method, params]);
            if (method === "Page.captureScreenshot") return { data: PNG_1X1_BASE64 };
            return { ok: true };
          },
        }),
    },
    broker: {
      connect: () => Effect.die("unused"),
      focusHost: () => Effect.die("unused"),
      respond: () => Effect.die("unused"),
      invoke: (input) =>
        Effect.fail(
          new PreviewAutomationNoAvailableHostError({
            operation: input.operation,
            environmentId: scope.environmentId,
            threadId: thread.threadId,
            providerSessionId: thread.providerSessionId,
            providerInstanceId: thread.providerInstanceId,
          }),
        ),
    },
  });

  const pair = makeIpcPair();
  const serverLink = yield* makeLink(pair.server);
  const workerLink = yield* makeLink(pair.worker);
  yield* host.attachSession({
    scope,
    link: serverLink,
    ...(captureDir === undefined ? {} : { allowedCaptureDir: captureDir }),
  });
  const clientProtocol = yield* makeClientProtocol(workerLink, "r");
  const client = yield* RpcClient.make(PanelCdpRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, clientProtocol),
  );
  return { workerLink, client, sent };
});

it.effect(
  "PanelCapture refuses traversal, outside absolute path, sibling prefix collision, and omitted captureDir",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* makeTempDir;
        const captureDir = NodePath.join(root, "media");
        const siblingDir = NodePath.join(root, "media-evil");
        const outsideDir = NodePath.join(root, "outside");
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.mkdir(captureDir, { recursive: true }),
            NodeFSP.mkdir(siblingDir, { recursive: true }),
            NodeFSP.mkdir(outsideDir, { recursive: true }),
          ]),
        );

        const { client, sent } = yield* connectHost(captureDir);
        const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });

        const traversalPath = NodePath.join(captureDir, "..", "escape.png");
        const outsidePath = NodePath.join(outsideDir, "abs-escape.png");
        const siblingPath = NodePath.join(siblingDir, "collision.png");

        for (const badPath of [traversalPath, outsidePath, siblingPath]) {
          const refused = yield* Effect.flip(
            client.PanelCapture({ attachId, params: { format: "png" }, path: badPath }),
          );
          expect(refused).toMatchObject({
            _tag: "ObuWorkerError",
            code: "PANEL_RESTRICTED",
            dispatched: "no",
          });
          expect(yield* pathExists(NodePath.resolve(badPath))).toBe(false);
        }
        expect(sent).toEqual([]);

        // Valid nested capture inside allowedCaptureDir succeeds and strips fromSurface.
        const validNested = NodePath.join(captureDir, "nested", "ok.png");
        const ok = yield* client.PanelCapture({
          attachId,
          params: { format: "png", fromSurface: true },
          path: validNested,
        });
        expect(ok).toEqual({
          width: 1,
          height: 1,
          bytes: PNG_1X1.byteLength,
          mimeType: "image/png",
        });
        expect(sent).toEqual([["Page.captureScreenshot", { format: "png" }]]);
        expect(yield* pathExists(validNested)).toBe(true);
      }),
    ).pipe(Effect.provide(PanelCdpHost.layer)),
);

it.effect("PanelCapture refuses all writes when allowedCaptureDir is omitted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const { client, sent } = yield* connectHost(undefined);
      const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });

      const targetPath = NodePath.join(root, "shot.png");
      const refused = yield* Effect.flip(
        client.PanelCapture({ attachId, params: { format: "png" }, path: targetPath }),
      );
      expect(refused).toMatchObject({
        _tag: "ObuWorkerError",
        code: "PANEL_RESTRICTED",
        dispatched: "no",
      });
      expect(sent).toEqual([]);
      expect(yield* pathExists(targetPath)).toBe(false);
    }),
  ).pipe(Effect.provide(PanelCdpHost.layer)),
);

it.effect.skipIf(isWindows)(
  "PanelCapture refuses symlink pointing outside and nested non-existent subdir under an escaping symlink",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* makeTempDir;
        const captureDir = NodePath.join(root, "media");
        const outsideDir = NodePath.join(root, "outside");
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.mkdir(captureDir, { recursive: true }),
            NodeFSP.mkdir(outsideDir, { recursive: true }),
          ]),
        );

        const outsideFileTarget = NodePath.join(outsideDir, "symlink-written.png");
        const fileSymlink = NodePath.join(captureDir, "escape-file.png");
        const dirSymlink = NodePath.join(captureDir, "escape-dir");
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.symlink(outsideFileTarget, fileSymlink),
            NodeFSP.symlink(outsideDir, dirSymlink, "dir"),
          ]),
        );

        const { client, sent } = yield* connectHost(captureDir);
        const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });

        const directFileEscape = yield* Effect.flip(
          client.PanelCapture({ attachId, params: { format: "png" }, path: fileSymlink }),
        );
        expect(directFileEscape).toMatchObject({
          _tag: "ObuWorkerError",
          code: "PANEL_RESTRICTED",
          dispatched: "no",
        });

        const dirEscape = yield* Effect.flip(
          client.PanelCapture({
            attachId,
            params: { format: "png" },
            path: NodePath.join(dirSymlink, "direct.png"),
          }),
        );
        expect(dirEscape).toMatchObject({
          _tag: "ObuWorkerError",
          code: "PANEL_RESTRICTED",
          dispatched: "no",
        });

        const nestedUnderSymlink = NodePath.join(dirSymlink, "missing-a", "missing-b", "shot.png");
        const nestedEscape = yield* Effect.flip(
          client.PanelCapture({ attachId, params: { format: "png" }, path: nestedUnderSymlink }),
        );
        expect(nestedEscape).toMatchObject({
          _tag: "ObuWorkerError",
          code: "PANEL_RESTRICTED",
          dispatched: "no",
        });

        expect(sent).toEqual([]);
        expect(yield* pathExists(outsideFileTarget)).toBe(false);
        expect(yield* pathExists(NodePath.join(outsideDir, "direct.png"))).toBe(false);
        expect(yield* pathExists(NodePath.join(outsideDir, "missing-a"))).toBe(false);
      }),
    ).pipe(Effect.provide(PanelCdpHost.layer)),
);

it.effect(
  "PanelCdpHost channel p enforces blocked domains, Target.attachToTarget, child sessionId, and non-http Page.navigate",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workerLink, client, sent } = yield* connectHost(undefined);
        const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });
        const inbox = yield* Queue.unbounded<CdpFrame>();
        yield* workerLink.listenPanel(attachId, {
          message: (frame) => {
            Queue.offerUnsafe(inbox, frame);
          },
          close: () => {},
        });

        const sendFrame = (frame: CdpFrame) => workerLink.send({ c: "p", a: attachId, f: frame });

        yield* sendFrame({
          id: 1,
          method: "Target.attachToTarget",
          params: { targetId: ownTarget, flatten: false },
        });
        expect(yield* Queue.take(inbox)).toMatchObject({
          id: 1,
          error: { data: { code: "PANEL_RESTRICTED" } },
        });

        yield* sendFrame({ id: 2, method: "SystemInfo.getProcessInfo" });
        expect(yield* Queue.take(inbox)).toMatchObject({
          id: 2,
          error: { data: { code: "PANEL_RESTRICTED" } },
        });

        yield* sendFrame({ id: 3, method: "FileSystem.getDirectory", params: {} });
        expect(yield* Queue.take(inbox)).toMatchObject({
          id: 3,
          error: { data: { code: "PANEL_RESTRICTED" } },
        });

        yield* sendFrame({
          id: 4,
          method: "Page.navigate",
          params: { url: "javascript:alert(1)" },
        });
        expect(yield* Queue.take(inbox)).toEqual({
          id: 4,
          error: {
            code: -32000,
            message: PANEL_URL_REQUIRED,
            data: { code: "PANEL_RESTRICTED" },
          },
        });

        yield* sendFrame({ id: 5, method: "Runtime.evaluate", sessionId: "child-session" });
        expect(yield* Queue.take(inbox)).toMatchObject({
          id: 5,
          error: { data: { code: "PANEL_RESTRICTED" } },
        });

        yield* sendFrame({
          id: 6,
          method: "Page.captureScreenshot",
          params: { format: "png", fromSurface: false },
        });
        expect(yield* Queue.take(inbox)).toEqual({ id: 6, result: { data: PNG_1X1_BASE64 } });
        expect(sent).toEqual([["Page.captureScreenshot", { format: "png" }]]);
      }),
    ).pipe(Effect.provide(PanelCdpHost.layer)),
);
