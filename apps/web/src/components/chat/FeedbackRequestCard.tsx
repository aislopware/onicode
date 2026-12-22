import type { ComponentType } from "react";

/** Onicode sends no agent feedback to T3, so a saved feedback request shows nothing. */
export const FeedbackRequestCard: ComponentType<Record<string, unknown>> = () => null;
