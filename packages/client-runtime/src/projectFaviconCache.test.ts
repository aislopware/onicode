import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@onicode/contracts";
import { getProjectFaviconResourceKey } from "@onicode/shared/projectFavicon";

import {
  createProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_CACHE_MAX_BYTES,
  PROJECT_FAVICON_CACHE_MAX_ENTRIES,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  type ProjectFaviconEntry,
  type ProjectFaviconStorage,
} from "./projectFaviconCache.ts";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
const url = "https://remote.test/api/assets/token-a/vabc-icon.svg";
const image = "data:image/png;base64,aWNvbg==";
const signal = () => new AbortController().signal;

function fixture() {
  const records = new Map<string, ProjectFaviconEntry>();
  const load = vi.fn(async () => image);
  const storage: ProjectFaviconStorage = {
    list: async () => [...records.values()],
    put: async (key, entry) => {
      records.set(key, entry);
    },
    remove: async (key) => {
      records.delete(key);
    },
  };
  return {
    storage,
    load,
    records,
    cache: createProjectFaviconCache({ storage, load }),
  };
}

describe("persistent project favicon cache", () => {
  it("isolates environments, workspaces, and icon selections", async () => {
    const { cache } = fixture();
    await cache.resolve(target, url, signal());
    expect(cache.peek({ ...target, faviconPath: null })).toBe(image);
    expect(cache.peek({ ...target, faviconPath: "brand.svg" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/other" })).toBeNull();
    expect(cache.peek({ ...target, environmentId: EnvironmentId.make("other") })).toBeNull();
  });

  it("bounds individual images, total bytes, and entry count in storage", async () => {
    const { cache, load, records } = fixture();
    load.mockResolvedValueOnce(
      `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    expect(await cache.resolve(target, url, signal())).toBe(url);
    expect(cache.peek(target)).toBeNull();
    const large = `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH - 32)}`;
    load.mockResolvedValue(large);
    for (let i = 0; i < 40; i++) {
      await cache.resolve({ ...target, cwd: `/large-${i}` }, url, signal());
    }
    await cache.flush();
    expect(
      [...records.values()].reduce((total, entry) => total + entry.dataUrl.length, 0),
    ).toBeLessThanOrEqual(PROJECT_FAVICON_CACHE_MAX_BYTES);
    expect(cache.peek({ ...target, cwd: "/large-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/large-39" })).toBe(large);
    load.mockResolvedValue(image);
    for (let i = 0; i <= PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      await cache.resolve({ ...target, cwd: `/small-${i}` }, url, signal());
    }
    await cache.flush();
    expect(records.size).toBe(PROJECT_FAVICON_CACHE_MAX_ENTRIES);
    expect(cache.peek({ ...target, cwd: "/small-0" })).toBeNull();
  });

  it("loads saved icons once storage recovers from a failed read, keeping newer ones", async () => {
    const { storage, records } = fixture();
    const saved = (cwd: string) => ({
      ...target,
      cwd,
      faviconPath: null,
      revision: "old",
      dataUrl: image,
    });
    records.set("target", saved(target.cwd));
    for (let i = 0; i < PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      records.set(`old-${i}`, saved(`/old-${i}`));
    }
    const blocked = new Error("Project icon cache is blocked.");
    const fresh = "data:image/png;base64,bmV3";
    const cache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: vi.fn(storage.list).mockRejectedValueOnce(blocked),
        put: vi.fn(storage.put).mockRejectedValueOnce(blocked),
      },
      load: async () => fresh,
    });
    expect(await cache.resolve(target, url, signal())).toBe(fresh);
    await cache.hydrate();
    expect(cache.peek(target)).toBe(fresh);
    expect(cache.peek({ ...target, cwd: "/old-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/old-1" })).toBe(image);
  });

  it("applies clearEnvironment once storage recovers from a failed hydration read", async () => {
    const { storage, records } = fixture();
    const otherTarget = { environmentId: EnvironmentId.make("other"), cwd: "/other" };
    const remoteKey = getProjectFaviconResourceKey(target.environmentId, target.cwd, null);
    const otherKey = getProjectFaviconResourceKey(otherTarget.environmentId, otherTarget.cwd, null);
    records.set(remoteKey, {
      ...target,
      faviconPath: null,
      revision: "old-remote",
      dataUrl: image,
    });
    records.set(otherKey, {
      ...otherTarget,
      faviconPath: null,
      revision: "old-other",
      dataUrl: image,
    });
    const remove = vi.fn(storage.remove);
    const cache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: vi.fn(storage.list).mockRejectedValueOnce(new Error("blocked")),
        remove,
      },
      load: async () => image,
    });

    await cache.clearEnvironment(target.environmentId);
    await cache.hydrate();
    await cache.flush();

    expect(cache.peek(target)).toBeNull();
    expect(cache.peek(otherTarget)).toBe(image);
    expect(records.has(remoteKey)).toBe(false);
    expect(records.has(otherKey)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("handles a concurrent hydration retry after failure and overwrites stale storage with newer icons", async () => {
    const { storage, records } = fixture();
    const fresh = "data:image/png;base64,bmV3";
    const remoteKey = getProjectFaviconResourceKey(target.environmentId, target.cwd, null);
    const secondTarget = { environmentId: target.environmentId, cwd: "/workspace-2" };
    const secondKey = getProjectFaviconResourceKey(
      secondTarget.environmentId,
      secondTarget.cwd,
      null,
    );
    records.set(remoteKey, {
      ...target,
      faviconPath: null,
      revision: "old-remote",
      dataUrl: image,
    });
    records.set(secondKey, {
      ...secondTarget,
      faviconPath: null,
      revision: "old-second",
      dataUrl: image,
    });

    // N1: Caller 1 triggers a retry on P1's rejection before clearEnvironment resumes.
    let rejectFirst!: (error: Error) => void;
    const firstList = new Promise<ReadonlyArray<unknown>>((_, reject) => {
      rejectFirst = reject;
    });
    const list = vi.fn(storage.list).mockReturnValueOnce(firstList);
    const cache = createProjectFaviconCache({
      storage: { ...storage, list },
      load: async () => fresh,
    });

    let retryPromise: Promise<void> | undefined;
    const firstHydrate = cache.hydrate().then(() => {
      retryPromise = cache.hydrate();
    });
    const clearing = cache.clearEnvironment(target.environmentId);
    rejectFirst(new Error("blocked"));
    await Promise.all([firstHydrate, clearing]);
    await retryPromise;
    await cache.flush();

    expect(cache.peek(target)).toBeNull();
    expect(cache.peek(secondTarget)).toBeNull();
    expect(records.size).toBe(0);

    // N2: During a full outage (list + put fail), clear + resolve leaves old storage until recovery.
    records.set(remoteKey, {
      ...target,
      faviconPath: null,
      revision: "old-remote",
      dataUrl: image,
    });
    const outageCache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: vi
          .fn(storage.list)
          .mockRejectedValueOnce(new Error("blocked"))
          .mockRejectedValueOnce(new Error("blocked")),
        put: vi.fn(storage.put).mockRejectedValueOnce(new Error("blocked")),
      },
      load: async () => fresh,
    });

    await outageCache.clearEnvironment(target.environmentId);
    expect(await outageCache.resolve(target, url, signal())).toBe(fresh);
    await outageCache.hydrate();
    await outageCache.flush();

    expect(outageCache.peek(target)).toBe(fresh);
    expect(records.get(remoteKey)?.dataUrl).toBe(fresh);
  });

  it("evicts a stale cached icon when the replacement exceeds cache limits while keeping it on transient failures", async () => {
    const svgHeaders = { "content-type": "image/svg+xml" };
    const fetch = vi.fn(async () => new Response("<svg/>", { headers: svgHeaders }));
    const { storage, records } = fixture();
    const load = createProjectFaviconImageLoader({ fetch, downscale: async () => image });
    const cache = createProjectFaviconCache({ storage, load });
    const urlV2 = url.replace("vabc", "v2");
    const urlV3 = url.replace("vabc-icon.svg", "v3-icon.png");
    const v1DataUrl = await cache.resolve(target, url, signal());
    await cache.flush();
    expect(cache.peek(target)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(records.size).toBe(1);
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await cache.resolve(target, urlV2, signal())).toBe(v1DataUrl);
    expect(cache.peek(target)).toBe(v1DataUrl);
    expect(records.size).toBe(1);
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array(PROJECT_FAVICON_MAX_DATA_URL_LENGTH), { headers: svgHeaders }),
    );
    expect(await cache.resolve(target, urlV2, signal())).toBe(urlV2);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
    expect(await cache.resolve(target, url, signal())).toBe(v1DataUrl);
    const largePng = { "content-type": "image/png", "content-length": String(4 * 1024 * 1024 + 1) };
    fetch.mockResolvedValueOnce(new Response(null, { headers: largePng }));
    expect(await cache.resolve(target, urlV3, signal())).toBe(urlV3);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });
});
