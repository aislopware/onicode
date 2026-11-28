import type { DesktopPreviewAuthRequest } from "@onicode/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { previewAuthRequestsAtom } from "./PreviewAuthDialog";

type Requests = ReadonlyArray<DesktopPreviewAuthRequest>;

const challenge = (requestId: string): DesktopPreviewAuthRequest => ({
  requestId,
  tabId: "tab-1",
  origin: "http://localhost:3200",
  realm: "Staging",
});

function mountRequests(listAuthRequests: () => Promise<Requests>) {
  const listeners = new Set<(requests: Requests) => void>();
  const subscribed = Promise.withResolvers<void>();
  vi.stubGlobal("window", {
    desktopBridge: {
      preview: {
        onAuthRequests: (listener: (requests: Requests) => void) => {
          listeners.add(listener);
          subscribed.resolve();
          return () => listeners.delete(listener);
        },
        listAuthRequests,
      },
    },
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(previewAuthRequestsAtom);
  return {
    subscribed: subscribed.promise,
    push: (requests: Requests) => {
      for (const listener of listeners) listener(requests);
    },
    /** The first reported list `matches` accepts, or the failure that ended the stream. */
    reported: async (matches: (requests: Requests) => boolean) => {
      let unsubscribe = () => {};
      try {
        return await new Promise<unknown>((resolve) => {
          unsubscribe = registry.subscribe(
            previewAuthRequestsAtom,
            (result) => {
              if (result._tag === "Failure") resolve(result);
              else if (result._tag === "Success" && matches(result.value)) resolve(result.value);
            },
            { immediate: true },
          );
        });
      } finally {
        unsubscribe();
      }
    },
    [Symbol.dispose]: () => {
      unmount();
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

const anyRequest = (requests: Requests) => requests.length > 0;

it("shows a challenge that was waiting before the window loaded, until main reports a change", async () => {
  const waiting = challenge("preview-auth-0");
  using requests = mountRequests(() => Promise.resolve([waiting]));
  expect(await requests.reported(anyRequest)).toEqual([waiting]);
  requests.push([]);
  expect(await requests.reported((current) => current.length === 0)).toEqual([]);
});

it("keeps a push that arrives while the list is still in flight", async () => {
  const list = Promise.withResolvers<Requests>();
  using requests = mountRequests(() => list.promise);
  await requests.subscribed;
  const pushed = challenge("preview-auth-1");
  requests.push([pushed]);
  // Both land before the stream next drains, so a stale list would be the value it reports.
  list.resolve([challenge("preview-auth-0")]);
  expect(await requests.reported(anyRequest)).toEqual([pushed]);
});

it("keeps delivering pushes when the list cannot be read", async () => {
  const list = Promise.withResolvers<Requests>();
  using requests = mountRequests(() => list.promise);
  await requests.subscribed;
  list.reject(new Error("Error invoking remote method 'desktop:preview-auth-list'"));
  await list.promise.catch(() => undefined);
  const pushed = challenge("preview-auth-1");
  requests.push([pushed]);
  expect(await requests.reported(anyRequest)).toEqual([pushed]);
});
