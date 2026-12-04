// Deterministic fuzz & regression corpus for untrusted document parsers (`openRtf`, `openNotebook`,
// `officeXmlDecoder`). Verifies typed failure bounds, zero unhandled parser crashes, and strict
// page/cell/size limits across mutated inputs.
import {
  mutateBytes,
  mutateString,
  readFuzzConfig,
  runFuzzSync,
} from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import { openNotebook, openRtf } from "./extendedDocumentPreview";
import { officeXmlDecoder } from "./officeArchive";
import { isPreviewError } from "./previewFailure";

const RTF_CORPUS: ReadonlyArray<string> = [
  "{\\rtf1\\ansi Hello world}",
  "{\\rtf1\\ansi\\ansicpg65001{\\fonttbl{\\f0\\fnil Helvetica;}}\\b Bold\\b0 \\i Italic\\i0 \\par Next}",
  "{\\rtf1\\ansi{\\*\\generator Onicode}{\\footnote Note body}\\u8364? \\'e9 \\'zz \\u-1?}",
  "{\\rtf1\\ansi\\trowd\\cellx1000 Cell 1\\cell Cell 2\\cell\\row}",
  `{\\rtf1\\ansi ${"{".repeat(128)}nested${"}".repeat(128)}}`,
  "{\\rtf1\\ansi \\bin999999999 trailing}",
  "{\\rtf1\\ansi \\ansicpg9999999 text \\'ff\\'fe}",
  "{\\rtf1\\ansi }}}} unmatched closes {{{{",
  "not-an-rtf-file",
];

const RTF_TOKENS = [
  "{",
  "}",
  "\\par",
  "\\page",
  "\\pagebb",
  "\\pard",
  "\\b",
  "\\i",
  "\\ul",
  "\\strike",
  "\\bin8 ",
  "\\bin999999 ",
  "\\u-32768?",
  "\\u65535?",
  "\\'e9",
  "\\'zz",
  "\\*",
  "\\footnote ",
  "\\trowd",
  "\\cell",
  "\\row",
  "\\ansicpg65001",
  "\\ansicpg99999",
  "\\fonttbl",
  "\\f0",
  "\r\n",
  "\0",
] as const;

const NOTEBOOK_CORPUS: ReadonlyArray<string> = [
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { name: "python3", language: "python" } },
    cells: [
      { cell_type: "markdown", source: ["# Title\n", "Body"] },
      {
        cell_type: "code",
        source: "print('hi')",
        outputs: [
          { output_type: "stream", name: "stdout", text: "\u001b]0;title\u0007hello\n" },
          {
            output_type: "display_data",
            data: {
              "text/html": "<p>ok</p>",
              "text/plain": "fallback",
            },
          },
        ],
      },
    ],
  }),
  JSON.stringify({ nbformat: 3, cells: [] }),
  JSON.stringify({
    nbformat: 4,
    metadata: null,
    cells: [
      { cell_type: "code", source: null, outputs: [{ data: { "image/png": "!!!notbase64" } }] },
    ],
  }),
  "{invalid json",
  "",
];

const NOTEBOOK_TOKENS = [
  "{",
  "}",
  "[",
  "]",
  '"nbformat":4,',
  '"cells":[],',
  '"cell_type":"code",',
  '"outputs":[],',
  '"text/html":"<img src=\\"data:image/png;base64,AAAA\\">",',
  '"image/png":"===",',
  "\\u001b]0;osc\\u0007",
  "null",
  "true",
  "123",
  ",",
] as const;

function stringToArrayBuffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

describe("extendedDocumentPreview fuzz corpus", () => {
  const config = readFuzzConfig(200);

  it("enforces RTF size and page bounds on regression seeds and never crashes on mutated RTF", () => {
    // >500 pages rejected cleanly with PreviewError("rtf-too-many-pages").
    const manyPages = `{\\rtf1\\ansi ${"x\\page ".repeat(505)}}`;
    expect(() => openRtf(stringToArrayBuffer(manyPages))).toThrowError(
      expect.objectContaining({ code: "rtf-too-many-pages" }),
    );

    // Non-RTF rejected cleanly with PreviewError("rtf-invalid").
    expect(() => openRtf(stringToArrayBuffer("plain text"))).toThrowError(
      expect.objectContaining({ code: "rtf-invalid" }),
    );

    for (const seed of RTF_CORPUS) {
      let result: ReturnType<typeof openRtf> | undefined;
      try {
        result = openRtf(stringToArrayBuffer(seed));
      } catch (error) {
        expect(isPreviewError(error)).toBe(true);
        continue;
      }
      expect(result.type).toBe("document");
      if (result.type === "document") {
        expect(result.pages.length).toBeLessThanOrEqual(500);
      }
    }

    runFuzzSync("openRtf", config, (rng) => {
      const base = rng.pick(RTF_CORPUS);
      const mutated = mutateString(base, rng, RTF_TOKENS, 16_384);
      const candidate = rng.bool(0.85) ? `{\\rtf1${mutated}` : mutated;
      let result: ReturnType<typeof openRtf> | undefined;
      try {
        result = openRtf(stringToArrayBuffer(candidate));
      } catch (error) {
        if (!isPreviewError(error)) {
          throw new Error(
            `Unexpected non-PreviewError from openRtf: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
            { cause: error },
          );
        }
        return;
      }
      expect(result.type).toBe("document");
      if (result.type === "document") {
        expect(result.pages.length).toBeLessThanOrEqual(500);
      }
    });
  });

  it("bounds notebook cell/output counts and never crashes unexpectedly on mutated .ipynb payloads", () => {
    const tooManyCells = JSON.stringify({
      nbformat: 4,
      cells: Array.from({ length: 501 }, () => ({ cell_type: "raw", source: "x" })),
    });
    expect(() => openNotebook(stringToArrayBuffer(tooManyCells))).toThrowError(
      expect.objectContaining({ code: "notebook-unsupported" }),
    );

    runFuzzSync("openNotebook", config, (rng) => {
      const base = rng.pick(NOTEBOOK_CORPUS);
      const mutated = mutateString(base, rng, NOTEBOOK_TOKENS, 16_384);
      const bytes = rng.bool(0.2)
        ? mutateBytes(new TextEncoder().encode(mutated), rng, 16_384).buffer
        : stringToArrayBuffer(mutated);
      let result: ReturnType<typeof openNotebook> | undefined;
      try {
        result = openNotebook(bytes);
      } catch (error) {
        // openNotebook intentionally throws PreviewError, JSON SyntaxError, or strict UTF-8 TypeError
        // (caught by officePreview.worker's previewFailure wrapper).
        const allowed =
          isPreviewError(error) || error instanceof SyntaxError || error instanceof TypeError;
        if (!allowed) {
          throw new Error(
            `Unexpected error from openNotebook: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
            { cause: error },
          );
        }
        return;
      }
      expect(result.type).toBe("notebook");
      if (result.type === "notebook") {
        expect(result.cells.length).toBeLessThanOrEqual(500);
        for (const cell of result.cells) {
          expect(cell.outputs.length).toBeLessThanOrEqual(100);
        }
      }
    });
  });

  it("handles mutated XML encoding declarations in officeXmlDecoder cleanly", () => {
    const xmlSeeds = [
      new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?><root/>'),
      new TextEncoder().encode('<?xml version="1.0" encoding="windows-1252"?><root/>'),
      new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e, 0x00]),
      new Uint8Array([0xfe, 0xff, 0x00, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e]),
    ];
    runFuzzSync("officeXmlDecoder", config, (rng) => {
      const mutated = mutateBytes(rng.pick(xmlSeeds), rng, 1024);
      let decoded: string | undefined;
      try {
        const decoder = officeXmlDecoder(mutated);
        decoded = decoder.decode(mutated);
      } catch (error) {
        // Unknown XML encoding labels throw RangeError from `new TextDecoder(label)`.
        if (!(error instanceof RangeError)) {
          throw new Error(
            `Unexpected error from officeXmlDecoder: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
            { cause: error },
          );
        }
        return;
      }
      expect(typeof decoded).toBe("string");
    });
  });
});
