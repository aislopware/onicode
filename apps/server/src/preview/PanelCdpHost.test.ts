// oxlint-disable effecttsgo/node-builtin-import -- verifies PanelCapture atomic writes on disk.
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";

import type { PreviewAutomationInvokeInput } from "../mcp/PreviewAutomationBroker.ts";
import * as PanelCdpHost from "./PanelCdpHost.ts";
import { driverTargetId, PANEL_URL_REQUIRED } from "./previewCdpPolicy.ts";
import { BrowserControlInterrupted } from "./SessionControl.ts";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_1X1 = Buffer.from(PNG_1X1_BASE64, "base64");

const thread = {
  threadId: ThreadId.make("panel-host-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("claude"),
};
const scope = {
  environmentId: EnvironmentId.make("panel-host-environment"),
  thread,
  client: undefined,
  requestNamespace: "panel-host",
  capabilities: new Set(["preview", "preview-driver"] as const),
  issuedAt: 1,
};
const ownTab = { tabId: "tab_1", url: "https://example.com/", title: "Example", own: true };
const ownTarget = driverTargetId(thread.threadId, ownTab.tabId);

const makeTempDir = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-panel-cdp-host-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
);

const connectWorker = Effect.fn("test.connectPanelWorker")(function* (
  options: {
    readonly captureDir?: string;
    readonly tabs?: () => ReadonlyArray<typeof ownTab>;
    readonly send?: (method: string, params: unknown) => Promise<unknown>;
    readonly onEmit?: (emit: (method: string, params: unknown) => void) => void;
    readonly closed?: Promise<void>;
    readonly onDetach?: () => void;
    readonly brokerInvoke?: (input: PreviewAutomationInvokeInput) => Effect.Effect<unknown, never>;
  } = {},
) {
  const host = yield* PanelCdpHost.PanelCdpHost;
  const sent: Array<readonly [string, unknown]> = [];
  const invoked: Array<PreviewAutomationInvokeInput> = [];
  let detachedCount = 0;

  yield* host.bind({
    drivers: {
      tabs: ({ agentSessionId }) =>
        Effect.succeed(agentSessionId.includes("agent-a") ? (options.tabs?.() ?? [ownTab]) : []),
      attach: ({ onEvent }) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            options.onEmit?.(onEvent);
            return {
              closed: options.closed ?? new Promise<void>(() => {}),
              send: async (method, params) => {
                sent.push([method, params]);
                if (options.send !== undefined) return options.send(method, params);
                return { echoed: method };
              },
            };
          }),
          () =>
            Effect.sync(() => {
              detachedCount += 1;
              options.onDetach?.();
            }),
        ),
    },
    broker: {
      connect: () => Effect.die("unused"),
      focusHost: () => Effect.die("unused"),
      respond: () => Effect.die("unused"),
      invoke: <A>(input: PreviewAutomationInvokeInput) => {
        invoked.push(input);
        if (options.brokerInvoke !== undefined) {
          return options.brokerInvoke(input) as Effect.Effect<A>;
        }
        return input.operation === "open"
          ? Effect.succeed({ tabId: "tab_2" } as A)
          : Effect.fail(
              new PreviewAutomationNoAvailableHostError({
                operation: input.operation,
                environmentId: scope.environmentId,
                threadId: thread.threadId,
                providerSessionId: thread.providerSessionId,
                providerInstanceId: thread.providerInstanceId,
              }),
            );
      },
    },
  });

  const pair = makeIpcPair();
  const serverLink = yield* makeLink(pair.server);
  const workerLink = yield* makeLink(pair.worker);
  yield* host.attachSession({
    scope,
    link: serverLink,
    ...(options.captureDir === undefined ? {} : { allowedCaptureDir: options.captureDir }),
  });
  const clientProtocol = yield* makeClientProtocol(workerLink, "r");
  const client = yield* RpcClient.make(PanelCdpRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, clientProtocol),
  );
  return {
    pair,
    workerLink,
    client,
    sent,
    invoked,
    detachedCount: () => detachedCount,
  };
});

it.effect(
  "serves PanelTabs, PanelTarget, PanelAttach, CDP policy, and pipelined frames over IPC",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let emit: (method: string, params: unknown) => void = () => {};
        let humanControls = false;
        let currentTab = { ...ownTab, url: "about:blank" };
        const slowGate = Promise.withResolvers<void>();

        const { workerLink, client, sent, invoked, detachedCount } = yield* connectWorker({
          tabs: () => [currentTab],
          onEmit: (fn) => {
            emit = fn;
          },
          send: async (method, params) => {
            if (humanControls) {
              throw new BrowserControlInterrupted({
                message: "A human controls this tab.",
                reason: "humanControl",
              });
            }
            if (
              method === "Runtime.evaluate" &&
              (params as { expression?: string }).expression === "slow"
            ) {
              await slowGate.promise;
              return { echoed: "slow" };
            }
            return { echoed: method };
          },
        });

        // PanelTabs lists the thread's targets with derived hex targetIds.
        expect(yield* client.PanelTabs()).toEqual({
          targets: [{ targetId: ownTarget, url: "about:blank", title: ownTab.title, own: true }],
        });

        // Before attaching, a blank Target.createTarget reuses an unattached blank own tab.
        expect(
          yield* client.PanelTarget({
            method: "Target.createTarget",
            params: { url: "about:blank" },
          }),
        ).toEqual({ targetId: ownTarget });
        expect(invoked).toEqual([]);

        // A navigated own tab is never clobbered by a blank Target.createTarget, even unattached.
        const opened = { targetId: driverTargetId(thread.threadId, "tab_2") };
        currentTab = ownTab;
        expect(
          yield* client.PanelTarget({
            method: "Target.createTarget",
            params: { url: "about:blank" },
          }),
        ).toEqual(opened);
        currentTab = { ...ownTab, url: "about:blank" };

        // Non-http URLs are refused with PANEL_RESTRICTED.
        const badUrl = yield* Effect.flip(
          client.PanelTarget({
            method: "Target.createTarget",
            params: { url: "file:///etc/passwd" },
          }),
        );
        expect(badUrl).toMatchObject({
          _tag: "ObuWorkerError",
          code: "PANEL_RESTRICTED",
          message: PANEL_URL_REQUIRED,
          dispatched: "no",
        });

        // Attach to ownTarget and listen on channel "p".
        const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });
        const inbox = yield* Queue.unbounded<CdpFrame>();
        yield* workerLink.listenPanel(attachId, {
          message: (frame) => {
            Queue.offerUnsafe(inbox, frame);
          },
          close: () => {},
        });

        const sendFrame = (frame: CdpFrame) => workerLink.send({ c: "p", a: attachId, f: frame });

        // Pipelining: command 1 blocks on slowGate, command 2 answers ahead of it.
        yield* sendFrame({ id: 1, method: "Runtime.evaluate", params: { expression: "slow" } });
        yield* sendFrame({ id: 2, method: "Runtime.evaluate", params: { expression: "fast" } });
        expect(yield* Queue.take(inbox)).toEqual({ id: 2, result: { echoed: "Runtime.evaluate" } });
        slowGate.resolve();
        expect(yield* Queue.take(inbox)).toEqual({ id: 1, result: { echoed: "slow" } });

        // Server CDP events flow to the worker on channel "p".
        emit("Page.loadEventFired", { timestamp: 2 });
        expect(yield* Queue.take(inbox)).toEqual({
          method: "Page.loadEventFired",
          params: { timestamp: 2 },
        });

        // Policy: acknowledged, refused, child sessionId refused, non-http Page.navigate refused.
        yield* sendFrame({
          id: 3,
          method: "Page.setDownloadBehavior",
          params: { behavior: "deny" },
        });
        expect(yield* Queue.take(inbox)).toEqual({ id: 3, result: {} });

        yield* sendFrame({ id: 4, method: "Browser.close" });
        expect(yield* Queue.take(inbox)).toEqual({
          id: 4,
          error: {
            code: -32000,
            message: "Browser.close is not available in the Browser panel.",
            data: { code: "PANEL_RESTRICTED" },
          },
        });

        yield* sendFrame({ id: 5, method: "Runtime.evaluate", sessionId: "child-1" });
        expect(yield* Queue.take(inbox)).toEqual({
          id: 5,
          error: {
            code: -32000,
            message: "Child sessions are not available in the Browser panel.",
            data: { code: "PANEL_RESTRICTED" },
          },
        });

        yield* sendFrame({ id: 6, method: "Page.navigate", params: { url: "file:///etc/passwd" } });
        expect(yield* Queue.take(inbox)).toEqual({
          id: 6,
          error: {
            code: -32000,
            message: PANEL_URL_REQUIRED,
            data: { code: "PANEL_RESTRICTED" },
          },
        });

        // Target.getTargets through PanelTarget reflects the attached tab.
        expect(
          yield* client.PanelTarget({
            method: "Target.getTargets",
            params: {},
            attachId,
          }),
        ).toMatchObject({
          targetInfos: [{ targetId: ownTarget, attached: true, type: "page" }],
        });

        // Once attached, a blank createTarget opens a new tab via the broker, as a URL does.
        expect(
          yield* client.PanelTarget({
            method: "Target.createTarget",
            params: { url: "about:blank" },
          }),
        ).toEqual(opened);
        expect(
          yield* client.PanelTarget({
            method: "Target.createTarget",
            params: { url: "example.org/docs" },
          }),
        ).toEqual(opened);
        expect(invoked.map(({ operation, input }) => ({ operation, input }))).toEqual([
          { operation: "open", input: { reuseExistingTab: false } },
          { operation: "open", input: { reuseExistingTab: false } },
          {
            operation: "open",
            input: { url: "https://example.org/docs", reuseExistingTab: false },
          },
        ]);

        // Target.closeTarget invokes broker close; unknown target returns { success: false }.
        expect(
          yield* client.PanelTarget({
            method: "Target.closeTarget",
            params: { targetId: "missing" },
          }),
        ).toEqual({ success: false });
        const closeFailure = yield* Effect.flip(
          client.PanelTarget({
            method: "Target.closeTarget",
            params: { targetId: ownTarget },
          }),
        );
        expect(closeFailure).toMatchObject({ _tag: "ObuWorkerError", code: "DRIVER_ERROR" });
        expect(invoked.at(-1)).toMatchObject({ operation: "close", tabId: ownTab.tabId });

        // Human control maps to PANEL_CONTROL with controlReason.
        humanControls = true;
        yield* sendFrame({ id: 7, method: "Input.dispatchKeyEvent", params: { type: "keyDown" } });
        expect(yield* Queue.take(inbox)).toEqual({
          id: 7,
          error: {
            code: -32000,
            message: "A human controls this tab.",
            data: { code: "PANEL_CONTROL", controlReason: "humanControl" },
          },
        });

        // Only forwarded commands reached driver.send.
        expect(sent.map(([method]) => method)).toEqual([
          "Runtime.evaluate",
          "Runtime.evaluate",
          "Input.dispatchKeyEvent",
        ]);

        // PanelDetach runs the attach scope finalizer (restoreViewport + session.detach).
        expect(detachedCount()).toBe(0);
        yield* client.PanelDetach({ attachId });
        expect(detachedCount()).toBe(1);
      }),
    ).pipe(Effect.provide(PanelCdpHost.layer)),
);

it.effect("PanelCapture writes atomically, strips fromSurface, and refuses path traversal", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const captureDir = NodePath.join(root, "media");
      let humanControls = false;

      const { client, sent } = yield* connectWorker({
        captureDir,
        send: async (method) => {
          if (humanControls) {
            throw new BrowserControlInterrupted({
              message: "A human controls this tab.",
              reason: "humanControl",
            });
          }
          if (method === "Page.captureScreenshot") return { data: PNG_1X1_BASE64 };
          return {};
        },
      });

      const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });
      const targetPath = NodePath.join(captureDir, "shot.png");

      const captured = yield* client.PanelCapture({
        attachId,
        params: { format: "png", fromSurface: false },
        path: targetPath,
      });
      expect(captured).toEqual({
        width: 1,
        height: 1,
        bytes: PNG_1X1.byteLength,
        mimeType: "image/png",
      });
      expect(sent.at(-1)).toEqual(["Page.captureScreenshot", { format: "png" }]);
      const written = yield* Effect.promise(() => NodeFSP.readFile(targetPath));
      expect(Buffer.compare(written, PNG_1X1)).toBe(0);

      // Traversal and outside paths are refused without touching driver.send or disk.
      const escaped = NodePath.join(captureDir, "..", "escaped.png");
      const refused = yield* Effect.flip(
        client.PanelCapture({ attachId, params: { format: "png" }, path: escaped }),
      );
      expect(refused).toMatchObject({ _tag: "ObuWorkerError", code: "PANEL_RESTRICTED" });
      expect(
        yield* Effect.promise(() =>
          NodeFSP.access(NodePath.resolve(escaped)).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false);

      // Human control maps to PANEL_CONTROL with controlReason.
      humanControls = true;
      const controlled = yield* Effect.flip(
        client.PanelCapture({
          attachId,
          params: { format: "png" },
          path: NodePath.join(captureDir, "blocked.png"),
        }),
      );
      expect(controlled).toMatchObject({
        _tag: "ObuWorkerError",
        code: "PANEL_CONTROL",
        controlReason: "humanControl",
      });
    }),
  ).pipe(Effect.provide(PanelCdpHost.layer)),
);

it.effect("emits Inspector.detached and runs attach cleanup when driver.closed resolves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const closed = Promise.withResolvers<void>();
      const detached = yield* Deferred.make<void>();

      const { workerLink, client } = yield* connectWorker({
        closed: closed.promise,
        onDetach: () => {
          Deferred.doneUnsafe(detached, Exit.void);
        },
      });

      const { attachId } = yield* client.PanelAttach({ targetId: ownTarget });
      const inbox = yield* Queue.unbounded<CdpFrame>();
      yield* workerLink.listenPanel(attachId, {
        message: (frame) => {
          Queue.offerUnsafe(inbox, frame);
        },
        close: () => {},
      });

      closed.resolve();
      expect(yield* Queue.take(inbox)).toEqual({
        method: "Inspector.detached",
        params: { reason: "target_closed" },
      });
      yield* Deferred.await(detached);
    }),
  ).pipe(Effect.provide(PanelCdpHost.layer)),
);
