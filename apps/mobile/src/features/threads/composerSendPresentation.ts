import {
  alternateComposerDispatchAction,
  type ActiveTurnComposerAction,
} from "@onicode/client-runtime/state/composer-dispatch";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

import type { FollowUpBehavior } from "../../lib/followUpBehavior";

export interface ComposerSendPresentation {
  readonly label: string;
  readonly icon:
    | "arrow.up"
    | "tray.and.arrow.up"
    | "checkmark"
    | "list.number"
    | "arrow.turn.left.up";
  readonly action: ActiveTurnComposerAction | null;
  readonly alternate: ActiveTurnComposerAction | null;
  readonly offersFollowUpChoice: boolean;
}

const ACTION_LABEL: Record<ActiveTurnComposerAction, string> = {
  queue: msg("Queue", { $context: "verb, sends the message after the current turn" }),
  steer: msg("Steer", { $context: "verb, sends the message into the running turn" }),
  restart: msg("Restart", { $context: "verb, restarts the turn with the message" }),
};

export function resolveComposerSendPresentation(
  input: {
    readonly editingQueuedMessage: boolean;
    readonly running: boolean;
    readonly canSteer: boolean;
    readonly followUpBehavior: FollowUpBehavior;
    readonly deliveryDeferred: boolean;
  },
  resolve: MessageResolver = m,
): ComposerSendPresentation {
  if (input.editingQueuedMessage) {
    return {
      label: resolve(msg("Update queued message")),
      icon: "checkmark",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  if (!input.running) {
    return {
      label: input.deliveryDeferred
        ? resolve(ACTION_LABEL.queue)
        : resolve(msg("Send", { $context: "verb, sends the message" })),
      icon: input.deliveryDeferred ? "tray.and.arrow.up" : "arrow.up",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    };
  }
  const action: ActiveTurnComposerAction = input.canSteer ? input.followUpBehavior : "queue";
  const alternate = alternateComposerDispatchAction(action);
  return {
    label: resolve(ACTION_LABEL[action]),
    icon: action === "steer" ? "arrow.turn.left.up" : "list.number",
    action,
    alternate: input.canSteer ? alternate : null,
    offersFollowUpChoice: input.canSteer,
  };
}

type ComposerSubmit =
  | { readonly kind: "steer-next" }
  | { readonly kind: "send"; readonly followUp: ActiveTurnComposerAction | undefined };

/** What the editor's submit key, or its alternate chord when `alternate`, does. */
export function resolveComposerSubmit(input: {
  readonly alternate: boolean;
  readonly presentation: Pick<ComposerSendPresentation, "alternate">;
  readonly hasContent: boolean;
  readonly held: boolean;
  readonly canSteerNext: boolean;
}): ComposerSubmit {
  // On an empty composer the steer key sends what already waits, as on desktop.
  if (
    input.alternate &&
    input.presentation.alternate === "steer" &&
    !input.hasContent &&
    !input.held &&
    input.canSteerNext
  ) {
    return { kind: "steer-next" };
  }
  return {
    kind: "send",
    followUp:
      input.alternate && input.presentation.alternate !== null
        ? input.presentation.alternate
        : undefined,
  };
}
// selection probe
