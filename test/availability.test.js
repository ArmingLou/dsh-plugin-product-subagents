import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  DEFAULT_AVAILABILITY_TTL_MS,
  DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  detectAvailability,
  createAvailabilityMonitor,
  availabilityCacheFile,
  resolveCommand,
  commandCandidates,
} from '../lib/availability.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
})

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-subagents-avail-'))
  tempDirs.push(dir)
  return dir
}

function makeBin(dir, name, content = '#!/bin/sh\nexit 0\n') {
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const file = path.join(binDir, name)
  fs.writeFileSync(file, content)
  fs.chmodSync(file, 0o755)
  return { binDir, file }
}

function products(command, extra = {}) {
  return {
    acp: {
      type: 'acp',
      command,
      ...extra,
    },
  }
}

function envWith(binDir) {
  return { ...process.env, PATH: binDir }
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

function makeFakeTimers() {
  const scheduled = []
  return {
    scheduled,
    setTimeout(fn, ms) {
      const entry = { fn, ms, cleared: false, fired: false }
      scheduled.push(entry)
      return entry
    },
    clearTimeout(entry) {
      if (entry) entry.cleared = true
    },
    active() {
      return scheduled.filter((entry) => !entry.cleared && !entry.fired)
    },
    async fireNext() {
      const entry = this.active()[0]
      if (!entry) return false
      entry.fired = true
      entry.fn()
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      return true
    },
  }
}

test('detectAvailability 只做 PATH/缓存检查：PATH 存在时同步乐观可用且不启动进程', () => {
  const dir = tempDir()
  const { binDir, file } = makeBin(dir, 'fake-cli')
  const options = { dir: path.join(dir, 'cache'), env: envWith(binDir), platform: process.platform }
  const availability = detectAvailability(products('fake-cli'), options)
  assert.equal(availability.acp.registered, true)
  assert.equal(availability.acp.command, true)
  assert.equal(availability.acp.reason, 'available')
  assert.equal(resolveCommand('fake-cli', options), file)
  // 未命中缓存且 PATH 存在：监视器创建阶段不 spawn（异步验证由调用方触发）
  let spawned = 0
  const monitor = createAvailabilityMonitor(products('fake-cli'), {
    ...options,
    spawn: () => { spawned += 1; throw new Error('should not spawn during detection') },
  })
  assert.equal(spawned, 0)
  assert.deepEqual(monitor.pendingNames(), ['acp'])
})

test('PATH 不存在 → 同步不可用，无待验证项、零 spawn', () => {
  const dir = tempDir()
  let spawned = 0
  const monitor = createAvailabilityMonitor(products('missing-cli'), {
    dir: path.join(dir, 'cache'),
    env: envWith(path.join(dir, 'empty-bin')),
    platform: process.platform,
    spawn: () => { spawned += 1; return makeFakeProc() },
  })
  assert.equal(monitor.availability.acp.registered, false)
  assert.equal(monitor.availability.acp.command, false)
  assert.match(monitor.availability.acp.reason, /not found on PATH/)
  assert.deepEqual(monitor.pendingNames(), [])
  assert.equal(spawned, 0)
})

test('异步验证成功：缓存原子落盘（version=1、600 权限），命中缓存后零 spawn 且不再 pending', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'fake-cli')
  const options = { dir: cacheDir, env: envWith(binDir), platform: process.platform }
  let spawned = 0
  const spawn = (command, args, spawnOptions) => {
    spawned += 1
    assert.equal(command, 'fake-cli')
    assert.deepEqual(args, ['--version'])
    assert.equal(spawnOptions.shell, false)
    const proc = makeFakeProc()
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  }
  const monitor = createAvailabilityMonitor(products('fake-cli'), { ...options, spawn })
  const updates = []
  const monitor2 = createAvailabilityMonitor(products('fake-cli'), { ...options, spawn, onUpdate: (u) => updates.push(u) })
  // 上一步未验证（避免重复创建）；直接用 monitor 先验证
  const result = await monitor.verify('acp')
  assert.equal(spawned, 1)
  assert.equal(result.registered, true)
  assert.equal(monitor.availability.acp.registered, true)
  assert.deepEqual(monitor.pendingNames(), [])

  const cacheFile = availabilityCacheFile(cacheDir)
  const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.equal(saved.version, 1)
  assert.equal(saved.entries.acp.ok, true)
  assert.equal(saved.entries.acp.resolvedPath, path.join(binDir, 'fake-cli'))
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600)
  }

  // 缓存命中：新监视器零 spawn、无 pending
  const before = spawned
  const hit = createAvailabilityMonitor(products('fake-cli'), { ...options, spawn, onUpdate: (u) => updates.push(u) })
  assert.equal(hit.availability.acp.registered, true)
  assert.deepEqual(hit.pendingNames(), [])
  await hit.verifyPending()
  assert.equal(spawned, before)
  assert.equal(updates.length, 0)
  assert.equal(monitor2.pendingNames().length, 1)
})

test('异步验证失败：更新 registered/reason、写缓存并触发 onUpdate 事件', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'broken-cli')
  let spawned = 0
  const spawn = () => {
    spawned += 1
    const proc = makeFakeProc()
    setImmediate(() => proc.emit('close', 2, null))
    return proc
  }
  const updates = []
  const monitor = createAvailabilityMonitor(products('broken-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    onUpdate: (u) => updates.push(u),
  })
  assert.equal(monitor.availability.acp.registered, true)
  const result = await monitor.verifyPending()
  assert.equal(spawned, 1)
  assert.equal(result.acp.registered, false)
  assert.equal(result.acp.command, false)
  assert.match(result.acp.reason, /--version failed: exit 2/)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].provider, 'acp')
  assert.equal(updates[0].registered, false)
  assert.match(updates[0].error, /exit 2/)
  const saved = JSON.parse(fs.readFileSync(availabilityCacheFile(cacheDir), 'utf8'))
  assert.equal(saved.entries.acp.ok, false)
  assert.match(saved.entries.acp.error, /exit 2/)
  // 负缓存命中：新监视器同步判不可用、零 spawn
  const before = spawned
  const hit = createAvailabilityMonitor(products('broken-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
  })
  assert.equal(hit.availability.acp.registered, false)
  assert.deepEqual(hit.pendingNames(), [])
  assert.equal(spawned, before)
})

test('异步验证超时：有界等待后 SIGKILL，不写负缓存、保持乐观可用并登记短退避重试', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'hung-cli')
  let killed = null
  const spawn = () => {
    const proc = makeFakeProc()
    proc.kill = (signal) => { killed = signal }
    return proc
  }
  const timers = makeFakeTimers()
  const updates = []
  let currentNow = 1_000_000
  const monitor = createAvailabilityMonitor(products('hung-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    timeoutMs: 30,
    now: () => currentNow,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onUpdate: (update) => updates.push(update),
  })
  const started = Date.now()
  const result = await monitor.verifyPending()
  const elapsed = Date.now() - started
  assert.equal(killed, 'SIGKILL')
  assert.equal(result.acp.registered, true, '瞬态超时不得摘除 provider')
  assert.equal(result.acp.reason, 'available')
  assert.equal(updates.length, 0, '状态未变化不发 onUpdate')
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false, '超时不得写负缓存')
  assert.deepEqual(monitor.pendingNames(), ['acp'])
  assert.equal(monitor.retryAt('acp'), currentNow + DEFAULT_RETRY_DELAYS_MS[0])
  assert.deepEqual(timers.active().map((entry) => entry.ms), [DEFAULT_RETRY_DELAYS_MS[0]])
  assert.ok(elapsed < 2000, `timeout must be bounded, elapsed=${elapsed}`)
  monitor.dispose()
  assert.equal(timers.active().length, 0, 'dispose 清除重试定时器')
})

test('超时后短退避重试成功：更新正缓存、清 retryAt 并发 onUpdate', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'flaky-cli')
  let spawned = 0
  let mode = 'hang'
  const spawn = () => {
    spawned += 1
    const proc = makeFakeProc()
    if (mode === 'hang') {
      proc.kill = () => {}
      return proc
    }
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  }
  const timers = makeFakeTimers()
  const updates = []
  let currentNow = 2_000_000
  const monitor = createAvailabilityMonitor(products('flaky-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    timeoutMs: 20,
    now: () => currentNow,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onUpdate: (update) => updates.push(update),
  })
  await monitor.verifyPending()
  assert.equal(spawned, 1)
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false)
  assert.equal(monitor.retryAt('acp'), currentNow + 60_000)

  mode = 'ok'
  currentNow += 60_001
  assert.equal(await timers.fireNext(), true)
  assert.equal(spawned, 2)
  assert.equal(monitor.availability.acp.registered, true)
  assert.deepEqual(monitor.pendingNames(), [])
  assert.equal(monitor.retryAt('acp'), null)
  assert.equal(timers.active().length, 0)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].registered, true)
  const saved = JSON.parse(fs.readFileSync(availabilityCacheFile(cacheDir), 'utf8'))
  assert.equal(saved.entries.acp.ok, true)
})

test('瞬态失败最多重试 2 次（60s → 5min）：耗尽后停止重试并保持乐观可用', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'always-hung-cli')
  let spawned = 0
  const spawn = () => {
    spawned += 1
    const proc = makeFakeProc()
    proc.kill = () => {}
    return proc
  }
  const timers = makeFakeTimers()
  let currentNow = 3_000_000
  const monitor = createAvailabilityMonitor(products('always-hung-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    timeoutMs: 15,
    now: () => currentNow,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  await monitor.verifyPending()
  assert.equal(spawned, 1)
  assert.deepEqual(timers.active().map((entry) => entry.ms), [60_000])

  currentNow += 60_000
  await timers.fireNext()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spawned, 2)
  assert.deepEqual(timers.active().map((entry) => entry.ms), [300_000])
  assert.equal(monitor.retryAt('acp'), currentNow + 300_000)

  currentNow += 300_000
  await timers.fireNext()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spawned, 3)
  assert.equal(timers.active().length, 0, '最多 2 次重试后不再调度')
  assert.deepEqual(monitor.pendingNames(), [])
  assert.equal(monitor.retryAt('acp'), null)
  assert.equal(monitor.availability.acp.registered, true)
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false)
})

test('被信号杀掉属瞬态失败：不写负缓存并登记重试', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'killed-cli')
  const spawn = () => {
    const proc = makeFakeProc()
    setImmediate(() => proc.emit('close', null, 'SIGKILL'))
    return proc
  }
  const timers = makeFakeTimers()
  const monitor = createAvailabilityMonitor(products('killed-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  const result = await monitor.verifyPending()
  assert.equal(result.acp.registered, true)
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false)
  assert.equal(timers.active().length, 1)
  assert.notEqual(monitor.retryAt('acp'), null)
  monitor.dispose()
})

test('确定性失败仍写负缓存且不重试：ENOENT 与资源不足以外的 spawn 错误', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'enoent-cli')
  const spawn = () => {
    const proc = new EventEmitter()
    setImmediate(() => {
      const error = new Error('spawn enoent-cli ENOENT')
      error.code = 'ENOENT'
      proc.emit('error', error)
    })
    return proc
  }
  const timers = makeFakeTimers()
  const updates = []
  const monitor = createAvailabilityMonitor(products('enoent-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onUpdate: (update) => updates.push(update),
  })
  const result = await monitor.verifyPending()
  assert.equal(result.acp.registered, false)
  assert.match(result.acp.reason, /ENOENT/)
  assert.equal(timers.scheduled.length, 0, '确定性失败不得安排重试')
  assert.equal(monitor.retryAt('acp'), null)
  assert.equal(updates.length, 1)
  const saved = JSON.parse(fs.readFileSync(availabilityCacheFile(cacheDir), 'utf8'))
  assert.equal(saved.entries.acp.ok, false)
  assert.match(saved.entries.acp.error, /ENOENT/)
})

test('瞬态失败后 cancel/dispose：清除重试定时器、不写缓存、不再重试', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'cancel-retry-cli')
  let spawned = 0
  const spawn = () => {
    spawned += 1
    const proc = makeFakeProc()
    proc.kill = () => {}
    return proc
  }
  const timers = makeFakeTimers()
  const monitor = createAvailabilityMonitor(products('cancel-retry-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    timeoutMs: 15,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  await monitor.verifyPending()
  assert.equal(spawned, 1)
  assert.equal(timers.active().length, 1)
  monitor.dispose()
  assert.equal(timers.active().length, 0, 'dispose 需清除已登记的重试定时器')
  assert.equal(monitor.retryAt('acp'), null)
  assert.deepEqual(monitor.pendingNames(), [])
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false)
  await monitor.verifyPending()
  await monitor.verify('acp')
  assert.equal(spawned, 1)
})

test('默认探测超时常量：10000ms 且默认重试间隔为 60s/5min', () => {
  assert.equal(DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS, 10000)
  assert.deepEqual(DEFAULT_RETRY_DELAYS_MS, [60_000, 300_000])
})

test('按 provider single-flight：并发 verify 只 spawn 一次', async () => {
  const dir = tempDir()
  const { binDir } = makeBin(dir, 'slow-cli')
  let spawned = 0
  let release
  const spawn = () => {
    spawned += 1
    const proc = makeFakeProc()
    release = () => proc.emit('close', 0, null)
    return proc
  }
  const monitor = createAvailabilityMonitor(products('slow-cli'), {
    dir: path.join(dir, 'cache'),
    env: envWith(binDir),
    platform: process.platform,
    spawn,
  })
  const p1 = monitor.verify('acp')
  const p2 = monitor.verify('acp')
  assert.equal(spawned, 1)
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(spawned, 1)
  assert.equal(r1.registered, true)
  assert.equal(r2.registered, true)
})

test('可执行文件 mtime/size 变化使缓存失效并重新待验证', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir, file } = makeBin(dir, 'upgrade-cli', '#!/bin/sh\nexit 0\n')
  const spawn = () => {
    const proc = makeFakeProc()
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  }
  const options = { dir: cacheDir, env: envWith(binDir), platform: process.platform, spawn }
  const first = createAvailabilityMonitor(products('upgrade-cli'), options)
  await first.verifyPending()
  const fresh = createAvailabilityMonitor(products('upgrade-cli'), options)
  assert.deepEqual(fresh.pendingNames(), [])

  // 文件升级：内容变化导致 size/mtime 变化
  fs.writeFileSync(file, '#!/bin/sh\necho new-version\nexit 0\n')
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(file, future, future)
  const invalidated = createAvailabilityMonitor(products('upgrade-cli'), options)
  assert.equal(invalidated.availability.acp.registered, true)
  assert.deepEqual(invalidated.pendingNames(), ['acp'])
  const bin = JSON.parse(fs.readFileSync(availabilityCacheFile(cacheDir), 'utf8'))
  assert.equal(bin.entries.acp.ok, true)
})

test('TTL 过期使缓存失效并重新待验证；DEFAULT TTL 为 24h', () => {
  const dir = tempDir()
  const { binDir } = makeBin(dir, 'ttl-cli')
  const cacheDir = path.join(dir, 'cache')
  assert.equal(DEFAULT_AVAILABILITY_TTL_MS, 24 * 60 * 60 * 1000)
  const spawn = () => {
    const proc = makeFakeProc()
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  }
  const options = { dir: cacheDir, env: envWith(binDir), platform: process.platform, spawn }
  const monitor = createAvailabilityMonitor(products('ttl-cli'), options)
  return monitor.verifyPending().then(() => {
    const fresh = createAvailabilityMonitor(products('ttl-cli'), { ...options, ttlMs: 1, now: () => Date.now() + 10_000 })
    assert.deepEqual(fresh.pendingNames(), ['acp'])
    assert.equal(fresh.availability.acp.registered, true)
  })
})

test('cancel()：SIGKILL 活跃进程、阻断后续串行探测、清定时器且不写缓存/不发 onUpdate', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'first-cli')
  makeBin(dir, 'second-cli')
  const spawned = []
  let activeProc = null
  const spawn = (command) => {
    spawned.push(command)
    const proc = makeFakeProc()
    if (!activeProc) activeProc = proc
    return proc
  }
  const updates = []
  const monitor = createAvailabilityMonitor(
    {
      a: { type: 'acp', command: 'first-cli' },
      b: { type: 'acp', command: 'second-cli' },
    },
    {
      dir: cacheDir,
      env: envWith(binDir),
      platform: process.platform,
      spawn,
      timeoutMs: 20,
      onUpdate: (update) => updates.push(update),
    },
  )
  const running = monitor.verifyPending()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(spawned, ['first-cli'])
  assert.equal(typeof monitor.cancel, 'function')
  assert.equal(typeof monitor.dispose, 'function')
  monitor.cancel()
  assert.equal(monitor.isCancelled(), true)
  assert.deepEqual(activeProc.kills, ['SIGKILL'])
  await running
  // 超过 timeoutMs 也不应触发超时回调/onUpdate
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(spawned, ['first-cli'], '串行循环不得继续启动第二个 provider')
  assert.equal(updates.length, 0)
  assert.deepEqual(monitor.pendingNames(), [])
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false, '取消后不得写缓存')
  // 取消后 verify/verifyPending 均为 no-op，不再 spawn
  await monitor.verify('b')
  await monitor.verifyPending()
  assert.deepEqual(spawned, ['first-cli'])
})

test('dispose() 别名：验证启动前取消则零 spawn、零缓存', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  const { binDir } = makeBin(dir, 'pre-cancel-cli')
  let spawned = 0
  const monitor = createAvailabilityMonitor(products('pre-cancel-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn: () => { spawned += 1; return makeFakeProc() },
  })
  monitor.dispose()
  await monitor.verifyPending()
  await monitor.verify('acp')
  assert.equal(spawned, 0)
  assert.equal(fs.existsSync(availabilityCacheFile(cacheDir)), false)
})

test('缓存损坏按空缓存处理；写入失败不影响 availability 更新与 onUpdate；无 tmp 残留', async () => {
  const dir = tempDir()
  const cacheDir = path.join(dir, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(availabilityCacheFile(cacheDir), '{ broken json', 'utf8')
  const { binDir } = makeBin(dir, 'recover-cli')
  const spawn = () => {
    const proc = makeFakeProc()
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  }
  const updates = []
  const monitor = createAvailabilityMonitor(products('recover-cli'), {
    dir: cacheDir,
    env: envWith(binDir),
    platform: process.platform,
    spawn,
    onUpdate: (update) => updates.push(update),
  })
  const result = await monitor.verifyPending()
  assert.equal(result.acp.registered, true)
  assert.equal(updates.length, 1)
  assert.deepEqual(fs.readdirSync(cacheDir), ['availability.json'], '不得残留临时文件')

  // 写入失败：目标目录位置被普通文件占据
  const dir2 = tempDir()
  const blocked = path.join(dir2, 'not-a-dir')
  fs.writeFileSync(blocked, 'x')
  const { binDir: bin2 } = makeBin(dir2, 'write-fail-cli')
  const updates2 = []
  const monitor2 = createAvailabilityMonitor(products('write-fail-cli'), {
    dir: blocked,
    env: envWith(bin2),
    platform: process.platform,
    spawn,
    onUpdate: (update) => updates2.push(update),
  })
  const result2 = await monitor2.verifyPending()
  assert.equal(result2.acp.registered, true)
  assert.equal(updates2.length, 1)
})

test('resolveCommand：PATH 引号去除、相对命令归一化为绝对路径', () => {
  const dir = tempDir()
  const { binDir, file } = makeBin(dir, 'quoted-cli')
  const env = { PATH: `"/nonexistent"${path.delimiter}"${binDir}"` }
  assert.equal(resolveCommand('quoted-cli', { env, platform: process.platform }), file)
  const normalized = resolveCommand('./bin/quoted-cli', {
    env: { PATH: '' },
    platform: process.platform,
    cwd: dir,
  })
  assert.equal(normalized, file)
  assert.equal(path.isAbsolute(normalized), true)
})

test('commandCandidates：Windows PATHEXT 展开与 PATH 引号处理（静态模拟）', () => {
  const env = { PATH: '"C:\\Program Files\\cli";C:\\tools', PATHEXT: '.EXE;.CMD' }
  const candidates = commandCandidates('qoder', { env, platform: 'win32', cwd: 'C:\\work' })
  assert.ok(candidates.includes('C:\\Program Files\\cli\\qoder.EXE'))
  assert.ok(candidates.includes('C:\\tools\\qoder.EXE'))
  assert.ok(candidates.includes('C:\\tools\\qoder.CMD'))
  assert.ok(candidates.every((candidate) => !candidate.includes('"')))
  const withExt = commandCandidates('qoder.cmd', { env, platform: 'win32', cwd: 'C:\\work' })
  assert.deepEqual(withExt, ['C:\\Program Files\\cli\\qoder.cmd', 'C:\\tools\\qoder.cmd'])
})
