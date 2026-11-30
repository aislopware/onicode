export const WITHHELD = "[withheld]";
// Scheduled task and workflow hooks share the route: `/api/hooks/<encoded id>/<token>`. Tokens
// are 43-character base64url or UUIDs, so a source path such as `api/hooks/users/useUsers.ts` stays.
const WEBHOOK_URL_TOKEN =
  /(\/api\/hooks\/[^/\s"'\\]+\/)(?:[A-Za-z0-9_-]{43}|[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})(?![\w-]|\.\w)/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Matches the URL as the server prints it, not an escaped or split one.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);
