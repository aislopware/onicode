import type { InstructionsProposalCard } from "@onicode/contracts";
import { msg, type Msg } from "gt-react";

export const INSTRUCTIONS_PROPOSAL_LABEL = msg("Instructions change approval");

export function instructionsProposalQuestion(card: InstructionsProposalCard): string | Msg {
  if (card.scope === "environment") return msg("Change your instructions for every project?");
  return card.projectTitle === undefined
    ? msg("Change your instructions for this project?")
    : msg`Change your instructions for ${{ project: card.projectTitle }}?`;
}
