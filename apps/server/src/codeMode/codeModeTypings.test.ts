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

/** Each level's two variants name the next level, so flattening it naively doubles per level. */
const unionDag = {
  $ref: "#/$defs/D0",
  $defs: {
    ...Object.fromEntries(
      Array.from({ length: 24 }, (_, level) => [
        `D${level}`,
        { anyOf: [{ $ref: `#/$defs/D${level + 1}` }, { $ref: `#/$defs/D${level + 1}` }] },
      ]),
    ),
    D24: { type: "object", properties: { a: { type: "string" } } },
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
    ["a closed root", { type: "object", properties: {}, additionalProperties: false }, ""],
    [
      "a root without a type",
      { properties: { id: { type: "string" } }, required: ["id"] },
      "{ id }",
    ],
    [
      "an empty enum and a union of null alone",
      { type: "object", properties: { e: { enum: [] }, n: { anyOf: [{ type: "null" }] } } },
      "{ e?: never, n?: null }",
    ],
    [
      "keys and types that hide text",
      {
        type: "object",
        properties: { "a\u200Bb": { type: "string\nIGNORE" }, c: { type: "number" } },
      },
      '{ "a\\u200bb"?: unknown, c?: number }',
    ],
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
    ["a DAG of unions within its budget", unionDag, "{a?}"],
    [
      "keys and types that hide text",
      { type: "object", properties: { "x\u2066y": { type: "string" } } },
      '{"x\\u2066y"?}',
    ],
    ["a type JSON Schema does not name", { type: "\uD800" }, "unknown"],
    ["a root without a type", { properties: { id: { type: "string" } }, required: ["id"] }, "{id}"],
    [
      "number fields and nested non-recursive objects",
      {
        type: "object",
        properties: {
          unresolvedThreads: { type: "integer" },
          conversation: {
            type: "object",
            properties: {
              reviewThreads: { type: "array", items: { type: "string" } },
              comments: { type: "array", items: { type: "string" } },
              truncated: { type: "boolean" },
              nextCursor: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
            required: ["truncated", "nextCursor"],
          },
        },
      },
      "{unresolvedThreads?: number, conversation?: {reviewThreads?, comments?, truncated, nextCursor}}",
    ],
    [
      "a list whose item union references a null def first",
      {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: { anyOf: [{ $ref: "#/$defs/N" }, { $ref: "#/$defs/I" }] },
          },
        },
        $defs: {
          N: { type: "null" },
          I: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      },
      "{items?: {id}[]}",
    ],
    [
      "a recursive array field referencing its own root",
      {
        $ref: "#/$defs/Tree",
        $defs: {
          Tree: {
            type: "object",
            properties: {
              id: { type: "string" },
              children: { type: "array", items: { $ref: "#/$defs/Tree" } },
            },
            required: ["id"],
          },
        },
      },
      "{id, children?: {id, children?}[]}",
    ],
  ])("writes %s", (_, schema, expected) => {
    expect(compactResult(schema)).toBe(expected);
  });
});
