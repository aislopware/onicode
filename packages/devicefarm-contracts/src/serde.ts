import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

// Field codecs that reproduce the Rust hub's serde attributes so encoded JSON matches it byte for byte.

export const I64 = Schema.Int;
export const U64 = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const Usize = U64;
const unsigned = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
export const U8 = unsigned(0xff);
export const U16 = unsigned(0xffff);
export const U32 = unsigned(0xffff_ffff);

const keyed = <S extends Schema.Top>(
  schema: S,
  options: {
    readonly missing: () => S["Type"];
    readonly omit?: (value: S["Type"]) => boolean;
    readonly normalize?: (value: S["Type"]) => S["Type"];
  },
) =>
  Schema.optionalKey(schema).pipe(
    Schema.decodeTo(
      Schema.toType(schema),
      SchemaTransformation.transformOptional<S["Type"], S["Type"]>({
        decode: (input) => Option.some(Option.getOrElse(input, options.missing)),
        encode: (input) => {
          const { omit, normalize } = options;
          const kept = omit === undefined ? input : Option.filter(input, (value) => !omit(value));
          return normalize === undefined ? kept : Option.map(kept, normalize);
        },
      }),
    ),
  );

/** `#[serde(default)]`: decodes a missing key to `value`, always encodes. */
export const defaulted = <S extends Schema.Top>(schema: S, value: S["Type"]) =>
  keyed(schema, { missing: () => value });

/** `Option<T>` without `skip_serializing_if`: missing decodes to `null`, `null` is encoded. */
export const nullable = <S extends Schema.Top>(schema: S) => {
  const value = Schema.NullOr(schema);
  return Schema.optionalKey(value).pipe(
    Schema.decodeTo(
      Schema.toType(value),
      SchemaTransformation.transformOptional<S["Type"] | null, S["Type"] | null>({
        decode: (input) => Option.some(Option.getOrElse(input, () => null)),
        encode: (input) => input,
      }),
    ),
  );
};

/** `Option<T>` with `skip_serializing_if = "Option::is_none"`. */
export const skipNone = <S extends Schema.Top>(schema: S) => Schema.optionalKey(schema);

/** `Vec<T>` with `default, skip_serializing_if = "Vec::is_empty"`. */
export const vecSkipEmpty = <S extends Schema.Top>(item: S) =>
  keyed(Schema.Array(item), { missing: () => [], omit: (value) => value.length === 0 });

/** `Vec<T>` with `#[serde(default)]`. */
export const vecDefault = <S extends Schema.Top>(item: S) =>
  keyed(Schema.Array(item), { missing: () => [] });

const sortKeys = <A>(record: { readonly [key: string]: A }): { readonly [key: string]: A } =>
  Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

const isEmptyRecord = (record: object) => Object.keys(record).length === 0;

const StringMap = Schema.Record(Schema.String, Schema.String);
const StringListMap = Schema.Record(Schema.String, Schema.Array(Schema.String));

/** `BTreeMap<String, String>` with `skip_serializing_if = "BTreeMap::is_empty"`; keys encode sorted. */
export const stringMapSkipEmpty = keyed(StringMap, {
  missing: () => ({}),
  omit: isEmptyRecord,
  normalize: sortKeys,
});

/** `BTreeMap<String, Vec<String>>` with `#[serde(default)]`. */
export const stringListMapDefault = keyed(StringListMap, {
  missing: () => ({}),
  normalize: sortKeys,
});

/** `BTreeMap<String, Vec<String>>` with `skip_serializing_if = "BTreeMap::is_empty"`. */
export const stringListMapSkipEmpty = keyed(StringListMap, {
  missing: () => ({}),
  omit: isEmptyRecord,
  normalize: sortKeys,
});
