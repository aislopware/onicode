import { describe, expect, it } from "vite-plus/test";

import { CODE_MODE_JSON_DIAGNOSTICS } from "./codeModeJsonDiagnostics.ts";

interface DiagnosticsHarness {
  readonly locateJsonError: (s: string) => {
    readonly offset: number;
    readonly line: number;
    readonly col: number;
    readonly reason: string;
    readonly diagnosis: string;
    readonly stack: ReadonlyArray<string>;
  } | null;
  readonly diagnoseJsonParseFailure: (
    input: unknown,
    context?: string,
  ) => { readonly message: string; readonly diagnosis: string } | null;
  readonly describeThrownError: (
    error: unknown,
    api: Record<string, unknown>,
    isScriptFrame: (line: string) => boolean,
  ) => {
    readonly kind: "threw";
    readonly name: string;
    readonly message: string;
    readonly stack: string;
    readonly stderr?: string;
    readonly stdout?: string;
    readonly diagnosis?: string;
  };
  readonly JSON_DIAGNOSIS_KEY: symbol;
}

const harness = new Function(
  `${CODE_MODE_JSON_DIAGNOSTICS}\nreturn { locateJsonError, diagnoseJsonParseFailure, describeThrownError, JSON_DIAGNOSIS_KEY };`,
)() as DiagnosticsHarness;

describe("codeModeJsonDiagnostics", () => {
  describe("locateJsonError", () => {
    it("returns null for valid RFC 8259 JSON values", () => {
      for (const valid of [
        "{}",
        "[]",
        "null",
        "true",
        "false",
        "0",
        "-123.45e+6",
        '"hello\\n\\u0041\\/"',
        '{"a":[1,2,{"b":true,"c":null,"d":"🎉"}]}',
        '  \n\t { "ok": 1 } \r\n ',
      ]) {
        expect(harness.locateJsonError(valid), valid).toBeNull();
      }
    });

    it("diagnoses common agent/upstream failure shapes with exact offsets", () => {
      const spill = harness.locateJsonError('[ok · 1.20 s · exec-123]\n{"a": 1}');
      expect(spill?.diagnosis).toBe("spill_header");
      expect(spill?.reason).toContain(".value.json");

      const html = harness.locateJsonError("  <!DOCTYPE html><html>502</html>");
      expect(html?.diagnosis).toBe("html");
      expect(html?.offset).toBe(2);

      const fence = harness.locateJsonError('```json\n{"a": 1}\n```');
      expect(fence?.diagnosis).toBe("fence");

      const comment = harness.locateJsonError('{\n  // comment\n  "a": 1\n}');
      expect(comment?.diagnosis).toBe("comment");
      expect(comment?.line).toBe(2);

      const trailing = harness.locateJsonError('{"a": 1, "b": 2,}');
      expect(trailing?.diagnosis).toBe("trailing_comma");
      expect(trailing?.col).toBe(17);

      const single = harness.locateJsonError("{'a': 1}");
      expect(single?.diagnosis).toBe("single_quote");

      const py = harness.locateJsonError('{"ok": True}');
      expect(py?.diagnosis).toBe("python_literal");

      const jsonl = harness.locateJsonError('{"a":1}\n{"b":2}\n');
      expect(jsonl?.diagnosis).toBe("jsonl");
      expect(jsonl?.line).toBe(2);

      const empty = harness.locateJsonError("   ");
      expect(empty?.diagnosis).toBe("empty");

      const plain = harness.locateJsonError("Error: upstream gateway timed out");
      expect(plain?.diagnosis).toBe("plain_text");

      const truncMarker = harness.locateJsonError(
        "[Cut at 20,000 of 50,000 chars. Read resource for full payload.]",
      );
      expect(truncMarker?.diagnosis).toBe("truncated_marker");

      const trailingTrunc = harness.locateJsonError(
        '{"ok":true}\n… 420 characters (12 lines) cut; full output: /tmp/out.log',
      );
      expect(trailingTrunc?.diagnosis).toBe("truncated_marker");

      const midObjectTrunc = harness.locateJsonError(
        '{"a":1,\n… 420 characters (12 lines) cut; full output: /tmp/out.log',
      );
      expect(midObjectTrunc?.diagnosis).toBe("truncated_marker");

      const undef = harness.diagnoseJsonParseFailure(undefined);
      expect(undef?.diagnosis).toBe("undefined_input");
    });

    it("reports raw newline inside string accurately instead of JSC's misleading unterminated string", () => {
      const loc = harness.locateJsonError('{"a": "line1\nline2"}');
      expect(loc).not.toBeNull();
      expect(loc!.reason).toContain("unescaped control character newline");
      expect(loc!.line).toBe(1);
      expect(loc!.col).toBe(13);
    });

    it("diagnoses mid-string truncation with container depth and tail notice", () => {
      const truncated =
        '{"status":200,"body":{"items":[{"desc":"' +
        "a".repeat(300) +
        "… [read jm360://results/res_abc. Narrower arguments give a shorter answer.]";
      const diag = harness.diagnoseJsonParseFailure(truncated);
      expect(diag).not.toBeNull();
      expect(diag!.diagnosis).toBe("truncated");
      expect(diag!.message).toContain("4 levels deep ({ { [ {)");
      expect(diag!.message).toContain("jm360://results/res_abc");
      expect(diag!.message.length).toBeLessThanOrEqual(650);

      // Missing values or mismatched closers are not misclassified as trailing commas.
      expect(harness.locateJsonError('{"a": }')?.diagnosis).toBe("other");
      expect(harness.locateJsonError("[1, }")?.diagnosis).toBe("other");
      expect(harness.locateJsonError("]")?.diagnosis).toBe("other");
      expect(harness.locateJsonError("[1, 2,]")?.diagnosis).toBe("trailing_comma");
    });

    it("detects already-parsed objects and binary buffers without coercing to [object Object]", () => {
      const objDiag = harness.diagnoseJsonParseFailure({ status: 200, body: {} });
      expect(objDiag?.diagnosis).toBe("already_parsed");
      expect(objDiag?.message).toContain("already a parsed object");
      expect(objDiag?.message).toContain("keys=status,body");

      const bytesDiag = harness.diagnoseJsonParseFailure(new Uint8Array([123, 125]));
      expect(bytesDiag?.message).toContain("Uint8Array");
    });

    it("never splits surrogate pairs in the error window", () => {
      const input = `{"a":"${"🎉".repeat(60)}", bad: 1}`;
      const diag = harness.diagnoseJsonParseFailure(input);
      expect(diag).not.toBeNull();
      // Well-formed UTF-16: no lone surrogates
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          diag!.message,
        ),
      ).toBe(false);
    });

    it("returns null when input is valid JSON so reviver errors are preserved", () => {
      expect(harness.diagnoseJsonParseFailure('{"ok": true}')).toBeNull();
    });
  });

  describe("describeThrownError", () => {
    const keepAll = () => true;

    it("enriches ShellError with bounded stderr/stdout", () => {
      const err = Object.assign(new Error("Failed with exit code 1"), {
        name: "ShellError",
        exitCode: 1,
        stderr: Buffer.from("fatal: not a git repository\n"),
        stdout: Buffer.from(""),
      });
      const described = harness.describeThrownError(err, {}, keepAll);
      expect(described.stderr).toBe("fatal: not a git repository");
      expect(described.stdout).toBeUndefined();
    });

    it("lists inner errors for AggregateError and follows Error.cause without cycling", () => {
      const root = new Error("root cause");
      const inner1 = new Error("first failure");
      const agg = new AggregateError([inner1, new TypeError("second failure")], "");
      Object.defineProperty(agg, "cause", { value: root });
      Object.defineProperty(root, "cause", { value: agg });

      const described = harness.describeThrownError(agg, {}, keepAll);
      expect(described.message).toBe("2 errors");
      expect(described.stack).toContain("[0] Error: first failure");
      expect(described.stack).toContain("[1] TypeError: second failure");
      expect(described.stack).toContain("caused by: Error: root cause");
    });

    it("appends fetch/system path metadata and namespace typo hints without a Proxy", () => {
      const fetchErr = Object.assign(new Error("Unable to connect"), {
        code: "ConnectionRefused",
        path: "http://127.0.0.1:9333/json/version",
      });
      const f = harness.describeThrownError(fetchErr, {}, keepAll);
      expect(f.stack).toContain("code=ConnectionRefused");
      expect(f.stack).toContain("path=http://127.0.0.1:9333/json/version");

      const api = {
        oni: { pullRequests: { read: () => {}, list: () => {}, watch: () => {} } },
      };
      const typo = new TypeError("oni.pullRequests.reed is not a function");
      const t = harness.describeThrownError(typo, api, keepAll);
      expect(t.stack).toContain("did you mean oni.pullRequests.read?");
      expect(t.stack).toContain("oni.pullRequests has: read, list, watch");

      // Destructured namespace typo
      const destructured = new TypeError("pullRequests.watc is not a function");
      const d = harness.describeThrownError(destructured, api, keepAll);
      expect(d.stack).toContain("did you mean oni.pullRequests.watch?");
    });

    it("filters native/empty frames like (:0) and (unknown)", () => {
      const err = new SyntaxError("JSON Parse error: bad");
      err.stack =
        "SyntaxError: JSON Parse error: bad\n    at <parse> (:0)\n    at parse (unknown)\n    at run (script.ts:4:12)";
      const described = harness.describeThrownError(err, {}, keepAll);
      expect(described.stack).not.toContain("(:0)");
      expect(described.stack).not.toContain("(unknown)");
      expect(described.stack).toContain("at run (script.ts:4:12)");
    });
  });
});
