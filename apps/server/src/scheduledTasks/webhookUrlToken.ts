export const WITHHELD = "[withheld]";
// Scheduled task and workflow hooks share the route: `/api/hooks/<encoded id>/<token>`. Tokens
// are 43-character base64url or UUIDs, so a source path such as `api/hooks/users/useUsers.ts` stays.
const WEBHOOK_URL_TOKEN =
  /(\/api\\*\/hooks\\*\/[^/\s"'\\]+\\*\/)((?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+)(?![\w-]|\.\w)/g;
const WEBHOOK_TOKEN_SHAPE =
  /^(?:[A-Za-z0-9_-]{43}|[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$/;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, (match, prefix: string, rawToken: string) => {
    let decoded = rawToken;
    if (rawToken.includes("%")) {
      try {
        decoded = decodeURIComponent(rawToken);
      } catch {
        return match;
      }
    }
    return WEBHOOK_TOKEN_SHAPE.test(decoded) ? `${prefix}${WITHHELD}` : match;
  });
