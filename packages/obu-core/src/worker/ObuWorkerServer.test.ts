import { assert, describe, it } from "@effect/vitest";
import { locatorBundle } from "@onicode/locator-engine/bundle";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { type JsonObject, stringAt } from "../cdp/json.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import type { CdpFrame } from "../rpc/ipcEnvelope.ts";
import { makeClientProtocol, makeLink, makeServerProtocol } from "../rpc/ipcProtocol.ts";
import { ObuWorkerRpcs } from "../rpc/ObuWorkerRpcs.ts";
import { PanelCdpRpcs } from "../rpc/PanelCdpRpcs.ts";
import { OBU_WORKER_PROTOCOL } from "../rpc/schemas.ts";
import { makeIpcPair } from "../testing/inMemoryIpc.ts";
import { OBU_CORE_VERSION, serveOnLink, serveWorkerInProcess } from "./ObuWorkerServer.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
const tickClock = (times: number, stepMs = 50) =>
  TestClock.adjust(Duration.millis(stepMs)).pipe(Effect.andThen(settle), Effect.repeat({ times }));

const makeMemoryFsLayer = () => {
  const files = new Map<string, Uint8Array>();
  const service = SecureFs.SecureFs.of({
    createDirAll: () => Effect.void,
    writeFile: (path, data) =>
      Effect.sync(() => {
        files.set(
          path,
          typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data),
        );
      }),
    createExclusive: () => Effect.void,
    readFileNoFollow: (path) =>
      Effect.suspend(() => {
        const hit = files.get(path);
        return hit === undefined
          ? Effect.fail(
              new SecureFs.SecureFsError({
                operation: "read",
                path,
                code: "ENOENT",
                detail: "not found",
              }),
            )
          : Effect.succeed(hit);
      }),
    lstat: () => Effect.undefined,
    stat: () => Effect.undefined,
    readDir: () => Effect.succeed([]),
    remove: (path) =>
      Effect.sync(() => {
        files.delete(path);
      }),
    rename: () => Effect.void,
    realPath: (path) => Effect.succeed(path),
    validateDirAncestors: () => Effect.void,
  });
  return { files, layer: Layer.succeed(SecureFs.SecureFs, service) };
};

describe("ObuWorkerServer end-to-end over IPC", () => {
  it.effect(
    "runs full panel lifecycle: NOT_INITIALIZED -> Init -> Tabs -> Navigate -> Observe -> Perform -> Evaluate -> Screenshot -> CloseOwnTabs -> Shutdown",
    () =>
      Effect.gen(function* () {
        const pair = makeIpcPair();
        const serverLink = yield* makeLink(pair.server);
        const workerLink = yield* makeLink(pair.worker);
        const serverScope = yield* Scope.Scope;
        const memFs = makeMemoryFsLayer();

        let targets = [
          { targetId: "panel-1", url: "https://home.example.test", title: "Home", own: false },
        ];
        let nextAttachId = 1;
        let nextTabId = 1;
        let worlds = 0;
        const installedWorlds = new Set<string>();
        const panelCaptures: Array<{
          readonly attachId: number;
          readonly path: string;
          readonly params: JsonObject;
        }> = [];
        const detachedIds: Array<number> = [];
        const runtimeEnableCalls: Array<CdpFrame> = [];

        const handlePanelCdpFrame = (attachId: number, targetId: string, frame: CdpFrame) => {
          if (frame.id === undefined || frame.method === undefined) return;
          const params = frame.params ?? {};
          if (frame.method === "Runtime.enable") {
            runtimeEnableCalls.push(frame);
          }
          const reply = (result: JsonObject) => {
            pair.server.send({ c: "p", a: attachId, f: { id: frame.id!, result } });
          };

          const currentTarget = targets.find((candidate) => candidate.targetId === targetId);
          const currentUrl = currentTarget?.url ?? "about:blank";

          switch (frame.method) {
            case "Page.getFrameTree":
              reply({ frameTree: { frame: { id: "MAIN", loaderId: "L1", url: currentUrl } } });
              return;
            case "Page.createIsolatedWorld":
              worlds += 1;
              reply({ executionContextId: worlds });
              return;
            case "Page.navigate": {
              const nextUrl = stringAt(params, "url") ?? currentUrl;
              targets = targets.map((candidate) =>
                candidate.targetId === targetId
                  ? { ...candidate, url: nextUrl, title: "Navigated Page" }
                  : candidate,
              );
              pair.server.send({
                c: "p",
                a: attachId,
                f: {
                  method: "Network.responseReceived",
                  params: {
                    requestId: "doc-req",
                    frameId: "MAIN",
                    type: "Document",
                    response: { url: nextUrl, status: 200, statusText: "OK", headers: {} },
                  },
                },
              });
              reply({ frameId: "MAIN", loaderId: "L2" });
              return;
            }
            case "Runtime.evaluate": {
              if (params.contextId !== undefined) {
                reply({ result: { objectId: `world-${String(params.contextId)}` } });
                return;
              }
              const expr = stringAt(params, "expression") ?? "";
              if (expr === "document.readyState") {
                reply({ result: { value: "complete" } });
                return;
              }
              if (expr.includes("navigator.userAgent")) {
                reply({
                  result: { value: { ua: "Mozilla/5.0 Chrome/131.0.0.0", webdriver: false } },
                });
                return;
              }
              if (expr.includes("1 + 2")) {
                reply({ result: { type: "number", value: 3 } });
                return;
              }
              reply({ result: { value: null } });
              return;
            }
            case "Runtime.callFunctionOn": {
              const objectId = stringAt(params, "objectId") ?? "";
              const decl = stringAt(params, "functionDeclaration") ?? "";
              if (decl.includes(locatorBundle.source.slice(0, 64))) {
                installedWorlds.add(objectId);
                reply({ result: { type: "undefined" } });
                return;
              }
              if (
                decl.includes('globalThis[Symbol.for("oni.m")]') &&
                !installedWorlds.has(objectId)
              ) {
                reply({ result: { value: LocatorBridge.MATCHER_MISSING_SENTINEL } });
                return;
              }
              if (decl.includes("m.observe(")) {
                reply({
                  result: {
                    value: {
                      rev: "rev-1",
                      total: 1,
                      nodes: [
                        {
                          h: "btn-1",
                          role: "button",
                          name: "Continue",
                          text: "Continue",
                          disabled: false,
                          visible: true,
                          editable: false,
                          box: [40, 60, 140, 36],
                        },
                      ],
                    },
                  },
                });
                return;
              }
              if (decl.includes("m.probe(")) {
                reply({ result: { value: { ok: true, x: 110, y: 78, box: [40, 60, 140, 36] } } });
                return;
              }
              if (decl.includes("location.href") && decl.includes("document.title")) {
                reply({
                  result: {
                    value: {
                      url: currentUrl,
                      title: currentTarget?.title ?? "Page",
                      text: "",
                    },
                  },
                });
                return;
              }
              if (decl.includes("deepAll(d,sel)")) {
                reply({
                  result: {
                    value: {
                      url: currentUrl,
                      title: currentTarget?.title ?? "Page",
                      text: "Panel page text",
                      readyState: "complete",
                      viewportWidth: 1280,
                      viewportHeight: 720,
                      scrollX: 0,
                      scrollY: 0,
                      scrollHeight: 720,
                      elements: [],
                    },
                  },
                });
                return;
              }
              if (decl.includes("MutationObserver")) {
                reply({ result: { value: true } });
                return;
              }
              if (decl.includes("document.readyState")) {
                reply({ result: { value: "complete" } });
                return;
              }
              reply({ result: { value: null } });
              return;
            }
            default:
              reply({});
          }
        };

        const reverseHandlers = PanelCdpRpcs.toLayer({
          PanelTabs: () => Effect.succeed({ targets: [...targets] }),
          PanelTarget: ({ method, params }) => {
            if (method === "Target.createTarget") {
              nextTabId += 1;
              const targetId = `panel-own-${nextTabId}`;
              const url = stringAt(params, "url") ?? "about:blank";
              targets = [...targets, { targetId, url, title: "", own: true }];
              return Effect.succeed({ targetId });
            }
            if (method === "Target.closeTarget") {
              const targetId = stringAt(params, "targetId") ?? "";
              const before = targets.length;
              targets = targets.filter((candidate) => candidate.targetId !== targetId);
              return Effect.succeed({ success: targets.length < before });
            }
            return Effect.succeed({});
          },
          PanelAttach: ({ targetId }) =>
            Effect.gen(function* () {
              const attachId = nextAttachId;
              nextAttachId += 1;
              yield* serverLink
                .listenPanel(attachId, {
                  message: (frame) => handlePanelCdpFrame(attachId, targetId, frame),
                  close: () => undefined,
                })
                .pipe(Scope.provide(serverScope));
              return { attachId };
            }),
          PanelDetach: ({ attachId }) =>
            Effect.sync(() => {
              detachedIds.push(attachId);
              return {};
            }),
          PanelCapture: ({ attachId, params, path }) =>
            Effect.sync(() => {
              panelCaptures.push({ attachId, path, params });
              return { width: 1280, height: 720, bytes: 16_384, mimeType: "image/png" };
            }),
        });

        const reverseProtocol = yield* makeServerProtocol(serverLink, "r");
        yield* RpcServer.make(PanelCdpRpcs).pipe(
          Effect.provide(reverseHandlers),
          Effect.provideService(RpcServer.Protocol, reverseProtocol),
          Effect.forkScoped,
        );

        const serverHandle = yield* serveOnLink(workerLink, {
          secureFsLayer: memFs.layer,
          rngLayer: Rng.layerSeeded(19n),
          actionOptions: { navigationWindowMs: 50 },
        });

        const forwardClientProtocol = yield* makeClientProtocol(serverLink, "f");
        const client = yield* RpcClient.make(ObuWorkerRpcs).pipe(
          Effect.provideService(RpcClient.Protocol, forwardClientProtocol),
        );

        // Non-Init call before Init fails cleanly with NOT_INITIALIZED.
        const beforeInit = yield* Effect.flip(client.TabsList());
        assert.strictEqual(beforeInit._tag, "ObuWorkerError");
        if (beforeInit._tag === "ObuWorkerError") {
          assert.strictEqual(beforeInit.code, "NOT_INITIALIZED");
          assert.strictEqual(beforeInit.dispatched, "no");
        }

        const initPayload = {
          protocol: OBU_WORKER_PROTOCOL as 2,
          buildHash: "e2e-build-hash",
          home: "/tmp/obu-e2e-home",
          sessionName: "e2e-session",
          target: "panel" as const,
          noActivate: true as const,
        };
        const initRes = yield* client.Init(initPayload);
        assert.strictEqual(initRes.version, OBU_CORE_VERSION);
        assert.strictEqual(initRes.lane, "real");

        // Idempotent duplicate Init with identical config succeeds.
        const initAgain = yield* client.Init(initPayload);
        assert.strictEqual(initAgain.lane, "real");

        // Duplicate Init with conflicting config fails with ALREADY_INITIALIZED.
        const conflictInit = yield* Effect.flip(
          client.Init({ ...initPayload, sessionName: "different-session" }),
        );
        assert.strictEqual(conflictInit._tag, "ObuWorkerError");
        if (conflictInit._tag === "ObuWorkerError") {
          assert.strictEqual(conflictInit.code, "ALREADY_INITIALIZED");
        }

        const listed = yield* client.TabsList();
        assert.strictEqual(listed.tabs.length, 1);
        assert.strictEqual(listed.tabs[0]?.id, "panel-1");
        assert.strictEqual(listed.tabs[0]?.active, true);

        const opened = yield* client.TabsOpen({});
        assert.strictEqual(opened.id, "panel-own-2");

        const navFiber = yield* Effect.forkChild(
          client.Navigate({
            tab: opened.id,
            kind: "goto",
            url: "https://docs.example.test/start",
          }),
        );
        yield* tickClock(15, 50);
        const navRes = yield* Fiber.join(navFiber);
        assert.strictEqual(navRes.url, "https://docs.example.test/start");
        assert.strictEqual(navRes.status, 200);

        const meta = yield* client.TabMeta({ tab: opened.id });
        assert.strictEqual(meta.id, opened.id);
        assert.strictEqual(meta.url, "https://docs.example.test/start");
        assert.strictEqual(meta.title, "Navigated Page");

        const obs = yield* client.Observe({
          tab: opened.id,
          expr: { steps: [{ k: "role", role: "button", name: { s: "Continue" } }] },
          waitMs: 5_000,
        });
        assert.isFalse("unchanged" in obs);
        if (!("unchanged" in obs)) {
          assert.strictEqual(obs.nodes[0]?.h, "btn-1");
        }

        const perfFiber = yield* Effect.forkChild(
          client.Perform({ tab: opened.id, h: "btn-1", action: { type: "click" } }),
        );
        yield* tickClock(25, 50);
        const perfRes = yield* Fiber.join(perfFiber);
        assert.strictEqual(perfRes.navigated, undefined);

        const evalRes = yield* client.ObuEvaluate({ tab: opened.id, js: "1 + 2" });
        assert.strictEqual(evalRes.value, 3);
        assert.isArray(evalRes.notes);

        const shot = yield* client.Screenshot({
          tab: opened.id,
          path: "/tmp/e2e-panel-shot.png",
          format: "png",
        });
        assert.strictEqual(shot.path, "/tmp/e2e-panel-shot.png");
        assert.strictEqual(shot.width, 1280);
        assert.strictEqual(shot.height, 720);
        assert.strictEqual(panelCaptures.length, 1);
        assert.strictEqual(panelCaptures[0]?.path, "/tmp/e2e-panel-shot.png");

        const status = yield* client.Status();
        assert.strictEqual(status.lane, "panel");
        assert.isTrue(status.launched);
        assert.strictEqual(status.inFlight, 0);

        const closedOwn = yield* client.CloseOwnTabs({ forget: true });
        assert.strictEqual(closedOwn.closed, 1);
        assert.deepStrictEqual(closedOwn.kept, []);

        yield* client.Shutdown();
        yield* serverHandle.shutdownComplete;

        assert.isAbove(detachedIds.length, 0);
        assert.strictEqual(runtimeEnableCalls.length, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "tears down in-process panel worker scope without deadlocking when host server stops first",
    () =>
      Effect.gen(function* () {
        const memFs = makeMemoryFsLayer();
        const workerScope = yield* Scope.make();
        let nextAttachId = 1;
        let worlds = 0;

        const inProcess = yield* serveWorkerInProcess({
          secureFsLayer: memFs.layer,
          rngLayer: Rng.layerSeeded(23n),
        }).pipe(Scope.provide(workerScope));

        const reverseHandlers = PanelCdpRpcs.toLayer({
          PanelTabs: () =>
            Effect.succeed({
              targets: [
                {
                  targetId: "panel-1",
                  url: "about:blank",
                  title: "Blank",
                  own: false,
                },
              ],
            }),
          PanelTarget: () => Effect.succeed({}),
          PanelAttach: () =>
            Effect.gen(function* () {
              const attachId = nextAttachId++;
              const replies = yield* Queue.unbounded<CdpFrame>();
              yield* Effect.gen(function* () {
                for (;;) {
                  const frame = yield* Queue.take(replies);
                  yield* inProcess.serverLink
                    .send({ c: "p", a: attachId, f: frame })
                    .pipe(Effect.ignore);
                }
              }).pipe(Effect.forkIn(workerScope));
              yield* inProcess.serverLink
                .listenPanel(attachId, {
                  message: (frame) => {
                    if (frame.id === undefined || frame.method === undefined) return;
                    const params = frame.params ?? {};
                    const reply = (result: JsonObject) => {
                      Queue.offerUnsafe(replies, { id: frame.id!, result });
                    };
                    if (frame.method === "Page.getFrameTree") {
                      reply({
                        frameTree: {
                          frame: { id: "MAIN", loaderId: "L1", url: "about:blank" },
                        },
                      });
                    } else if (frame.method === "Page.createIsolatedWorld") {
                      worlds += 1;
                      reply({ executionContextId: worlds });
                    } else if (frame.method === "Runtime.evaluate") {
                      if (params.contextId !== undefined) {
                        reply({ result: { objectId: `world-${String(params.contextId)}` } });
                        return;
                      }
                      const expr = stringAt(params, "expression") ?? "";
                      if (expr === "document.readyState") {
                        reply({ result: { value: "complete" } });
                      } else if (expr.includes("navigator.userAgent")) {
                        reply({
                          result: {
                            value: { ua: "Mozilla/5.0 Chrome/131.0.0.0", webdriver: false },
                          },
                        });
                      } else {
                        reply({ result: { value: null } });
                      }
                    } else if (frame.method === "Runtime.callFunctionOn") {
                      const decl = stringAt(params, "functionDeclaration") ?? "";
                      if (decl.includes("location.href") && decl.includes("document.title")) {
                        reply({
                          result: { value: { url: "about:blank", title: "Blank", text: "" } },
                        });
                      } else {
                        reply({ result: { value: null } });
                      }
                    } else {
                      reply({});
                    }
                  },
                  close: () => undefined,
                })
                .pipe(Scope.provide(workerScope));
              return { attachId };
            }),
          PanelDetach: () => Effect.never,
          PanelCapture: () =>
            Effect.succeed({ width: 1, height: 1, bytes: 1, mimeType: "image/png" }),
        });

        const reverseProtocol = yield* makeServerProtocol(inProcess.serverLink, "r").pipe(
          Scope.provide(workerScope),
        );
        yield* RpcServer.make(PanelCdpRpcs).pipe(
          Effect.provide(reverseHandlers),
          Effect.provideService(RpcServer.Protocol, reverseProtocol),
          Effect.forkIn(workerScope),
        );

        const forwardProtocol = yield* makeClientProtocol(inProcess.serverLink, "f").pipe(
          Scope.provide(workerScope),
        );
        const client = yield* RpcClient.make(ObuWorkerRpcs).pipe(
          Effect.provideService(RpcClient.Protocol, forwardProtocol),
          Scope.provide(workerScope),
        );

        yield* client.Init({
          protocol: OBU_WORKER_PROTOCOL as 2,
          buildHash: "in-proc-teardown-hash",
          home: "/tmp/obu-inproc-home",
          sessionName: "inproc-session",
          target: "panel",
          noActivate: true,
        });
        // Attach the panel tab so PanelLane registers a PanelDetach finalizer.
        yield* client.TabMeta({ tab: "panel-1" });

        // Close scope without Shutdown: LIFO closes reverse server, then pair.close(), then serveOnLink.
        yield* Scope.close(workerScope, Exit.void);
        assert.isTrue(inProcess.serverLink.isClosed());
        assert.isTrue(inProcess.workerLink.isClosed());
      }),
  );
});
