import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'product-subagents-apply-'))
const dataDir = path.join(root, 'data')
process.env.DSH_HOME = root

const origSpawn = cp.spawn
const origSpawnSync = cp.spawnSync
const origPath = process.env.PATH
const spawnCalls = []
const syncCalls = []
let spawnHandler = null

cp.spawn = (command, args, options) => {
  spawnCalls.push({ command, args: Array.isArray(args) ? [...args] : args, options })
  if (typeof spawnHandler === 'function') return spawnHandler(command, args, options)
  const proc = makeProbeProc()
  setImmediate(() => proc.emit('close', 0, null))
  return proc
}
cp.spawnSync = (...args) => {
  syncCalls.push(args)
  return origSpawnSync(...args)
}
syncBuiltinESMExports()

const { apply } = await import('../lib/index.js')

after(() => {
  cp.spawn = origSpawn
  cp.spawnSync = origSpawnSync
  syncBuiltinESMExports()
  process.env.PATH = origPath
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

function makeProbeProc() {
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

function makeAcpProc() {
  const proc = new EventEmitter()
  proc.exitCode = null
  proc.signalCode = null
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.kills = []
  proc.kill = (signal) => {
    proc.kills.push(signal)
    proc.signalCode = signal
    proc.emit('exit', null, signal)
    try { proc.stdout.end() } catch { /* 忽略 */ }
    try { proc.stdin.destroy() } catch { /* 忽略 */ }
  }
  return proc
}

function makeBin(name) {
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const file = path.join(binDir, name)
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n')
  fs.chmodSync(file, 0o755)
  return file
}

function resetState() {
  spawnCalls.length = 0
  syncCalls.length = 0
  spawnHandler = null
  try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

function createFakeCtx() {
  const providers = new Map()
  const tools = []
  const handlers = new Map()
  const events = []
  let cleanup = null
  const ctx = {
    emit(name, payload) { events.push({ name, payload }) },
    get() { return null },
    on(name, fn) { handlers.set(name, fn) },
    effect(fn) { cleanup = fn() },
    tools: { register(tool) { tools.push(tool) } },
    subagents: { registerProvider(provider) { providers.set(provider.name, provider) } },
  }
  return {
    ctx,
    providers,
    tools,
    handlers,
    events,
    teardown() { if (typeof cleanup === 'function') cleanup() },
  }
}

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`)
}

test('apply 不调用 spawnSync；PATH 缺失时同步不可用、零 spawn、不注册 provider', () => {
  resetState()
  const emptyBin = path.join(root, 'empty-bin')
  fs.mkdirSync(emptyBin, { recursive: true })
  process.env.PATH = emptyBin
  const fake = createFakeCtx()
  apply(fake.ctx, {
    providers: { acp: { type: 'acp', command: 'definitely-missing-cli' } },
    providerProbeOnStart: false,
  })
  assert.equal(syncCalls.length, 0, 'apply 路径不得调用 spawnSync')
  assert.equal(spawnCalls.length, 0, 'PATH 缺失时不得启动任何子进程')
  assert.equal(fake.providers.size, 0)
  fake.teardown()
})

test('可用性验证失败后：provider.start / prepareContinuable 明确拒绝且不再拉起 CLI', async () => {
  resetState()
  const binDir = path.join(root, 'bin')
  fs.rmSync(binDir, { recursive: true, force: true })
  makeBin('bad-cli')
  process.env.PATH = binDir
  spawnHandler = (command, args) => {
    if (args[0] === '--version') {
      const proc = makeProbeProc()
      setImmediate(() => proc.emit('close', 2, null))
      return proc
    }
    throw new Error(`unexpected spawn: ${command} ${args.join(' ')}`)
  }
  const fake = createFakeCtx()
  apply(fake.ctx, {
    providers: { acp: { type: 'acp', command: 'bad-cli' } },
    providerProbeOnStart: false,
  })
  await waitFor(
    () => fake.events.some((e) => e.name === 'product-subagents/availability-updated'),
    2000,
    'availability-updated 事件',
  )
  const update = fake.events.find((e) => e.name === 'product-subagents/availability-updated')
  assert.equal(update.payload.provider, 'acp')
  assert.equal(update.payload.registered, false)
  assert.equal(syncCalls.length, 0)
  assert.equal(spawnCalls.length, 1)

  const provider = fake.providers.get('acp')
  assert.ok(provider)
  await assert.rejects(
    provider.start({ parent: null, prompt: [{ type: 'text', text: 'hi' }] }),
    (error) => /not available/.test(error.message) && /exit 2/.test(error.message),
  )
  await assert.rejects(
    provider.prepareContinuable({ sessionId: 'child-x', cwd: root, parent: null }),
    /not available/,
  )
  assert.equal(spawnCalls.length, 1, '失败后不得再拉起外部 CLI')
  fake.teardown()
})

test('teardown 取消挂起 --version 探测并清理启动定时器（无后续 spawn/事件/缓存）', async () => {
  resetState()
  const binDir = path.join(root, 'bin')
  fs.rmSync(binDir, { recursive: true, force: true })
  makeBin('hang-cli')
  process.env.PATH = binDir
  const hangProc = makeProbeProc()
  spawnHandler = (command, args) => {
    if (args[0] === '--version' || args.includes('acp')) return hangProc
    throw new Error(`unexpected spawn: ${command} ${args.join(' ')}`)
  }
  const fake = createFakeCtx()
  apply(fake.ctx, {
    providers: { acp: { type: 'acp', command: 'hang-cli' } },
    providerProbeOnStart: true,
    providerProbeTimeoutMs: 2000,
  })
  assert.equal(spawnCalls.length, 1)
  fake.teardown()
  assert.deepEqual(hangProc.kills, ['SIGKILL'], 'teardown 必须 cancel 活跃探测并 kill 进程')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spawnCalls.length, 1, '启动定时器已清理，不得再启动 catalog 探测')
  assert.equal(fake.events.filter((e) => e.name === 'product-subagents/availability-updated').length, 0)
  const cacheFile = path.join(dataDir, 'dsh-plugin-product-subagents', 'availability.json')
  assert.equal(fs.existsSync(cacheFile), false)
})

test('时序：先完成可用性验证再执行 catalog 探测，并过滤验证失败的 provider', async () => {
  resetState()
  const binDir = path.join(root, 'bin')
  fs.rmSync(binDir, { recursive: true, force: true })
  makeBin('good-cli')
  makeBin('bad-cli')
  process.env.PATH = binDir
  let goodVersion = null
  let badVersion = null
  const acpProcs = []
  spawnHandler = (command, args) => {
    const isVersion = Array.isArray(args) && args[0] === '--version'
    if (isVersion && command === 'good-cli') {
      goodVersion = makeProbeProc()
      return goodVersion
    }
    if (isVersion && command === 'bad-cli') {
      badVersion = makeProbeProc()
      return badVersion
    }
    const proc = makeAcpProc()
    acpProcs.push({ command, args, proc })
    return proc
  }
  const fake = createFakeCtx()
  apply(fake.ctx, {
    providers: {
      good: { type: 'acp', command: 'good-cli' },
      bad: { type: 'acp', command: 'bad-cli' },
    },
    providerProbeOnStart: true,
    providerProbeTimeoutMs: 80,
  })
  // 启动后先探 availability：串行只启动 good 的 --version，不得并行启动 catalog 探测
  assert.equal(spawnCalls.length, 1)
  assert.equal(spawnCalls[0].command, 'good-cli')
  assert.deepEqual(spawnCalls[0].args, ['--version'])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(spawnCalls.length, 1, '可用性验证未完成前不得启动 catalog 探测')
  assert.equal(acpProcs.length, 0)

  goodVersion.emit('close', 0, null)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(spawnCalls.length, 2)
  assert.equal(spawnCalls[1].command, 'bad-cli')
  assert.deepEqual(spawnCalls[1].args, ['--version'])
  assert.equal(acpProcs.length, 0)

  badVersion.emit('close', 2, null)
  await waitFor(
    () => fake.events.some((e) => e.name === 'product-subagents/provider-catalog-updated'),
    2000,
    'provider-catalog-updated 事件',
  )
  assert.equal(acpProcs.length, 1, '只应探测验证通过的 good')
  assert.equal(acpProcs[0].command, 'good-cli')
  assert.deepEqual(acpProcs[0].args, ['acp'])
  assert.ok(!spawnCalls.some((c) => c.command === 'bad-cli' && Array.isArray(c.args) && c.args.includes('acp')))
  assert.ok(acpProcs[0].proc.kills.includes('SIGKILL'), '超时后探测进程必须被终止')
  const catalogUpdate = fake.events.find((e) => e.name === 'product-subagents/provider-catalog-updated')
  assert.deepEqual(catalogUpdate.payload.providers, ['good'])
  fake.teardown()
})
