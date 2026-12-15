import { parseUrl } from "./url.ts";

/**
 * A URL in the form two spellings of one address share: `URL` normalization, no trailing slash on
 * the path. A saved secret goes only to the address it was saved for, compared in this form.
 */
export const secretDestination = (url: unknown) => {
  if (typeof url !== "string") return url;
  const parsed = parseUrl(url);
  if (parsed === null) return url;
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
};
