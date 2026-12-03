import { type ConfirmDialogOptions, type ContextMenuItem } from "@onicode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const requestConfirmDialogMock =
  vi.fn<(message: string, options?: ConfirmDialogOptions) => Promise<boolean> | undefined>();

vi.mock("./confirmDialog", () => ({
  requestConfirmDialog: requestConfirmDialogMock,
}));

function createLocalStorageStub(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

function testWindow(): Window & typeof globalThis {
  return globalThis.window ?? (globalThis as unknown as Window & typeof globalThis);
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  if (globalThis.window === undefined) {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: globalThis,
    });
  }
  Reflect.deleteProperty(testWindow(), "desktopBridge");
  Object.defineProperty(testWindow(), "localStorage", {
    configurable: true,
    value: createLocalStorageStub(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LocalApi", () => {
  it("fails closed in a browser when no themed host is available", async () => {
    requestConfirmDialogMock.mockReturnValue(undefined);
    const { createLocalApi } = await import("./localApi");

    await expect(createLocalApi().dialogs.confirm("Delete this thread?")).resolves.toBe(false);
  });

  it("tracks open native context menus until they settle", async () => {
    const first = Promise.withResolvers<string | null>();
    const second = Promise.withResolvers<string | null>();
    const showContextMenu = vi
      .fn<(...args: readonly unknown[]) => Promise<string | null>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    Object.defineProperty(testWindow(), "desktopBridge", {
      configurable: true,
      value: { showContextMenu },
    });

    const { createLocalApi } = await import("./localApi");
    const { isContextMenuOpen } = await import("./contextMenuFallback");
    const api = createLocalApi();
    const items: readonly ContextMenuItem<"close">[] = [{ id: "close", label: "Close" }];

    expect(isContextMenuOpen()).toBe(false);
    const pendingFirst = api.contextMenu.show(items);
    expect(isContextMenuOpen()).toBe(true);
    first.resolve("close");
    await expect(pendingFirst).resolves.toBe("close");
    expect(isContextMenuOpen()).toBe(false);

    const pendingSecond = api.contextMenu.show(items);
    expect(isContextMenuOpen()).toBe(true);
    second.reject(new Error("closed"));
    await expect(pendingSecond).rejects.toThrow("closed");
    expect(isContextMenuOpen()).toBe(false);
  });
});
