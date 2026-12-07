import {
  CODE_MODE_APPROVAL_LABEL,
  CODE_MODE_APPROVAL_QUESTION,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@onicode/client-runtime/state/thread-requests";
import { AuthProvidersManageScope } from "@onicode/contracts";
import { msg, T, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "~/icons";
import { memo, use } from "react";
import { type PendingApproval } from "../../session-logic";
import { useEnvironmentScope } from "../../state/session";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { CodeModeApprovalDetails } from "./CodeModeApprovalDetails";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { InstructionsProposalDetails } from "./InstructionsProposalDetails";
import {
  INSTRUCTIONS_PROPOSAL_LABEL,
  instructionsProposalQuestion,
} from "./instructionsProposalCopy";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { ToolActivityIconView, type WorkEntryIconName } from "./TimelineToolActivityIcon";
import { TimelineRowCtx } from "./timelineRowContext";
import { WorkLogRow } from "./WorkLog";

const APPROVAL_PRESENTATION = {
  command: {
    icon: "terminal",
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": {
    icon: "square-pen",
    label: msg("File change approval"),
    detailLabel: msg("File change"),
  },
  "file-read": { icon: "eye", label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: {
    icon: "wrench",
    label: msg("App permission approval"),
    detailLabel: msg("Permission request"),
  },
  "mcp-elicitation": {
    icon: "hammer",
    label: msg("App access approval"),
    detailLabel: msg("App access request"),
  },
} satisfies Record<
  PendingApproval["requestKind"],
  { icon: WorkEntryIconName; label: string; detailLabel: string | Msg }
>;

export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval, activeThreadEnvironmentId } =
    use(TimelineRowCtx);
  const canManageProviders = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthProvidersManageScope,
  );
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  // Onicode's own question reads as the app asking: a plain sentence, then what it names.
  const { codeMode, instructionsProposal } = approval;
  // A script's pushes asked about apart from its card read as a push hooks question.
  const asksPushHooks = !codeMode && (approval.pushHooks ?? approval.pushHooksByCwd) !== undefined;
  const question = instructionsProposal
    ? instructionsProposalQuestion(instructionsProposal)
    : asksPushHooks
      ? PUSH_HOOKS_APPROVAL_QUESTION
      : codeMode
        ? CODE_MODE_APPROVAL_QUESTION
        : undefined;
  const label = instructionsProposal
    ? INSTRUCTIONS_PROPOSAL_LABEL
    : asksPushHooks
      ? PUSH_HOOKS_APPROVAL_LABEL
      : codeMode
        ? CODE_MODE_APPROVAL_LABEL
        : presentation.label;
  const canRespond = approval.responseCapability === "live";
  return (
    <WorkLogRow
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      wrapLabel
      icon={
        <ToolActivityIconView
          icon={undefined}
          fallbackName={
            instructionsProposal
              ? "square-pen"
              : asksPushHooks
                ? "terminal"
                : codeMode
                  ? "code"
                  : presentation.icon
          }
          className="block size-4 shrink-0 stroke-2 text-icon-muted"
          muted
        />
      }
      label={
        question ? (
          <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
            {m(question)}
          </span>
        ) : (
          <ApprovalText
            text={approval.detail || m(presentation.label)}
            label={m(presentation.detailLabel)}
          />
        )
      }
    >
      <div className="ms-7.5 flex min-w-0 flex-col gap-1 pb-1 text-xs">
        {codeMode ? <CodeModeApprovalDetails card={codeMode} /> : null}
        {instructionsProposal ? <InstructionsProposalDetails card={instructionsProposal} /> : null}
        {approval.pushHooks || approval.pushHooksByCwd ? (
          <PushHooksApprovalDetails approval={approval} />
        ) : null}
        {approval.appName ? (
          <span className="text-muted-foreground wrap-anywhere">{approval.appName}</span>
        ) : null}
        {approval.reason ? (
          <span className="text-muted-foreground select-text wrap-anywhere">{approval.reason}</span>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {canRespond ? (
            <>
              <span className="inline-flex items-center gap-1 text-warning">
                <ShieldIcon aria-hidden className="size-3 shrink-0" />
                <T>Waiting for approval</T>
              </span>
              {onRespondToApproval ? (
                <div className="flex flex-wrap items-center gap-2">
                  <ComposerPendingApprovalActions
                    requestId={approval.requestId}
                    disabled={!canOperateThread}
                    canManageProviders={canManageProviders}
                    isResponding={respondingRequestIds.includes(approval.requestId)}
                    canRespond={canRespond}
                    options={approval.options}
                    onRespondToApproval={onRespondToApproval}
                  />
                </div>
              ) : null}
            </>
          ) : (
            <span className="text-warning">
              <T>Provider process is gone. Interrupt or restart the run to respond.</T>
            </span>
          )}
          {approval.fullAccessOverride ? (
            <Popover>
              <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                {m(FULL_ACCESS_OVERRIDE_QUESTION)}
              </PopoverTrigger>
              <PopoverPopup
                aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
                tooltipStyle
                side="top"
                className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
              >
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </PopoverPopup>
            </Popover>
          ) : null}
        </div>
      </div>
    </WorkLogRow>
  );
});
