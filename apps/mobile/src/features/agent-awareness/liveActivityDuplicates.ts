/**
 * The cards to end so each environment keeps one. An environment updates a single card, and a
 * second start, sent because the first was never answered, leaves one nothing will ever update.
 */
export function duplicateActivityIds(
  activities: ReadonlyArray<{
    readonly id: string;
    readonly environmentId: string;
    readonly updatedAt: string;
    /** Prefer a card with an active update grant when timestamps tie. */
    readonly hasGrant?: boolean;
  }>,
): ReadonlySet<string> {
  type Entry = (typeof activities)[number];
  const keepsOver = (candidate: Entry, current: Entry): boolean => {
    if (candidate.updatedAt !== current.updatedAt) {
      return candidate.updatedAt > current.updatedAt;
    }
    if ((candidate.hasGrant === true) !== (current.hasGrant === true)) {
      return candidate.hasGrant === true;
    }
    // Order-independent tie-break because ActivityKit returns active cards in arbitrary order.
    return candidate.id > current.id;
  };
  const kept = new Map<string, Entry>();
  const duplicates = new Set<string>();
  for (const activity of activities) {
    const current = kept.get(activity.environmentId);
    if (current !== undefined && !keepsOver(activity, current)) {
      duplicates.add(activity.id);
      continue;
    }
    if (current !== undefined) duplicates.add(current.id);
    kept.set(activity.environmentId, activity);
  }
  return duplicates;
}
