// oxlint-disable effecttsgo/node-builtin-import -- PanelCapture validates capture paths and writes screenshots atomically.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { type PreviewAutomationStatus, PreviewTabId } from "@onicode/contracts";
import {
  type CdpErrorPayload,
  type CdpFrame,
  encodedSize,
  type Envelope,
  FRAME_CAP,
  type IpcLink,
  isObuWorkerError,
  makeServerProtocol,
  ObuWorkerError,
  PanelCdpRpcs,
  type PanelTargetMethod,
} from "@onicode/obu-core/rpc";
import { normalizePreviewUrl } from "@onicode/shared/preview";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import {
  cdpErrorMessage,
  driverTargetId,
  isPanelUrl,
  PANEL_URL_REQUIRED,
  pageCommandParams,
  routePageCommand,
} from "./previewCdpPolicy.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { BrowserControlInterrupted } from "./SessionControl.ts";

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const MiB = 1024 * 1024;
/** Matches `@onicode/obu-core`'s 120 MiB base64 capture cap, checked before decoding. */
const MAX_CAPTURE_BYTES_B64 = 120 * MiB;
const CAPPED_PANEL_RPCS: ReadonlySet<string> = new Set([
  "PanelTabs",
  "PanelTarget",
  "PanelAttach",
  "PanelDetach",
  "PanelCapture",
]);

const FRAME_CAP_FAST_THRESHOLD = FRAME_CAP / 2;

const mightExceedFrameCap = (value: unknown): boolean => {
  let estimate = 64;
  const stack: Array<unknown> = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === "string") {
      estimate += cur.length * 6 + 2;
    } else if (cur === null || typeof cur !== "object") {
      estimate += 24;
    } else if (Array.isArray(cur)) {
      estimate += cur.length * 3 + 2;
      if (estimate >= FRAME_CAP_FAST_THRESHOLD) return true;
      for (let i = 0; i < cur.length; i += 1) stack.push(cur[i]);
    } else {
      estimate += 2;
      if (estimate >= FRAME_CAP_FAST_THRESHOLD) return true;
      const record = cur as Readonly<Record<string, unknown>>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        estimate += key.length * 6 + 6;
        if (estimate >= FRAME_CAP_FAST_THRESHOLD) return true;
        stack.push(record[key]);
      }
    }
    if (estimate >= FRAME_CAP_FAST_THRESHOLD) return true;
  }
  return false;
};

const exceedsFrameCap = (envelope: Extract<Envelope, { readonly c: "p" }>): boolean =>
  mightExceedFrameCap(envelope.f) && encodedSize(envelope) > FRAME_CAP;

const frameTooLarge = (id: number): CdpFrame => ({
  id,
  error: {
    code: -32000,
    message: `Panel CDP frame exceeds the ${FRAME_CAP / MiB} MiB IPC frame cap.`,
    data: { code: "FRAME_TOO_LARGE" },
  },
});

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { readonly code?: unknown }).code === code;

type TargetMethod = typeof PanelTargetMethod.Type;

export interface PanelCdpBackend {
  readonly drivers: ServerBrowser.ServerBrowserDrivers["Service"];
  readonly broker: PreviewAutomationBroker.PreviewAutomationBroker["Service"];
}

export interface PanelCdpAttachSessionInput {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly link: IpcLink;
  /** Directory `PanelCapture` may write into; omitted refuses panel captures. */
  readonly allowedCaptureDir?: string | undefined;
}

/**
 * Serves a thread's Browser panel tabs directly over an OBU worker's IPC link (`PanelCdpRpcs` on
 * channel `"r"` and page CDP frames on channel `"p"`), scoped to the worker incarnation.
 */
export class PanelCdpHost extends Context.Service<
  PanelCdpHost,
  {
    readonly attachSession: (
      input: PanelCdpAttachSessionInput,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Connects the tabs. Requests wait for it. */
    readonly bind: (backend: PanelCdpBackend) => Effect.Effect<void>;
  }
>()("onicode/preview/PanelCdpHost") {}

const panelRestricted = (message: string) =>
  new ObuWorkerError({ code: "PANEL_RESTRICTED", message, dispatched: "no" });

const panelControl = (message: string, controlReason: string) =>
  new ObuWorkerError({ code: "PANEL_CONTROL", message, dispatched: "no", controlReason });

const panelError = (message: string, code = "DRIVER_ERROR") =>
  new ObuWorkerError({ code, message, dispatched: "no" });

const stringField = (value: unknown, field: string) =>
  typeof value === "object" && value !== null && field in value
    ? (value as Readonly<Record<string, unknown>>)[field]
    : undefined;

const asJsonObject = (value: unknown): Schema.JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Schema.JsonObject)
    : undefined;

const toCdpError = (error: ObuWorkerError | undefined): CdpErrorPayload => {
  if (error === undefined) {
    return { code: -32000, message: "The Browser panel could not run this command." };
  }
  if (error.code === "PANEL_RESTRICTED") {
    return { code: -32000, message: error.message, data: { code: "PANEL_RESTRICTED" } };
  }
  if (error.code === "PANEL_CONTROL") {
    return {
      code: -32000,
      message: error.message,
      data: {
        code: "PANEL_CONTROL",
        ...(error.controlReason === undefined ? {} : { controlReason: error.controlReason }),
      },
    };
  }
  return { code: -32000, message: error.message };
};

const canonicalPath = (target: string): string | undefined => {
  const resolved = NodePath.resolve(target);
  let current = resolved;
  for (;;) {
    let exists = false;
    try {
      NodeFS.lstatSync(current);
      exists = true;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) return undefined;
    }
    if (exists) {
      try {
        const real = NodeFS.realpathSync.native(current);
        const rest = NodePath.relative(current, resolved);
        return rest === "" ? real : NodePath.join(real, rest);
      } catch {
        return undefined;
      }
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
};

const isLexicallyInside = (root: string, candidate: string): boolean => {
  const relative = NodePath.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

/** Verifies `candidate` lies strictly under `root` without `..` traversal or symlink escape. */
const isAllowedCapturePath = (root: string, candidate: string): boolean => {
  const resolvedRoot = NodePath.resolve(root);
  const resolvedCandidate = NodePath.resolve(candidate);
  const rootCanon = canonicalPath(resolvedRoot);
  if (rootCanon === undefined) return false;
  const walkStop = isLexicallyInside(resolvedRoot, resolvedCandidate)
    ? resolvedRoot
    : isLexicallyInside(rootCanon, resolvedCandidate)
      ? rootCanon
      : undefined;
  if (walkStop === undefined) return false;

  // Reject any symlink (including dangling) along the path from target up to captureRoot.
  let current = resolvedCandidate;
  for (;;) {
    try {
      if (NodeFS.lstatSync(current).isSymbolicLink()) return false;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) return false;
    }
    if (current === walkStop) break;
    const parent = NodePath.dirname(current);
    if (parent === current) return false;
    current = parent;
  }

  const parentCanon = canonicalPath(NodePath.dirname(resolvedCandidate));
  if (parentCanon === undefined) return false;
  return parentCanon === rootCanon || isLexicallyInside(rootCanon, parentCanon);
};

/** Parses PNG, JPEG or WebP header dimensions and MIME type without decoding pixels. */
const inspectImage = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number; readonly mimeType: string } | undefined => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) {
    return { width: view.getUint32(16), height: view.getUint32(20), mimeType: "image/png" };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 0xff) return undefined;
      const marker = bytes[offset + 1]!;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd9) return undefined;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      if (offset + 9 >= bytes.length) return undefined;
      const length = view.getUint16(offset + 2);
      if (length < 2) return undefined;
      const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isFrame) {
        return {
          height: view.getUint16(offset + 5),
          width: view.getUint16(offset + 7),
          mimeType: "image/jpeg",
        };
      }
      offset += 2 + length;
    }
    return undefined;
  }
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const chunk = ascii(12, 16);
    if (chunk === "VP8 ") {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
        mimeType: "image/webp",
      };
    }
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
        mimeType: "image/webp",
      };
    }
    if (chunk === "VP8X") {
      const read24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
      return { width: read24(24) + 1, height: read24(27) + 1, mimeType: "image/webp" };
    }
  }
  return undefined;
};

interface AttachEntry {
  readonly attachId: number;
  readonly targetId: string;
  readonly driver: ServerBrowser.ServerBrowserDriverSession;
  readonly scope: Scope.Closeable;
}

const awaitDriverClosed = (closed: Promise<void>) =>
  Effect.callback<void>((resume) => {
    let active = true;
    void closed.then(() => {
      if (active) resume(Effect.void);
    });
    return Effect.sync(() => {
      active = false;
    });
  });

const runDriverSend = (
  driver: ServerBrowser.ServerBrowserDriverSession,
  method: string,
  params: unknown,
) =>
  Effect.callback<unknown, ObuWorkerError>((resume) => {
    let active = true;
    const fail = (cause: unknown) => {
      if (!active) return;
      resume(
        Effect.fail(
          isBrowserControlInterrupted(cause)
            ? panelControl(cause.message, cause.reason)
            : panelError(cdpErrorMessage(cause)),
        ),
      );
    };
    try {
      void driver.send(method, params).then((result) => {
        if (active) resume(Effect.succeed(result));
      }, fail);
    } catch (cause) {
      fail(cause);
    }
    return Effect.sync(() => {
      active = false;
    });
  });

const make = Effect.gen(function* () {
  // Provider sessions are prepared below the layer that owns the tabs, so the tabs arrive later.
  const bound = yield* Deferred.make<PanelCdpBackend>();
  const backend = Deferred.await(bound);

  const attachSession: PanelCdpHost["Service"]["attachSession"] = Effect.fn(
    "PanelCdpHost.attachSession",
  )(function* ({ scope, link, allowedCaptureDir }) {
    const sessionScope = yield* Effect.scope;
    const threadId = scope.thread.threadId;
    const agentSessionId = PreviewAutomationBroker.hostAssignmentKey(scope);
    const captureRoot =
      allowedCaptureDir === undefined ? undefined : NodePath.resolve(allowedCaptureDir);
    let nextAttachId = 1;
    const attaches = new Map<number, AttachEntry>();
    const attachedByTarget = new Map<string, number>();

    const targetsOf = backend.pipe(
      Effect.flatMap(({ drivers }) => drivers.tabs({ threadId, agentSessionId })),
      Effect.map((tabs) =>
        tabs.map((tab) => ({
          ...tab,
          targetId: driverTargetId(threadId, tab.tabId),
        })),
      ),
    );
    type Target = Effect.Success<typeof targetsOf>[number];

    const targetInfo = (target: Target, attached: boolean): Schema.JsonObject => ({
      targetId: target.targetId,
      type: "page",
      title: target.title,
      url: target.url,
      attached,
      canAccessOpener: false,
    });

    const createTarget = Effect.fn("PanelCdpHost.createTarget")(function* (params: unknown) {
      const requested = stringField(params, "url");
      const blank =
        typeof requested !== "string" || requested === "" || requested === "about:blank";
      if (blank) {
        // Reuse an unattached blank own tab on startup; never clobber a navigated or attached tab.
        const own = (yield* targetsOf).find((target) => target.own);
        if (
          own &&
          (own.url === "" || own.url === "about:blank") &&
          !attachedByTarget.has(own.targetId)
        ) {
          return { targetId: own.targetId };
        }
      }
      const url = blank
        ? undefined
        : yield* Effect.try({
            try: () => normalizePreviewUrl(requested),
            catch: () => panelRestricted(PANEL_URL_REQUIRED),
          });
      const { broker } = yield* backend;
      const status = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { ...(url === undefined ? {} : { url }), reuseExistingTab: false },
        })
        .pipe(Effect.mapError((error) => panelError(error.message)));
      if (status.tabId === null) {
        return yield* panelError("The Browser panel did not open a tab.");
      }
      return { targetId: driverTargetId(threadId, status.tabId) };
    });

    const closeTarget = Effect.fn("PanelCdpHost.closeTarget")(function* (params: unknown) {
      const targetId = stringField(params, "targetId");
      const target = (yield* targetsOf).find((entry) => entry.targetId === targetId);
      if (!target) return { success: false };
      const { broker } = yield* backend;
      yield* broker
        .invoke({
          scope,
          operation: "close",
          input: {},
          tabId: PreviewTabId.make(target.tabId),
        })
        .pipe(Effect.mapError((error) => panelError(error.message)));
      return { success: true };
    });

    const runTargetCommand = (
      method: TargetMethod,
      params: unknown,
      attachedTargetId: string | undefined,
    ): Effect.Effect<Schema.Json, ObuWorkerError> => {
      switch (method) {
        case "Target.createTarget":
          return createTarget(params);
        case "Target.closeTarget":
          return closeTarget(params);
        case "Target.getTargets":
          return targetsOf.pipe(
            Effect.map((targets) => ({
              targetInfos: targets.map((target) =>
                targetInfo(target, target.targetId === attachedTargetId),
              ),
            })),
          );
        case "Target.getTargetInfo": {
          const targetId = stringField(params, "targetId") ?? attachedTargetId;
          return targetsOf.pipe(
            Effect.flatMap((targets) => {
              const target = targets.find((entry) => entry.targetId === targetId);
              return target
                ? Effect.succeed({ targetInfo: targetInfo(target, true) })
                : Effect.fail(panelError("No target with given id found", "TAB_NOT_FOUND"));
            }),
          );
        }
      }
    };

    const runPageCommand = (
      targetId: string,
      driver: ServerBrowser.ServerBrowserDriverSession,
      method: string,
      params: unknown,
      sessionId: string | undefined,
    ): Effect.Effect<unknown, ObuWorkerError> => {
      if (sessionId !== undefined) {
        return Effect.fail(
          panelRestricted("Child sessions are not available in the Browser panel."),
        );
      }
      switch (routePageCommand(method)) {
        case "acknowledge":
          return Effect.succeed({});
        case "refuse":
          return Effect.fail(panelRestricted(`${method} is not available in the Browser panel.`));
        case "target":
          return runTargetCommand(method as TargetMethod, params, targetId);
        case "forward": {
          const url = stringField(params, "url");
          if (method === "Page.navigate" && !(typeof url === "string" && isPanelUrl(url))) {
            return Effect.fail(panelRestricted(PANEL_URL_REQUIRED));
          }
          return runDriverSend(driver, method, pageCommandParams(method, params));
        }
      }
    };

    const panelAttach = Effect.fn("PanelCdpHost.attach")(function* (targetId: string) {
      const target = (yield* targetsOf).find((entry) => entry.targetId === targetId);
      if (!target) {
        return yield* panelError("No target with given id found", "TAB_NOT_FOUND");
      }
      const attachId = nextAttachId++;
      const attachScope = yield* Scope.fork(sessionScope, "sequential");
      const setup = Effect.gen(function* () {
        const outbound = yield* Queue.unbounded<CdpFrame, Cause.Done>();
        const inbound = yield* Queue.unbounded<CdpFrame, Cause.Done>();
        const { drivers } = yield* backend;
        const driver = yield* drivers
          .attach({
            threadId,
            tabId: target.tabId,
            agentSessionId,
            onEvent: (method, params) => {
              const eventParams = asJsonObject(params);
              Queue.offerUnsafe(
                outbound,
                eventParams === undefined ? { method } : { method, params: eventParams },
              );
            },
          })
          .pipe(
            Scope.provide(attachScope),
            Effect.mapError((error) =>
              panelError(
                error.message,
                error._tag === "ServerBrowserTabNotFoundError" ? "TAB_NOT_FOUND" : "DRIVER_ERROR",
              ),
            ),
          );

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            attachedByTarget.set(targetId, (attachedByTarget.get(targetId) ?? 0) + 1),
          ),
          () =>
            Effect.sync(() => {
              const left = (attachedByTarget.get(targetId) ?? 1) - 1;
              if (left > 0) attachedByTarget.set(targetId, left);
              else attachedByTarget.delete(targetId);
            }),
        ).pipe(Scope.provide(attachScope));

        const writer = yield* Stream.fromQueue(outbound).pipe(
          Stream.runForEach((frame) => {
            let envelope: Envelope = { c: "p", a: attachId, f: frame };
            if (exceedsFrameCap(envelope)) {
              if (frame.id === undefined) return Effect.void;
              envelope = { c: "p", a: attachId, f: frameTooLarge(frame.id) };
            }
            return link.send(envelope).pipe(Effect.ignore);
          }),
          Effect.forkIn(attachScope),
        );

        // The driver pipelines commands and one may wait on the page, so each runs in its own fiber.
        const running = yield* FiberSet.make<void>().pipe(Scope.provide(attachScope));
        const answer = (id: number, method: string, params: unknown, sessionId?: string) =>
          runPageCommand(targetId, driver, method, params, sessionId).pipe(
            Effect.matchCause({
              onSuccess: (result): CdpFrame => ({ id, result: asJsonObject(result) ?? {} }),
              onFailure: (cause): CdpFrame => ({
                id,
                error: toCdpError(Option.getOrUndefined(Cause.findErrorOption(cause))),
              }),
            }),
            Effect.flatMap((reply) => Queue.offer(outbound, reply).pipe(Effect.ignore)),
          );

        yield* link
          .listenPanel(attachId, {
            message: (frame) => {
              Queue.offerUnsafe(inbound, frame);
            },
            close: () => {
              Queue.endUnsafe(inbound);
            },
          })
          .pipe(Scope.provide(attachScope));

        yield* Stream.fromQueue(inbound).pipe(
          Stream.runForEach((frame) => {
            if (typeof frame.id !== "number" || typeof frame.method !== "string") {
              return Effect.void;
            }
            if (exceedsFrameCap({ c: "p", a: attachId, f: frame })) {
              return Queue.offer(outbound, frameTooLarge(frame.id)).pipe(Effect.ignore);
            }
            return answer(frame.id, frame.method, frame.params, frame.sessionId).pipe(
              FiberSet.run(running),
              Effect.asVoid,
            );
          }),
          Effect.forkIn(attachScope),
        );

        attaches.set(attachId, { attachId, targetId, driver, scope: attachScope });

        let closedByDriver = false;
        // Forked in sessionScope so closing attachScope does not interrupt its own teardown.
        const closedWatcher = yield* awaitDriverClosed(driver.closed).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (!attaches.delete(attachId)) return;
              closedByDriver = true;
              yield* Queue.offer(outbound, {
                method: "Inspector.detached",
                params: { reason: "target_closed" },
              }).pipe(Effect.ignore);
              yield* Queue.end(outbound).pipe(Effect.ignore);
              yield* Fiber.await(writer);
              yield* Scope.close(attachScope, Exit.void);
            }),
          ),
          Effect.forkIn(sessionScope),
        );

        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            attaches.delete(attachId);
            return closedByDriver
              ? Effect.void
              : Fiber.interrupt(closedWatcher).pipe(Effect.ignore);
          }),
        ).pipe(Scope.provide(attachScope));

        return { attachId };
      });
      return yield* setup.pipe(Effect.onError(() => Scope.close(attachScope, Exit.void)));
    });

    const panelCapture = Effect.fn("PanelCdpHost.capture")(function* (input: {
      readonly attachId: number;
      readonly params: Schema.JsonObject;
      readonly path: string;
    }) {
      if (captureRoot === undefined || !isAllowedCapturePath(captureRoot, input.path)) {
        yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "refused" });
        return yield* panelRestricted(
          "Panel capture path is outside the allowed capture directory.",
        );
      }
      const entry = attaches.get(input.attachId);
      if (entry === undefined) {
        yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "failed" });
        return yield* panelError(`No panel attach ${input.attachId} is open.`, "TAB_NOT_FOUND");
      }
      const raw = yield* runDriverSend(
        entry.driver,
        "Page.captureScreenshot",
        pageCommandParams("Page.captureScreenshot", input.params),
      ).pipe(
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, {
            outcome: error.code === "PANEL_CONTROL" ? "refused" : "failed",
          }),
        ),
      );
      const targetPath = NodePath.resolve(input.path);
      if (!isAllowedCapturePath(captureRoot, targetPath)) {
        yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "refused" });
        return yield* panelRestricted(
          "Panel capture path is outside the allowed capture directory.",
        );
      }
      const encoded = stringField(raw, "data");
      if (typeof encoded !== "string" || encoded.length === 0) {
        yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "failed" });
        return yield* panelError("The Browser panel capture returned no image data.");
      }
      if (encoded.length > MAX_CAPTURE_BYTES_B64) {
        yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "refused" });
        return yield* panelError(
          `The Browser panel capture exceeded the ${MAX_CAPTURE_BYTES_B64 / MiB} MiB base64 cap.`,
          "RESULT_TOO_LARGE",
        );
      }
      const bytes = NodeBuffer.Buffer.from(encoded, "base64");
      const meta = inspectImage(bytes);
      if (meta === undefined) {
        yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "failed" });
        return yield* panelError("The Browser panel capture returned unreadable image data.");
      }
      const tmpPath = `${targetPath}.part-${NodeCrypto.randomUUID()}`;
      const writeFlags =
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        NodeFS.constants.O_WRONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0);
      yield* Effect.tryPromise({
        try: async () => {
          await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
          if (!isAllowedCapturePath(captureRoot, targetPath)) {
            throw panelRestricted("Panel capture path is outside the allowed capture directory.");
          }
          const handle = await NodeFSP.open(tmpPath, writeFlags, 0o600);
          try {
            await handle.writeFile(bytes);
          } finally {
            await handle.close();
          }
          try {
            if (NodeFS.lstatSync(targetPath).isSymbolicLink()) {
              throw panelRestricted("Panel capture path must not be a symbolic link.");
            }
          } catch (error) {
            if (isObuWorkerError(error)) throw error;
            if (!isErrno(error, "ENOENT")) throw error;
          }
          await NodeFSP.rename(tmpPath, targetPath);
        },
        catch: (cause) =>
          isObuWorkerError(cause)
            ? cause
            : panelError(
                cause instanceof Error ? cause.message : "Could not write panel capture file.",
              ),
      }).pipe(
        Effect.tapError((error) =>
          Effect.promise(() => NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined)).pipe(
            Effect.andThen(
              FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, {
                outcome: error.code === "PANEL_RESTRICTED" ? "refused" : "failed",
              }),
            ),
          ),
        ),
      );
      yield* FeatureMetrics.count(FeatureMetrics.browserUsePanelCaptures, { outcome: "ok" });
      return {
        width: meta.width,
        height: meta.height,
        bytes: bytes.byteLength,
        mimeType: meta.mimeType,
      };
    });

    const serverProtocol = yield* makeServerProtocol(link, "r", { capped: CAPPED_PANEL_RPCS });
    yield* RpcServer.make(PanelCdpRpcs).pipe(
      Effect.provide(
        PanelCdpRpcs.toLayer({
          PanelTabs: () =>
            targetsOf.pipe(
              Effect.map((targets) => ({
                targets: targets.map(({ targetId, url, title, own }) => ({
                  targetId,
                  url,
                  title,
                  own,
                })),
              })),
            ),
          PanelTarget: ({ method, params, attachId }) =>
            runTargetCommand(
              method,
              params,
              attachId === undefined ? undefined : attaches.get(attachId)?.targetId,
            ),
          PanelAttach: ({ targetId }) => panelAttach(targetId),
          PanelDetach: ({ attachId }) =>
            Effect.suspend(() => {
              const entry = attaches.get(attachId);
              if (entry === undefined) return Effect.succeed({});
              attaches.delete(attachId);
              return Scope.close(entry.scope, Exit.void).pipe(Effect.as({}));
            }),
          PanelCapture: (input) => panelCapture(input),
        }),
      ),
      Effect.provideService(RpcServer.Protocol, serverProtocol),
      Effect.forkScoped,
    );
  });

  return PanelCdpHost.of({
    attachSession,
    bind: Effect.fn("PanelCdpHost.bind")(function* (value) {
      yield* Deferred.succeed(bound, value);
    }),
  });
});

export const layer = Layer.effect(PanelCdpHost, make);

/** Built where the Browser panel's tabs are; shares the host with `layer` by reference. */
export const layerBackend = Layer.effectDiscard(
  Effect.gen(function* () {
    const host = yield* PanelCdpHost;
    yield* host.bind({
      drivers: yield* ServerBrowser.ServerBrowserDrivers,
      broker: yield* PreviewAutomationBroker.PreviewAutomationBroker,
    });
  }),
);
