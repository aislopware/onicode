import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

/** Keeps the ids' order, so lists keyed by it line up by index; sort first to share selections. */
export const environmentIdsKey = (environmentIds: ReadonlyArray<EnvironmentId>) =>
  environmentIds.join("\n");

/** Key by environment ids so equal input lists reuse the atom and snapshot. */
export function environmentAtomList<A>(
  label: string,
  atom: (environmentId: EnvironmentId) => Atom.Atom<A>,
) {
  return Atom.family((key: string) =>
    Atom.make((get) =>
      key === "" ? [] : (key.split("\n") as EnvironmentId[]).map((id) => get(atom(id))),
    ).pipe(Atom.withLabel(`${label}:${key}`)),
  );
}
