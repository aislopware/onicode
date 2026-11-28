// Regex sources that read HTML the way a browser's tokenizer does, for code that has no DOM.

/** `<!-->` and `<!--->` are whole comments, `--!>` also closes one, and an unclosed one runs to EOF. */
export const HTML_COMMENT = String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))`;

/**
 * A tag's attributes after its name. A quote opens a value only right after `=`, so `data-x=it's`
 * is unquoted. An unclosed value or tag runs through EOF, so the pattern never backtracks; follow
 * it with `(?:>|$)` or `(>?)`.
 */
export const HTML_TAG_ATTRIBUTES = String.raw`(?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*`;
