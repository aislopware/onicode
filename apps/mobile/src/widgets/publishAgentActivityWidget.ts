import type { MessageResolver } from "../i18n/messages";

/** Upstream's relay feeds a home screen widget; ours only has the Live Activity. */
export async function republishAgentActivityWidget(_resolve: MessageResolver) {}
