import type { EnvironmentId, RunId, ThreadId } from "@onicode/contracts";
import { msg } from "gt-react-native";
import {
  assistantCitationLabel,
  collectAssistantCitations,
} from "@onicode/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@onicode/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@onicode/shared/composerInlineTokens";
import { markdownMathRanges } from "@onicode/shared/markdownMath";

export const REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL = msg("Remove queued message");

type ThreadQueueDisplaySegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "citation"; readonly key: number; readonly label: string };

export interface ThreadQueueRowControls {
  /** Already headed into the turn once it finishes compacting, so there is nothing to send. */
  readonly awaitsCompaction: boolean;
  readonly canDismiss: boolean;
  readonly canEdit: boolean;
  readonly canSend: boolean;
  readonly dismissAccessibilityLabel: string;
  readonly displayText: string;
  readonly displaySegments: ReadonlyArray<ThreadQueueDisplaySegment>;
  readonly isEditing: boolean;
}

export function resolveThreadQueueRowControls(input: {
  readonly awaitsCompaction?: boolean;
  readonly busy: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendNow: boolean;
  /** Something else holds the composer, such as an open question. */
  readonly editBlocked?: boolean;
  readonly isEditing?: boolean;
  readonly text: string;
}): ThreadQueueRowControls {
  const mutationEnabled = !input.busy;
  const isEditing = input.isEditing === true;
  const awaitsCompaction = input.awaitsCompaction === true && !isEditing;
  const displaySegments = queuedMessageDisplaySegments(input.text);

  return {
    awaitsCompaction,
    canDismiss: !input.busy,
    // Re-opening the row already in the composer would reload it and throw
    // away whatever has been typed since.
    canEdit: mutationEnabled && !isEditing && input.editBlocked !== true,
    canSend:
      mutationEnabled &&
      (input.canPromoteToSteer || input.canSendNow) &&
      !isEditing &&
      !awaitsCompaction,
    dismissAccessibilityLabel: REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
    displayText: displaySegments
      .map((segment) => (segment.kind === "text" ? segment.text : segment.label))
      .join(""),
    displaySegments,
    isEditing,
  };
}

/** Display only: editing and sending keep the original text so quoted citations stay linked. */
function queuedMessageDisplaySegments(text: string): ThreadQueueDisplaySegment[] {
  if (isAttachmentOnlyBootstrapPrompt(text)) return [];
  const prepared = composerFileLinksToPlainText(
    replaceComposerContextReferences(text, (reference) => reference.label),
    markdownMathRanges,
  ).trim();
  const segments: ThreadQueueDisplaySegment[] = [];
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(prepared)) {
    segments.push({ kind: "text", text: prepared.slice(cursor, start) });
    segments.push({ kind: "citation", key: start, label: assistantCitationLabel(citation) });
    cursor = end;
  }
  segments.push({ kind: "text", text: prepared.slice(cursor) });
  return segments.filter((segment) => segment.kind === "citation" || segment.text.length > 0);
}

export function buildCancelQueuedRunCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: RunId;
    readonly threadId: ThreadId;
  };
} {
  return {
    environmentId: input.environmentId,
    input: {
      runId: input.runId,
      threadId: input.threadId,
    },
  };
}
