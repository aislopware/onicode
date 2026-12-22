/** Onicode has no T3 Connect sign-in to open. */
// oxlint-disable-next-line onicode/no-hookless-use-function -- keeps upstream's hook name so its callers stay unchanged
export function useT3ConnectAuthPrompt() {
  return { openAuthPrompt: () => {} };
}
