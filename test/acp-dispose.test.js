import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createAcpBridge } from '../lib/bridges/acp.js'

function fakeProc({ exitOnStdinEnd = false, exitOnTerm = false } = {}) {
  const proc = new EventEmitter()
  proc.exitCode = null
  proc.signalCode = null
  proc.kills = []
  proc.stdinEnded = false
  proc.stdin = {
    end() {
      proc.stdinEnded = true
      if (exitOnStdinEnd) {
        setTimeout(() => {
          proc.exitCode = 0
          proc.emit('exit', 0, null)
        }, 10)
      }
    },
  }
  proc.kill = (signal) => {
    proc.kills.push(signal)
    if (signal === 'SIGTERM' && exitOnTerm) {
      proc.signalCode = signal
      setTimeout(() => proc.emit('exit', null, signal), 10)
    }
  }
  return proc
}

function fakeRemote(proc, onClose) {
  return {
    sessionId: 's1',
    proc,
    connection: {
      async closeSession(params) {
        assert.deepEqual(params, { sessionId: 's1' })
        if (onClose) await onClose()
      },
    },
  }
}

test('dispose：closeSession 后先 stdin.end()，进程自行退出则不发信号', async () => {
  const proc = fakeProc({ exitOnStdinEnd: true })
  let closed = false
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const started = Date.now()
  await bridge.dispose(fakeRemote(proc, () => { closed = true }))
  const elapsed = Date.now() - started
  assert.equal(closed, true)
  assert.equal(proc.stdinEnded, true)
  assert.deepEqual(proc.kills, [])
  assert.ok(elapsed < 400, `graceful exit should be fast, elapsed=${elapsed}`)
})

test('dispose：有界等待后 SIGTERM，进程随后退出则不发 SIGKILL', async () => {
  const proc = fakeProc({ exitOnTerm: true })
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const started = Date.now()
  await bridge.dispose(fakeRemote(proc))
  const elapsed = Date.now() - started
  assert.equal(proc.stdinEnded, true)
  assert.deepEqual(proc.kills, ['SIGTERM'])
  assert.ok(elapsed >= 450 && elapsed < 1000, `bounded grace, elapsed=${elapsed}`)
})

test('dispose：SIGTERM 后仍不退出 → SIGKILL 兜底，整体有界', async () => {
  const proc = fakeProc()
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const started = Date.now()
  await bridge.dispose(fakeRemote(proc))
  const elapsed = Date.now() - started
  assert.equal(proc.stdinEnded, true)
  assert.deepEqual(proc.kills, ['SIGTERM', 'SIGKILL'])
  assert.ok(elapsed >= 950 && elapsed < 2000, `bounded total wait, elapsed=${elapsed}`)
})

test('dispose：已退出进程不重复发信号；closeSession 失败也不影响收尾', async () => {
  const proc = fakeProc()
  proc.exitCode = 0
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  await bridge.dispose({
    sessionId: 's1',
    proc,
    connection: { async closeSession() { throw new Error('already gone') } },
  })
  assert.deepEqual(proc.kills, [])
})

test('dispose：closeSession 永不 resolve 仍在有界时间内完成并 SIGKILL', async () => {
  const proc = fakeProc()
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const started = Date.now()
  await bridge.dispose({
    sessionId: 's1',
    proc,
    connection: { closeSession() { return new Promise(() => {}) } },
  })
  const elapsed = Date.now() - started
  assert.equal(proc.stdinEnded, true)
  assert.deepEqual(proc.kills, ['SIGTERM', 'SIGKILL'])
  assert.ok(elapsed >= 1000 && elapsed < 2200, `closeSession must be bounded, elapsed=${elapsed}`)
})

test('dispose：closeSession 迟到 rejection 被忽略，无 unhandledRejection', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const proc = fakeProc({ exitOnStdinEnd: true })
    const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
    const started = Date.now()
    await bridge.dispose({
      sessionId: 's1',
      proc,
      connection: {
        closeSession() {
          return new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 400))
        },
      },
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 1000, `dispose must not wait for late rejection, elapsed=${elapsed}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('dispose：closeSession 同步抛错仍继续 stdin.end 与收尾', async () => {
  const proc = fakeProc({ exitOnStdinEnd: true })
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  await bridge.dispose({
    sessionId: 's1',
    proc,
    connection: { closeSession() { throw new Error('sync boom') } },
  })
  assert.equal(proc.stdinEnded, true)
  assert.deepEqual(proc.kills, [])
})

test('dispose：无 stdin 的进程不报错，仍有界 SIGTERM', async () => {
  const proc = fakeProc({ exitOnTerm: true })
  delete proc.stdin
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const started = Date.now()
  await bridge.dispose(fakeRemote(proc))
  const elapsed = Date.now() - started
  assert.deepEqual(proc.kills, ['SIGTERM'])
  assert.ok(elapsed >= 450 && elapsed < 1200, `bounded wait without stdin, elapsed=${elapsed}`)
})

test('dispose：未声明 session.close 能力时不调用 closeSession；声明后才调用', async () => {
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const proc = fakeProc({ exitOnStdinEnd: true })
  let called = 0
  await bridge.dispose({
    sessionId: 's1',
    proc,
    agentCapabilities: { sessionCapabilities: {} },
    connection: { async closeSession() { called += 1 } },
  })
  assert.equal(called, 0)
  assert.equal(proc.stdinEnded, true)

  const proc2 = fakeProc({ exitOnStdinEnd: true })
  let called2 = 0
  await bridge.dispose({
    sessionId: 's2',
    proc: proc2,
    agentCapabilities: { sessionCapabilities: { close: {} } },
    connection: { async closeSession() { called2 += 1 } },
  })
  assert.equal(called2, 1)
})

test('dispose：进程句柄没有事件接口时仍走 SIGTERM/SIGKILL 兜底且不阻塞', async () => {
  const kills = []
  const proc = {
    exitCode: null,
    signalCode: null,
    stdin: { end() {} },
    kill(signal) { kills.push(signal) },
  }
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  const started = Date.now()
  await bridge.dispose({ sessionId: 's1', proc, connection: { async closeSession() {} } })
  const elapsed = Date.now() - started
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'])
  assert.ok(elapsed < 300, `no wait possible without events, elapsed=${elapsed}`)
})

test('dispose：remote 为空安全返回', async () => {
  const bridge = createAcpBridge({ command: 'fake', args: [], disposeGraceMs: 500 })
  await bridge.dispose(undefined)
})
