import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { COMPOSER_CONTEXT_CLIPBOARD_MIME } from "@onicode/shared/composerContextClipboard";

import { writePngToClipboard, writeTextToClipboard } from "./useCopyToClipboard";

describe("writeTextToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps caller-built rich HTML when attaching a context fragment", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write, writeText: vi.fn() } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Blob>) {}
      },
    );
    const fragment = JSON.stringify({ version: 1, source: {}, records: [] });
    const rich = "<p><strong>Message</strong></p>";

    await expect(
      writeTextToClipboard("Message", undefined, {
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment,
        "text/html": rich,
      }),
    ).resolves.toBe(true);

    const items = write.mock.calls[0]![0] as Array<{ data: Record<string, Blob> }>;
    const html = await items[0]!.data["text/html"]!.text();
    expect(html).toContain(rich);
    expect(html).toContain("data-oni-context-fragment=");
  });

  it("writes an empty string only when allowEmpty is set, over both Clipboard API and execCommand", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(writeTextToClipboard("")).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();

    await expect(
      writeTextToClipboard("", undefined, undefined, { allowEmpty: true }),
    ).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("");

    // Plain HTTP fallback (no navigator.clipboard): execCommand clears via copy event payload.
    vi.stubGlobal("navigator", {});
    const setData = vi.fn();
    const preventDefault = vi.fn();
    let copyHandler: ((event: ClipboardEvent) => void) | undefined;
    let selectionRange: [number, number] | undefined;
    const textarea = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      addEventListener: vi.fn((type: string, handler: (event: ClipboardEvent) => void) => {
        if (type === "copy") copyHandler = handler;
      }),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn((start: number, end: number) => {
        selectionRange = [start, end];
      }),
      remove: vi.fn(),
    };
    vi.stubGlobal("document", {
      activeElement: null,
      body: { appendChild: vi.fn() },
      createElement: vi.fn(() => textarea),
      execCommand: vi.fn(() => {
        copyHandler?.({
          clipboardData: { setData },
          preventDefault,
        } as unknown as ClipboardEvent);
        return true;
      }),
    });

    await expect(
      writeTextToClipboard("", undefined, undefined, { allowEmpty: true }),
    ).resolves.toBe(true);
    expect(selectionRange?.[1]).toBeGreaterThan(0);
    expect(setData).toHaveBeenCalledWith("text/plain", "");
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe("writePngToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts the write before the image is ready, so the click still counts", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { write } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );
    let finish: (png: Blob) => void = () => {};
    const png = new Promise<Blob>((resolve) => {
      finish = resolve;
    });

    const copied = writePngToClipboard(() => png);
    expect(write).toHaveBeenCalledTimes(1);
    const items = write.mock.calls[0]![0] as Array<{ data: Record<string, Promise<Blob>> }>;
    expect(items[0]!.data["image/png"]).toBe(png);
    finish(new Blob([], { type: "image/png" }));
    await expect(copied).resolves.toBe(true);
  });
});
