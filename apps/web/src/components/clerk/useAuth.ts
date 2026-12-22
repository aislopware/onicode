/** Stands in for `@clerk/react`: Onicode has no T3 Connect sign-in, so nobody is signed in. */
// oxlint-disable-next-line onicode/no-hookless-use-function -- keeps upstream's hook name so its callers stay unchanged
export function useAuth(_options?: { readonly treatPendingAsSignedOut?: boolean }): {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
} {
  return { isLoaded: false, isSignedIn: undefined, userId: undefined };
}
