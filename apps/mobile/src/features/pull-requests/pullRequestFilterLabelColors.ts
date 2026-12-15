import { Atom } from "effect/reactivity";

/**
 * Label dot colors by lowercased name for each PR list environment key (`environmentId ?? ""`).
 * Kept in state rather than React Navigation route params so unlinked filter sheets pass only
 * serializable primitives.
 */
export const pullRequestFilterLabelColorsAtom = Atom.make<
  Readonly<Record<string, Readonly<Record<string, string>>>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("pullRequestFilterLabelColors"));
