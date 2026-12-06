// @effect-diagnostics-next-line nodeBuiltinImport:off -- renderers are synchronous string builders.
import * as NodeCrypto from "node:crypto";

/** Text inside a fence can never open or close a tag: markup characters become entities. */
const escapeFencedText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const TAG = /^[a-z][a-z0-9_]*$/;

/**
 * Wraps untrusted text for a model: `<tag_nonce>body</tag_nonce>`, the body escaped. The nonce is
 * derived from the escaped body, so the same body renders byte-identically (provider dedupe and
 * prompt caches hold) and no body can name its own closing tag. `attributes` are rendered on the
 * opening tag after escaping, for metadata such as a source.
 */
export const renderNonceFence = (input: {
  readonly tag: string;
  readonly body: string;
  readonly attributes?: Readonly<Record<string, string>>;
}): string => {
  if (!TAG.test(input.tag)) throw new Error(`Invalid fence tag: ${input.tag}`);
  const body = escapeFencedText(input.body);
  const nonce = NodeCrypto.createHash("sha256")
    .update(`${input.tag}\n${body}`)
    .digest("hex")
    .slice(0, 12);
  const attributes = Object.entries(input.attributes ?? {})
    .map(([name, value]) => ` ${name}="${escapeFencedText(value).replaceAll('"', "&quot;")}"`)
    .join("");
  const tag = `${input.tag}_${nonce}`;
  return `<${tag}${attributes}>\n${body}\n</${tag}>`;
};
