import { BACKSLASH_IN_PAYLOAD, reindexEscapedLinkLabels } from "./115_ReadableEscapedLinkLabels.ts";

// A link address may now hold balanced parentheses or be written in <...>. Rows indexed
// before kept part of such an address, so rows with an escaped link label are re-read,
// including labels whose brackets are written only as &#91; and &#93;.
export default reindexEscapedLinkLabels(
  `(${BACKSLASH_IN_PAYLOAD} OR payload_json LIKE '%&#91;%' OR payload_json LIKE '%&#93;%')`,
);
