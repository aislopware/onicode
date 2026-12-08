import { backgroundWorkNeedsUserAction } from "@onicode/shared/orchestrationV2PendingBackgroundWork";

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

// The navigator leaves characters such as ":" as they are and the server escapes them, so both
// sides go through one spelling before they are compared.
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return normalizeThreadDeepLink(`/threads/${match[1]}/${match[2]}`);
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

/** The delivered notifications that belong to the thread at `deepLink`. */
export function notificationIdsForThread(
  presented: ReadonlyArray<unknown>,
  deepLink: string,
): ReadonlyArray<string> {
  return presented.flatMap((notification) => {
    const identifier = identifierFromNotificationResponse({ notification });
    return identifier !== null && extractAgentNotificationDeepLink({ notification }) === deepLink
      ? [identifier]
      : [];
  });
}

/**
 * What tells one tapped alert from the next. iOS names a delivered alert by its collapse id, which
 * every alert of a thread shares, so the id the environment gave the alert comes first.
 */
function alertIdFromNotificationResponse(response: unknown): string | null {
  const alertId = dataFromNotificationResponse(response)?.id;
  return typeof alertId === "string" && alertId.length > 0
    ? alertId
    : identifierFromNotificationResponse(response);
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
}): void {
  const responseId = alertIdFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}

/** Parses `/threads/<environmentId>/<threadId>` into its decoded ids, or null otherwise. */
export function parseThreadDeepLink(
  deepLink: string,
): { readonly environmentId: string; readonly threadId: string } | null {
  const normalized = normalizeThreadDeepLink(deepLink);
  if (normalized === null) return null;
  const parts = normalized.split("/");
  try {
    return {
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    };
  } catch {
    return null;
  }
}

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "object" && "epochMillis" in value) {
    const ms = (value as { readonly epochMillis?: unknown }).epochMillis;
    return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * True when a thread's current shell proves any previously delivered OS alert for it is stale
 * (read/visited on another client, archived, deleted, settled, or stopped with no pending request).
 */
export function isThreadNotificationStale(shell: {
  readonly status: string;
  readonly archivedAt: unknown;
  readonly deletedAt?: unknown;
  readonly settledOverride: string | null;
  readonly pendingRuntimeRequest: { readonly kind: string } | null;
  readonly pendingSubagentRequest?: unknown;
  readonly pendingBackgroundTasks?: ReadonlyArray<{
    readonly needsUserAction?: true | undefined;
  }>;
  readonly lastVisitedAt?: unknown;
  readonly latestRunCompletedAt?: unknown;
}): boolean {
  if (shell.archivedAt != null || shell.deletedAt != null) return true;
  if (
    shell.pendingSubagentRequest != null ||
    backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? []) ||
    (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.kind !== "auth_refresh")
  ) {
    return false;
  }
  if (shell.settledOverride === "settled") return true;
  if (shell.status === "completed" || shell.status === "failed") {
    const visitedMs = toEpochMs(shell.lastVisitedAt);
    const completedMs = toEpochMs(shell.latestRunCompletedAt);
    return visitedMs !== null && completedMs !== null && visitedMs >= completedMs;
  }
  return (
    shell.status === "idle" ||
    shell.status === "preparing" ||
    shell.status === "starting" ||
    shell.status === "queued" ||
    shell.status === "running" ||
    shell.status === "waiting" ||
    shell.status === "interrupted" ||
    shell.status === "cancelled" ||
    shell.status === "rolled_back"
  );
}
