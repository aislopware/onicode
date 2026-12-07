import { describe, expect, it } from "vite-plus/test";

import { compactInput, compactResult } from "./codeModeTypings.ts";

type Row = readonly [name: string, schema: Parameters<typeof compactResult>[0], expected: string];

const anyJson = {
  $defs: {
    J: {
      anyOf: [
        { type: "string" },
        { type: "array", items: { $ref: "#/$defs/J" } },
        { type: "object", additionalProperties: { $ref: "#/$defs/J" } },
      ],
    },
  },
};
const node = {
  $ref: "#/definitions/Node",
  definitions: {
    Node: {
      type: "object",
      properties: { name: { type: "string" }, child: { $ref: "#/definitions/Node" } },
      required: ["name"],
    },
  },
};

describe("compactInput", () => {
  it.each<Row>([
    [
      "a recursive any-JSON value",
      {
        type: "object",
        properties: { value: { $ref: "#/$defs/J" } },
        required: ["value"],
        ...anyJson,
      },
      "{ value: string | unknown[] | object }",
    ],
    ["a self-referencing root", node, "{ name, child?: { name, child?: {…} } }"],
    [
      "a single-member allOf",
      {
        type: "object",
        properties: { when: { allOf: [{ $ref: "#/$defs/D" }], description: "x" } },
        $defs: { D: { type: "string", format: "date" } },
      },
      "{ when? }",
    ],
    [
      "type arrays",
      {
        type: "object",
        properties: { limit: { type: ["integer", "null"] }, tag: { type: ["string", "number"] } },
      },
      "{ limit?: number, tag?: string | number }",
    ],
    [
      "a long enum",
      {
        type: "object",
        properties: { c: { enum: Array.from({ length: 20 }, (_, i) => `v${i}`) } },
        required: ["c"],
      },
      `{ c: ${Array.from({ length: 16 }, (_, i) => `"v${i}"`).join(" | ")} | … }`,
    ],
    [
      "empty schemas",
      { type: "object", properties: { data: {}, note: { description: "free" } } },
      "{ data?, note? }",
    ],
    [
      "a ref to any JSON pointer",
      { type: "object", properties: { a: { $ref: "#/properties/b" }, b: { type: "boolean" } } },
      "{ a?: boolean, b?: boolean }",
    ],
    ["a missing ref", { type: "object", properties: { a: { $ref: "#/nope" } } }, "{ a? }"],
    ["a tool without arguments", { type: "object" }, ""],
    ["an open root", { type: "object", additionalProperties: true }, "args"],
  ])("writes %s", (_, schema, expected) => {
    expect(compactInput(schema, new Set())).toBe(expected);
  });
});

describe("compactResult", () => {
  it.each<Row>([
    ["a self-referencing root", node, "{name, child?}"],
    [
      "a nullable list of refs",
      {
        type: "object",
        properties: {
          items: { anyOf: [{ type: "array", items: { $ref: "#/$defs/I" } }, { type: "null" }] },
          next: { type: "string" },
        },
        required: ["items"],
        $defs: {
          I: {
            type: "object",
            properties: { id: { type: "string" }, title: { type: "string" } },
            required: ["id"],
          },
        },
      },
      "{items: {id, title?}[], next?}",
    ],
    [
      "a union that names itself",
      {
        $ref: "#/$defs/U",
        $defs: {
          U: {
            anyOf: [
              { $ref: "#/$defs/U" },
              { type: "object", properties: { ok: { type: "boolean" } } },
            ],
          },
        },
      },
      "{ok?}",
    ],
  ])("writes %s", (_, schema, expected) => {
    expect(compactResult(schema)).toBe(expected);
  });
});
