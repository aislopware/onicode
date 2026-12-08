import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import type { DesktopWslState } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { expect, it, vi } from "vite-plus/test";

import { desktopWslAccessStateAtom } from "./desktopWslState";

it("lets the display site word a failed load in its own language", async () => {
  vi.stubGlobal("window", {
    desktopBridge: { getWslState: () => Promise.reject(new Error("bridge down")) },
  });
  const registry = AtomRegistry.make();
  try {
    const failure = await new Promise<AsyncResult.Failure<DesktopWslState, unknown>>((resolve) => {
      registry.subscribe(
        desktopWslAccessStateAtom,
        (result) => {
          if (result._tag === "Failure") resolve(result);
        },
        { immediate: true },
      );
    });
    const resolve = ((message, options) => `[${mFallback(message, options)}]`) as MessageResolver;
    const error = Cause.squash(failure.cause);
    expect(error instanceof Error && errorDisplayMessage(error, resolve)).toBe(
      "[Failed to load WSL state.]",
    );
  } finally {
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
