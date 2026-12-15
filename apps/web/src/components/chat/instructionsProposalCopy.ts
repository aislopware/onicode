import type { InstructionsProposalCard } from "@onicode/contracts";
import { msg, type Msg } from "gt-react";

export const INSTRUCTIONS_PROPOSAL_LABEL = msg("Instructions change approval");

export function instructionsProposalQuestion(card: InstructionsProposalCard): string | Msg {
  const environment = card.environmentLabel?.trim();
  if (card.syncedScope === "shared") {
    return environment
      ? msg`Change your synced instructions across all your machines (via ${{ environment }})?`
      : msg("Change your synced instructions across all your machines?");
  }
  if (card.syncedScope === "repo") {
    return card.projectTitle === undefined
      ? msg("Change your synced repository instructions across all your machines?")
      : msg`Change your synced repository instructions for ${{ project: card.projectTitle }} across all your machines?`;
  }
  if (environment) {
    if (card.scope === "environment") {
      return msg`Change your instructions for every project on ${{ environment }}?`;
    }
    return card.projectTitle === undefined
      ? msg`Change your instructions for this project on ${{ environment }}?`
      : msg`Change your instructions for ${{ project: card.projectTitle }} on ${{ environment }}?`;
  }
  if (card.scope === "environment") return msg("Change your instructions for every project?");
  return card.projectTitle === undefined
    ? msg("Change your instructions for this project?")
    : msg`Change your instructions for ${{ project: card.projectTitle }}?`;
}
