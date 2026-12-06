// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off globalDate:off cryptoRandomUUID:off - A plain Promise sandbox the eval's tool answers drive.
/**
 * run_code for cases that do not mock it: the script runs in a worker's Node VM under Onicode's
 * own prelude, so its globals and UI handles are the product's and each op reaches the host as
 * Onicode's gate gets it. The host answers from the eval's world, in Onicode's envelope.
 */
import * as NodeModule from "node:module";
import * as NodeWorkerThreads from "node:worker_threads";

import { CODE_MODE_OP_CATALOGUE } from "../../apps/server/src/codeMode/codeModeCatalogue.ts";
import { makeCodeModePrelude } from "../../apps/server/src/codeMode/codeModePrelude.ts";
import { UI_SURFACES } from "../../apps/server/src/codeMode/UiSurfaceSpec.ts";
import type { OpOutcome, ScriptError } from "./browserScript.ts";

export type { OpOutcome, ScriptError };

export interface RunCodeHost {
  readonly op: (op: string, input: unknown) => Promise<OpOutcome>;
  /** Onicode's pre-run type-check; a script it rejects never runs. */
  readonly typeCheck?: (code: string) => Promise<ScriptError | undefined>;
}

const MAX_OPS = 64;
// A script that only waits on timers (an interval, `expect.poll`) wakes at most this often.
const MAX_WAKES = 1_000;
let execs = 0;

const PRELUDE = makeCodeModePrelude({
  opNames: CODE_MODE_OP_CATALOGUE.map((op) => op.op),
  surfaces: UI_SURFACES,
});
// Onicode's boundary denies a script that names a direct-only op before it runs. This matches
// the op's literal path, where the boundary's analyser also follows aliases.
const DIRECT_ONLY = CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly).map((op) => ({
  op: op.op,
  named: new RegExp(`\\b${op.op.split(".").join("\\s*\\.\\s*")}\\b`),
}));

/** Onicode's refusal of a script that calls a direct-only op. */
export const directOnlyDenial = (op: string): ScriptError => ({
  code: "permission_denied",
  message: "A call in the script is not allowed here.",
  tool: op,
});

const resultText = (value: unknown, logs: string) => {
  const body =
    value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : (JSON.stringify(value, null, 2) ?? String(value));
  if (logs.length === 0) return body;
  return body.length === 0 ? `Console:\n${logs}` : `${body}\n\nConsole:\n${logs}`;
};

const failure = (code: string, reason: string, message: string): ScriptError => ({
  code,
  reason,
  tool: "run_code",
  message,
});

const vmError = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /timed out|used too much CPU/.test(message)
    ? failure("unavailable", "cpu_limit", "The script used too much CPU.")
    : failure("invalid_arguments", "compile_error", message);
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** `image(ref)`: Onicode attaches a stored image to the result, and refuses anything else. */
const attachImage = (ref: unknown) =>
  isRecord(ref) &&
  typeof ref.id === "string" &&
  typeof ref.mimeType === "string" &&
  typeof ref.bytes === "number"
    ? {
        type: "image",
        mimeType: ref.mimeType,
        attachmentId: ref.id,
        name: `${ref.id}.${IMAGE_EXTENSIONS[ref.mimeType] ?? "png"}`,
        sizeBytes: ref.bytes,
      }
    : undefined;

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const SIGNATURES: Readonly<Record<string, ReadonlyArray<number>>> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/webp": [0x52, 0x49, 0x46, 0x46],
};
/** `oni.images.bytes`: the eval keeps no pixels, so an image's bytes are its format's signature and zeros. */
const imageBytes = (mimeType: string, size: number) => {
  const bytes = new Uint8Array(Math.max(size, 16));
  bytes.set(SIGNATURES[mimeType] ?? []);
  return bytes;
};

/**
 * One exec, as Onicode runs each in a worker of its own: whatever the script does (a rejection
 * nothing awaited, a crash) stays in the worker. Gate calls go to the host one message each, and
 * timers run on a clock that jumps ahead once the script waits on nothing but them.
 */
const WORKER_SOURCE = `"use strict";
const NodeVM = require("node:vm");
const { workerData, parentPort } = require("node:worker_threads");
// Onicode's VM drops a rejection nothing awaited.
process.on("unhandledRejection", () => {});
const { prelude, code, maxWakes } = workerData;
let now = workerData.now, seq = 0, wakeAt = null, mainSettled = false, fns;
let outstanding = 0, wakes = 0, finished = false;
const queue = [];
const context = NodeVM.createContext(
  {
    // What the QuickJS extensions Onicode loads (url, encoding, headers, crypto,
    // structured-clone) add to the VM's globals.
    URL, URLSearchParams, TextEncoder, TextDecoder, Headers, structuredClone,
    crypto: { getRandomValues: (array) => crypto.getRandomValues(array), randomUUID: () => crypto.randomUUID() },
    __gate: (op, json) => { queue.push({ id: ++seq, op, json }); return seq; },
    __sleep: (at) => { wakeAt = at; },
    __intl: (kind, locales, options, method, args) => {
      const Ctor = Intl[kind];
      if (typeof Ctor !== "function") throw new TypeError("Intl." + kind + " is not supported.");
      const l = JSON.parse(locales), o = JSON.parse(options);
      const formatter = new Ctor(l === null ? undefined : l, o === null ? undefined : o);
      const value = method === "resolvedOptions" ? formatter.resolvedOptions() : formatter[method](...JSON.parse(args));
      return JSON.stringify(value === undefined ? null : value);
    },
    __register: (settle, tick, start, finalize) => { fns = { settle, tick, start, finalize }; },
    __report: () => { mainSettled = true; },
  },
  { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
);
const run = (text) => NodeVM.runInContext(text, context, { timeout: 1000 });
// Calls into the VM go through runInContext, so the CPU limit and the microtask drain cover them.
const enter = (body) => {
  context.__enter = body;
  try { return run("__enter()"); } finally { delete context.__enter; }
};
const finish = (message) => {
  if (finished) return;
  finished = true;
  parentPort.postMessage(message);
};
const threw = (cause) => finish({ type: "threw", message: String(cause && cause.message !== undefined ? cause.message : cause) });
const pump = () => {
  try {
    while (!finished) {
      while (queue.length > 0) {
        outstanding++;
        parentPort.postMessage({ type: "op", ...queue.shift() });
      }
      if (outstanding > 0) return;
      if (mainSettled) return finish({ type: "done", body: enter(() => fns.finalize()) });
      if (wakeAt === null) return finish({ type: "deadlock" });
      if (++wakes > maxWakes) return finish({ type: "threw", message: "The script used too much CPU." });
      const at = wakeAt;
      now = Math.max(now, at);
      wakeAt = null;
      enter(() => fns.tick(now, at));
    }
  } catch (cause) {
    threw(cause);
  }
};
parentPort.on("message", (reply) => {
  if (finished) return;
  outstanding--;
  try {
    enter(() => fns.settle(reply.id, reply.ok, reply.payload, false));
  } catch (cause) {
    return threw(cause);
  }
  pump();
});
try {
  context.__now = () => now;
  run("{ const now = globalThis.__now; delete globalThis.__now; Date.now = () => now(); }");
  run(prelude);
  const main = run(code);
  enter(() => fns.start(main));
} catch (cause) {
  threw(cause);
}
pump();
`;

type Finalized =
  | { readonly ok: true; readonly json?: string; readonly logs: string }
  | {
      readonly ok: false;
      readonly logs: string;
      readonly error:
        | { readonly kind: "oni"; readonly error: ScriptError }
        | { readonly kind: "threw"; readonly name: string; readonly message: string };
    };

type WorkerMessage =
  | { readonly type: "op"; readonly id: number; readonly op: string; readonly json: string }
  | { readonly type: "done"; readonly body: string }
  | { readonly type: "threw"; readonly message: string }
  | { readonly type: "deadlock" };

/** Runs one run_code input; returns the envelope text Onicode would send back. */
export const executeRunCode = async (input: unknown, host: RunCodeHost): Promise<string> => {
  const execId = `exec-eval-${++execs}`;
  const fields = isRecord(input) ? input : {};
  const source = typeof fields.code === "string" ? fields.code : "";
  const failed = (error: ScriptError) => JSON.stringify({ ok: false, execId, error });
  let code: string;
  try {
    // Scripts may `return` at top level, so strip them as a function body.
    code = NodeModule.stripTypeScriptTypes(`(async function __oniMain() {\n${source}\n})`, {
      mode: "strip",
    });
  } catch (cause) {
    return failed(vmError(cause));
  }
  const rejected = await host.typeCheck?.(source);
  if (rejected !== undefined) return failed(rejected);
  const denied = DIRECT_ONLY.find((entry) => entry.named.test(source));
  if (denied !== undefined) return failed(directOnlyDenial(denied.op));

  const images: Array<NonNullable<ReturnType<typeof attachImage>>> = [];
  let calls = 0;
  const answer = async (op: string, json: string): Promise<OpOutcome | Uint8Array> => {
    if (++calls > MAX_OPS) {
      return {
        error: {
          code: "call_limit",
          tool: "run_code",
          message: `The script made more than ${MAX_OPS} calls.`,
        },
      };
    }
    if (op === "image") {
      const image = attachImage(JSON.parse(json));
      if (image === undefined) {
        return {
          error: {
            code: "invalid_arguments",
            reason: "decode_failed",
            tool: "image",
            message: "image() takes an image reference.",
          },
        };
      }
      images.push(image);
      return { value: null };
    }
    if (op === "oni.images.bytes") {
      const image = attachImage(JSON.parse(json));
      if (image === undefined) {
        return {
          error: {
            code: "invalid_arguments",
            reason: "decode_failed",
            tool: op,
            message: "oni.images.bytes takes an image reference.",
          },
        };
      }
      if (image.sizeBytes > MAX_IMAGE_BYTES) {
        return {
          error: {
            code: "result_too_large",
            reason: "image_too_large",
            tool: op,
            message: "oni.images.bytes returns at most 4 MiB.",
            data: { bytes: image.sizeBytes },
          },
        };
      }
      return imageBytes(image.mimeType, image.sizeBytes);
    }
    return host.op(op, JSON.parse(json)).catch((cause: unknown) => ({
      error: { code: "internal", tool: op, message: String(cause) },
    }));
  };
  const outcome = await new Promise<
    | { readonly ok: true; readonly body: Finalized }
    | { readonly ok: false; readonly error: ScriptError }
  >((resolve) => {
    const worker = new NodeWorkerThreads.Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { prelude: PRELUDE, code, now: Date.now(), maxWakes: MAX_WAKES },
    });
    const end = (result: Parameters<typeof resolve>[0]) => {
      resolve(result);
      void worker.terminate();
    };
    // The host answers one call at a time, in the order the script made them.
    let answering = Promise.resolve();
    worker.on("message", (message: WorkerMessage) => {
      switch (message.type) {
        case "op":
          answering = answering.then(async () => {
            const reply = await answer(message.op, message.json);
            const settled =
              reply instanceof Uint8Array
                ? { id: message.id, ok: true, payload: reply }
                : "value" in reply
                  ? { id: message.id, ok: true, payload: JSON.stringify(reply.value) ?? "null" }
                  : { id: message.id, ok: false, payload: JSON.stringify(reply.error) };
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker_threads Worker takes no origin
            worker.postMessage(settled);
          });
          return;
        case "done":
          return end({ ok: true, body: JSON.parse(message.body) as Finalized });
        case "threw":
          return end({ ok: false, error: vmError(message.message) });
        case "deadlock":
          return end({
            ok: false,
            error: failure(
              "unavailable",
              "deadlock",
              "The script is waiting on a promise that nothing will settle: no call or timer is pending.",
            ),
          });
      }
    });
    worker.on("error", (cause) =>
      end({
        ok: false,
        error: failure("internal", "crashed", `The script's VM crashed: ${cause}`),
      }),
    );
    worker.on("exit", () =>
      end({ ok: false, error: failure("internal", "crashed", "The script's VM exited.") }),
    );
  });
  if (fields.background === true) return JSON.stringify({ ok: true, execId, status: "running" });
  if (!outcome.ok) return failed(outcome.error);
  const { body } = outcome;
  if (!body.ok) {
    return failed(
      body.error.kind === "oni"
        ? body.error.error
        : {
            ...failure("internal", "script_threw", body.error.message),
            data: { name: body.error.name, message: body.error.message },
          },
    );
  }
  const text = resultText(
    body.json === undefined ? undefined : (JSON.parse(body.json) as unknown),
    body.logs,
  );
  return JSON.stringify({
    ok: true,
    execId,
    ...(text === "" ? {} : { text }),
    ...(images.length > 0 ? { images } : {}),
  });
};
