/**
 * Host-version compatibility shims for the DSH subagent seam.
 *
 * The plugin is built against the dsh 0.2.x subagent/tools surface. Three host
 * surfaces it reads changed in that generation; all are served here so one
 * code path keeps working on 0.1.x and 0.2.x alike:
 *
 *  1. `Session.events` (a cached frozen array) is gone in 0.2.x; the
 *     replacement is `Session.snapshotEvents(fromSeq, toSeqExclusive)`
 *     (defaults: whole log). `sessionEvents()` prefers the new method and
 *     falls back to the legacy getter.
 *
 *     NOTE: the host marks `snapshotEvents()`/`ownEvents()` as deprecated for
 *     *new* host code (the migration target is message/tool projections).
 *     Neither projection serves an arbitrary scalar fold over a child's own
 *     tail, and this plugin's children are created with `seed: []` (no
 *     inherited prefix), so the full-log read is the exact pre-0.2 semantics.
 *     The scan is bounded to the tail, as before.
 *
 *  2. `subagents.listChildren()` now returns `SubagentCatalogEntry`
 *     (`{ id, createdAt, mode, label? }`) — the `activity` / `hasChildren`
 *     fields of the old `SubagentListEntry` are gone. The host still derives
 *     `activity` for `listDescendants()` with exactly
 *     `sessions.get(id) === undefined ? 'inactive' : 'running'`
 *     (`@deepseek-ai/dsh-subagent` lib/index.js, listDescendants fold), so
 *     `childActivity()` mirrors that rule locally instead of paying for a
 *     whole-tree walk.
 *
 *  3. `SubagentCapabilities` — the interface a registered provider advertises —
 *     was reshaped: 0.1.0-rc.6 declared
 *     `{ outputSchema, depthLimit, toolFilter, persona }`, 0.2.1-alpha.3
 *     declared `{ agentOptions, agentPreset, outputSchema, depthLimit }`, and
 *     0.4.0-rc.1 declares `{ agentOptions, agentPreset, depthLimit }`
 *     (`outputSchema` was dropped from the interface and its
 *     `assertCapabilities` no longer consults the field; the extra key in
 *     `PROVIDER_CAPABILITIES` is ignored by 0.4 and kept for older hosts).
 *     `PROVIDER_CAPABILITIES` below is the single advertisement this plugin
 *     registers, and the guardrails read it instead of scraping a literal.
 *
 * All three surfaces were re-verified unchanged through dsh 0.2.3-alpha.3
 * (`npm run check:host`, which reads the runtime's own d.ts/value exports and
 * registers every plugin tool through the runtime's `defineTool`). Recursive
 * catalog rows carry an `activity` field again in that release; `childActivity()`
 * still derives the value locally because its rule is the host's rule, so the
 * result is identical either way.
 *
 * 4. dsh 0.3.0-rc.1 REMOVED `SubagentProvider.prepareContinuable()`. The
 *    continuable seam is now a declaration plus a host-owned child:
 *    `continuable: true` makes `startActivation` route to `manager.startLocal`
 *    (which materializes the child itself and never calls the provider), while
 *    `prepareContinuable` no longer exists in `SubagentProvider`. The old
 *    create-time hook is replaced by the serial `agent/created` event: it runs
 *    inside `agents.create()`'s setup→announce window, before the first prompt
 *    is queued, and a listener that throws fails child creation (so a bridge
 *    that cannot be created stays a visible error instead of a silent child).
 *    `readSubagentDescriptor()` reads the descriptor the host writes during
 *    child setup, which is how a listener recognizes its own continuable child.
 */

/**
 * Read a session's durable event log across host versions.
 *
 * @param session - a live `Session`, a session-shaped test double, or nullish.
 * @returns the event array, or undefined when the host exposes neither reader
 *          (callers treat that as "no log available").
 */
export function sessionEvents(session) {
  if (!session) return undefined
  if (typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // Fall through to the legacy accessor: a host that throws here (or
      // returns a non-array) must not take the whole tool call down.
    }
  }
  const legacy = session.events
  return Array.isArray(legacy) ? legacy : undefined
}

/**
 * Read a child session's `subagent/descriptor` (the host writes it during
 * child setup, before `agent/created` is dispatched).
 *
 * dsh 0.3.0 stopped calling `SubagentProvider.prepareContinuable()`: a provider
 * that declares `continuable: true` is composed by the host itself
 * (`SubagentRuntime.startActivation` → `manager.startLocal`,
 * `@deepseek-ai/dsh-subagent` lib/index.js:3381-3390), and the provider is
 * never consulted before the child exists. The durable descriptor in the
 * child's own log is therefore the only in-band way to learn "this new child
 * was started through provider X", which is what the `agent/created` binding
 * needs. `parseSubagentDescriptor` is not exported by 0.2.x hosts, so the fold
 * is done here (first descriptor event wins, matching the host's own fold).
 *
 * @param session - a live `Session` (has `readEvents()` since 0.2.x, a
 *                  synchronous reader on older hosts), or nullish.
 * @returns `{ mode, provider, label }` (mode/provider are strings), or
 *          undefined when the log has no readable descriptor.
 */
export async function readSubagentDescriptor(session) {
  if (!session) return undefined
  let events
  if (typeof session.readEvents === 'function') {
    try {
      events = await session.readEvents()
    } catch {
      return undefined
    }
  } else {
    events = sessionEvents(session)
  }
  if (!Array.isArray(events)) return undefined
  for (const event of events) {
    if (!event || event.type !== 'subagent/descriptor') continue
    const raw = event.data !== undefined ? event.data : event.payload !== undefined ? event.payload : event.body
    if (!raw || typeof raw !== 'object') return undefined
    const mode = raw.mode
    const provider = raw.provider
    if (typeof mode !== 'string' || typeof provider !== 'string' || !provider) return undefined
    return { mode, provider, label: typeof raw.label === 'string' ? raw.label : undefined }
  }
  return undefined
}

/**
 * Direct-child discovery across host versions.
 *
 * dsh ≤ 0.2.2-rc.1 exposes `subagents.listChildren(rootSessionId, signal)`
 * returning direct `SubagentCatalogEntry` rows. dsh 0.2.2-rc.2 removes that
 * method and replaces it with `listDescendants(rootSessionId, signal)`, which
 * walks the whole tree and yields `{ kind: 'child' | 'diagnostic', depth, … }`
 * rows. Direct children are the `kind === 'child'` rows at `depth === 1`;
 * diagnostics (unreadable branches) carry no mode/label and are dropped so the
 * callers keep the old "direct children only" contract.
 *
 * @param ctx - plugin context carrying `subagents`.
 * @param rootSessionId - parent whose direct children are requested.
 * @param signal - cancellation forwarded to the host call.
 * @returns direct-child catalog rows.
 * @throws when the host exposes neither reader (the seam changed again).
 */
export async function listChildSessions(ctx, rootSessionId, signal) {
  const svc = ctx && ctx.subagents
  if (svc && typeof svc.listChildren === 'function') return await svc.listChildren(rootSessionId, signal)
  if (svc && typeof svc.listDescendants === 'function') {
    const rows = await svc.listDescendants(rootSessionId, signal)
    return rows.filter((row) => row && row.kind !== 'diagnostic' && (row.depth === undefined || row.depth === 1))
  }
  throw new Error(
    'product-subagents: the host subagents service exposes neither listChildren nor listDescendants — the subagent seam changed again, this plugin needs a matching update',
  )
}

/**
 * Residency of one child: the pre-0.2 `SubagentListEntry.activity` value,
 * derived locally from the live session store (the host's own rule).
 *
 * `running` means the logical record is live in `ctx.sessions`; `inactive`
 * means it exists only in persistence (a settled/cold child). `unknown` is
 * returned when the session service is unavailable, so callers can degrade
 * instead of inventing an answer.
 *
 * @param sessionsService - `ctx.get('sessions')`, or undefined.
 * @param childId - the child session id to classify.
 * @returns 'running' | 'inactive' | 'unknown'.
 */
export function childActivity(sessionsService, childId) {
  if (!childId || !sessionsService || typeof sessionsService.get !== 'function') return 'unknown'
  try {
    return sessionsService.get(childId) === undefined ? 'inactive' : 'running'
  } catch {
    return 'unknown'
  }
}

/**
 * The capability advertisement every product provider is registered with
 * (`ctx.subagents.registerProvider({ capabilities: PROVIDER_CAPABILITIES })`).
 *
 * Lives here, not inline at the registration site, because the host's
 * `assertCapabilities` rejects the FIRST requested-but-undeclared capability
 * with `UNSUPPORTED_CAPABILITY`, and an undeclared member is `undefined`
 * (falsy) — so a member the source forgot to write is not a downgrade, it is a
 * provider that a caller can never reach. A guardrail that scrapes a literal
 * out of lib/index.js cannot notice a member that was never written; sharing
 * the object here lets `scripts/check-host-compat.mjs` and
 * `test/capabilities-contract.test.js` assert against the exact value the
 * runtime is handed.
 *
 * Contract history (the shape is the host's, not ours):
 *  - dsh 0.1.0-rc.6 `SubagentCapabilities` =
 *    `{ outputSchema, depthLimit, toolFilter, persona }`.
 *  - dsh 0.2.1-alpha.3 `SubagentCapabilities` =
 *    `{ agentOptions, agentPreset, outputSchema, depthLimit }`; `persona` and
 *    `toolFilter` are gone from the interface AND from the start request the
 *    host reads (0 hits for `request.persona` / `request.toolFilter` in the
 *    0.2.1-alpha.3 runtime), and `assertCapabilities` no longer consults
 *    either flag — see `.../dsh-subagent/lib/types/types.d.ts:115-121` and
 *    `lib/index.js:3311-3327`.
 *  - dsh 0.4.0-rc.1 `SubagentCapabilities` =
 *    `{ agentOptions, agentPreset, depthLimit }`; `outputSchema` is gone from
 *    the interface and from `SubagentStartRequest` (`SubagentResult.structured`
 *    and `STRUCTURED_OUTPUT_TOOL` were removed with it). The 0.4
 *    `assertCapabilities` only checks the three remaining keys and ignores
 *    `request.outputSchema`, so the extra `outputSchema: false` entry below is
 *    harmless there while still failing loud on 0.2/0.3 hosts.
 */
export const PROVIDER_CAPABILITIES = Object.freeze({
  // Unchanged false, and deliberately loud: a host-level provider/model/
  // reasoningEffort override cannot apply to an external product CLI, whose
  // model and effort come from the role and the product's own config options.
  // Declaring false makes such a request fail loud (UNSUPPORTED_CAPABILITY)
  // instead of being silently dropped. Continuable children are composed by
  // the continuation manager and never consult this flag.
  agentOptions: false,
  // True, and the flag answers ONE question: may the HOST attach a preset to a
  // child started through this provider? It does not ask who picks the preset.
  // The host picks it — `startLocal` reads `request.agentPreset` itself and
  // composes `{ agentPreset: request.agentPreset }` for the child
  // (`.../dsh-subagent/lib/index.js:1452`), so the plugin never reads that
  // field (0 hits under lib/) and the host composes the child itself. Advertising
  // false would not make the plugin honest about anything it owns; it would only
  // make the host refuse a preset-bearing request before the child is composed —
  // the same loud-but-unreachable failure mode as the 0.7.19 `depthLimit: false`
  // outage. The remaining capability members below stay honest as advertised:
  // `agentOptions` (and `outputSchema` on hosts that still negotiate it) is
  // genuinely unsupported by this plugin and must keep failing loud
  // (UNSUPPORTED_CAPABILITY), never be silently dropped.
  agentPreset: true,
  // Legacy since dsh 0.4.0-rc.1: no longer part of SubagentCapabilities (the
  // host dropped the field and ignores it, so it is not negotiated anymore),
  // kept false for 0.2/0.3 hosts that still reject a bare request loudly. This
  // plugin never reads `request.outputSchema`; its tools declare fixed output
  // schemas instead (`defineTool`), and remote product replies arrive as free
  // text.
  outputSchema: false,
  // True, and the maxDepth contract IS honoured — by the HOST, on the only
  // path this provider takes: declaring `continuable: true` makes
  // `startActivation` route to `manager.startLocal`
  // (`.../dsh-subagent/lib/index.js:3381-3390` at 0.3.0-rc.1), which runs
  // `resolveChildDepth(parent, request.maxDepth)` and throws
  // `SubagentDepthError` BEFORE any remote product session is created. The
  // plugin needs no maxDepth accounting of its own, so `false` would not buy
  // safety: it would only make every ACP provider unreachable whenever a
  // caller sends maxDepth (exactly the 0.7.19 outage, where
  // dsh-agent-dispatch always sends it).
  depthLimit: true,
  // Legacy members: still declared by 0.1.x hosts, no longer part of the
  // interface and ignored (never asserted) by 0.2.1-alpha.3. Kept so an older
  // host that still consults them is not regressed; the matching request
  // fields (`request.persona` / `request.toolFilter`) are now dropped by the
  // host — see the 0.7.19 CHANGELOG "遗留" note.
  persona: true,
  toolFilter: true,
})
