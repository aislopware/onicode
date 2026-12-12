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
    // @effect-diagnostics-next-line globalJsonInEffect:off - surfaces JSON.parse line/column after offset-preserving stripping.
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

export function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }

  let start = trimmed.indexOf("{");
  if (start < 0) {
    return trimmed;
  }

  let firstObject: string | undefined;
  let depth = 0;
  let inString = false;
  let escaping = false;
  for (let index = start; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (inString) {
      if (escaping) {
        escaping = false;
      } else if (char === "\\") {
        escaping = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === "{") {
      depth += 1;
      continue;
    }

    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const candidate = trimmed.slice(start, index + 1);
        if (Exit.isSuccess(decodeLenientUnknown(candidate))) {
          return candidate;
        }
        firstObject ??= candidate;
        start = trimmed.indexOf("{", index + 1);
        if (start < 0) {
          break;
        }
        index = start - 1;
      }
    }
  }

  return firstObject ?? trimmed.slice(start);
}

export const fromJsonStringPretty = <S extends Schema.Top>(schema: S) =>
  Schema.fromJsonString(schema).pipe(
    Schema.encode({
      decode: prettyJsonString,
      encode: prettyJsonString,
    }),
  );
