/**
 * Where the host auto-merges stacks, a stacked layer's auto-merge request is the stack's, which
 * only the stack's cancel reaches; until membership is known the layer may be stacked. A merge
 * queue entry always dequeues on the pull request itself.
 */
export function allowsSinglePullRequestAutoMergeCancel(input: {
  readonly stackAutoMerge: boolean;
  readonly canMergeSinglePullRequest: boolean;
  readonly inMergeQueue?: boolean;
}): boolean {
  return input.inMergeQueue === true || !input.stackAutoMerge || input.canMergeSinglePullRequest;
}
