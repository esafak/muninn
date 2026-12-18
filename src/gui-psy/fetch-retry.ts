/**
 * Pure backoff state for transcript fetches: which (session, version) last
 * failed, how many consecutive failures it has, and whether the next
 * event-driven attempt is gated. Extracted from the window wiring so the
 * cap/gate arithmetic is table-testable (it had three off-by-one bugs when
 * encoded inline in timer callbacks).
 *
 * Policy: a failed version retries with 5s timer backoff, at most 5 retries
 * (6 attempts total including the first). Same-version session events obey
 * the pending-retry/cap gate; a newer version (or a different session) is a
 * fresh attempt with a fresh budget. Success or session change resets.
 */
export interface FetchRetryState {
  count: number
  sessionID: string
  version: number
}

const MAX_FETCH_RETRIES = 5

export const initialFetchRetryState = (): FetchRetryState => ({ count: 0, sessionID: "", version: -1 })

/** Records a read failure; `schedule` says whether a retry timer should run. */
export const recordFetchFailure = (
  state: FetchRetryState,
  sessionID: string,
  version: number,
): { state: FetchRetryState; schedule: boolean } => {
  const base = state.sessionID === sessionID && state.version === version ? state.count : 0
  const count = base + 1
  return { state: { count, sessionID, version }, schedule: count <= MAX_FETCH_RETRIES }
}

/** Whether an event-driven attempt for (sessionID, version) must wait. */
export const fetchBlocked = (
  state: FetchRetryState,
  sessionID: string,
  version: number,
  retryPending: boolean,
): boolean =>
  state.sessionID === sessionID &&
  state.version === version &&
  (retryPending || state.count > MAX_FETCH_RETRIES)
