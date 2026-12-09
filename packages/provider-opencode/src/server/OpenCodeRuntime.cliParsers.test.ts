import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

describe("parseServerUrlFromOutput", () => {
  it.each([
    ["opencode server listening on http://127.0.0.1:4096", null],
    ["opencode server listening on http://127.0.0.1:40961\n", "http://127.0.0.1:40961"],
  ])("reads only a newline-terminated ready line: %j", (output, expected) => {
    NodeAssert.equal(OpenCodeRuntime.parseServerUrlFromOutput(output), expected);
  });
});

it.layer(NodeServices.layer)("toOpenCodeFileParts", (it) => {
  const attachment = (mimeType: string, sizeBytes = 12) => ({
    type: "file" as const,
    id: "thread-1-00000000-0000-4000-8000-000000000001-bin",
    name: "attachment",
    mimeType,
    sizeBytes,
  });

  it.effect("sends supported images, text, and PDFs natively and skips what models reject", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-file-parts-" });
      const validPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const validPngPath = `${dir}/valid.png`;
      const truncatedPngPath = `${dir}/truncated.png`;
      yield* fileSystem.writeFile(validPngPath, validPng);
      yield* fileSystem.writeFile(truncatedPngPath, validPng.subarray(0, 32));
      const corruptedNotes: Array<string> = [];
      const parts = yield* OpenCodeRuntime.toOpenCodeFileParts({
        attachments: [
          attachment("application/pdf"),
          attachment("text/plain"),
          { ...attachment("image/png", validPng.byteLength), name: "valid.png" },
          { ...attachment("image/png", 32), name: "truncated.png" },
          // ZIP file parts fail Anthropic before turn start; send only the prompt's path line.
          attachment("application/zip"),
          // OpenCode inlines only text/plain; other text MIME parts fail Anthropic/OpenAI.
          attachment("text/html"),
          attachment("text/markdown"),
          attachment("application/octet-stream"),

          attachment("image/bmp"),
          attachment("image/svg+xml"),

          attachment("application/pdf", 21 * 1024 * 1024),
        ],
        resolveAttachmentPath: (item) =>
          item.name === "valid.png"
            ? validPngPath
            : item.name === "truncated.png"
              ? truncatedPngPath
              : "/tmp/attachment",
        fileSystem,
        corruptedNotes,
      });

      NodeAssert.deepEqual(
        parts.map((part) => ({ mime: part.mime, filename: part.filename })),
        [
          { mime: "application/pdf", filename: "attachment" },
          { mime: "text/plain", filename: "attachment" },
          { mime: "image/png", filename: "valid.png" },
        ],
      );
      NodeAssert.equal(corruptedNotes.length, 1);
      NodeAssert.match(corruptedNotes[0]!, /truncated\.png.*corrupted or truncated/i);
    }),
  );
});
