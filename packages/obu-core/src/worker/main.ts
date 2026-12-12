// oxlint-disable effecttsgo/node-builtin-import -- Worker entrypoint attaches to process IPC, signals and stderr.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { fromNodeChannel, makeLink } from "../rpc/ipcProtocol.ts";
import { serveOnLink } from "./ObuWorkerServer.ts";

export {
  OBU_CORE_VERSION,
  ObuWorkerServer,
  serveOnLink,
  serveOnLink as serveWorkerOnLink,
  serveWorkerInProcess,
  type InProcessWorkerHandle,
  type ServeOnLinkOptions,
  type WorkerServerHandle,
} from "./ObuWorkerServer.ts";

const captureHostEnv = (): Readonly<Record<string, string | undefined>> => ({ ...process.env });

const formatMessage = (message: unknown): string => {
  if (typeof message === "string") return message;
  if (Array.isArray(message)) {
    return message.map((part) => (typeof part === "string" ? part : String(part))).join(" ");
  }
  return String(message);
};

// Keep stdout clean for child-process diagnostics by routing all Effect logs to stderr.
const stderrLogger = Logger.make(({ logLevel, message, cause }) => {
  const rendered = formatMessage(message);
  const causeLine = Cause.hasFails(cause) || Cause.hasDies(cause) ? ` ${Cause.pretty(cause)}` : "";
  process.stderr.write(`[obu-worker ${logLevel}] ${rendered}${causeLine}\n`);
});

const realPathOrRaw = (filePath: string): string => {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
};

const isMainEntry = (): boolean => {
  const entryArg = process.argv[1];
  if (entryArg === undefined || entryArg.length === 0) return false;
  return realPathOrRaw(entryArg) === realPathOrRaw(NodeURL.fileURLToPath(import.meta.url));
};

export async function main(): Promise<void> {
  const env = captureHostEnv();
  const program = Effect.scoped(
    Effect.gen(function* () {
      const stopSignal = yield* Deferred.make<void>();
      const triggerStop = () => {
        Deferred.doneUnsafe(stopSignal, Effect.void);
      };

      const signals: ReadonlyArray<NodeJS.Signals> = ["SIGTERM", "SIGINT", "SIGHUP"];
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          for (const signal of signals) process.on(signal, triggerStop);
          process.on("disconnect", triggerStop);
        }),
        () =>
          Effect.sync(() => {
            for (const signal of signals) process.off(signal, triggerStop);
            process.off("disconnect", triggerStop);
          }),
      );

      const port = fromNodeChannel(process);
      const link = yield* makeLink(port);
      const handle = yield* serveOnLink(link, { env });

      yield* Effect.raceFirst(
        Deferred.await(stopSignal),
        handle.shutdownComplete.pipe(
          // Allow the Shutdown RPC reply to flush over Node IPC before closing the scope.
          Effect.andThen(Effect.sleep(Duration.millis(25))),
        ),
      );
    }),
  ).pipe(Effect.provide(Logger.layer([stderrLogger])));

  try {
    await Effect.runPromise(program);
    process.exitCode = 0;
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[obu-worker fatal] ${detail}\n`);
    process.exitCode = 1;
  }
}

if (isMainEntry()) {
  void main();
}
