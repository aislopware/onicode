export const WITHHELD = "[withheld]";
// Scheduled task and workflow hooks share the route: `/api/hooks/<encoded id>/<token>`. Tokens
// are 43-character base64url or UUIDs, so a source path such as `api/hooks/users/useUsers.ts` stays.
const WEBHOOK_URL_TOKEN =
  /(\/api\\*\/hooks\\*\/[^/\s"'\\]+\\*\/)((?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+)(?![\w-]|\.\w)/g;
const WEBHOOK_TOKEN_SHAPE =
  /^(?:[A-Za-z0-9_-]{43}|[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$/;

function isTokenByte(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x2d || // -
    code === 0x5f // _
  );
}

/**
 * Splits a raw token run into its leading token-character prefix (decoding any `%XX` bytes that
 * represent token characters `[A-Za-z0-9_-]`) and any trailing suffix starting at the first
 * non-token percent-encoded byte (such as `%22`, `%0A`, or malformed UTF-8 `%FF`).
 */
function splitDecodedTokenPrefix(rawToken: string): {
  readonly decoded: string;
  readonly trailing: string;
} {
  let decoded = "";
  let index = 0;
  while (index < rawToken.length) {
    if (rawToken[index] === "%" && index + 2 < rawToken.length) {
      const byte = Number.parseInt(rawToken.slice(index + 1, index + 3), 16);
      if (!isTokenByte(byte)) {
        return { decoded, trailing: rawToken.slice(index) };
      }
      decoded += String.fromCharCode(byte);
      index += 3;
      continue;
    }
    decoded += rawToken[index]!;
    index += 1;
  }
  return { decoded, trailing: "" };
}

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, (match, prefix: string, rawToken: string) => {
    const { decoded, trailing } = rawToken.includes("%")
      ? splitDecodedTokenPrefix(rawToken)
      : { decoded: rawToken, trailing: "" };
    return WEBHOOK_TOKEN_SHAPE.test(decoded) ? `${prefix}${WITHHELD}${trailing}` : match;
  });
