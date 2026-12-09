import { msg, select, part, type Msg } from "gt-i18n";

/**
 * Whole sentences for each Onicode MCP tool row, keyed by the tool's labels from
 * `@onicode/shared/oniMcpToolPresentation`. Resolve with `{ status }`, and for
 * `changeRequest` also `{ changeRequest, number }`.
 */
export interface OniToolSentence {
  readonly detail: (values: { status: string }) => string | Msg;
  readonly changeRequest?: (values: {
    status: string;
    changeRequest: string;
    number: string;
  }) => string | Msg;
}

export function oniToolSentence(labels: ReadonlyArray<string>): OniToolSentence | undefined {
  return ONICODE_TOOL_SENTENCES.get(labels.join("\n"));
}

const ONICODE_TOOL_SENTENCES: ReadonlyMap<string, OniToolSentence> = new Map<
  string,
  OniToolSentence
>([
  [
    "Link\nLinking\nLinked\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Linking a pull request", completed: "Linked a pull request", failed: "Failed to link a pull request", declined: "Declined to link a pull request", stopped: "Stopped linking a pull request", other: "Linking a pull request" })}`,
      changeRequest: ({
        status,
        changeRequest,
        number,
      }: {
        status: string;
        changeRequest: string;
        number: string;
      }) =>
        msg`${select({ status }, { inProgress: part`Linking ${{ changeRequest }} #${{ number }}`, completed: part`Linked ${{ changeRequest }} #${{ number }}`, failed: part`Failed to link ${{ changeRequest }} #${{ number }}`, declined: part`Declined to link ${{ changeRequest }} #${{ number }}`, stopped: part`Stopped linking ${{ changeRequest }} #${{ number }}`, other: part`Linking ${{ changeRequest }} #${{ number }}` })}`,
    },
  ],
  [
    "Link\nLinking\nLinked\npull requests",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Linking pull requests", completed: "Linked pull requests", failed: "Failed to link pull requests", declined: "Declined to link pull requests", stopped: "Stopped linking pull requests", other: "Linking pull requests" })}`,
      changeRequest: ({
        status,
        changeRequest,
        number,
      }: {
        status: string;
        changeRequest: string;
        number: string;
      }) =>
        msg`${select({ status }, { inProgress: part`Linking ${{ changeRequest }} #${{ number }}`, completed: part`Linked ${{ changeRequest }} #${{ number }}`, failed: part`Failed to link ${{ changeRequest }} #${{ number }}`, declined: part`Declined to link ${{ changeRequest }} #${{ number }}`, stopped: part`Stopped linking ${{ changeRequest }} #${{ number }}`, other: part`Linking ${{ changeRequest }} #${{ number }}` })}`,
    },
  ],
  [
    "Unlink\nUnlinking\nUnlinked\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Unlinking a pull request", completed: "Unlinked a pull request", failed: "Failed to unlink a pull request", declined: "Declined to unlink a pull request", stopped: "Stopped unlinking a pull request", other: "Unlinking a pull request" })}`,
      changeRequest: ({
        status,
        changeRequest,
        number,
      }: {
        status: string;
        changeRequest: string;
        number: string;
      }) =>
        msg`${select({ status }, { inProgress: part`Unlinking ${{ changeRequest }} #${{ number }}`, completed: part`Unlinked ${{ changeRequest }} #${{ number }}`, failed: part`Failed to unlink ${{ changeRequest }} #${{ number }}`, declined: part`Declined to unlink ${{ changeRequest }} #${{ number }}`, stopped: part`Stopped unlinking ${{ changeRequest }} #${{ number }}`, other: part`Unlinking ${{ changeRequest }} #${{ number }}` })}`,
    },
  ],
  [
    "Unlink\nUnlinking\nUnlinked\npull requests by state",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Unlinking pull requests by state", completed: "Unlinked pull requests by state", failed: "Failed to unlink pull requests by state", declined: "Declined to unlink pull requests by state", stopped: "Stopped unlinking pull requests by state", other: "Unlinking pull requests by state" })}`,
      changeRequest: ({
        status,
        changeRequest,
        number,
      }: {
        status: string;
        changeRequest: string;
        number: string;
      }) =>
        msg`${select({ status }, { inProgress: part`Unlinking ${{ changeRequest }} #${{ number }}`, completed: part`Unlinked ${{ changeRequest }} #${{ number }}`, failed: part`Failed to unlink ${{ changeRequest }} #${{ number }}`, declined: part`Declined to unlink ${{ changeRequest }} #${{ number }}`, stopped: part`Stopped unlinking ${{ changeRequest }} #${{ number }}`, other: part`Unlinking ${{ changeRequest }} #${{ number }}` })}`,
    },
  ],
  [
    "Check\nChecking\nChecked\nlinked pull requests",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Checking linked pull requests", completed: "Checked linked pull requests", failed: "Failed to check linked pull requests", declined: "Declined to check linked pull requests", stopped: "Stopped checking linked pull requests", other: "Checking linked pull requests" })}`,
    },
  ],
  [
    "Watch\nWatching\nWatching\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Watching a pull request", completed: "Watching a pull request", failed: "Failed to watch a pull request", declined: "Declined to watch a pull request", stopped: "Stopped watching a pull request", other: "Watching a pull request" })}`,
      changeRequest: ({
        status,
        changeRequest,
        number,
      }: {
        status: string;
        changeRequest: string;
        number: string;
      }) =>
        msg`${select({ status }, { inProgress: part`Watching ${{ changeRequest }} #${{ number }}`, completed: part`Watching ${{ changeRequest }} #${{ number }}`, failed: part`Failed to watch ${{ changeRequest }} #${{ number }}`, declined: part`Declined to watch ${{ changeRequest }} #${{ number }}`, stopped: part`Stopped watching ${{ changeRequest }} #${{ number }}`, other: part`Watching ${{ changeRequest }} #${{ number }}` })}`,
    },
  ],
  [
    "Stop watching\nUnwatching\nStopped watching\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Unwatching a pull request", completed: "Stopped watching a pull request", failed: "Failed to stop watching a pull request", declined: "Declined to stop watching a pull request", stopped: "Stopped unwatching a pull request", other: "Unwatching a pull request" })}`,
      changeRequest: ({
        status,
        changeRequest,
        number,
      }: {
        status: string;
        changeRequest: string;
        number: string;
      }) =>
        msg`${select({ status }, { inProgress: part`Unwatching ${{ changeRequest }} #${{ number }}`, completed: part`Stopped watching ${{ changeRequest }} #${{ number }}`, failed: part`Failed to stop watching ${{ changeRequest }} #${{ number }}`, declined: part`Declined to stop watching ${{ changeRequest }} #${{ number }}`, stopped: part`Stopped unwatching ${{ changeRequest }} #${{ number }}`, other: part`Unwatching ${{ changeRequest }} #${{ number }}` })}`,
    },
  ],
  [
    "Write\nWriting\nStarted writing\nreview guides",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Writing review guides", completed: "Started writing review guides", failed: "Failed to write review guides", declined: "Declined to write review guides", stopped: "Stopped writing review guides", other: "Writing review guides" })}`,
    },
  ],
  [
    "Read\nReading\nRead\na review guide",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading a review guide", completed: "Read a review guide", failed: "Failed to read a review guide", declined: "Declined to read a review guide", stopped: "Stopped reading a review guide", other: "Reading a review guide" })}`,
    },
  ],
  [
    "Search\nSearching\nSearched\npull requests",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Searching pull requests", completed: "Searched pull requests", failed: "Failed to search pull requests", declined: "Declined to search pull requests", stopped: "Stopped searching pull requests", other: "Searching pull requests" })}`,
    },
  ],
  [
    "List\nListing\nListed\nissues",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing issues", completed: "Listed issues", failed: "Failed to list issues", declined: "Declined to list issues", stopped: "Stopped listing issues", other: "Listing issues" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nan issue",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading an issue", completed: "Read an issue", failed: "Failed to read an issue", declined: "Declined to read an issue", stopped: "Stopped reading an issue", other: "Reading an issue" })}`,
    },
  ],
  [
    "File\nFiling\nFiled\nan issue",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Filing an issue", completed: "Filed an issue", failed: "Failed to file an issue", declined: "Declined to file an issue", stopped: "Stopped filing an issue", other: "Filing an issue" })}`,
    },
  ],
  [
    "Comment on\nCommenting on\nCommented on\nan issue",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Commenting on an issue", completed: "Commented on an issue", failed: "Failed to comment on an issue", declined: "Declined to comment on an issue", stopped: "Stopped commenting on an issue", other: "Commenting on an issue" })}`,
    },
  ],
  [
    "Change\nChanging\nChanged\nan issue's state",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Changing an issue's state", completed: "Changed an issue's state", failed: "Failed to change an issue's state", declined: "Declined to change an issue's state", stopped: "Stopped changing an issue's state", other: "Changing an issue's state" })}`,
    },
  ],
  [
    "Link\nLinking\nLinked\nan issue",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Linking an issue", completed: "Linked an issue", failed: "Failed to link an issue", declined: "Declined to link an issue", stopped: "Stopped linking an issue", other: "Linking an issue" })}`,
    },
  ],
  [
    "Unlink\nUnlinking\nUnlinked\nan issue",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Unlinking an issue", completed: "Unlinked an issue", failed: "Failed to unlink an issue", declined: "Declined to unlink an issue", stopped: "Stopped unlinking an issue", other: "Unlinking an issue" })}`,
    },
  ],
  [
    "Check\nChecking\nChecked\nlinked issues",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Checking linked issues", completed: "Checked linked issues", failed: "Failed to check linked issues", declined: "Declined to check linked issues", stopped: "Stopped checking linked issues", other: "Checking linked issues" })}`,
    },
  ],
  [
    "Read\nReading\nRead\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading a pull request", completed: "Read a pull request", failed: "Failed to read a pull request", declined: "Declined to read a pull request", stopped: "Stopped reading a pull request", other: "Reading a pull request" })}`,
    },
  ],
  [
    "List\nListing\nListed\npull requests",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing pull requests", completed: "Listed pull requests", failed: "Failed to list pull requests", declined: "Declined to list pull requests", stopped: "Stopped listing pull requests", other: "Listing pull requests" })}`,
    },
  ],
  [
    "Open\nOpening\nOpened\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Opening a pull request", completed: "Opened a pull request", failed: "Failed to open a pull request", declined: "Declined to open a pull request", stopped: "Stopped opening a pull request", other: "Opening a pull request" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating a pull request", completed: "Updated a pull request", failed: "Failed to update a pull request", declined: "Declined to update a pull request", stopped: "Stopped updating a pull request", other: "Updating a pull request" })}`,
    },
  ],
  [
    "Respond\nResponding\nResponded\non a pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Responding on a pull request", completed: "Responded on a pull request", failed: "Failed to respond on a pull request", declined: "Declined to respond on a pull request", stopped: "Stopped responding on a pull request", other: "Responding on a pull request" })}`,
    },
  ],
  [
    "Review\nReviewing\nReviewed\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reviewing a pull request", completed: "Reviewed a pull request", failed: "Failed to review a pull request", declined: "Declined to review a pull request", stopped: "Stopped reviewing a pull request", other: "Reviewing a pull request" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nCI logs",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading CI logs", completed: "Read CI logs", failed: "Failed to read CI logs", declined: "Declined to read CI logs", stopped: "Stopped reading CI logs", other: "Reading CI logs" })}`,
    },
  ],
  [
    "Re-run\nRe-running\nRe-ran\nCI",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Re-running CI", completed: "Re-ran CI", failed: "Failed to re-run CI", declined: "Declined to re-run CI", stopped: "Stopped re-running CI", other: "Re-running CI" })}`,
    },
  ],
  [
    "Merge\nMerging\nMerged\na pull request",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Merging a pull request", completed: "Merged a pull request", failed: "Failed to merge a pull request", declined: "Declined to merge a pull request", stopped: "Stopped merging a pull request", other: "Merging a pull request" })}`,
    },
  ],
  [
    "Use\nUsing\nUsed\nworkflow runs",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Using workflow runs", completed: "Used workflow runs", failed: "Failed to use workflow runs", declined: "Declined to use workflow runs", stopped: "Stopped using workflow runs", other: "Using workflow runs" })}`,
    },
  ],
  [
    "Submit\nSubmitting\nSubmitted\nthe result",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Submitting the result", completed: "Submitted the result", failed: "Failed to submit the result", declined: "Declined to submit the result", stopped: "Stopped submitting the result", other: "Submitting the result" })}`,
    },
  ],
  [
    "Get\nGetting\nGot\norchestration capabilities",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Getting orchestration capabilities", completed: "Got orchestration capabilities", failed: "Failed to get orchestration capabilities", declined: "Declined to get orchestration capabilities", stopped: "Stopped getting orchestration capabilities", other: "Getting orchestration capabilities" })}`,
    },
  ],
  [
    "Delegate\nDelegating\nDelegated\na child task",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Delegating a child task", completed: "Delegated a child task", failed: "Failed to delegate a child task", declined: "Declined to delegate a child task", stopped: "Stopped delegating a child task", other: "Delegating a child task" })}`,
    },
  ],
  [
    "Get\nGetting\nGot\ndelegated task status",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Getting delegated task status", completed: "Got delegated task status", failed: "Failed to get delegated task status", declined: "Declined to get delegated task status", stopped: "Stopped getting delegated task status", other: "Getting delegated task status" })}`,
    },
  ],
  [
    "Cancel\nCanceling\nRequested cancellation of\na delegated task",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Canceling a delegated task", completed: "Requested cancellation of a delegated task", failed: "Failed to cancel a delegated task", declined: "Declined to cancel a delegated task", stopped: "Stopped canceling a delegated task", other: "Canceling a delegated task" })}`,
    },
  ],
  [
    "Schedule\nScheduling\nScheduled\na task",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Scheduling a task", completed: "Scheduled a task", failed: "Failed to schedule a task", declined: "Declined to schedule a task", stopped: "Stopped scheduling a task", other: "Scheduling a task" })}`,
    },
  ],
  [
    "List\nListing\nListed\nscheduled tasks",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing scheduled tasks", completed: "Listed scheduled tasks", failed: "Failed to list scheduled tasks", declined: "Declined to list scheduled tasks", stopped: "Stopped listing scheduled tasks", other: "Listing scheduled tasks" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\na scheduled task",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating a scheduled task", completed: "Updated a scheduled task", failed: "Failed to update a scheduled task", declined: "Declined to update a scheduled task", stopped: "Stopped updating a scheduled task", other: "Updating a scheduled task" })}`,
    },
  ],
  [
    "Delete\nDeleting\nRequested deletion of\na scheduled task",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Deleting a scheduled task", completed: "Requested deletion of a scheduled task", failed: "Failed to delete a scheduled task", declined: "Declined to delete a scheduled task", stopped: "Stopped deleting a scheduled task", other: "Deleting a scheduled task" })}`,
    },
  ],
  [
    "Ask for\nAsking for\nAsked for\na secret",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Asking for a secret", completed: "Asked for a secret", failed: "Failed to ask for a secret", declined: "Declined to ask for a secret", stopped: "Stopped asking for a secret", other: "Asking for a secret" })}`,
    },
  ],
  [
    "Create\nCreating\nCreated\nOnicode threads",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Creating Onicode threads", completed: "Created Onicode threads", failed: "Failed to create Onicode threads", declined: "Declined to create Onicode threads", stopped: "Stopped creating Onicode threads", other: "Creating Onicode threads" })}`,
    },
  ],
  [
    "Start\nStarting\nStarted\nan Onicode thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Starting an Onicode thread", completed: "Started an Onicode thread", failed: "Failed to start an Onicode thread", declined: "Declined to start an Onicode thread", stopped: "Stopped starting an Onicode thread", other: "Starting an Onicode thread" })}`,
    },
  ],
  [
    "List\nListing\nListed\nOnicode threads",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing Onicode threads", completed: "Listed Onicode threads", failed: "Failed to list Onicode threads", declined: "Declined to list Onicode threads", stopped: "Stopped listing Onicode threads", other: "Listing Onicode threads" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nan Onicode thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading an Onicode thread", completed: "Read an Onicode thread", failed: "Failed to read an Onicode thread", declined: "Declined to read an Onicode thread", stopped: "Stopped reading an Onicode thread", other: "Reading an Onicode thread" })}`,
    },
  ],
  [
    "Send\nSending\nSent\nto an Onicode thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Sending to an Onicode thread", completed: "Sent to an Onicode thread", failed: "Failed to send to an Onicode thread", declined: "Declined to send to an Onicode thread", stopped: "Stopped sending to an Onicode thread", other: "Sending to an Onicode thread" })}`,
    },
  ],
  [
    "Wait\nWaiting\nWaited\nfor an Onicode thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Waiting for an Onicode thread", completed: "Waited for an Onicode thread", failed: "Failed to wait for an Onicode thread", declined: "Declined to wait for an Onicode thread", stopped: "Stopped waiting for an Onicode thread", other: "Waiting for an Onicode thread" })}`,
    },
  ],
  [
    "Stop\nStopping\nRequested a stop for\na workflow",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Stopping a workflow", completed: "Requested a stop for a workflow", failed: "Failed to stop a workflow", declined: "Declined to stop a workflow", stopped: "Stopped stopping a workflow", other: "Stopping a workflow" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\nbackground waits",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating background waits", completed: "Updated background waits", failed: "Failed to update background waits", declined: "Declined to update background waits", stopped: "Stopped updating background waits", other: "Updating background waits" })}`,
    },
  ],
  [
    "Interrupt\nInterrupting\nRequested an interrupt of\nan Onicode thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Interrupting an Onicode thread", completed: "Requested an interrupt of an Onicode thread", failed: "Failed to interrupt an Onicode thread", declined: "Declined to interrupt an Onicode thread", stopped: "Stopped interrupting an Onicode thread", other: "Interrupting an Onicode thread" })}`,
    },
  ],
  [
    "Hand off\nHanding off\nHanded off\nthread to a git worktree",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Handing off thread to a git worktree", completed: "Handed off thread to a git worktree", failed: "Failed to hand off thread to a git worktree", declined: "Declined to hand off thread to a git worktree", stopped: "Stopped handing off thread to a git worktree", other: "Handing off thread to a git worktree" })}`,
    },
  ],
  [
    "Get\nGetting\nGot\nthread worktree status",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Getting thread worktree status", completed: "Got thread worktree status", failed: "Failed to get thread worktree status", declined: "Declined to get thread worktree status", stopped: "Stopped getting thread worktree status", other: "Getting thread worktree status" })}`,
    },
  ],
  [
    "Get\nGetting\nGot\npreview browser status",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Getting preview browser status", completed: "Got preview browser status", failed: "Failed to get preview browser status", declined: "Declined to get preview browser status", stopped: "Stopped getting preview browser status", other: "Getting preview browser status" })}`,
    },
  ],
  [
    "Open\nOpening\nOpened\na page in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Opening a page in the preview browser", completed: "Opened a page in the preview browser", failed: "Failed to open a page in the preview browser", declined: "Declined to open a page in the preview browser", stopped: "Stopped opening a page in the preview browser", other: "Opening a page in the preview browser" })}`,
    },
  ],
  [
    "Navigate\nNavigating\nNavigated\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Navigating the preview browser", completed: "Navigated the preview browser", failed: "Failed to navigate the preview browser", declined: "Declined to navigate the preview browser", stopped: "Stopped navigating the preview browser", other: "Navigating the preview browser" })}`,
    },
  ],
  [
    "Respond\nResponding\nResponded\nto a preview browser dialog",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Responding to a preview browser dialog", completed: "Responded to a preview browser dialog", failed: "Failed to respond to a preview browser dialog", declined: "Declined to respond to a preview browser dialog", stopped: "Stopped responding to a preview browser dialog", other: "Responding to a preview browser dialog" })}`,
    },
  ],
  [
    "Take a snapshot of\nTaking a snapshot of\nTook a snapshot of\nthe preview page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Taking a snapshot of the preview page", completed: "Took a snapshot of the preview page", failed: "Failed to take a snapshot of the preview page", declined: "Declined to take a snapshot of the preview page", stopped: "Stopped taking a snapshot of the preview page", other: "Taking a snapshot of the preview page" })}`,
    },
  ],
  [
    "Use\nUsing\nUsed\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Using the preview browser", completed: "Used the preview browser", failed: "Failed to use the preview browser", declined: "Declined to use the preview browser", stopped: "Stopped using the preview browser", other: "Using the preview browser" })}`,
    },
  ],
  [
    "Click\nClicking\nClicked\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Clicking in the preview browser", completed: "Clicked in the preview browser", failed: "Failed to click in the preview browser", declined: "Declined to click in the preview browser", stopped: "Stopped clicking in the preview browser", other: "Clicking in the preview browser" })}`,
    },
  ],
  [
    "Press\nPressing\nPressed\na key in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Pressing a key in the preview browser", completed: "Pressed a key in the preview browser", failed: "Failed to press a key in the preview browser", declined: "Declined to press a key in the preview browser", stopped: "Stopped pressing a key in the preview browser", other: "Pressing a key in the preview browser" })}`,
    },
  ],
  [
    "Type\nTyping\nTyped\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Typing in the preview browser", completed: "Typed in the preview browser", failed: "Failed to type in the preview browser", declined: "Declined to type in the preview browser", stopped: "Stopped typing in the preview browser", other: "Typing in the preview browser" })}`,
    },
  ],
  [
    "Hover\nHovering\nHovered\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Hovering in the preview browser", completed: "Hovered in the preview browser", failed: "Failed to hover in the preview browser", declined: "Declined to hover in the preview browser", stopped: "Stopped hovering in the preview browser", other: "Hovering in the preview browser" })}`,
    },
  ],
  [
    "Choose\nChoosing\nChose\nan option in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Choosing an option in the preview browser", completed: "Chose an option in the preview browser", failed: "Failed to choose an option in the preview browser", declined: "Declined to choose an option in the preview browser", stopped: "Stopped choosing an option in the preview browser", other: "Choosing an option in the preview browser" })}`,
    },
  ],
  [
    "Drag\nDragging\nDragged\nin the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Dragging in the preview browser", completed: "Dragged in the preview browser", failed: "Failed to drag in the preview browser", declined: "Declined to drag in the preview browser", stopped: "Stopped dragging in the preview browser", other: "Dragging in the preview browser" })}`,
    },
  ],
  [
    "Upload\nUploading\nUploaded\nfiles to the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Uploading files to the preview browser", completed: "Uploaded files to the preview browser", failed: "Failed to upload files to the preview browser", declined: "Declined to upload files to the preview browser", stopped: "Stopped uploading files to the preview browser", other: "Uploading files to the preview browser" })}`,
    },
  ],
  [
    "Scroll\nScrolling\nScrolled\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Scrolling the preview browser", completed: "Scrolled the preview browser", failed: "Failed to scroll the preview browser", declined: "Declined to scroll the preview browser", stopped: "Stopped scrolling the preview browser", other: "Scrolling the preview browser" })}`,
    },
  ],
  [
    "Resize\nResizing\nResized\nthe preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Resizing the preview browser", completed: "Resized the preview browser", failed: "Failed to resize the preview browser", declined: "Declined to resize the preview browser", stopped: "Stopped resizing the preview browser", other: "Resizing the preview browser" })}`,
    },
  ],
  [
    "Evaluate\nEvaluating\nEvaluated\nscript in the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Evaluating script in the preview browser", completed: "Evaluated script in the preview browser", failed: "Failed to evaluate script in the preview browser", declined: "Declined to evaluate script in the preview browser", stopped: "Stopped evaluating script in the preview browser", other: "Evaluating script in the preview browser" })}`,
    },
  ],
  [
    "Wait\nWaiting\nWaited\nfor the preview page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Waiting for the preview page", completed: "Waited for the preview page", failed: "Failed to wait for the preview page", declined: "Declined to wait for the preview page", stopped: "Stopped waiting for the preview page", other: "Waiting for the preview page" })}`,
    },
  ],
  [
    "Set\nSetting\nSet\npreview browser appearance",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Setting preview browser appearance", completed: "Set preview browser appearance", failed: "Failed to set preview browser appearance", declined: "Declined to set preview browser appearance", stopped: "Stopped setting preview browser appearance", other: "Setting preview browser appearance" })}`,
    },
  ],
  [
    "Start\nStarting\nStarted\nrecording the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Starting recording the preview browser", completed: "Started recording the preview browser", failed: "Failed to start recording the preview browser", declined: "Declined to start recording the preview browser", stopped: "Stopped starting recording the preview browser", other: "Starting recording the preview browser" })}`,
    },
  ],
  [
    "Stop\nStopping\nStopped\nrecording the preview browser",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Stopping recording the preview browser", completed: "Stopped recording the preview browser", failed: "Failed to stop recording the preview browser", declined: "Declined to stop recording the preview browser", stopped: "Stopped stopping recording the preview browser", other: "Stopping recording the preview browser" })}`,
    },
  ],
  [
    "List\nListing\nListed\nsimulators and emulators",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing simulators and emulators", completed: "Listed simulators and emulators", failed: "Failed to list simulators and emulators", declined: "Declined to list simulators and emulators", stopped: "Stopped listing simulators and emulators", other: "Listing simulators and emulators" })}`,
    },
  ],
  [
    "Open\nOpening\nOpened\na device in the Device panel",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Opening a device in the Device panel", completed: "Opened a device in the Device panel", failed: "Failed to open a device in the Device panel", declined: "Declined to open a device in the Device panel", stopped: "Stopped opening a device in the Device panel", other: "Opening a device in the Device panel" })}`,
    },
  ],
  [
    "Take a screenshot of\nTaking a screenshot of\nTook a screenshot of\nthe device",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Taking a screenshot of the device", completed: "Took a screenshot of the device", failed: "Failed to take a screenshot of the device", declined: "Declined to take a screenshot of the device", stopped: "Stopped taking a screenshot of the device", other: "Taking a screenshot of the device" })}`,
    },
  ],
  [
    "Close\nClosing\nClosed\na device",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Closing a device", completed: "Closed a device", failed: "Failed to close a device", declined: "Declined to close a device", stopped: "Stopped closing a device", other: "Closing a device" })}`,
    },
  ],
  [
    "Run\nRunning\nRequested a run of\na scheduled task",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Running a scheduled task", completed: "Requested a run of a scheduled task", failed: "Failed to run a scheduled task", declined: "Declined to run a scheduled task", stopped: "Stopped running a scheduled task", other: "Running a scheduled task" })}`,
    },
  ],
  [
    "Manage\nManaging\nManaged\nqueued messages",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Managing queued messages", completed: "Managed queued messages", failed: "Failed to manage queued messages", declined: "Declined to manage queued messages", stopped: "Stopped managing queued messages", other: "Managing queued messages" })}`,
    },
  ],
  [
    "Handle\nHandling\nHandled\npending questions",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Handling pending questions", completed: "Handled pending questions", failed: "Failed to handle pending questions", declined: "Declined to handle pending questions", stopped: "Stopped handling pending questions", other: "Handling pending questions" })}`,
    },
  ],
  [
    "List\nListing\nListed\nqueued messages",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing queued messages", completed: "Listed queued messages", failed: "Failed to list queued messages", declined: "Declined to list queued messages", stopped: "Stopped listing queued messages", other: "Listing queued messages" })}`,
    },
  ],
  [
    "Read\nReading\nRead\na queued message",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading a queued message", completed: "Read a queued message", failed: "Failed to read a queued message", declined: "Declined to read a queued message", stopped: "Stopped reading a queued message", other: "Reading a queued message" })}`,
    },
  ],
  [
    "Edit\nEditing\nEdited\na queued message",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Editing a queued message", completed: "Edited a queued message", failed: "Failed to edit a queued message", declined: "Declined to edit a queued message", stopped: "Stopped editing a queued message", other: "Editing a queued message" })}`,
    },
  ],
  [
    "Cancel\nCanceling\nRequested cancellation of\na queued run",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Canceling a queued run", completed: "Requested cancellation of a queued run", failed: "Failed to cancel a queued run", declined: "Declined to cancel a queued run", stopped: "Stopped canceling a queued run", other: "Canceling a queued run" })}`,
    },
  ],
  [
    "Reorder\nReordering\nReordered\na queued run",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reordering a queued run", completed: "Reordered a queued run", failed: "Failed to reorder a queued run", declined: "Declined to reorder a queued run", stopped: "Stopped reordering a queued run", other: "Reordering a queued run" })}`,
    },
  ],
  [
    "Steer with\nSteering with\nRequested steering with\na queued message",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Steering with a queued message", completed: "Requested steering with a queued message", failed: "Failed to steer with a queued message", declined: "Declined to steer with a queued message", stopped: "Stopped steering with a queued message", other: "Steering with a queued message" })}`,
    },
  ],
  [
    "List\nListing\nListed\npending questions",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing pending questions", completed: "Listed pending questions", failed: "Failed to list pending questions", declined: "Declined to list pending questions", stopped: "Stopped listing pending questions", other: "Listing pending questions" })}`,
    },
  ],
  [
    "Read\nReading\nRead\npending questions",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading pending questions", completed: "Read pending questions", failed: "Failed to read pending questions", declined: "Declined to read pending questions", stopped: "Stopped reading pending questions", other: "Reading pending questions" })}`,
    },
  ],
  [
    "Answer\nAnswering\nAnswered\npending questions",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Answering pending questions", completed: "Answered pending questions", failed: "Failed to answer pending questions", declined: "Declined to answer pending questions", stopped: "Stopped answering pending questions", other: "Answering pending questions" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nthread configuration",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading thread configuration", completed: "Read thread configuration", failed: "Failed to read thread configuration", declined: "Declined to read thread configuration", stopped: "Stopped reading thread configuration", other: "Reading thread configuration" })}`,
    },
  ],
  [
    "Use\nUsing\nUsed\nthread model settings",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Using thread model settings", completed: "Used thread model settings", failed: "Failed to use thread model settings", declined: "Declined to use thread model settings", stopped: "Stopped using thread model settings", other: "Using thread model settings" })}`,
    },
  ],
  [
    "Use\nUsing\nUsed\nthread transfers",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Using thread transfers", completed: "Used thread transfers", failed: "Failed to use thread transfers", declined: "Declined to use thread transfers", stopped: "Stopped using thread transfers", other: "Using thread transfers" })}`,
    },
  ],
  [
    "Fork\nForking\nRequested a fork of\nthis thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Forking this thread", completed: "Requested a fork of this thread", failed: "Failed to fork this thread", declined: "Declined to fork this thread", stopped: "Stopped forking this thread", other: "Forking this thread" })}`,
    },
  ],
  [
    "Merge\nMerging\nRequested a merge of\nthread context",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Merging thread context", completed: "Requested a merge of thread context", failed: "Failed to merge thread context", declined: "Declined to merge thread context", stopped: "Stopped merging thread context", other: "Merging thread context" })}`,
    },
  ],
  [
    "Search\nSearching\nSearched\nthread content",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Searching thread content", completed: "Searched thread content", failed: "Failed to search thread content", declined: "Declined to search thread content", stopped: "Stopped searching thread content", other: "Searching thread content" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nthread transfers",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading thread transfers", completed: "Read thread transfers", failed: "Failed to read thread transfers", declined: "Declined to read thread transfers", stopped: "Stopped reading thread transfers", other: "Reading thread transfers" })}`,
    },
  ],
  [
    "Organize\nOrganizing\nOrganized\na thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Organizing a thread", completed: "Organized a thread", failed: "Failed to organize a thread", declined: "Declined to organize a thread", stopped: "Stopped organizing a thread", other: "Organizing a thread" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\nOnicode thread metadata",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating Onicode thread metadata", completed: "Updated Onicode thread metadata", failed: "Failed to update Onicode thread metadata", declined: "Declined to update Onicode thread metadata", stopped: "Stopped updating Onicode thread metadata", other: "Updating Onicode thread metadata" })}`,
    },
  ],
  [
    "List\nListing\nListed\nworkspace branches",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing workspace branches", completed: "Listed workspace branches", failed: "Failed to list workspace branches", declined: "Declined to list workspace branches", stopped: "Stopped listing workspace branches", other: "Listing workspace branches" })}`,
    },
  ],
  [
    "List\nListing\nListed\npreview tabs",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing preview tabs", completed: "Listed preview tabs", failed: "Failed to list preview tabs", declined: "Declined to list preview tabs", stopped: "Stopped listing preview tabs", other: "Listing preview tabs" })}`,
    },
  ],
  [
    "Close\nClosing\nClosed\na preview tab",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Closing a preview tab", completed: "Closed a preview tab", failed: "Failed to close a preview tab", declined: "Declined to close a preview tab", stopped: "Stopped closing a preview tab", other: "Closing a preview tab" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nenvironment preferences",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading environment preferences", completed: "Read environment preferences", failed: "Failed to read environment preferences", declined: "Declined to read environment preferences", stopped: "Stopped reading environment preferences", other: "Reading environment preferences" })}`,
    },
  ],
  [
    "List\nListing\nListed\nlinked environments",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing linked environments", completed: "Listed linked environments", failed: "Failed to list linked environments", declined: "Declined to list linked environments", stopped: "Stopped listing linked environments", other: "Listing linked environments" })}`,
    },
  ],
  [
    "Ask to link\nAsking to link\nAsked to link\nan environment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Asking to link an environment", completed: "Asked to link an environment", failed: "Failed to ask to link an environment", declined: "Declined to ask to link an environment", stopped: "Stopped asking to link an environment", other: "Asking to link an environment" })}`,
    },
  ],
  [
    "Forget\nForgetting\nForgot\na linked environment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Forgetting a linked environment", completed: "Forgot a linked environment", failed: "Failed to forget a linked environment", declined: "Declined to forget a linked environment", stopped: "Stopped forgetting a linked environment", other: "Forgetting a linked environment" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\nenvironment preferences",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating environment preferences", completed: "Updated environment preferences", failed: "Failed to update environment preferences", declined: "Declined to update environment preferences", stopped: "Stopped updating environment preferences", other: "Updating environment preferences" })}`,
    },
  ],
  [
    "Save\nSaving\nSaved\na memory note",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Saving a memory note", completed: "Saved a memory note", failed: "Failed to save a memory note", declined: "Declined to save a memory note", stopped: "Stopped saving a memory note", other: "Saving a memory note" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\na memory note",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating a memory note", completed: "Updated a memory note", failed: "Failed to update a memory note", declined: "Declined to update a memory note", stopped: "Stopped updating a memory note", other: "Updating a memory note" })}`,
    },
  ],
  [
    "Delete\nDeleting\nDeleted\na memory note",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Deleting a memory note", completed: "Deleted a memory note", failed: "Failed to delete a memory note", declined: "Declined to delete a memory note", stopped: "Stopped deleting a memory note", other: "Deleting a memory note" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nmemory notes",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading memory notes", completed: "Read memory notes", failed: "Failed to read memory notes", declined: "Declined to read memory notes", stopped: "Stopped reading memory notes", other: "Reading memory notes" })}`,
    },
  ],
  [
    "Search\nSearching\nSearched\nmemory",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Searching memory", completed: "Searched memory", failed: "Failed to search memory", declined: "Declined to search memory", stopped: "Stopped searching memory", other: "Searching memory" })}`,
    },
  ],
  [
    "Read\nReading\nRead\nthemes",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading themes", completed: "Read themes", failed: "Failed to read themes", declined: "Declined to read themes", stopped: "Stopped reading themes", other: "Reading themes" })}`,
    },
  ],
  [
    "Set\nSetting\nSet\nthe theme",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Setting the theme", completed: "Set the theme", failed: "Failed to set the theme", declined: "Declined to set the theme", stopped: "Stopped setting the theme", other: "Setting the theme" })}`,
    },
  ],
  [
    "Ask\nAsking\nAsked\nto move this thread to another environment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Asking to move this thread to another environment", completed: "Asked to move this thread to another environment", failed: "Failed to ask to move this thread to another environment", declined: "Declined to ask to move this thread to another environment", stopped: "Stopped asking to move this thread to another environment", other: "Asking to move this thread to another environment" })}`,
    },
  ],
  [
    "Import\nImporting\nImported\na thread from another environment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Importing a thread from another environment", completed: "Imported a thread from another environment", failed: "Failed to import a thread from another environment", declined: "Declined to import a thread from another environment", stopped: "Stopped importing a thread from another environment", other: "Importing a thread from another environment" })}`,
    },
  ],
  [
    "List\nListing\nListed\nMCP servers",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing MCP servers",
            completed: "Listed MCP servers",
            failed: "Failed to list MCP servers",
            declined: "Declined to list MCP servers",
            stopped: "Stopped listing MCP servers",
            other: "Listing MCP servers",
          },
        )}`,
    },
  ],
  [
    "Set up\nSetting up\nSet up\nan MCP server",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Setting up an MCP server",
            completed: "Set up an MCP server",
            failed: "Failed to set up an MCP server",
            declined: "Declined to set up an MCP server",
            stopped: "Stopped setting up an MCP server",
            other: "Setting up an MCP server",
          },
        )}`,
    },
  ],
  [
    "Remove\nRemoving\nRemoved\nan MCP server",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Removing an MCP server",
            completed: "Removed an MCP server",
            failed: "Failed to remove an MCP server",
            declined: "Declined to remove an MCP server",
            stopped: "Stopped removing an MCP server",
            other: "Removing an MCP server",
          },
        )}`,
    },
  ],
  [
    "Read\nReading\nRead\nyour instructions",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Reading your instructions",
            completed: "Read your instructions",
            failed: "Failed to read your instructions",
            declined: "Declined to read your instructions",
            stopped: "Stopped reading your instructions",
            other: "Reading your instructions",
          },
        )}`,
    },
  ],
  [
    "Propose\nProposing\nProposed\nan instructions change",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Proposing an instructions change",
            completed: "Proposed an instructions change",
            failed: "Failed to propose an instructions change",
            declined: "Declined to propose an instructions change",
            stopped: "Stopped proposing an instructions change",
            other: "Proposing an instructions change",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\nplugins",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing plugins",
            completed: "Listed plugins",
            failed: "Failed to list plugins",
            declined: "Declined to list plugins",
            stopped: "Stopped listing plugins",
            other: "Listing plugins",
          },
        )}`,
    },
  ],
  [
    "Install\nInstalling\nInstalled\na plugin",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Installing a plugin",
            completed: "Installed a plugin",
            failed: "Failed to install a plugin",
            declined: "Declined to install a plugin",
            stopped: "Stopped installing a plugin",
            other: "Installing a plugin",
          },
        )}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\na plugin",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Updating a plugin",
            completed: "Updated a plugin",
            failed: "Failed to update a plugin",
            declined: "Declined to update a plugin",
            stopped: "Stopped updating a plugin",
            other: "Updating a plugin",
          },
        )}`,
    },
  ],
  [
    "Uninstall\nUninstalling\nUninstalled\na plugin",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Uninstalling a plugin",
            completed: "Uninstalled a plugin",
            failed: "Failed to uninstall a plugin",
            declined: "Declined to uninstall a plugin",
            stopped: "Stopped uninstalling a plugin",
            other: "Uninstalling a plugin",
          },
        )}`,
    },
  ],
  [
    "Launch\nLaunching\nLaunched\na project thread",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Launching a project thread", completed: "Launched a project thread", failed: "Failed to launch a project thread", declined: "Declined to launch a project thread", stopped: "Stopped launching a project thread", other: "Launching a project thread" })}`,
    },
  ],
  [
    "List\nListing\nListed\nprojects",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Listing projects", completed: "Listed projects", failed: "Failed to list projects", declined: "Declined to list projects", stopped: "Stopped listing projects", other: "Listing projects" })}`,
    },
  ],
  [
    "Read\nReading\nRead\na project",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Reading a project", completed: "Read a project", failed: "Failed to read a project", declined: "Declined to read a project", stopped: "Stopped reading a project", other: "Reading a project" })}`,
    },
  ],
  [
    "Register\nRegistering\nRegistered\na project",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Registering a project", completed: "Registered a project", failed: "Failed to register a project", declined: "Declined to register a project", stopped: "Stopped registering a project", other: "Registering a project" })}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\na project",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Updating a project", completed: "Updated a project", failed: "Failed to update a project", declined: "Declined to update a project", stopped: "Stopped updating a project", other: "Updating a project" })}`,
    },
  ],
  [
    "Delete\nDeleting\nDeleted\na project",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Deleting a project", completed: "Deleted a project", failed: "Failed to delete a project", declined: "Declined to delete a project", stopped: "Stopped deleting a project", other: "Deleting a project" })}`,
    },
  ],
  [
    "Clone\nCloning\nCloned\na repository",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Cloning a repository", completed: "Cloned a repository", failed: "Failed to clone a repository", declined: "Declined to clone a repository", stopped: "Stopped cloning a repository", other: "Cloning a repository" })}`,
    },
  ],
  [
    "Prepare\nPreparing\nPrepared\nan attachment upload",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Preparing an attachment upload", completed: "Prepared an attachment upload", failed: "Failed to prepare an attachment upload", declined: "Declined to prepare an attachment upload", stopped: "Stopped preparing an attachment upload", other: "Preparing an attachment upload" })}`,
    },
  ],
  [
    "Discard\nDiscarding\nDiscarded\na pending attachment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Discarding a pending attachment", completed: "Discarded a pending attachment", failed: "Failed to discard a pending attachment", declined: "Declined to discard a pending attachment", stopped: "Stopped discarding a pending attachment", other: "Discarding a pending attachment" })}`,
    },
  ],
  [
    "Send\nSending\nSent\nattachments",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Sending attachments", completed: "Sent attachments", failed: "Failed to send attachments", declined: "Declined to send attachments", stopped: "Stopped sending attachments", other: "Sending attachments" })}`,
    },
  ],
  [
    "Preview\nPreviewing\nPreviewed\nan HTML page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Previewing an HTML page", completed: "Previewed an HTML page", failed: "Failed to preview an HTML page", declined: "Declined to preview an HTML page", stopped: "Stopped previewing an HTML page", other: "Previewing an HTML page" })}`,
    },
  ],
  [
    "Render\nRendering\nRendered\nan HTML page",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Rendering an HTML page", completed: "Rendered an HTML page", failed: "Failed to render an HTML page", declined: "Declined to render an HTML page", stopped: "Stopped rendering an HTML page", other: "Rendering an HTML page" })}`,
    },
  ],
  [
    "Send\nSending\nSent\na message",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Sending a message", completed: "Sent a message", failed: "Failed to send a message", declined: "Declined to send a message", stopped: "Stopped sending a message", other: "Sending a message" })}`,
    },
  ],
  [
    "Run\nRunning\nRan\na script",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select({ status }, { inProgress: "Running a script", completed: "Ran a script", failed: "Failed to run a script", declined: "Declined to run a script", stopped: "Stopped running a script", other: "Running a script" })}`,
    },
  ],
  [
    "List\nListing\nListed\nskills",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing skills",
            completed: "Listed skills",
            failed: "Failed to list skills",
            declined: "Declined to list skills",
            stopped: "Stopped listing skills",
            other: "Listing skills",
          },
        )}`,
    },
  ],
  [
    "Read\nReading\nRead\na skill",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Reading a skill",
            completed: "Read a skill",
            failed: "Failed to read a skill",
            declined: "Declined to read a skill",
            stopped: "Stopped reading a skill",
            other: "Reading a skill",
          },
        )}`,
    },
  ],
  [
    "Search\nSearching\nSearched\nskills",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Searching skills",
            completed: "Searched skills",
            failed: "Failed to search skills",
            declined: "Declined to search skills",
            stopped: "Stopped searching skills",
            other: "Searching skills",
          },
        )}`,
    },
  ],
  [
    "Install\nInstalling\nInstalled\nskills",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Installing skills",
            completed: "Installed skills",
            failed: "Failed to install skills",
            declined: "Declined to install skills",
            stopped: "Stopped installing skills",
            other: "Installing skills",
          },
        )}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\na skill",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Updating a skill",
            completed: "Updated a skill",
            failed: "Failed to update a skill",
            declined: "Declined to update a skill",
            stopped: "Stopped updating a skill",
            other: "Updating a skill",
          },
        )}`,
    },
  ],
  [
    "Delete\nDeleting\nDeleted\na skill",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Deleting a skill",
            completed: "Deleted a skill",
            failed: "Failed to delete a skill",
            declined: "Declined to delete a skill",
            stopped: "Stopped deleting a skill",
            other: "Deleting a skill",
          },
        )}`,
    },
  ],
  [
    "Import\nImporting\nImported\na skill",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Importing a skill",
            completed: "Imported a skill",
            failed: "Failed to import a skill",
            declined: "Declined to import a skill",
            stopped: "Stopped importing a skill",
            other: "Importing a skill",
          },
        )}`,
    },
  ],
  [
    "Switch\nSwitching\nSwitched\na skill",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Switching a skill",
            completed: "Switched a skill",
            failed: "Failed to switch a skill",
            declined: "Declined to switch a skill",
            stopped: "Stopped switching a skill",
            other: "Switching a skill",
          },
        )}`,
    },
  ],
  [
    "Trust\nTrusting\nTrusted\na project MCP server",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Trusting a project MCP server",
            completed: "Trusted a project MCP server",
            failed: "Failed to trust a project MCP server",
            declined: "Declined to trust a project MCP server",
            stopped: "Stopped trusting a project MCP server",
            other: "Trusting a project MCP server",
          },
        )}`,
    },
  ],
  [
    "Remove\nRemoving\nRemoved\na trusted project MCP server",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Removing a trusted project MCP server",
            completed: "Removed a trusted project MCP server",
            failed: "Failed to remove a trusted project MCP server",
            declined: "Declined to remove a trusted project MCP server",
            stopped: "Stopped removing a trusted project MCP server",
            other: "Removing a trusted project MCP server",
          },
        )}`,
    },
  ],
  [
    "Update\nUpdating\nUpdated\ninstructions from another environment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Updating instructions from another environment",
            completed: "Updated instructions from another environment",
            failed: "Failed to update instructions from another environment",
            declined: "Declined to update instructions from another environment",
            stopped: "Stopped updating instructions from another environment",
            other: "Updating instructions from another environment",
          },
        )}`,
    },
  ],
  [
    "Manage\nManaging\nManaged\na plugin from another environment",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Managing a plugin from another environment",
            completed: "Managed a plugin from another environment",
            failed: "Failed to manage a plugin from another environment",
            declined: "Declined to manage a plugin from another environment",
            stopped: "Stopped managing a plugin from another environment",
            other: "Managing a plugin from another environment",
          },
        )}`,
    },
  ],
  [
    "Read\nReading\nRead\nprofile sync status",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Reading profile sync status",
            completed: "Read profile sync status",
            failed: "Failed to read profile sync status",
            declined: "Declined to read profile sync status",
            stopped: "Stopped reading profile sync status",
            other: "Reading profile sync status",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\nsynced machines",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing synced machines",
            completed: "Listed synced machines",
            failed: "Failed to list synced machines",
            declined: "Declined to list synced machines",
            stopped: "Stopped listing synced machines",
            other: "Listing synced machines",
          },
        )}`,
    },
  ],
  [
    "List\nListing\nListed\npending sync approvals",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Listing pending sync approvals",
            completed: "Listed pending sync approvals",
            failed: "Failed to list pending sync approvals",
            declined: "Declined to list pending sync approvals",
            stopped: "Stopped listing pending sync approvals",
            other: "Listing pending sync approvals",
          },
        )}`,
    },
  ],
  [
    "Reconcile\nReconciling\nReconciled\nprofile sync",
    {
      detail: ({ status }: { status: string }) =>
        msg`${select(
          { status },
          {
            inProgress: "Reconciling profile sync",
            completed: "Reconciled profile sync",
            failed: "Failed to reconcile profile sync",
            declined: "Declined to reconcile profile sync",
            stopped: "Stopped reconciling profile sync",
            other: "Reconciling profile sync",
          },
        )}`,
    },
  ],
]);
