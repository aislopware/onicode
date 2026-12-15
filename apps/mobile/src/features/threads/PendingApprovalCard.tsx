import { Button } from "../../components/ui/Button";
import {
  AuthSettingsWriteScope,
  type CodeModeCard,
  type EnvironmentId,
  type InstructionsProposalCard,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@onicode/contracts";
import {
  approvalDecisionBlocked,
  type ApprovalTextPart,
  approvalTextParts,
  CODE_MODE_APPROVAL_QUESTION,
  codeModeCardNotes,
  codeModeScriptPreview,
  approvalPushHooksRows,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@onicode/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "../../lib/threadActivity";
import { PullRequestDiffStats } from "../pull-requests/PullRequestPresentation";
import {
  instructionsPatchPreview,
  type InstructionsPatchLine,
} from "../settings/instructions.logic";
import { useEnvironmentScope } from "../../state/session";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  /** Without `providers:manage`, approving an instructions or plugin card is blocked. */
  readonly canManageProviders: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const locale = useFormattingLocale();
  const options: ReadonlyArray<ProviderApprovalOption> = props.approval.options ?? [
    { decision: "accept", label: gt`Allow once` },
    { decision: "acceptForSession", label: gt`Allow session` },
    {
      decision: "decline",
      label: gt({ context: "verb, rejects the approval request" })`Decline`,
    },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled = !canRespond || props.respondingApprovalId === props.approval.requestId;
  const [explanationOpen, setExplanationOpen] = useState(false);
  const blocked = (option: ProviderApprovalOption) =>
    approvalDecisionBlocked(props.approval.requestId, option.decision, props.canManageProviders);
  // Onicode's own question reads as the app asking: a plain sentence, then what it names.
  const { codeMode, instructionsProposal } = props.approval;
  const proposalEnvironment = instructionsProposal?.environmentLabel?.trim();
  const hasPushHooks = (props.approval.pushHooks ?? props.approval.pushHooksByCwd) !== undefined;
  // A script's pushes asked about apart from its card read as a push hooks question.
  const pushHooks = !codeMode && hasPushHooks;
  const detail =
    !pushHooks && !codeMode && !instructionsProposal && props.approval.detail
      ? approvalTextParts(props.approval.detail)
      : null;
  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <Text className="font-oni-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
        <T>Approval needed</T>
      </Text>
      <Text className="font-oni-bold text-lg text-foreground">
        {pushHooks
          ? m(PUSH_HOOKS_APPROVAL_QUESTION)
          : codeMode
            ? m(CODE_MODE_APPROVAL_QUESTION)
            : instructionsProposal
              ? instructionsProposal.syncedScope === "shared"
                ? proposalEnvironment
                  ? gt`Change your synced instructions across all your machines (via ${{ environment: proposalEnvironment }})`
                  : gt`Change your synced instructions across all your machines`
                : instructionsProposal.syncedScope === "repo"
                  ? instructionsProposal.projectTitle === undefined
                    ? gt`Change your synced repository instructions across all your machines`
                    : gt`Change your synced repository instructions for ${{ project: instructionsProposal.projectTitle }} across all your machines`
                  : proposalEnvironment
                    ? instructionsProposal.scope === "environment"
                      ? gt`Change your instructions for every project on ${{ environment: proposalEnvironment }}`
                      : instructionsProposal.projectTitle === undefined
                        ? gt`Change your instructions for this project on ${{ environment: proposalEnvironment }}`
                        : gt`Change your instructions for ${{ project: instructionsProposal.projectTitle }} on ${{ environment: proposalEnvironment }}`
                    : instructionsProposal.scope === "environment"
                      ? gt`Change your instructions for every project`
                      : instructionsProposal.projectTitle === undefined
                        ? gt`Change your instructions for this project`
                        : gt`Change your instructions for ${{ project: instructionsProposal.projectTitle }}`
              : (props.approval.appName ?? props.approval.requestKind)}
      </Text>
      {pushHooks ? (
        <PushHooksRows approval={props.approval} />
      ) : instructionsProposal ? (
        <InstructionsProposalDetails card={instructionsProposal} />
      ) : codeMode ? (
        <CodeModeApprovalDetails card={codeMode} />
      ) : detail ? (
        <>
          <ApprovalTextScroll parts={detail.parts} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text className="font-sans text-xs leading-normal text-warning-foreground">
                {gt`${plural({ count: detail.hiddenLength }, { one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`, other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.` })} The text ends with:`}
              </Text>
              <ApprovalTextScroll parts={detail.tail} fromEnd />
            </>
          ) : null}
        </>
      ) : null}
      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {props.approval.reason}
        </Text>
      ) : null}
      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <Text className="font-oni-bold text-xs text-foreground-secondary underline">
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      {warning ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">{warning}</Text>
      ) : null}
      <View className="gap-2">
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .map((option) => (
            <Button
              key={option.decision}
              label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
              tone={
                option.decision === "accept"
                  ? "primary"
                  : option.decision === "decline"
                    ? "danger"
                    : "secondary"
              }
              disabled={disabled || !props.canOperateThread || blocked(option)}
              onPress={() => void props.onRespond(props.approval.requestId, option.decision)}
              fullWidth
            />
          ))}
      </View>
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : canRespond && options.some(blocked) ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt`Approving this needs permission to manage providers, which this connection lacks.`}
        </Text>
      ) : null}
    </View>
  );
}

/** The branch and hooks a push would run; a script's, by checkout. */
function PushHooksRows(props: { readonly approval: PendingApproval }) {
  const m = useMessages();
  return (
    <View className="gap-1.5">
      {approvalPushHooksRows(props.approval, m).map((row, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
        <View key={index} className="gap-0.5">
          <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
          <Text selectable className="font-sans text-sm leading-normal text-foreground">
            {row.name ? `${row.name}  ` : null}
            <Text className="font-mono text-sm text-foreground">{row.code}</Text>
          </Text>
        </View>
      ))}
    </View>
  );
}

/** A script approval's code, collapsed past twenty lines, and its notes. */
function CodeModeApprovalDetails(props: { readonly card: CodeModeCard }) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const preview = codeModeScriptPreview(props.card.script, expanded);
  return (
    <View className="gap-1.5">
      <ScrollView horizontal nestedScrollEnabled className="rounded-xl bg-card px-3 py-2">
        <Text selectable className="font-mono text-xs leading-normal text-foreground">
          {preview.text}
        </Text>
      </ScrollView>
      {preview.hiddenLines > 0 ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(true)}>
          <Text className="font-oni-bold text-xs text-foreground-secondary underline">
            <T>Show the whole script</T>
          </Text>
        </Pressable>
      ) : null}
      {codeModeCardNotes(props.card, m).map((note) => (
        <View key={note.label} className="gap-0.5">
          <Text className="font-sans text-xs text-foreground-muted">{note.label}</Text>
          <Text selectable className="font-sans text-sm leading-normal text-foreground">
            {note.detail}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** An agent's proposed instructions: why, how much, and the change as colored diff lines. */
function InstructionsProposalDetails(props: { readonly card: InstructionsProposalCard }) {
  const [expanded, setExpanded] = useState(false);
  const preview = instructionsPatchPreview(props.card.patch, expanded);
  return (
    <View className="gap-1.5">
      {props.card.reason ? (
        <Text selectable className="font-sans text-sm leading-normal text-foreground-secondary">
          {props.card.reason}
        </Text>
      ) : null}
      <PullRequestDiffStats additions={props.card.addedLines} deletions={props.card.removedLines} />
      <ScrollView nestedScrollEnabled className="max-h-72 rounded-xl bg-card px-3 py-2">
        {/* One text node for every line keeps a long patch cheap to lay out. */}
        <Text selectable className="font-mono text-xs leading-normal text-foreground">
          {preview.lines.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- lines never reorder and two may read alike
            <Text key={index} className={PATCH_LINE_CLASS_NAMES[line.kind]}>
              {index > 0 ? `\n${line.text}` : line.text}
            </Text>
          ))}
        </Text>
      </ScrollView>
      {preview.hiddenLines > 0 ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(true)}>
          <Text className="font-oni-bold text-xs text-foreground-secondary underline">
            <T>Show the whole change</T>
          </Text>
        </Pressable>
      ) : null}
      {props.card.patchTruncated && (expanded || preview.hiddenLines === 0) ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>The change is too long to show in full.</T>
        </Text>
      ) : null}
    </View>
  );
}

const PATCH_LINE_CLASS_NAMES: Record<InstructionsPatchLine["kind"], string> = {
  hunk: "text-foreground-muted",
  add: "text-adaptive-emerald-700-300",
  remove: "text-adaptive-rose-700-300",
  context: "text-foreground-secondary",
};

/**
 * Approval text in a height-capped box that scrolls on its own, so long prompts never push
 * the approval buttons off-screen. When `fromEnd` is set, the box opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly fromEnd?: boolean;
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className="max-h-40 grow-0"
      nestedScrollEnabled
      alwaysBounceVertical={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return (
    <Text className="font-sans text-sm leading-normal text-foreground-secondary">
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
