import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

export const decodeJsonResult = <S extends Schema.Codec<unknown, unknown, never, never>>(
  schema: S,
) => {
  const decode = Schema.decodeExit(Schema.fromJsonString(schema));
  return (input: string) => {
    const result = decode(input);
    if (Exit.isFailure(result)) {
      return Result.fail(result.cause);
    }
    return Result.succeed(result.value);
  };
};

const sanitizeJsonSyntaxError = (message: string): string =>
  // V8 embeds input slices like `, ..."secret"... is not valid JSON`; drop the slice, keep position/line/col.
  message.replace(/,\s*(?:\.\.\.)?"[\s\S]*"(?:\.\.\.)?\s*(is not valid JSON)/u, " $1");

const parseLenientJsonGetter = SchemaGetter.transformEffect((input: string, parseOptions) => {
  const withoutBom = input.startsWith("\uFEFF") ? input.slice(1) : input;
  // Preserve newlines and character lengths so JSON.parse line/column positions match the input.
  const blankKeepingNewlines = (text: string) => text.replace(/[^\r\n]/g, " ");
  let stripped = withoutBom.replace(
    /("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, stringLiteral: string | undefined) =>
      stringLiteral ? match : blankKeepingNewlines(match),
  );

  // A comma right after an opener trails nothing, so leave it for JSON.parse to reject.
  stripped = stripped.replace(
    /("(?:[^"\\]|\\.)*")|([[{]\s*,)|,(\s*[}\]])/g,
    (
      match,
      stringLiteral: string | undefined,
      leadingComma: string | undefined,
      bracket: string | undefined,
    ) => (stringLiteral || leadingComma ? match : ` ${bracket ?? ""}`),
  );

  return Effect.try({
    // oxlint-disable-next-line effecttsgo/global-json-in-effect -- surfaces JSON.parse line/column after offset-preserving stripping.
    try: () => JSON.parse(stripped) as unknown,
    catch: (error) =>
      new SchemaIssue.InvalidValue(
        {
          expected: "a valid JSON string",
          ...(error instanceof Error ? { message: sanitizeJsonSyntaxError(error.message) } : {}),
        },
        input,
        parseOptions,
      ),
  });
});

const fromLenientJsonString = new SchemaTransformation.Transformation(
  parseLenientJsonGetter,
  SchemaGetter.stringifyJson(),
);

const prettyJsonString = SchemaGetter.parseJson<string>().pipe(
  SchemaGetter.compose(SchemaGetter.stringifyJson({ space: 2 })),
);

export const fromLenientJson = <S extends Schema.Top>(schema: S) =>
  Schema.String.pipe(Schema.decodeTo(schema, fromLenientJsonString));

const decodeLenientUnknown = Schema.decodeExit(fromLenientJson(Schema.Unknown));

function balancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaping = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaping) {
        escaping = false;
      } else if (char === "\\") {
        escaping = true;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

export function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const firstStart = trimmed.indexOf("{");
  if (firstStart < 0) {
    return trimmed;
  }

  // Try every brace in order: a brace quoted in prose (`Use the "{" placeholder`) shifts the
  // string state, so its scan may never balance or may balance on a brace inside the object.
  let firstObject: string | undefined;
  let firstEmpty: string | undefined;
  for (let start = firstStart; start >= 0; start = trimmed.indexOf("{", start + 1)) {
    const end = balancedObjectEnd(trimmed, start);
    if (end < 0) {
      continue;
    }
    const candidate = trimmed.slice(start, end + 1);
    const decoded = decodeLenientUnknown(candidate);
    if (Exit.isSuccess(decoded) && typeof decoded.value === "object" && decoded.value !== null) {
      if (Object.keys(decoded.value).length > 0) {
        return candidate;
      }
      firstEmpty ??= candidate;
    }
    firstObject ??= candidate;
  }

  return firstEmpty ?? firstObject ?? trimmed.slice(firstStart);
}

export const fromJsonStringPretty = <S extends Schema.Top>(schema: S) =>
  Schema.fromJsonString(schema).pipe(
    Schema.encode({
      decode: prettyJsonString,
      encode: prettyJsonString,
    }),
  );
