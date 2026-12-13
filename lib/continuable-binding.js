/**
 * Create-time binding for continuable children on dsh >= 0.3.0.
 *
 * 0.2.x: the host called `SubagentProvider.prepareContinuable(request)` BEFORE
 * creating the child, and that hook created the remote product session and
 * bound it to `request.sessionId`.
 *
 * 0.3.0-rc.1: `prepareContinuable` was removed from `SubagentProvider`. A
 * provider that declares `continuable: true` is composed entirely by the host
 * (`startActivation` → `manager.startLocal`), which never calls the provider
 * again; the child is materialized first and only then is the first prompt
 * queued. The equivalent moment is the serial `agent/created` event, which
 * runs inside `agents.create()` after the child's setup (the descriptor,
 * model selection and working directory are already in the log) and before
 * creation resolves — the docs guarantee the AgentLoop holds queued input
 * until every listener has finished. So awaiting `bridge.create()` there
 * reproduces the old ordering exactly: the remote product session exists
 * before the relay child's first `product_submit`.
 *
 * A listener throw is a sanctioned failure channel: `agents.create()` rejects,
 * `startLocal` rolls the partial child back, and `product_delegate` surfaces
 * the error to the orchestrator. That is why a failed `bridge.create()` is
 * re-thrown with the child id and product name instead of being swallowed.
 */

/** Error code for "this continuable child has no live remote bridge". */
export const BRIDGE_NOT_READY = 'PRODUCT_BRIDGE_NOT_READY'

/**
 * Build the loud error returned when a continuable child reaches task work
 * without a bound remote session (the host stopped awaiting `agent/created`
 * listeners, or the child was created by something other than
 * `product_delegate`).
 *
 * @param input.childId - the child session id (for attribution).
 * @param input.product - the product name, when known.
 * @param input.reason - the underlying failure, when known.
 * @returns an Error carrying `code = 'PRODUCT_BRIDGE_NOT_READY'`.
 */
export function bridgeNotReadyError({ childId, product, reason } = {}) {
  const who = product ? `product "${product}"` : 'a product'
  const detail = reason ? `: ${reason && reason.message ? reason.message : String(reason)}` : ''
  const error = new Error(
    `product-subagents: PRODUCT_BRIDGE_NOT_READY — continuable child ${childId || '(unknown)'} has no remote ${who} session bound${detail}. `
    + 'The binding is created in the agent/created listener before the first prompt; if this fires, the host stopped awaiting that listener or the child was not started by product_delegate.',
  )
  error.code = BRIDGE_NOT_READY
  if (product) error.product = product
  if (childId) error.childId = childId
  return error
}

/**
 * Create the remote product session for one continuable child and publish the
 * binding (`bindings` map), the durable registry entry and the config-options
 * announcement — the exact three side effects the removed
 * `prepareContinuable` hook performed.
 *
 * The caller (the `agent/created` listener) awaits this before child creation
 * resolves, so a failure propagates out of `product_delegate` instead of
 * surfacing later as a mysterious `product_submit` error.
 *
 * @param input.childId - durable child session id (the binding key).
 * @param input.product - provider name the child was started with.
 * @param input.bridge - that provider's bridge.
 * @param input.cwd - the child's working directory.
 * @param input.parentSessionId - the delegating parent session id (scoping).
 * @param input.bindings - shared childId → record map.
 * @param input.persistRemote - durable registry writer.
 * @param input.emitBoundConfigOptions - config-options announcer.
 * @returns the published record.
 * @throws when `bridge.create()` fails (nothing is published).
 */
export async function bindContinuableChild({
  childId, product, bridge, cwd, parentSessionId, bindings, persistRemote, emitBoundConfigOptions,
}) {
  const remote = await bridge.create(cwd)
  // NOTE: per-agent settings (model/effort) cannot ride along here — the
  // created event carries only the agent. They are written after
  // startActivation resolves via the 'product-subagents/apply-child-settings'
  // event (or by product_delegate itself, which writes bindings in-process).
  const record = { product, bridge, remote, settings: undefined, cwd, parentSessionId: parentSessionId || null }
  bindings.set(childId, record)
  // acp learns its session id at creation; claude/codex persist it after the
  // first submission via product_submit.
  if (persistRemote) persistRemote(childId, record, cwd)
  if (emitBoundConfigOptions) emitBoundConfigOptions(childId, record)
  return record
}
