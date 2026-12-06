/**
 * Re-reading a stored trip's original report text with the current parser
 * fixes trips that an older parser read wrongly (e.g. a missing deadhead),
 * in place: the trip keeps its id, so saved trips and calendar entries stay
 * attached. Only the fields the parser fixes touch are replaced, and never
 * when the new reading would have fewer legs or layovers than the old one.
 */
export interface StoredTrip {
  id: number;
  pairingNumber: string;
  flightSegments: unknown;
  layovers: unknown;
  deadheads: number | null;
  route: string;
}

export interface RereadTrip {
  pairingNumber: string;
  flightSegments: unknown[];
  layovers: unknown[];
  deadheads: number;
  route: string;
}

export type RereadDecision =
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: string }
  | {
      kind: 'update';
      flightSegments: unknown[];
      layovers: unknown[];
      deadheads: number;
      route: string;
    };

const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);

/**
 * JSON with object keys sorted and undefined dropped, so a value read back
 * from a jsonb column (which reorders keys) compares equal to a fresh parse.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, inner) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : inner
  );
}

export function decideReread(
  stored: StoredTrip,
  reread: RereadTrip | null
): RereadDecision {
  if (!reread) return { kind: 'skipped', reason: 'report text unreadable' };
  if (reread.pairingNumber !== stored.pairingNumber) {
    return { kind: 'skipped', reason: 'report text is for another trip' };
  }
  if (
    reread.flightSegments.length < count(stored.flightSegments) ||
    reread.layovers.length < count(stored.layovers)
  ) {
    return { kind: 'skipped', reason: 'new reading has fewer legs or nights' };
  }
  const same =
    canonical(reread.flightSegments) ===
      canonical(stored.flightSegments ?? []) &&
    canonical(reread.layovers) === canonical(stored.layovers ?? []) &&
    reread.deadheads === (stored.deadheads ?? 0) &&
    reread.route === stored.route;
  if (same) return { kind: 'unchanged' };
  return {
    kind: 'update',
    flightSegments: reread.flightSegments,
    layovers: reread.layovers,
    deadheads: reread.deadheads,
    route: reread.route,
  };
}
