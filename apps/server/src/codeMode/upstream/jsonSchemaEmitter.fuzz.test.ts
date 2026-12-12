// Deterministic fuzzing of the upstream typings emitter over third-party JSON Schemas, which are
// untrusted text the model and the host type-check read. Scale via FUZZ_ITERATIONS / FUZZ_SEED.
import {
  type FuzzRng,
  mutateString,
  readFuzzConfig,
  runFuzzSync,
} from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import { compactInput, compactResult } from "../codeModeTypings.ts";
import { docComment, emitType, sanitizeDescription } from "./jsonSchemaEmitter.ts";
import { mcpDocsNote, serverSignatures, serverTypings } from "./UpstreamMcpTypings.ts";

const NASTY_TEXT = [
  "plain",
  "ends a comment */ here",
  "/* opens one",
  "bidi \u202E reversed \u2066 isolate",
  "tag \u{E0041}\u{E007F} characters",
  "zero\u200Bwidth",
  'quote " and backslash \\',
  "line\nbreak\r\nand\rreturn",
  "brace } | & ) > ] in text",
  "emoji \u{1F680} and lone \uD83D surrogate",
  "",
];

const NAMES = [
  "a",
  "list_issues",
  "page-size",
  "a.b/c",
  "9lives",
  "$weird",
  "",
  "x y",
  '"',
  "__proto__",
];

const randomSchema = (rng: FuzzRng, depth: number): unknown => {
  if (depth > 6 || rng.bool(0.15)) {
    return rng.pick<unknown>([true, false, null, 1, "x", [], {}, { type: "string" }]);
  }
  const schema: Record<string, unknown> = {};
  const keywords = rng.range(1, 4);
  for (let index = 0; index < keywords; index += 1) {
    switch (rng.int(13)) {
      case 0:
        schema.type = rng.pick<unknown>([
          "string",
          "integer",
          "number",
          "boolean",
          "null",
          "array",
          "object",
          "date",
          ["string", "null"],
          [1, "object"],
        ]);
        break;
      case 1: {
        const properties: Record<string, unknown> = {};
        for (let count = rng.range(0, 4); count > 0; count -= 1) {
          properties[rng.pick(NAMES)] = randomSchema(rng, depth + 1);
        }
        schema.properties = properties;
        schema.required = rng.bool() ? Object.keys(properties) : [rng.pick(NAMES), 3];
        break;
      }
      case 2:
        schema.items = rng.bool(0.8)
          ? randomSchema(rng, depth + 1)
          : [randomSchema(rng, depth + 1), randomSchema(rng, depth + 1)];
        break;
      case 3:
        schema.enum = [
          rng.pick<unknown>(["a", 1, -2.5, true, null, NASTY_TEXT[rng.int(NASTY_TEXT.length)]]),
        ];
        if (rng.bool(0.2)) (schema.enum as Array<unknown>).push({ nested: true });
        break;
      case 4:
        schema.const = rng.pick<unknown>(["c", 0, false, null, Number.NaN, { o: 1 }]);
        break;
      case 5:
        schema.anyOf = [randomSchema(rng, depth + 1), randomSchema(rng, depth + 1)];
        break;
      case 6:
        schema.oneOf = rng.bool(0.9) ? [randomSchema(rng, depth + 1)] : "not an array";
        break;
      case 7:
        schema.allOf = [randomSchema(rng, depth + 1), randomSchema(rng, depth + 1)];
        break;
      case 8:
        schema.$ref = rng.pick([
          "#",
          "#/$defs/Node",
          "#/definitions/Missing",
          "#/properties/a",
          "#/%zz",
          "other.json",
        ]);
        break;
      case 9:
        schema.$defs = { Node: randomSchema(rng, depth + 1) };
        break;
      case 10:
        schema.additionalProperties = rng.pick<unknown>([true, false, { type: "number" }]);
        break;
      case 11:
        schema.description = mutateString(rng.pick(NASTY_TEXT), rng, NASTY_TEXT, 2_000);
        break;
      default:
        schema.nullable = rng.bool();
        schema.prefixItems = rng.bool() ? [randomSchema(rng, depth + 1)] : undefined;
    }
  }
  return schema;
};

/**
 * The code with string literals and comments taken out, the way TypeScript's scanner reads it;
 * undefined when a string or block comment never closes.
 */
const codeOnly = (text: string): string | undefined => {
  let code = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === "\\") index += 1;
        if (text[index] === "\n") return undefined;
        index += 1;
      }
      if (index >= text.length) return undefined;
      code += '""';
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) return undefined;
      index = end + 1;
    } else if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end - 1;
    } else {
      code += char;
    }
  }
  return code;
};

const balanced = (code: string) => {
  const stack: Array<string> = [];
  const pairs: Record<string, string> = { "}": "{", "]": "[", ")": "(", ">": "<" };
  for (const char of code) {
    if ("{[(<".includes(char)) stack.push(char);
    else if (char in pairs && stack.pop() !== pairs[char]) return false;
  }
  return stack.length === 0;
};

/** Well-formed: every string and comment closes, nothing comment-like is left, brackets balance. */
const wellFormed = (text: string) => {
  const code = codeOnly(text);
  return code !== undefined && !code.includes("*/") && !code.includes("/*") && balanced(code);
};

const HIDDEN = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u{E0000}-\u{E007F}]/u;

describe("jsonSchemaEmitter fuzz", () => {
  it("emits well-formed, comment-safe, deterministic types for any schema", () => {
    runFuzzSync("jsonSchemaEmitter.emitType", readFuzzConfig(), (rng) => {
      const schema = randomSchema(rng, 0);
      for (const mode of ["input", "output"] as const) {
        const emitted = emitType(schema, mode);
        expect(emitType(schema, mode)).toBe(emitted);
        expect(wellFormed(emitted)).toBe(true);
        expect(HIDDEN.test(emitted)).toBe(false);
        if (mode === "input") expect(emitted).not.toContain(": any");
      }
    });
  });

  it("builds a server file whose comments and braces stay closed for any tool list", () => {
    runFuzzSync("jsonSchemaEmitter.serverTypings", readFuzzConfig(), (rng) => {
      const tools = Array.from({ length: rng.range(0, 4) }, () => ({
        name: rng.pick(NAMES) || "t",
        description: mutateString(rng.pick(NASTY_TEXT), rng, NASTY_TEXT, 2_000),
        inputSchema: randomSchema(rng, 0),
        outputSchema: rng.bool() ? randomSchema(rng, 0) : undefined,
      }));
      const text = serverTypings(rng.pick(["linear", "google-drive", "a_b"]), {
        tools: tools as never,
        resources: rng.bool(),
      });
      expect(wellFormed(text)).toBe(true);
      expect(HIDDEN.test(text)).toBe(false);
    });
  });

  it("writes one bounded line per schema for any schema, recursive ones included", () => {
    runFuzzSync("codeModeTypings.compact", readFuzzConfig(), (rng) => {
      const schema = randomSchema(rng, 0) as never;
      const input = compactInput(schema, new Set());
      const result = compactResult(schema);
      for (const line of [input, result]) {
        expect(line).not.toMatch(/[\r\n]/);
        expect(line.length).toBeLessThan(20_000);
      }
      expect(compactInput(schema, new Set())).toBe(input);
      expect(compactResult(schema)).toBe(result);
    });
  });

  it("builds a turn note within budget, with no hidden text, for any tool list", () => {
    runFuzzSync("UpstreamMcpTypings.serverSignatures", readFuzzConfig(), (rng) => {
      const servers = Array.from({ length: rng.range(1, 3) }, (_, index) => {
        const tools = Array.from({ length: rng.range(0, 6) }, () => ({
          name: rng.pick(NAMES) || "t",
          description: mutateString(rng.pick(NASTY_TEXT), rng, NASTY_TEXT, 2_000),
          inputSchema: randomSchema(rng, 0),
          outputSchema: rng.bool() ? randomSchema(rng, 0) : undefined,
        }));
        return [
          `${rng.pick(["linear", "google-drive", "a_b"])}${index}`,
          rng.bool(0.8)
            ? { kind: "listed", listing: { tools, resources: false }, digest: "" }
            : { kind: "loading" },
        ] as never;
      });
      const signatures = serverSignatures(servers);
      expect(signatures.text.length).toBeLessThanOrEqual(12_000 + servers.length + 1);
      expect(HIDDEN.test(signatures.text)).toBe(false);
      for (const line of signatures.text.split("\n").filter((each) => each !== "")) {
        expect(line).toMatch(/^(mcp[.[]|  \S|Other servers:)/);
      }
      expect(mcpDocsNote("/docs", signatures)).toContain("/docs");
    });
  });

  it("keeps sanitized descriptions inside their comment", () => {
    runFuzzSync("jsonSchemaEmitter.sanitizeDescription", readFuzzConfig(), (rng) => {
      const text = mutateString(rng.pick(NASTY_TEXT), rng, NASTY_TEXT, 4_000);
      const clean = sanitizeDescription(text);
      expect(clean).not.toContain("*/");
      expect(HIDDEN.test(clean)).toBe(false);
      expect(Array.from(clean).length).toBeLessThanOrEqual(512);
      const comment = docComment(text, "  ");
      if (comment !== "") {
        expect(comment.match(/\*\//g)).toHaveLength(1);
        expect(comment.trimEnd().endsWith("*/")).toBe(true);
      }
    });
  });
});
