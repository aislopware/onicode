#!/usr/bin/env bun
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { runCli } from "./cli.ts";
import { baseRuntimeLayer } from "./runtime.ts";

const installBrokenPipeGuard = (stream: NodeJS.WriteStream): void => {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") {
      process.exitCode = 0;
    }
  });
};

async function main(): Promise<void> {
  installBrokenPipeGuard(process.stdout);
  installBrokenPipeGuard(process.stderr);

  const fiber = Effect.runFork(
    runCli(process.argv.slice(2)).pipe(Effect.provide(baseRuntimeLayer)),
  );

  let signalExitCode: number | undefined;
  const onSigint = () => {
    signalExitCode ??= 130;
    Effect.runFork(Fiber.interrupt(fiber));
  };
  const onSigterm = () => {
    signalExitCode ??= 143;
    Effect.runFork(Fiber.interrupt(fiber));
  };

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    const exit = await Effect.runPromise(Fiber.await(fiber));
    if (Exit.isSuccess(exit)) {
      process.exitCode = exit.value;
    } else if (signalExitCode !== undefined) {
      process.exitCode = signalExitCode;
    } else if (Cause.hasInterruptsOnly(exit.cause)) {
      process.exitCode = 130;
    } else {
      process.stderr.write(`error: ${Cause.pretty(exit.cause)}\n`);
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

void main();
