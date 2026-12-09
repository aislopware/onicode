import { EnvironmentId } from "@onicode/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function stubIndexedDb(
  outcomes: ReadonlyArray<"success" | "error" | "blocked">,
  options?: { readonly failFirstTransactionWithInvalidState?: boolean },
) {
  const puts: string[] = [];
  const close = vi.fn();
  let remainingInvalidState = options?.failFirstTransactionWithInvalidState ? 1 : 0;
  const makeDatabase = () =>
    Object.assign(new EventTarget(), {
      close,
      objectStoreNames: { contains: () => true, [Symbol.iterator]: [][Symbol.iterator] },
      transaction: () => {
        if (remainingInvalidState > 0) {
          remainingInvalidState--;
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        }
        const transaction = new EventTarget();
        return Object.assign(transaction, {
          objectStore: () => ({
            getAll: () => {
              queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
              return { result: [] };
            },
            put: (_entry: unknown, key: string) => {
              puts.push(key);
              queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
            },
          }),
        });
      },
    });
  const requests: Array<EventTarget & { result: unknown; error: unknown }> = [];
  const open = vi.fn(() => {
    const request = Object.assign(new EventTarget(), { result: makeDatabase(), error: null });
    const outcome = outcomes[requests.length];
    requests.push(request);
    if (outcome) queueMicrotask(() => request.dispatchEvent(new Event(outcome)));
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
    ),
  );
  return { open, requests, puts, close };
}

async function cacheIcon(
  cache: typeof import("./projectFaviconCache").projectFaviconCache,
  cwd: string,
) {
  const target = { environmentId: EnvironmentId.make("env"), cwd };
  await cache.resolve(target, `http://localhost/${cwd}.png`, new AbortController().signal);
  await cache.flush();
}

it("closes a late connection after a blocked open and reopens on retry", async () => {
  const { open, requests, puts, close } = stubIndexedDb(["blocked", "success"]);
  const { projectFaviconCache } = await import("./projectFaviconCache");

  await projectFaviconCache.hydrate();
  requests[0]!.dispatchEvent(new Event("success"));
  expect(close).toHaveBeenCalledOnce();

  await cacheIcon(projectFaviconCache, "a");
  expect(open).toHaveBeenCalledTimes(2);
  expect(puts).toHaveLength(1);
});

it("reopens the database when a cached connection throws InvalidStateError", async () => {
  const { open, puts } = stubIndexedDb(["success", "success"], {
    failFirstTransactionWithInvalidState: true,
  });
  const { projectFaviconCache } = await import("./projectFaviconCache");

  await cacheIcon(projectFaviconCache, "a");
  expect(open).toHaveBeenCalledTimes(2);
  expect(puts).toHaveLength(1);
});
