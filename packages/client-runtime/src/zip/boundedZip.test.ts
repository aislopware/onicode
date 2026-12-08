// @effect-diagnostics globalTimers:off - Queues an abort as a separate task, as a UI event would be.
import * as DateTime from "effect/DateTime";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vite-plus/test";
import { boundedZip } from "./boundedZip.ts";

// Writes each name as raw bytes with no UTF-8 flag, as legacy and macOS archivers do.
function zipWithRawNames(entries: ReadonlyArray<readonly [number[], string]>) {
  const placeholders = entries.map(([raw], index) => String(index).padStart(raw.length, "_"));
  const bytes = zipSync(
    Object.fromEntries(
      entries.map(([, content], index) => [placeholders[index]!, [strToU8(content), { level: 0 }]]),
    ),
  );
  const text = new TextDecoder("latin1").decode(bytes);
  entries.forEach(([raw], index) => {
    for (const match of text.matchAll(new RegExp(placeholders[index]!, "g")))
      bytes.set(raw, match.index);
  });
  return bytes.buffer;
}

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

describe("boundedZip", () => {

  it("stops inflating an unencrypted ZIP mid-archive when aborted before a later entry", async () => {
    // Second entry would exceed entryLimit if read; aborting after the yield must win over that error.
    const bytes = zipSync(
      {
        "a.txt": strToU8("hello"),
        "b.txt": strToU8("x".repeat(200)),
      },
      { level: 6 },
    ).buffer;
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));
    const controller = new AbortController();
    const reason = new Error("cancelled");
    setTimeout(() => controller.abort(reason));

    await expect(
      boundedZip(bytes, 100, { ratioFloor: 50_000, signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  it("enforces xmlLimit case-insensitively on unencrypted and encrypted ZIP entries", async () => {
    const payload = "x".repeat(200);
    const bytes = zipSync({ "word/document.XML": strToU8(payload) }, { level: 0 });
    await expect(boundedZip(bytes.buffer, 1000, { xmlLimit: 100 })).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });

    const { Uint8ArrayWriter, TextReader, ZipWriter } =
      await import("@zip.js/zip.js/index-native.js");
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await writer.add("word/document.XML", new TextReader(payload), { password: "open me" });
    const encryptedBytes = (await writer.close()).buffer;
    await expect(
      boundedZip(encryptedBytes, 1000, { password: "open me", xmlLimit: 100 }),
    ).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });
  });
});

it.each([false, true])("opens a password-protected ZIP (ZipCrypto: %s)", async (zipCrypto) => {
  const { Uint8ArrayWriter, TextReader, ZipWriter } =
    await import("@zip.js/zip.js/index-native.js");
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add("public.txt", new TextReader("Public"), {
    lastModDate: DateTime.toDateUtc(DateTime.makeUnsafe("2025-01-01T00:00:00.000Z")),
    rawLastModDate: (44 << 25) | (12 << 21) | (3 << 16) | (14 << 11) | (15 << 5) | 8,
  });
  await writer.add("secret.txt", new TextReader("Unlocked ZIP".repeat(30)), {
    password: "open me",
    zipCrypto,
  });
  const bytes = (await writer.close()).buffer;
  await expect(boundedZip(bytes)).rejects.toMatchObject({ code: "password-required" });
  await expect(boundedZip(bytes, undefined, { password: "wrong" })).rejects.toMatchObject({
    code: "password-incorrect",
  });
  const files = await boundedZip(bytes, undefined, { password: "open me" });
  expect(new TextDecoder().decode(files.get("public.txt")?.bytes)).toBe("Public");
  expect(files.get("public.txt")?.date.toISOString()).toBe("2024-12-03T14:15:16.000Z");
  expect(new TextDecoder().decode(files.get("secret.txt")?.bytes)).toBe("Unlocked ZIP".repeat(30));
  await expect(boundedZip(bytes, 50, { password: "open me" })).rejects.toMatchObject({
    code: "archive-expanded-too-large",
  });
});

