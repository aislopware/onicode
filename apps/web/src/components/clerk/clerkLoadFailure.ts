/** Onicode never loads Clerk, so it cannot fail to load. */
// oxlint-disable-next-line onicode/no-hookless-use-function -- keeps upstream's hook name so its callers stay unchanged
export function useClerkLoadFailed(): boolean {
  return false;
}

export function retryClerkLoad(): void {}
