import { defineTool } from '@deepseek-ai/dsh-tools'
import { providerPersona } from '../providers.js'
import { parentCwd } from '../run.js'
import { jsonSafe } from '../json-safe.js'
import { bridgeNotReadyError } from '../continuable-binding.js'

/** Permission ordering for the delegation ceiling. */
export const PERM_RANK = { readonly: 0, default: 1, full: 2 }

/**
 * The delegation tool: role-aware sync one-shot or async continuable. The
 * role decides the REMOTE product's permissions, whether the child may
 * delegate, and its extra instructions; the relay model stays a read-only
 * pipe in every case. Delegation enforces a permission ceiling: a product
 * child may never spawn a descendant with more permission than it has.
 */
export function registerProductDelegate(ctx, deps) {
  const {
    bindings, bridges, availability, providers, roles,
    state, maxConcurrent, availableProviders,
  } = deps
  const roleIds = roles.list().map((r) => r.id)

  ctx.tools.register(defineTool({
    name: 'product_delegate',
    description: 'Delegate task work to a configured product CLI (Claude Code / Codex / any ACP agent) under a declared role. background=true (default) starts a durable continuable child — control it with send_message / list_agents / interrupt_agent / subagent_progress, and it can be resumed with more context after settling. background=false runs one-shot synchronously and returns the final answer now. The chosen product and its remote session are pinned for the child\'s lifetime. The role decides the REMOTE product\'s permissions (readonly/default/full), whether the child may spawn its own subagents, and its extra instructions; the relay model stays a read-only pipe in every case.',
    parameters: {
      role: {
        type: 'string',
        enum: roleIds.length ? roleIds : ['general'],
        description: 'Role from the declarative role library (product_roles lists them). Defaults to "general" (full product permissions, may delegate).',
      },
      provider: {
        type: 'string',
        enum: availableProviders.length ? availableProviders : ['codex', 'claude-code', 'acp'],
        description: 'Product CLI to use. Defaults to the role\'s provider; required when the role does not pin one (only detected agents are registered).',
      },
      task: { type: 'string', required: true, description: 'The task text for the product agent.' },
      model: { type: 'string', description: 'Product model override. Omit to inherit the product\'s own default model configuration (claude-code: --model, codex: -c model=). ACP: applied per-session via setSessionConfigOption when the agent accepts the value, else the agent\'s own configuration.' },
      reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Product reasoning effort. Omit to inherit the product\'s own default (claude-code: --effort, codex: -c model_reasoning_effort=). ACP: best-effort via the session "effort" config option when the agent\'s model declares effort levels; otherwise ignored with a warning.' },
      background: { type: 'boolean', default: true, description: 'false = run one-shot synchronously and return the final answer now.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          childId: { type: 'string', description: 'continuable child session id (background mode).' },
          output: { type: 'string', description: 'final answer (one-shot mode).' },
          stopReason: { type: 'string', description: 'one-shot stop reason.' },
          role: { type: 'string', description: 'resolved role id.' },
          permissionMode: { type: 'string', description: 'resolved product permission mode.' },
        },
      },
      render: (_args, value) => {
        if (value.childId) return [{ type: 'text', text: `started product subagent ${value.childId} (role ${value.role})` }]
        return [{ type: 'text', text: value.output }]
      },
    },
    async execute(args, exec) {
      const parent = exec.agent
      const role = roles.get(args.role || 'general')
      if (!role) throw new Error(`product_delegate: unknown role "${args.role}" and no general fallback`)
      const provider = args.provider || role.provider
      if (!provider) throw new Error(`product_delegate: no provider — pass provider or set it on role "${role.id}"`)
      const detected = availability[provider]
      if (!detected || !detected.registered) {
        throw new Error(`product agent "${provider}" is not available${detected ? `: ${detected.reason}` : ''}`)
      }
      const bridge = bridges[provider]
      // Delegation permission ceiling: permissions inherit DOWN the
      // delegation tree. A product child (a continuable subagent with a live
      // binding) may never grant a descendant MORE permission than it has
      // itself — otherwise a read-only child could escape its restriction by
      // spawning a full-permission grandchild. `readonly < default < full`.
      const callerRecord = parent ? bindings.get(parent.session.id) : undefined
      const requestedRank = PERM_RANK[role.permissionMode] ?? 1
      if (callerRecord) {
        const callerMode = callerRecord.settings && callerRecord.settings.permissionMode
        const callerRank = callerMode === undefined ? 1 : (PERM_RANK[callerMode] ?? 1)
        if (requestedRank > callerRank) {
          throw new Error(
            `product_delegate: permission escalation blocked — this subagent's permissionMode is "${callerMode || 'default'}" and cannot spawn a "${role.permissionMode}" descendant. The delegating parent must grant the needed permission in the first place.`,
          )
        }
      }
      const settings = { permissionMode: role.permissionMode }
      if (args.model) settings.model = args.model
      if (args.reasoning_effort) settings.reasoningEffort = args.reasoning_effort
      // role instructions are sent to the REMOTE product; the relay pipe
      // persona is fixed and never includes write-capable tools.
      const task = role.instructions ? `${role.instructions}\n\n${args.task}` : args.task
      if (args.background === false) {
        const cwd = parentCwd(parent)
        const remote = await bridge.create(cwd)
        try {
          const out = await bridge.submit(remote, task, exec.signal, cwd, settings)
          await bridge.dispose(remote).catch(() => {})
          return jsonSafe({ output: out.text, stopReason: out.stopReason, role: role.id, permissionMode: role.permissionMode })
        } catch (error) {
          await bridge.dispose(remote).catch(() => {})
          throw error
        }
      }
      if (state.activeChildren >= maxConcurrent) {
        throw new Error(`product_delegate: concurrency limit reached (${maxConcurrent} active children). Wait for a subagent to settle (subagent_progress / product_wait) or raise maxConcurrentChildren.`)
      }
      // The relay is ALWAYS a read-only pipe: product_submit only, plus
      // product_delegate exactly when the role allows delegation. No
      // write-capable tool is ever exposed to the relay model.
      const allow = role.allowDelegation ? ['product_submit', 'product_delegate'] : ['product_submit']
      // v0.7.19: dsh 0.2.1-alpha.3 renamed `SubagentRuntime.startContinuable` to
      // `startActivation` and made `delivery` a required field (no default).
      // The old name has ZERO hits in that runtime, so calling it directly
      // threw "startContinuable is not a function" and took this whole
      // background path down. Soft-compat: prefer the new name, fall back to
      // the old one on a host that predates the rename; when neither exists the
      // seam changed again and the failure is loud instead of silent.
      //
      // `delivery: 'parent'` preserves the pre-rename semantics: 0.1.x
      // startContinuable announced the settlement to the parent
      // unconditionally (`activation.announced = true`), and 'parent' is also
      // the branch that keeps the child in durable persistence
      // (`requirePersistence()`), which this plugin's cold-resume relies on.
      const activate = ctx.subagents.startActivation?.bind(ctx.subagents)
      const start = activate
        ? (spec) => activate({ ...spec, delivery: 'parent' })
        : ctx.subagents.startContinuable?.bind(ctx.subagents)
      if (!start) {
        throw new Error('product-subagents: the host subagents service exposes neither startActivation nor startContinuable — the subagent seam changed again, this plugin needs a matching update')
      }
      // v0.7.29: dsh 0.2.2-rc.2 flattened `SubagentActivationSpec`. Up to
      // 0.2.2-rc.1 the task/parent/options sat in a nested `request`; from
      // 0.2.2-rc.2 they sit directly on the spec (`spec.parent`, `spec.prompt`).
      // A spec that still nests them makes the runtime read `spec.parent.id` on
      // undefined and throw, so every delegation failed. Supply both shapes:
      // flat fields for the new host, nested `request` for older ones (the host
      // does not reject unknown spec keys).
      const requestBody = {
        prompt: [{ type: 'text', text: task }],
        parent,
        // NOTE: 0.2.1-alpha.3 dropped persona/toolFilter from
        // SubagentStartRequest and never reads them (0 hits for
        // `request.persona` / `request.toolFilter` in that runtime), so these
        // two are inert there — the relay child's tool surface and persona are
        // no longer composed from them. Kept for older hosts, which applied
        // both; see the 0.7.19 CHANGELOG "遗留" note.
        persona: providerPersona(provider, providers[provider]) + (role.allowDelegation
          ? ' You MAY delegate subtasks to your own subagents via product_delegate (choose an appropriate role) and integrate the answers.'
          : ''),
        toolFilter: { allow },
      }
      const started = await start({
        provider,
        label: `${role.id}: ${args.task.slice(0, 50)}`,
        signal: exec.signal,
        ...requestBody,
        request: requestBody,
      })
      // 0.3.0 binds continuable children from the serial `agent/created`
      // listener (lib/index.js), which startActivation awaits before the first
      // prompt is queued — so a missing record here means the binding never
      // happened. Fail loud and drop the orphaned child instead of handing the
      // orchestrator a childId whose product_submit is guaranteed to fail.
      const record = bindings.get(started.childId)
      if (!record) {
        if (typeof started.dispose === 'function') await started.dispose().catch(() => {})
        throw bridgeNotReadyError({
          childId: started.childId,
          product: provider,
          reason: new Error('the agent/created binding listener did not bind this child before startActivation resolved'),
        })
      }
      state.activeChildren += 1
      record.settings = settings
      return jsonSafe({ childId: started.childId, role: role.id, permissionMode: role.permissionMode })
    },
  }))
}
