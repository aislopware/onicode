import hugeiconsCircleDot from "@hugeicons/core-free-icons/CircleDotIcon";
import hugeiconsFileDiff from "@hugeicons/core-free-icons/FileDiffIcon";
import hugeiconsGitBranch from "@hugeicons/core-free-icons/GitBranchIcon";
import hugeiconsGitCommit from "@hugeicons/core-free-icons/GitCommitIcon";
import hugeiconsGitMerge from "@hugeicons/core-free-icons/GitMergeIcon";
import hugeiconsGitPullRequest from "@hugeicons/core-free-icons/GitPullRequestIcon";
import hugeiconsGitPullRequestClosed from "@hugeicons/core-free-icons/GitPullRequestClosedIcon";
import hugeiconsGitPullRequestDraft from "@hugeicons/core-free-icons/GitPullRequestDraftIcon";
import hugeiconsRobot01 from "@hugeicons/core-free-icons/Robot01Icon";
import hugeiconsUserWarning01 from "@hugeicons/core-free-icons/UserWarning01Icon";
import type { SFSymbol } from "expo-symbols";
import { SymbolView as ExpoSymbolView } from "expo-symbols";
import { withUniwind } from "uniwind";
import type { AppSymbolViewProps } from "./AppSymbol.android";
import { createIcon } from "./createIcon";

export type { SFSymbol } from "expo-symbols";
export type { AppSymbolName, AppSymbolViewProps } from "./AppSymbol.android";

const GitBranchIcon = createIcon(hugeiconsGitBranch);
const GitMergeIcon = createIcon(hugeiconsGitMerge);
const GitPullRequestIcon = createIcon(hugeiconsGitPullRequest);

const CUSTOM_ICONS = {
  "file.diff": createIcon(hugeiconsFileDiff),
  "arrow.triangle.pull": GitPullRequestIcon,
  "arrow.triangle.merge": GitMergeIcon,
  "arrow.triangle.branch": GitBranchIcon,
  "arrow.branch": GitBranchIcon,
  "git.pull-request.closed": createIcon(hugeiconsGitPullRequestClosed),
  "git.pull-request.draft": createIcon(hugeiconsGitPullRequestDraft),
  "git.commit": createIcon(hugeiconsGitCommit),
  "git.issue": createIcon(hugeiconsCircleDot),
  robot: createIcon(hugeiconsRobot01),
  "user.exclamation": createIcon(hugeiconsUserWarning01),
};

function AppSymbolView(props: AppSymbolViewProps) {
  const name = typeof props.name === "string" ? props.name : props.name.ios;
  const CustomIcon = CUSTOM_ICONS[name as keyof typeof CUSTOM_ICONS];
  if (CustomIcon) {
    return (
      <CustomIcon
        accessibilityLabel={props.accessibilityLabel}
        color={props.tintColor}
        size={props.size}
        style={props.style}
        testID={props.testID}
      />
    );
  }

  return <ExpoSymbolView {...props} name={name as SFSymbol} />;
}

export const SymbolView = withUniwind(AppSymbolView);
