/**
 * Where a swarm target lives, as seen from this daemon (pigeon-k0qn.2, spec §1 of
 * docs/plans/2026-10-20-cross-machine-swarm-design.md).
 *
 *   local    a session this machine can deliver to
 *   remote   a session this machine provably does not have
 *   unknown  a transient state, retried like an outage
 */
export type Locality = "local" | "remote" | "unknown";

export interface LocalityResolverOptions {
  /** Whether this daemon holds a `sessions` row for the id. */
  hasLocalSession(sessionId: string): boolean;
}

/**
 * Builds the target locality check. With OpenCode retired, every local session
 * (goose-acp, goose-pull, etc.) is registered in this daemon's `sessions` table:
 * a local `sessions` row is local, and anything else is remote.
 */
export function makeLocalityResolver(
  opts: LocalityResolverOptions,
): (sessionId: string) => Promise<Locality> {
  return async (sessionId) => (opts.hasLocalSession(sessionId) ? "local" : "remote");
}
