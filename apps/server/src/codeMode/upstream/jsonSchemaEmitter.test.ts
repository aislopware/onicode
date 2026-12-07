import { describe, expect, it } from "vite-plus/test";

import {
  docComment,
  emitType,
  inputIsOptional,
  propertyKey,
  sanitizeDescription,
} from "./jsonSchemaEmitter.ts";

describe("emitType", () => {
  it.each([
    ["string", { type: "string" }, "string"],
    ["integer", { type: "integer" }, "number"],
    ["nullable union", { type: ["string", "null"] }, "string | null"],
    ["OpenAPI nullable", { type: "number", nullable: true }, "number | null"],
    ["const", { const: "fixed" }, '"fixed"'],
    ["negative literal", { enum: [-1, 2] }, "(-1) | 2"],
    ["input enum is exact", { enum: ["open", "closed"] }, '"open" | "closed"'],
    ["array", { type: "array", items: { type: "string" } }, "ReadonlyArray<string>"],
    [
      "array of unions",
      { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
      "ReadonlyArray<string | number>",
    ],
    [
      "tuple",
      { type: "array", prefixItems: [{ type: "string" }], items: false },
      "readonly [string]",
    ],
    ["free object", { type: "object" }, "{ readonly [key: string]: unknown }"],
    [
      "closed empty object",
      { type: "object", additionalProperties: false },
      "{ readonly [key: string]: never }",
    ],
    [
      "no listed properties",
      { type: "object", properties: {} },
      "{ readonly [key: string]: never }",
    ],
    [
      "no listed properties but open",
      { type: "object", properties: {}, additionalProperties: true },
      "{ readonly [key: string]: unknown }",
    ],
    ["false schema", false, "never"],
    ["no schema", {}, "unknown"],
    ["unreadable", "not a schema", "unknown"],
    ["unknown $ref", { $ref: "https://example.com/schema" }, "unknown"],
  ])("input: %s", (_name, schema, expected) => {
    expect(emitType(schema, "input")).toBe(expected);
  });

  it("makes input objects exact and readonly, quoting keys that are not identifiers", () => {
    expect(
      emitType(
        {
          type: "object",
          properties: {
            team: { type: "string", description: "Team key." },
            "page-size": { type: "integer" },
          },
          required: ["team"],
        },
        "input",
      ),
    ).toBe(
      [
        "{",
        "  /** Team key. */",
        "  readonly team: string;",
        '  readonly "page-size"?: number;',
        "}",
      ].join("\n"),
    );
  });

  it("keeps listed input properties exact even where the schema allows more keys", () => {
    expect(
      emitType(
        { type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
        "input",
      ),
    ).toBe("{\n  readonly a?: string;\n}");
    expect(emitType({ type: "object", additionalProperties: { type: "number" } }, "input")).toBe(
      "{ readonly [key: string]: number }",
    );
  });

  it("opens output objects and string enums", () => {
    expect(
      emitType(
        {
          type: "object",
          properties: { state: { enum: ["open", "closed"] } },
          required: ["state"],
        },
        "output",
      ),
    ).toBe('{\n  state: "open" | "closed" | (string & {});\n} & { [key: string]: any }');
    expect(emitType({ type: "array", items: { type: "object" } }, "output")).toBe(
      "Array<{ [key: string]: any }>",
    );
  });

  it("parenthesizes an open output object inside a union", () => {
    expect(
      emitType(
        { anyOf: [{ type: "object", properties: { a: { type: "number" } } }, { type: "null" }] },
        "output",
      ),
    ).toBe("({\n  a?: number;\n} & { [key: string]: any }) | null");
  });

  it("resolves local $refs and turns a cycle into unknown", () => {
    const schema = {
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: {
        Node: {
          type: "object",
          properties: {
            name: { type: "string" },
            children: { type: "array", items: { $ref: "#/$defs/Node" } },
          },
          required: ["name"],
        },
      },
    };
    expect(emitType(schema, "input")).toBe(
      [
        "{",
        "  readonly root: {",
        "    readonly name: string;",
        "    readonly children?: ReadonlyArray<unknown>;",
        "  };",
        "}",
      ].join("\n"),
    );
    expect(emitType({ $ref: "#" }, "input")).toBe("unknown");
  });

  it("intersects allOf and drops unknown members", () => {
    expect(emitType({ allOf: [{ type: "string" }, {}] }, "input")).toBe("string");
  });

  it("degrades a schema deeper than the limit to unknown", () => {
    let schema: object = { type: "string" };
    for (let level = 0; level < 20; level += 1) {
      schema = { type: "object", properties: { next: schema }, required: ["next"] };
    }
    const emitted = emitType(schema, "input");
    expect(emitted).toContain("readonly next: unknown;");
    expect(emitted).not.toContain("string");
    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
          `p${index}`,
          { type: "string", description: "d".repeat(300) },
        ]),
      ),
    };
    expect(emitType(wide, "input")).toBe("unknown");
    expect(emitType({ type: "array", items: wide }, "output")).toBe("Array<unknown>");
  });
});

describe("descriptions", () => {
  it("strips hidden characters and comment ends, and caps the length", () => {
    expect(sanitizeDescription("a\u202Eb\u{E0041}c */ d\u200B")).toBe("abc * / d");
    expect(sanitizeDescription("x\uDB40\u200B\uDC7Fy *\u200B/")).toBe("xy * /");
    expect(
      sanitizeDescription(
        "a\u00AD\u034F\u115F\u1160\u180E\u3164\uFE00\uFE0F\uFFA0\u{E0100}\u{E01EF}b",
      ),
    ).toBe("ab");
    const long = sanitizeDescription("x".repeat(600));
    expect(Array.from(long)).toHaveLength(512);
    expect(long.endsWith("…")).toBe(true);
  });

  it("writes one-line and multi-line doc comments", () => {
    expect(docComment("One line.", "  ")).toBe("  /** One line. */\n");
    expect(docComment("First.\r\n\r\nSecond.", "")).toBe("/**\n * First.\n *\n * Second.\n */\n");
    expect(docComment("\u202E", "")).toBe("");
    expect(docComment(42, "")).toBe("");
  });
});

describe("names", () => {
  it.each([
    ["list_issues", "list_issues"],
    ["$resources", "$resources"],
    ["list-issues", '"list-issues"'],
    ["a.b/c", '"a.b/c"'],
    ["9lives", '"9lives"'],
    ["a\u{E0100}\u00ADb", '"a\\udb40\\udd00\\u00adb"'],
  ])("%s", (name, key) => {
    expect(propertyKey(name)).toBe(key);
  });

  it("knows when the arguments can be left out", () => {
    expect(inputIsOptional({ type: "object", properties: {} })).toBe(true);
    expect(inputIsOptional({ type: "object", required: ["a"] })).toBe(false);
  });
});
