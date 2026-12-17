import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { extractJsonObject, fromLenientJson } from "./schemaJson.ts";

const decodeLenientJson = Schema.decodeUnknownSync(fromLenientJson(Schema.Unknown));

describe("schemaJson helpers", () => {
  it("extracts a balanced JSON object from surrounding text", () => {
    expect(
      extractJsonObject(`Sure, here is the JSON:
\`\`\`json
{
  "subject": "Update README",
  "body": ""
}
\`\`\`
Done.`),
    ).toBe(`{
  "subject": "Update README",
  "body": ""
}`);
    expect(
      extractJsonObject('Here is the JSON for {subject}:\n{"subject":"fix(web): ok","body":""}'),
    ).toBe('{"subject":"fix(web): ok","body":""}');
    expect(extractJsonObject('Use the "{key}" placeholder, then {"subject":"x"}')).toBe(
      '{"subject":"x"}',
    );
    expect(extractJsonObject('Use the "{" placeholder, then {"subject":"x"}')).toBe(
      '{"subject":"x"}',
    );
    expect(extractJsonObject('Use the "{" placeholder, then {"subject":"x","body":"}"}')).toBe(
      '{"subject":"x","body":"}"}',
    );
    expect(extractJsonObject('Wrap with "{" then {"subject":"x","body":"a \\"b\\" c"}')).toBe(
      '{"subject":"x","body":"a \\"b\\" c"}',
    );
    expect(extractJsonObject('The 5" screen: {"subject":"x","body":"{}"}')).toBe(
      '{"subject":"x","body":"{}"}',
    );
    expect(
      extractJsonObject('The options object stays {}.\n{"subject":"fix(web): ok","body":""}'),
    ).toBe('{"subject":"fix(web): ok","body":""}');
    expect(extractJsonObject("loaded nvm {default}\n{oops} {")).toBe("{default}");
  });

  it("ignores braces inside strings while finding the object boundary", () => {
    expect(
      extractJsonObject('prefix {"message":"literal } brace","nested":{"ok":true}} suffix'),
    ).toBe('{"message":"literal } brace","nested":{"ok":true}}');
  });

  it.each(["\n", "\r\n"])("decodes comments and trailing commas with %j line endings", (eol) => {
    expect(
      decodeLenientJson(
        `{
        // Comments are valid in settings files.
        "enabled": /* See "https://example.com/config" // still in the block */ true,
        "values": [1, 2,],
      }`.replaceAll("\n", eol),
      ),
    ).toEqual({
      enabled: true,
      values: [1, 2],
    });
  });

  it("preserves comment markers and commas before brackets inside string values", () => {
    expect(decodeLenientJson('"1/* https://example.com */2"')).toBe("1/* https://example.com */2");
    expect(decodeLenientJson('{"note":"a,]"}')).toEqual({ note: "a,]" });
    expect(decodeLenientJson('{"list":["x,}"]}')).toEqual({ list: ["x,}"] });
    expect(decodeLenientJson('{"values":[1, 2,],}')).toEqual({ values: [1, 2] });
  });

  it("preserves original line and column offsets after comments and multi-line trailing commas without leaking snippets", () => {
    const broken = [
      "{",
      "  // header comment",
      '  "a": [',
      "    1,",
      "  ], /* multi-line",
      "     block comment */",
      '  "b": 1 "c": 2',
      "}",
    ].join("\n");
    let message = "";
    try {
      decodeLenientJson(broken);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("line 7 column 10");

    for (const payload of [
      `{"apiKey": "super-secret-token", "bad": @@@}`,
      `@super-secret-token${"x".repeat(80)}`,
      `{"pad": "${"a".repeat(60)}", "secret": "top-secret-val", "bad": @@@, "tail": "${"b".repeat(60)}"}`,
      `{"pad": "${"a".repeat(60)}", "secret": "end-secret-val", "bad": @@@}`,
    ]) {
      let tokenErr = "";
      try {
        decodeLenientJson(payload);
      } catch (error) {
        tokenErr = String(error);
      }
      expect(tokenErr).not.toContain("secret");
      expect(tokenErr).not.toContain("...");
      expect(tokenErr).toContain("is not valid JSON");
    }
  });
});
