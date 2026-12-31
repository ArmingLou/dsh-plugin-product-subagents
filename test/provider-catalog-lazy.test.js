import { test, after } from 'node:test'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createProviderCatalog,
  createProviderProber,
  planStartupProbe,
} from '../lib/provider-catalog.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
})

function tempCatalog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-subagents-lazy-'))
  tempDirs.push(dir)
  return createProviderCatalog(dir)
}

function makeFakeProc() {
  const proc = new EventEmitter()
  proc.exitCode = null
  proc.signalCode = null
  proc.kills = []
  proc.kill = (signal) => {
    proc.kills.push(signal)
    proc.signalCode = signal
    proc.emit('exit', null, signal)
  }
  return proc
}

function entry(probedAt) {
  return {
    models: ['m'],
    modelOptions: [{ value: 'm' }],
    efforts: [],
    effortOptions: [],
    source: 'probe',
    probedAt,
  }
}

const providers = {
  acp: { type: 'acp', command: 'fake-cli' },
}

test('planStartupProbe：热缓存启动不探测（未配置 = 懒策略）', () => {
  const catalog = tempCatalog()
  catalog.merge({ acp: entry(new Date().toISOString()) })
  const plan = planStartupProbe({ catalog, names: ['acp'], onStart: undefined, random: () => 0 })
  assert.deepEqual(plan, { probe: [], delayMs: null, reason: null })
})

test('planStartupProbe：过期缓存启动也不自动探测（未配置 = 懒策略）', () => {
  const catalog = tempCatalog()
  catalog.merge({ acp: entry(new Date(Date.now() - 48 * 3600 * 1000).toISOString()) })
  const plan = planStartupProbe({
    catalog,
    names: ['acp'],
    onStart: undefined,
    staleNames: () => ['acp'],
    random: () => 0,
  })
  assert.deepEqual(plan, { probe: [], delayMs: null, reason: null })
})

test('planStartupProbe：空目录（首次安装）延迟 1.5–3s（含 jitter）探一次', () => {
  const catalog = tempCatalog()
  const early = planStartupProbe({ catalog, names: ['acp', 'qoder'], onStart: undefined, random: () => 0 })
  assert.deepEqual(early, { probe: ['acp', 'qoder'], delayMs: 1500, reason: 'startup-first-install' })
  const late = planStartupProbe({ catalog, names: ['acp'], onStart: undefined, random: () => 0.999 })
  assert.equal(late.reason, 'startup-first-install')
  assert.ok(late.delayMs >= 1500 && late.delayMs < 3000, `delayMs=${late.delayMs}`)
})

test('planStartupProbe：providerProbeOnStart=true 显式刷新仅过期项，delay 0', () => {
  const catalog = tempCatalog()
  catalog.merge({ acp: entry(new Date().toISOString()) })
  const none = planStartupProbe({
    catalog,
    names: ['acp'],
    onStart: true,
    staleNames: () => [],
  })
  assert.deepEqual(none, { probe: [], delayMs: null, reason: null })
  const stale = planStartupProbe({
    catalog,
    names: ['acp', 'qoder'],
    onStart: true,
    staleNames: () => ['acp'],
  })
  assert.deepEqual(stale, { probe: ['acp'], delayMs: 0, reason: 'startup' })
})

test('planStartupProbe：providerProbeOnStart=false 完全关闭自动探测', () => {
  const catalog = tempCatalog()
  const plan = planStartupProbe({ catalog, names: ['acp'], onStart: false, staleNames: () => ['acp'] })
  assert.deepEqual(plan, { probe: [], delayMs: null, reason: null })
})

test('planStartupProbe：已有目录条目时懒策略不再把缺失 provider 当作首次安装', () => {
  const catalog = tempCatalog()
  catalog.merge({ qoder: entry(new Date().toISOString()) })
  const plan = planStartupProbe({ catalog, names: ['acp', 'qoder'], onStart: undefined, random: () => 0 })
  assert.deepEqual(plan, { probe: [], delayMs: null, reason: null })
})

test('显式刷新入口仍可强制重探（probe 不受 TTL 限制，且并发去重）', async () => {
  const catalog = tempCatalog()
  catalog.merge({ acp: entry(new Date().toISOString()) })
  let created = 0
  let release
  const bridgeFactory = () => ({
    async create() {
      created += 1
      return new Promise((resolve) => { release = () => resolve({ configOptions: [{ id: 'model', currentValue: 'm', options: [{ value: 'm' }] }] }) })
    },
    async dispose() {},
  })
  const updates = []
  const prober = createProviderProber({
    catalog,
    bridgeFactory,
    providers,
    defaultNames: ['acp'],
    cwd: '/tmp',
    ttlMs: 10 * 365 * 24 * 3600 * 1000,
    timeoutMs: 5000,
    onUpdated: (u) => updates.push(u),
  })
  assert.deepEqual(prober.staleNames(['acp']), [])
  const p1 = prober.probe(['acp'], { reason: 'request' })
  const p2 = prober.probe(['acp'], { reason: 'request' })
  assert.equal(created, 1)
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(created, 1)
  assert.deepEqual(r1.providers, ['acp'])
  assert.deepEqual(r2.providers, ['acp'])
  assert.equal(updates.length, 2)
  assert.equal(updates[0].reason, 'request')
})

test('prober.cancel()：取消在途探测并 SIGKILL 进程、阻断后续串行目标、不写缓存不发事件', async () => {
  const catalog = tempCatalog()
  const created = []
  const procs = []
  const updates = []
  const providers = {
    acp: { type: 'acp', name: 'acp', command: 'fake' },
    qoder: { type: 'acp', name: 'qoder', command: 'fake2' },
  }
  const bridgeFactory = (def, hooks) => ({
    create() {
      created.push(def.name)
      const proc = makeFakeProc()
      procs.push(proc)
      if (typeof hooks.onSpawn === 'function') hooks.onSpawn(proc)
      return new Promise(() => {})
    },
    async dispose() {},
  })
  const prober = createProviderProber({
    catalog,
    bridgeFactory,
    providers,
    defaultNames: ['acp', 'qoder'],
    cwd: '/tmp',
    timeoutMs: 5000,
    onUpdated: (update) => updates.push(update),
  })
  const running = prober.probe(['acp', 'qoder'], { reason: 'startup' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(created, ['acp'])
  assert.equal(typeof prober.cancel, 'function')
  assert.equal(typeof prober.dispose, 'function')
  prober.cancel()
  assert.equal(prober.isCancelled(), true)
  const result = await running
  assert.deepEqual(procs[0].kills, ['SIGKILL'])
  assert.deepEqual(result, { providers: [], entries: {} })
  assert.deepEqual(created, ['acp'], '串行循环不得继续探测后续 provider')
  assert.equal(updates.length, 0)
  assert.deepEqual(catalog.read().providers, {})
  // 取消后再次 probe 立即 no-op
  assert.deepEqual(await prober.probe(['acp']), { providers: [], entries: {} })
  assert.deepEqual(created, ['acp'])
})

test('probe 结束后已 spawn 的进程仍存活则 SIGKILL 兜底终止', async () => {
  const catalog = tempCatalog()
  const procs = []
  const bridgeFactory = (def, hooks) => ({
    async create() {
      const proc = makeFakeProc()
      procs.push(proc)
      if (typeof hooks.onSpawn === 'function') hooks.onSpawn(proc)
      return { configOptions: [{ id: 'model', currentValue: 'm', options: [{ value: 'm' }] }] }
    },
    async dispose() {},
  })
  const prober = createProviderProber({
    catalog,
    bridgeFactory,
    providers,
    defaultNames: ['acp'],
    cwd: '/tmp',
    timeoutMs: 5000,
  })
  const result = await prober.probe(['acp'])
  assert.deepEqual(result.providers, ['acp'])
  assert.equal(procs.length, 1)
  assert.deepEqual(procs[0].kills, ['SIGKILL'])
})
