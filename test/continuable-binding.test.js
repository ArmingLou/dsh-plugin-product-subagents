import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BRIDGE_NOT_READY, bindContinuableChild, bridgeNotReadyError,
} from '../lib/continuable-binding.js'
import { readSubagentDescriptor } from '../lib/host-compat.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const indexSource = () => readFileSync(join(root, 'lib', 'index.js'), 'utf8')

/** A bridge whose create() succeeds and records the cwd it was handed. */
function fakeBridge({ cwdSeen = [], fail = null } = {}) {
  return {
    async create(cwd) {
      if (fail) throw fail
      cwdSeen.push(cwd)
      return { id: 'remote-1', createdAt: Date.now() }
    },
  }
}

function harness(overrides = {}) {
  const bindings = new Map()
  const persisted = []
  const announced = []
  return {
    bindings,
    persisted,
    announced,
    input: {
      childId: 'child-1',
      product: 'acp',
      bridge: fakeBridge(),
      cwd: '/tmp/work',
      parentSessionId: 'parent-1',
      bindings,
      persistRemote: (childId, record, cwd) => persisted.push({ childId, product: record.product, remote: record.remote, cwd }),
      emitBoundConfigOptions: (childId, record) => announced.push({ childId, product: record.product }),
      ...overrides,
    },
  }
}

function sessionWith(events, { asyncReader = true } = {}) {
  return asyncReader
    ? { id: 'child-1', readEvents: async () => events }
    : { id: 'child-1', events }
}

// ── bindContinuableChild: the create-time binding ────────────────────────────

test('create-time binding publishes binding, durable record and config options', async () => {
  const { input, bindings, persisted, announced } = harness()
  const record = await bindContinuableChild(input)

  assert.equal(bindings.get('child-1'), record, 'the child id keys the live binding')
  assert.equal(record.product, 'acp')
  assert.equal(record.cwd, '/tmp/work')
  assert.equal(record.parentSessionId, 'parent-1')
  assert.equal(record.remote.id, 'remote-1')
  assert.deepEqual(persisted, [{ childId: 'child-1', product: 'acp', remote: record.remote, cwd: '/tmp/work' }])
  assert.deepEqual(announced, [{ childId: 'child-1', product: 'acp' }])
})

test('a bridge that cannot create leaves NOTHING bound and rethrows', async () => {
  const cause = new Error('acp CLI failed to start')
  const seen = []
  const { input, bindings, persisted, announced } = harness({
    bridge: fakeBridge({ cwdSeen: seen, fail: cause }),
  })

  await assert.rejects(() => bindContinuableChild(input), (error) => error === cause)
  assert.equal(bindings.size, 0, 'a failed create must not leave a half-bound child')
  assert.deepEqual(persisted, [])
  assert.deepEqual(announced, [])
})

test('the bridge is created once, in the child cwd', async () => {
  const cwdSeen = []
  const { input } = harness({ bridge: fakeBridge({ cwdSeen }), cwd: '/repo/pkg' })
  await bindContinuableChild(input)
  assert.deepEqual(cwdSeen, ['/repo/pkg'])
})

// ── the loud placeholder error ───────────────────────────────────────────────

test('bridgeNotReadyError is loud, coded and names the child and product', () => {
  const error = bridgeNotReadyError({ childId: 'child-9', product: 'codex', reason: new Error('no durable id') })
  assert.equal(error.code, BRIDGE_NOT_READY)
  assert.equal(error.code, 'PRODUCT_BRIDGE_NOT_READY')
  assert.match(error.message, /PRODUCT_BRIDGE_NOT_READY/)
  assert.match(error.message, /child-9/)
  assert.match(error.message, /"codex"/)
  assert.match(error.message, /no durable id/)
  assert.equal(error.product, 'codex')
  assert.equal(error.childId, 'child-9')
})

test('bridgeNotReadyError survives a missing product and reason', () => {
  const error = bridgeNotReadyError({ childId: 'child-1' })
  assert.equal(error.code, BRIDGE_NOT_READY)
  assert.match(error.message, /child-1/)
  assert.match(error.message, /a product/)
})

// ── descriptor recognition (how the listener knows the child is ours) ────────

test('readSubagentDescriptor folds the first descriptor event (async log reader)', async () => {
  const descriptor = await readSubagentDescriptor(sessionWith([
    { type: 'session/start', data: { cwd: '/tmp/x' } },
    { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'acp', label: 'lead: fix' } },
    { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'codex' } },
  ]))
  assert.deepEqual(descriptor, { mode: 'continuable', provider: 'acp', label: 'lead: fix' })
})

test('readSubagentDescriptor reads the legacy event array and tolerates a missing label', async () => {
  const descriptor = await readSubagentDescriptor(sessionWith([
    { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'codex' } },
  ], { asyncReader: false }))
  assert.deepEqual(descriptor, { mode: 'continuable', provider: 'codex', label: undefined })
})

test('readSubagentDescriptor returns undefined for non-ours, malformed or unreadable logs', async () => {
  assert.equal(await readSubagentDescriptor(undefined), undefined)
  assert.equal(await readSubagentDescriptor({ id: 'x' }), undefined)
  assert.equal(await readSubagentDescriptor(sessionWith([{ type: 'turn/start', data: {} }])), undefined)
  assert.equal(await readSubagentDescriptor(sessionWith([{ type: 'subagent/descriptor', data: { mode: 'continuable' } }])), undefined)
  assert.equal(
    await readSubagentDescriptor({ id: 'x', readEvents: async () => { throw new Error('log gone') } }),
    undefined,
  )
})

// ── wiring: the 0.3.0 seam is actually used by the plugin ────────────────────

test('the provider declares continuable: true (0.3.x host-composed path)', () => {
  assert.match(indexSource(), /continuable:\s*true/,
    'without the flag a 0.3.x host routes every child through the one-shot start() backend')
})

test('the create-time binding runs from the serial agent/created listener', () => {
  const source = indexSource()
  assert.match(source, /ctx\.on\('agent\/created'/, 'the binding must happen before the first prompt is queued')
  assert.match(source, /bindContinuableChild\(/, 'the listener must use the shared binding helper')
  assert.match(source, /readSubagentDescriptor\(/, 'the listener must recognize its own continuable child')
  assert.match(source, /if \(bindings\.has\(session\.id\)\) return/,
    'an already-bound child must never be bound twice (the 0.2.x prepareContinuable path binds first)')
})

test('a delegation without a create-time binding fails loud, and so does product_submit', () => {
  const delegate = readFileSync(join(root, 'lib', 'tools', 'product-delegate.js'), 'utf8')
  const submit = readFileSync(join(root, 'lib', 'tools', 'product-submit.js'), 'utf8')
  assert.match(delegate, /bridgeNotReadyError\(/, 'product_delegate must not hand back a childId that has no remote session')
  assert.match(delegate, /started\.dispose\(\)/, 'the unbound child must be dropped, not leaked')
  assert.match(submit, /bridgeNotReadyError\(/, 'product_submit must report the missing binding instead of a generic outage')
})

test('product_delegate drops the child and reports PRODUCT_BRIDGE_NOT_READY when nothing bound it', async () => {
  const { registerProductDelegate } = await import('../lib/tools/product-delegate.js')
  const registered = []
  const disposed = []
  const role = { id: 'general', provider: 'acp', permissionMode: 'default', allowDelegation: false, instructions: '' }
  registerProductDelegate(
    {
      tools: { register: (def) => registered.push(def) },
      subagents: {
        startActivation: async () => ({
          childId: 'child-orphan',
          async dispose() { disposed.push('child-orphan') },
        }),
      },
    },
    {
      bindings: new Map(),
      bridges: {},
      availability: { acp: { registered: true } },
      providers: { acp: {} },
      roles: { get: (id) => (id === 'general' ? role : undefined), list: () => [role] },
      state: { activeChildren: 0 },
      maxConcurrent: 4,
      availableProviders: ['acp'],
    },
  )
  const exec = { agent: { session: { id: 'parent-1' }, options: {} }, signal: new AbortController().signal }
  await assert.rejects(
    () => registered[0].execute({ provider: 'acp', task: 'probe' }, exec),
    (error) => error.code === BRIDGE_NOT_READY && /child-orphan/.test(error.message),
  )
  assert.deepEqual(disposed, ['child-orphan'], 'the unbound child must be disposed, never leaked')
})
