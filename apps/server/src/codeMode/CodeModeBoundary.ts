import type { OnicodeApprovalCard } from "@onicode/provider-acp/server/adapter";

/** The card line old clients show for a `background: true` run. */
export const BACKGROUND_CARD_LINE = "Runs in the background for up to 6 h after this turn.";

export const isReadOnlySandbox = (sandboxPolicy: unknown) =>
  typeof sandboxPolicy === "object" &&
  sandboxPolicy !== null &&
  (sandboxPolicy as { readonly type?: unknown }).type === "readOnly";

/**
 * The approval card for a whole script, as a shell command's card shows the command. Released
 * clients decode `manifest` as required, so it is always sent, empty.
 */
export const scriptCard = (input: {
  readonly script: string;
  readonly background?: boolean | undefined;
}): OnicodeApprovalCard => {
  const background = input.background === true;
  return {
    prompt: `Run this script?${background ? `\n${BACKGROUND_CARD_LINE}` : ""}\n\n${input.script}`,
    codeMode: {
      script: input.script,
      manifest: [],
      ...(background ? { background: true } : {}),
    },
  };
};
