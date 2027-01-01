/**
 * Machine liveness: how often a daemon's poll is recorded, and how old a recorded poll may be
 * before the machine counts as offline (pigeon-wl7a, pigeon-xpfl).
 *
 * Daemons long-poll `GET /machines/:id/next?timeout=25` (holding up to 25s when idle).
 * `touchMachine` writes `machines.last_poll_at` only when the stored value is at least
 * HEARTBEAT_WRITE_INTERVAL_MS old, so a live machine's recorded poll can lag its real one by
 * up to that interval plus one long-poll hold.
 *
 * Rule: MACHINE_ONLINE_MS >= HEARTBEAT_WRITE_INTERVAL_MS + LONG_POLL_MAX_TIMEOUT_MS + the
 * longest time one daemon tick can hold off its next poll. The tick is serial
 * (`poller.ts` `tick()`), and the longest known stall is receiving a remote launch: health 5s +
 * create 20s + prompt 20s = 45s (`remote-launch-receiver.ts`). With 15s + 25s + 45s = 85s <= 90s,
 * a healthy machine stays online even if a remote launch arrives at the end of a long poll whose
 * initial touchMachine was throttled. The worker cannot check the daemon's side of this at
 * runtime; `worker.test.ts` asserts it over these constants.
 */

/** Maximum server-side hold for a long poll (`?timeout=`). */
export const LONG_POLL_MAX_TIMEOUT_MS = 25_000;

/** Minimum age of the stored `last_poll_at` before a poll rewrites it. */
export const HEARTBEAT_WRITE_INTERVAL_MS = 15_000;

/** A machine whose recorded poll is older than this is offline. */
export const MACHINE_ONLINE_MS = 90_000;
