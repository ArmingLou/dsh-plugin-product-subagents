import { sessionEvents } from './host-compat.js'

/**
 * childSessionId -> { product, bridge, remote, settings, cwd, parentSessionId }
 *
 * The binding connects one continuable child (keyed by its durable harness
 * session id) to its live remote product session. It lives in memory, so a
 * process restart loses it; `recoverRemoteSessionId` then replays the child's
 * own log (the `PRODUCT_SESSION:<product>:<id>` marker the bridge tool echoes
 * in every result) so the remote session can be resumed rather than reset.
 *
 * Write sites (all keyed by the child's session id, which is also the
 * `SubagentActivation.childId` the host reserves for a local child):
 *  - `agent/created` listener in lib/index.js → lib/continuable-binding.js —
 *    the create-time binding on dsh >= 0.3.0 (dsh 0.2.x used the provider's
 *    `prepareContinuable` hook, now removed from the host interface);
 *  - product_delegate — attaches per-agent settings to the record it just
 *    resolved, and fails loud when the create-time binding is missing;
 *  - product_submit — cold recovery (rebuilds the record around reconnected
 *    `remote`).
 * A child with no record is therefore not "unbound by design": it is either
 * mid-recovery or a real failure, and product_submit reports the latter as
 * PRODUCT_BRIDGE_NOT_READY.
 */
export const bindings = new Map()

export const MARKER = 'PRODUCT_SESSION:'

/**
 * Scan the tail of a session's durable events for the most recent
 * `PRODUCT_SESSION:<product>:<id>` marker. Returns { product, sessionId } or
 * undefined. The walk is bounded: only string leaves are matched, scanning
 * from the newest event backwards, stopping at the first hit.
 */
export function recoverRemoteSessionId(session) {
  // Host-version shim: dsh 0.2.x dropped `Session.events` in favour of
  // `Session.snapshotEvents()`. This is the recovery end of the
  // session-continuity chain, so it must read the same log on both hosts.
  const events = sessionEvents(session)
  if (!events) return undefined
  const start = Math.max(0, events.length - 80)
  for (let i = events.length - 1; i >= start; i -= 1) {
    const event = events[i]
    const payload = event && (event.payload !== undefined ? event.payload : event.body)
    if (payload === undefined) continue
    const found = scanForMarker(payload)
    if (found) return found
  }
  return undefined
}

function scanForMarker(value) {
  if (typeof value === 'string') {
    const index = value.indexOf(MARKER)
    if (index >= 0) {
      const rest = value.slice(index + MARKER.length)
      const match = rest.match(/^([a-z0-9-]+):([A-Za-z0-9._:-]{6,})/)
      if (match) return { product: match[1], sessionId: match[2] }
    }
    return undefined
  }
  if (!value || typeof value !== 'object') return undefined
  for (const key of Object.keys(value)) {
    const child = value[key]
    if (typeof child === 'string' || (child && typeof child === 'object')) {
      const found = scanForMarker(child)
      if (found) return found
    }
  }
  return undefined
}
