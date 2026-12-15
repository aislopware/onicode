/**
 * Self-contained JS injected into `codeModePreload.ts`: catch-path RFC 8259 JSON error locator
 * (strict, never repairs) and enriched `describeThrownError` (ShellError, AggregateError, cause, typos).
 */
export const CODE_MODE_JSON_DIAGNOSTICS = String.raw`
const JSON_DIAGNOSIS_KEY = Symbol("onicode.jsonDiagnosis");

const safeSlice = (s, start, end) => {
  let a = Math.max(0, start);
  let b = Math.min(s.length, end);
  if (a > 0 && a < s.length) {
    const c = s.charCodeAt(a);
    if (c >= 0xdc00 && c <= 0xdfff) a++;
  }
  if (b > a && b < s.length) {
    const c = s.charCodeAt(b - 1);
    if (c >= 0xd800 && c <= 0xdbff) b--;
  }
  return s.slice(a, b);
};

const escapeVisible = (s) => {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) out += "\\n";
    else if (c === 13) out += "\\r";
    else if (c === 9) out += "\\t";
    else if (c < 32) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += s[i];
  }
  return out;
};

const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13;
const isDigit = (c) => c >= 48 && c <= 57;
const isHex = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

const lineColAt = (s, offset) => {
  const end = Math.min(offset, s.length);
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < end; i++) {
    if (s.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: end - lastNl };
};

const readWord = (s, pos) => {
  let end = pos;
  while (end < s.length) {
    const c = s.charCodeAt(end);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36) end++;
    else break;
  }
  return s.slice(pos, end);
};

const stackSummary = (stack) => {
  if (stack.length === 0) return "";
  const shown = stack.length <= 6 ? stack.join(" ") : stack.slice(0, 3).join(" ") + " … " + stack.slice(-2).join(" ");
  return stack.length + " level" + (stack.length === 1 ? "" : "s") + " deep (" + shown + ")";
};

const SPILL_HEADER_RE = /^\[(?:ok|error|exit \d+|timed out|stopped|running) · /;

/**
 * Strict iterative RFC 8259 scanner. Returns null when valid JSON, or a diagnosis object at the
 * exact first syntax error. Never repairs or returns parsed values.
 */
const locateJsonError = (s) => {
  const len = s.length;
  let i = 0;
  const fail = (offset, reason, diagnosis, stack) => {
    const pos = lineColAt(s, offset);
    return { offset, line: pos.line, col: pos.col, reason, diagnosis, stack: stack ? stack.slice() : [] };
  };

  if (len === 0) return fail(0, "empty input", "empty");
  if (s.charCodeAt(0) === 0xfeff) return fail(0, "leading UTF-8 BOM (\\uFEFF); strip BOM before parsing", "other");
  if (SPILL_HEADER_RE.test(s)) {
    return fail(0, "input starts with a run_code output header (read its .value.json file or strip line 1)", "spill_header");
  }

  const skipWs = () => { while (i < len && isWs(s.charCodeAt(i))) i++; };
  skipWs();
  if (i >= len) return fail(0, "empty (whitespace-only) input", "empty");

  const first = s.charCodeAt(i);
  if (first === 60) return fail(i, "input starts with '<' (HTML/XML, not JSON)", "html");
  if (first === 96 && s.charCodeAt(i + 1) === 96 && s.charCodeAt(i + 2) === 96) {
    return fail(i, "input starts with a Markdown code fence (strip the fence before parsing)", "fence");
  }

  // Iterative state machine: stack entries are '{' or '['; expect states:
  // 'val' (expect any JSON value), 'key_or_end' (after '{'), 'key' (after ',' in obj),
  // 'colon' (after key), 'obj_sep' (after obj value), 'arr_val_or_end' (after '['), 'arr_sep' (after arr value)
  const stack = [];
  let state = "val";

  const checkComment = () => {
    if (s.charCodeAt(i) === 47 && i + 1 < len) {
      const next = s.charCodeAt(i + 1);
      if (next === 47 || next === 42) {
        return fail(i, "JSON does not allow comments (JSONC)", "comment", stack);
      }
    }
    return null;
  };

  const scanString = () => {
    const open = i;
    i++; // skip opening '"'
    while (i < len) {
      const c = s.charCodeAt(i);
      if (c === 34) { i++; return null; }
      if (c === 92) {
        i++;
        if (i >= len) {
          return fail(
            len,
            "unterminated escape in string opened at offset " + open + (stack.length ? ", " + stackSummary(stack) : "") + "; input looks cut off",
            "truncated",
            stack,
          );
        }
        const esc = s.charCodeAt(i);
        if (esc === 34 || esc === 92 || esc === 47 || esc === 98 || esc === 102 || esc === 110 || esc === 114 || esc === 116) {
          i++;
          continue;
        }
        if (esc === 117) {
          if (i + 4 >= len) {
            return fail(i - 1, "incomplete \\uXXXX escape at end of input", "truncated", stack);
          }
          for (let k = 1; k <= 4; k++) {
            if (!isHex(s.charCodeAt(i + k))) {
              return fail(i - 1, "invalid unicode escape '" + escapeVisible(s.slice(i - 1, i + 5)) + "'", "other", stack);
            }
          }
          i += 5;
          continue;
        }
        return fail(i - 1, "invalid escape sequence '\\" + escapeVisible(s[i]) + "' in string", "other", stack);
      }
      if (c < 32) {
        const label = c === 10 ? "newline (\\n)" : c === 13 ? "carriage return (\\r)" : c === 9 ? "tab (\\t)" : "0x" + c.toString(16).padStart(2, "0");
        return fail(i, "unescaped control character " + label + " inside string", "other", stack);
      }
      i++;
    }
    return fail(
      len,
      "unterminated string opened at offset " + open + (stack.length ? ", " + stackSummary(stack) : "") + "; input looks cut off",
      "truncated",
      stack,
    );
  };

  const scanNumber = () => {
    const start = i;
    if (s.charCodeAt(i) === 45) {
      i++;
      if (i >= len || !isDigit(s.charCodeAt(i))) {
        if (s.startsWith("Infinity", i)) return fail(start, "non-JSON literal '-Infinity'", "other", stack);
        return fail(i, "expected digit after '-'", "other", stack);
      }
    }
    if (s.charCodeAt(i) === 48) {
      i++;
      if (i < len && isDigit(s.charCodeAt(i))) {
        return fail(start, "leading zeros are not allowed in JSON numbers", "other", stack);
      }
    } else if (isDigit(s.charCodeAt(i))) {
      while (i < len && isDigit(s.charCodeAt(i))) i++;
    } else {
      return fail(i, "invalid number", "other", stack);
    }
    if (i < len && s.charCodeAt(i) === 46) {
      i++;
      if (i >= len || !isDigit(s.charCodeAt(i))) {
        return fail(i, "expected digit after decimal point", i >= len ? "truncated" : "other", stack);
      }
      while (i < len && isDigit(s.charCodeAt(i))) i++;
    }
    if (i < len && (s.charCodeAt(i) === 101 || s.charCodeAt(i) === 69)) {
      i++;
      if (i < len && (s.charCodeAt(i) === 43 || s.charCodeAt(i) === 45)) i++;
      if (i >= len || !isDigit(s.charCodeAt(i))) {
        return fail(i, "expected digit in number exponent", i >= len ? "truncated" : "other", stack);
      }
      while (i < len && isDigit(s.charCodeAt(i))) i++;
    }
    return null;
  };

  const afterValue = () => {
    if (stack.length === 0) state = "done";
    else state = stack[stack.length - 1] === "{" ? "obj_sep" : "arr_sep";
  };

  const TRUNCATION_MARKER_RE = /^(?:\[Cut at [\d,]+ of [\d,]+|…\s*[\d,]+\s+characters?\s+(?:\([\d,]+\s+lines?\)\s+)?cut\b)/i;

  const checkTruncationMarker = () => {
    const rest = s.slice(i, i + 96);
    if (TRUNCATION_MARKER_RE.test(rest)) {
      return fail(
        i,
        "input contains a truncation marker; read the full output file or resource instead of parsing the truncated preview",
        "truncated_marker",
        stack,
      );
    }
    return null;
  };

  const unexpectedValue = (afterArrayComma) => {
    const cm = checkComment();
    if (cm) return cm;
    const tm = checkTruncationMarker();
    if (tm) return tm;
    const c = s.charCodeAt(i);
    if (c === 39) return fail(i, "JSON strings require double quotes, not single quotes", "single_quote", stack);
    if (afterArrayComma && c === 93) return fail(i, "trailing comma before ']'", "trailing_comma", stack);
    if (c === 93 || c === 125) return fail(i, "unexpected '" + s[i] + "' where a JSON value was expected", "other", stack);
    if (c === 46) return fail(i, "JSON numbers require a leading zero before '.'", "other", stack);
    const word = readWord(s, i);
    if (word === "True" || word === "False" || word === "None") {
      return fail(i, "Python literal '" + word + "' (JSON uses true/false/null)", "python_literal", stack);
    }
    if (word === "NaN" || word === "Infinity" || word === "undefined") {
      return fail(i, "non-JSON JavaScript literal '" + word + "'", "other", stack);
    }
    if (word.length > 0) {
      if (stack.length === 0) {
        return fail(i, "plain text starting with '" + word + "' (not JSON)", "plain_text", stack);
      }
      return fail(i, "unexpected token '" + word + "'", "other", stack);
    }
    return fail(i, "unexpected character '" + escapeVisible(s[i]) + "'", "other", stack);
  };

  while (state !== "done") {
    skipWs();
    if (i >= len) {
      return fail(
        len,
        "unexpected end of input" + (stack.length ? " inside " + stackSummary(stack) : "") + "; input looks cut off",
        "truncated",
        stack,
      );
    }
    const cm = checkComment();
    if (cm) return cm;
    const c = s.charCodeAt(i);

    if (state === "key_or_end") {
      if (c === 125) { i++; stack.pop(); afterValue(); continue; }
      state = "key";
    }
    if (state === "key") {
      if (c === 34) {
        const err = scanString();
        if (err) return err;
        state = "colon";
        continue;
      }
      if (c === 125) return fail(i, "trailing comma before '}'", "trailing_comma", stack);
      if (c === 39) return fail(i, "object keys require double quotes, not single quotes", "single_quote", stack);
      const word = readWord(s, i);
      if (word.length > 0) return fail(i, "unquoted object key '" + word + "' (JSON keys must be double-quoted)", "other", stack);
      return fail(i, "expected double-quoted object key, got '" + escapeVisible(s[i]) + "'", "other", stack);
    }
    if (state === "colon") {
      if (c !== 58) return fail(i, "expected ':' after object key, got '" + escapeVisible(s[i]) + "'", "other", stack);
      i++;
      state = "val";
      continue;
    }
    if (state === "obj_sep") {
      if (c === 44) { i++; state = "key"; continue; }
      if (c === 125) { i++; stack.pop(); afterValue(); continue; }
      return fail(i, "expected ',' or '}' in object, got '" + escapeVisible(s[i]) + "'", "other", stack);
    }
    if (state === "arr_val_or_end") {
      if (c === 93) { i++; stack.pop(); afterValue(); continue; }
      state = "val";
    }
    if (state === "arr_sep") {
      if (c === 44) { i++; state = "arr_val"; continue; }
      if (c === 93) { i++; stack.pop(); afterValue(); continue; }
      return fail(i, "expected ',' or ']' in array, got '" + escapeVisible(s[i]) + "'", "other", stack);
    }

    // state === "val" or "arr_val" (value after array comma)
    const tm = checkTruncationMarker();
    if (tm) return tm;
    const afterArrayComma = state === "arr_val";
    if (c === 123) { i++; stack.push("{"); state = "key_or_end"; continue; }
    if (c === 91) { i++; stack.push("["); state = "arr_val_or_end"; continue; }
    if (c === 34) {
      const err = scanString();
      if (err) return err;
      afterValue();
      continue;
    }
    if (c === 45 || isDigit(c)) {
      const err = scanNumber();
      if (err) return err;
      afterValue();
      continue;
    }
    if (c === 116 || c === 102 || c === 110) {
      const lit = readWord(s, i);
      if (lit === "true" || lit === "false" || lit === "null") {
        i += lit.length;
        afterValue();
        continue;
      }
    }
    return unexpectedValue(afterArrayComma);
  }

  const endOfRoot = i;
  skipWs();
  if (i < len) {
    const cm = checkComment();
    if (cm) return cm;
    const tm = checkTruncationMarker();
    if (tm) return tm;
    const hasNewline = s.indexOf("\n", endOfRoot) !== -1 && s.indexOf("\n", endOfRoot) < i;
    const nextChar = s.charCodeAt(i);
    if (hasNewline && (nextChar === 123 || nextChar === 91)) {
      return fail(i, "extra JSON value after root value (JSON Lines? split by newline and parse each line)", "jsonl");
    }
    return fail(i, "unexpected trailing content after JSON value", "other");
  }
  return null;
};

const VALID_JSON_END_RE = /(?:\}|\]|"|\d|true|false|null)\s*$/;

const formatJsonWindow = (s, offset) => {
  const WINDOW = 120;
  let start = Math.max(0, offset - Math.floor(WINDOW / 2));
  let end = Math.min(s.length, start + WINDOW);
  if (end - start < WINDOW) start = Math.max(0, end - WINDOW);
  const lead = start > 0 ? "…" : "";
  const trail = end < s.length ? "…" : "";
  const before = escapeVisible(safeSlice(s, start, offset));
  const after = escapeVisible(safeSlice(s, offset, end));
  const snippet = lead + before + after + trail;
  const caretCol = lead.length + before.length;
  return { snippet, caretCol, end };
};

const diagnoseJsonParseFailure = (input, context) => {
  const prefix = context ? context + ": " : "";
  if (input === undefined) {
    return { message: "JSON Parse error: " + prefix + "input is undefined (expected a JSON string)", diagnosis: "undefined_input" };
  }
  if (input !== null && typeof input === "object") {
    if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) {
      return {
        message: "JSON Parse error: " + prefix + "input is binary (" + (input.constructor?.name ?? "ArrayBuffer") + "); decode to UTF-8 text first",
        diagnosis: "other",
      };
    }
    const keys = Array.isArray(input)
      ? "length=" + input.length
      : "keys=" + Object.keys(input).slice(0, 8).join(",");
    return {
      message: "JSON Parse error: " + prefix + "input is already a parsed " + (Array.isArray(input) ? "Array" : "object") + " (" + keys + "); no JSON.parse needed",
      diagnosis: "already_parsed",
    };
  }
  const str = String(input);
  const loc = locateJsonError(str);
  if (loc === null) return null; // Valid JSON -> reviver threw; preserve original error.
  const lines = [
    "JSON Parse error: " + prefix + loc.reason,
    "  at line " + loc.line + ", col " + loc.col + " (offset " + loc.offset + " of " + str.length + " chars)",
  ];
  if (str.length > 0) {
    const win = formatJsonWindow(str, loc.offset);
    lines.push("  near: " + win.snippet);
    lines.push("        " + " ".repeat(win.caretCol) + "^");
    if (win.end < str.length - 8 && !VALID_JSON_END_RE.test(str.slice(-32))) {
      const tail = escapeVisible(safeSlice(str, str.length - 80, str.length));
      lines.push("  ends: …" + tail);
    }
  }
  const msg = lines.join("\n");
  return { message: msg.length <= 650 ? msg : msg.slice(0, 649) + "…", diagnosis: loc.diagnosis };
};

const makeDiagnosedJsonError = (origErr, input, context, callerFn) => {
  if (!(origErr instanceof SyntaxError)) return origErr;
  const diag = diagnoseJsonParseFailure(input, context);
  if (diag === null) return origErr;
  const err = new SyntaxError(diag.message);
  Object.defineProperty(err, JSON_DIAGNOSIS_KEY, { value: diag.diagnosis, enumerable: false });
  if (typeof Error.captureStackTrace === "function" && callerFn) {
    Error.captureStackTrace(err, callerFn);
  }
  return err;
};

const installJsonDiagnostics = () => {
  const nativeParse = JSON.parse;
  const wrappedParse = {
    parse(text, reviver) {
      try {
        return nativeParse(text, reviver);
      } catch (e) {
        throw makeDiagnosedJsonError(e, text, undefined, wrappedParse);
      }
    },
  }.parse;
  JSON.parse = wrappedParse;

  const parseBody = (text, ctx, fn) => {
    try {
      return nativeParse(text);
    } catch (e) {
      throw makeDiagnosedJsonError(e, text, ctx, fn);
    }
  };

  if (typeof Response !== "undefined" && Response.prototype && typeof Response.prototype.json === "function") {
    Response.prototype.json = async function json() {
      const text = await this.text();
      const ct = this.headers?.get?.("content-type")?.split(";")[0]?.trim() || "";
      const parts = ["HTTP " + this.status];
      if (ct) parts.push(ct);
      if (this.url) parts.push(this.url.length > 100 ? this.url.slice(0, 99) + "…" : this.url);
      return parseBody(text, "Response.json() [" + parts.join(", ") + "]", Response.prototype.json);
    };
  }
  if (typeof Request !== "undefined" && Request.prototype && typeof Request.prototype.json === "function") {
    Request.prototype.json = async function json() {
      const text = await this.text();
      const ctx = this.url ? "Request.json() [" + this.url.slice(0, 100) + "]" : "Request.json()";
      return parseBody(text, ctx, Request.prototype.json);
    };
  }
  if (typeof Blob !== "undefined" && Blob.prototype && typeof Blob.prototype.json === "function") {
    Blob.prototype.json = async function json() {
      const text = await this.text();
      const name = typeof this.name === "string" && this.name.length > 0 ? this.name : undefined;
      return parseBody(text, name ? "Bun.file(" + JSON.stringify(name) + ").json()" : "Blob.json()", Blob.prototype.json);
    };
  }
  if (typeof Bun !== "undefined" && typeof Bun.file === "function") {
    try {
      const sampleProto = Object.getPrototypeOf(Bun.file("__onicode_probe__"));
      if (sampleProto && sampleProto !== Blob.prototype && typeof sampleProto.json === "function") {
        sampleProto.json = async function json() {
          const text = await this.text();
          const name = typeof this.name === "string" && this.name.length > 0 ? this.name : undefined;
          return parseBody(text, name ? "Bun.file(" + JSON.stringify(name) + ").json()" : "BunFile.json()", sampleProto.json);
        };
      }
    } catch {}
  }
};

const isNativeOrEmptyFrame = (line) =>
  !line ||
  line.includes("(:0)") ||
  line.includes("(unknown)") ||
  line.includes("(native)") ||
  line.includes("at <parse>") ||
  line.includes("at parse (native");

const editDistance2 = (a, b) => {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + cost);
      diag = tmp;
      if (prev[j] < rowMin) rowMin = prev[j];
    }
    if (rowMin > 2) return 3;
  }
  return prev[b.length];
};

const ownAndProtoKeys = (obj) => {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return [];
  const keys = new Set(Object.keys(obj));
  const proto = Object.getPrototypeOf(obj);
  if (proto && proto !== Object.prototype && proto !== Function.prototype) {
    for (const k of Object.getOwnPropertyNames(proto)) {
      if (k !== "constructor" && !k.startsWith("_")) keys.add(k);
    }
  }
  return [...keys];
};

const namespaceTypoHint = (message, api) => {
  if (!api || typeof message !== "string") return undefined;
  const m =
    /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+) is not a function/.exec(message) ||
    /\(evaluating '([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)(?:\(|')/.exec(message);
  if (!m) return undefined;
  const parts = m[1].split(".");
  if (parts.length < 2) return undefined;
  const missing = parts[parts.length - 1];
  const parentParts = parts.slice(0, -1);
  let target = api[parentParts[0]];
  let label = parentParts[0];
  if (target === undefined && parentParts.length === 1) {
    // Support destructured namespace like const { pullRequests } = oni; pullRequests.get(...).
    const matches = [];
    for (const root of Object.keys(api)) {
      const v = api[root];
      if (v && typeof v === "object" && Object.hasOwn(v, parentParts[0])) {
        matches.push({ label: root + "." + parentParts[0], value: v[parentParts[0]] });
      }
    }
    if (matches.length === 1) {
      target = matches[0].value;
      label = matches[0].label;
    }
  } else {
    for (let k = 1; k < parentParts.length && target != null; k++) {
      target = target[parentParts[k]];
      label += "." + parentParts[k];
    }
  }
  if (target == null || typeof target !== "object") return undefined;
  const keys = ownAndProtoKeys(target);
  if (keys.length === 0 || keys.includes(missing)) return undefined;
  const lower = missing.toLowerCase();
  let best;
  let bestDist = 3;
  for (const k of keys) {
    const d = editDistance2(lower, k.toLowerCase());
    if (d < bestDist) { bestDist = d; best = k; }
  }
  const shown = keys.slice(0, 40).join(", ") + (keys.length > 40 ? ", …" : "");
  return (best ? "did you mean " + label + "." + best + "? " : "") + label + " has: " + shown;
};

const tailText = (bufOrStr, maxChars) => {
  if (bufOrStr === undefined || bufOrStr === null) return "";
  const text = typeof bufOrStr === "string"
    ? bufOrStr
    : typeof bufOrStr.toString === "function"
      ? bufOrStr.toString("utf8")
      : "";
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  return trimmed.length <= maxChars ? trimmed : "…" + safeSlice(trimmed, trimmed.length - maxChars, trimmed.length);
};

const firstFrameOf = (err, isScriptFrame) => {
  if (!err || typeof err !== "object" || typeof err.stack !== "string") return "";
  for (const line of err.stack.split("\n")) {
    if (/^\s+at /.test(line) && isScriptFrame(line) && !isNativeOrEmptyFrame(line)) {
      return line.trim();
    }
  }
  return "";
};

const describeThrownError = (e, api, isScriptFrame) => {
  let name = typeof e;
  let message = "";
  let stackLines = [];
  let stderr;
  let stdout;
  let diagnosis;
  const extras = [];
  const EXTRAS_BUDGET = 2000;
  let extrasUsed = 0;
  const addExtra = (line) => {
    if (!line || extrasUsed >= EXTRAS_BUDGET) return;
    const room = EXTRAS_BUDGET - extrasUsed;
    const clipped = line.length <= room ? line : line.slice(0, Math.max(0, room - 1)) + "…";
    extras.push(clipped);
    extrasUsed += clipped.length + 1;
  };

  try {
    if (e !== null && typeof e === "object") {
      name = typeof e.name === "string" && e.name.length > 0 ? e.name : "Error";
      message = "message" in e && e.message !== undefined ? String(e.message) : String(e);
      if (typeof e[JSON_DIAGNOSIS_KEY] === "string") diagnosis = e[JSON_DIAGNOSIS_KEY];

      // ShellError (Bun.$): pass stderr/stdout separately so host deduplicates against run log.
      if (name === "ShellError" || (typeof e.exitCode === "number" && (e.stderr !== undefined || e.stdout !== undefined))) {
        const errTail = tailText(e.stderr, 1500);
        if (errTail.length > 0) stderr = errTail;
        else {
          const outTail = tailText(e.stdout, 1500);
          if (outTail.length > 0) stdout = outTail;
        }
      }

      // AggregateError (e.g. Promise.any, Bun build errors): list up to 5 inner errors.
      if (Array.isArray(e.errors) && e.errors.length > 0) {
        if (message.length === 0) message = e.errors.length + " errors";
        const shown = e.errors.slice(0, 5);
        for (let idx = 0; idx < shown.length; idx++) {
          const inner = shown[idx];
          const iname = inner && typeof inner === "object" && typeof inner.name === "string" ? inner.name : typeof inner;
          let imsg = inner && typeof inner === "object" && "message" in inner ? String(inner.message) : String(inner);
          if (inner && typeof inner === "object" && inner.position && typeof inner.position === "object") {
            const p = inner.position;
            const loc = (p.file ? p.file + ":" : "") + (p.line ?? "") + (p.column !== undefined ? ":" + p.column : "");
            const lt = typeof p.lineText === "string" ? " | " + p.lineText.trim().slice(0, 100) : "";
            imsg += " (" + loc + lt + ")";
          } else if (inner && typeof inner === "object" && typeof inner.specifier === "string" && !imsg.includes(inner.specifier)) {
            imsg += " (specifier: " + inner.specifier + ")";
          }
          const frame = firstFrameOf(inner, isScriptFrame);
          addExtra("  [" + idx + "] " + iname + ": " + imsg + (frame ? " (" + frame + ")" : ""));
        }
        if (e.errors.length > 5) addExtra("  +" + (e.errors.length - 5) + " more");
      }

      // BuildMessage / ResolveMessage directly thrown
      if (e.position && typeof e.position === "object") {
        const p = e.position;
        const loc = (p.file ? p.file + ":" : "") + (p.line ?? "") + (p.column !== undefined ? ":" + p.column : "");
        const lt = typeof p.lineText === "string" ? ": " + p.lineText.trim().slice(0, 120) : "";
        addExtra("  at " + loc + lt);
      } else if (typeof e.specifier === "string" && !message.includes(e.specifier)) {
        addExtra("  specifier: " + e.specifier);
      }

      // SystemError / fetch error metadata missing from message (e.g. URL in e.path)
      const meta = [];
      if (typeof e.code === "string" && e.code.length > 0 && !message.includes(e.code)) meta.push("code=" + e.code);
      if (typeof e.syscall === "string" && e.syscall.length > 0 && !message.includes(e.syscall)) meta.push("syscall=" + e.syscall);
      if (typeof e.path === "string" && e.path.length > 0 && !message.includes(e.path)) meta.push("path=" + e.path);
      if (meta.length > 0) addExtra("  " + meta.join(" "));

      // Namespace/method typo hint (no Proxy needed)
      if (name === "TypeError") {
        const hint = namespaceTypoHint(message, api);
        if (hint) addExtra("  hint: " + hint);
      }

      // Error.cause chain (up to depth 3, cycle-safe)
      const seenCauses = new Set([e]);
      let cur = e.cause;
      for (let depth = 0; depth < 3 && cur !== undefined && cur !== null; depth++) {
        if (typeof cur === "object") {
          if (seenCauses.has(cur)) break;
          seenCauses.add(cur);
          const cname = typeof cur.name === "string" ? cur.name : "Error";
          const cmsg = "message" in cur ? String(cur.message) : String(cur);
          const cframe = firstFrameOf(cur, isScriptFrame);
          addExtra("  caused by: " + cname + ": " + cmsg + (cframe ? " (" + cframe + ")" : ""));
          cur = cur.cause;
        } else {
          addExtra("  caused by: " + String(cur));
          break;
        }
      }

      if (typeof e.stack === "string") {
        stackLines = e.stack
          .split("\n")
          .filter((line) => /^\s+at /.test(line) && isScriptFrame(line) && !isNativeOrEmptyFrame(line));
      }
    } else {
      message = String(e);
    }
  } catch {
    message = "The script threw a value that cannot be printed.";
  }

  const header = message.length > 0 ? name + ": " + message : name;
  const fullStack = [header, ...extras, ...stackLines].join("\n");
  return {
    kind: "threw",
    name,
    message,
    stack: fullStack,
    ...(stderr === undefined ? {} : { stderr }),
    ...(stdout === undefined ? {} : { stdout }),
    ...(diagnosis === undefined ? {} : { diagnosis }),
  };
};
`;
