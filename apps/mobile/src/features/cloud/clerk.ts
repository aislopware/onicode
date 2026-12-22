// oxlint-disable onicode/no-hookless-use-function -- Same names as the Clerk hooks they replace.
/** Stands in for `@clerk/expo`: Onicode has no T3 Connect accounts, so nobody is ever signed in. */
export function useAuth(_options?: { readonly treatPendingAsSignedOut?: boolean }) {
  return { isLoaded: true, isSignedIn: false as boolean };
}

export function useUser(): {
  readonly user: { readonly primaryEmailAddress: { readonly emailAddress: string } | null } | null;
} {
  return { user: null };
}
