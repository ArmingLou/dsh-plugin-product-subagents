import { test } from 'node:test'
import assert from 'node:assert/strict'
import { winArgs, cmdQuote, parentCwd, killProcessTree } from '../lib/run.js'

test('winArgs wraps the whole invocation in one outer pair of quotes', () => {
  const args = winArgs('claude.cmd', ['-p'])
  assert.equal(args[3], '""claude.cmd" -p"')
})

test('winArgs quotes the command path', () => {
  const args = winArgs('C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd', ['-p'])
  assert.equal(args[3], '""C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd" -p"')
})

test('winArgs quotes only args with spaces or cmd metacharacters', () => {
  const args = winArgs('claude.cmd', ['-p', '--model', 'claude-sonnet-5', 'Fix the bug in file & run the test'])
  assert.equal(args[3], '""claude.cmd" -p --model claude-sonnet-5 "Fix the bug in file & run the test""')
})

test('winArgs escapes embedded quotes in the task', () => {
  const args = winArgs('claude.cmd', ['say "hi" there'])
  assert.equal(args[3], '""claude.cmd" "say \\"hi\\" there""')
})

test('cmd /S /C strips exactly the outer quote pair, leaving the command name intact', () => {
  const args = winArgs('claude.cmd', ['-p', '--output-format', 'json', 'You are an agent. 读取 C:\\Users\\X\\.codex\\AGENTS.md'])
  // cmd /S /C rule: first char is a quote → strip it and the last quote char.
  // The bug fixed in #1: a bare `"claude.cmd"` prefix made the command token
  // `claude.cmd"` → "'claude\" ...' is not recognized".
  const stripped = args[3].slice(1, -1)
  assert.equal(stripped, '"claude.cmd" -p --output-format json "You are an agent. 读取 C:\\Users\\X\\.codex\\AGENTS.md"')
})

test('cmdQuote wraps and escapes', () => {
  assert.equal(cmdQuote('a b'), '"a b"')
  assert.equal(cmdQuote('a"b'), '"a\\"b"')
})

test('parentCwd falls back to process.cwd()', () => {
  assert.equal(parentCwd(null), process.cwd())
  assert.equal(parentCwd({}), process.cwd())
  assert.equal(parentCwd({ session: { header: { cwd: '/tmp/x' } } }), '/tmp/x')
})

test('killProcessTree：Windows 用 taskkill /PID /T /F 杀整棵进程树', () => {
  const proc = { pid: 4242, kills: [], kill(signal) { this.kills.push(signal) } }
  let call = null
  const ok = killProcessTree(proc, {
    platform: 'win32',
    spawnSync: (command, args, options) => {
      call = { command, args, options }
      return { status: 0 }
    },
  })
  assert.equal(ok, true)
  assert.equal(call.command, 'taskkill')
  assert.deepEqual(call.args, ['/PID', '4242', '/T', '/F'])
  assert.equal(call.options.stdio, 'ignore')
  assert.deepEqual(proc.kills, [])
})

test('killProcessTree：Windows taskkill 失败回退 proc.kill；POSIX 直接 proc.kill', () => {
  const proc = { pid: 7, kills: [], kill(signal) { this.kills.push(signal) } }
  killProcessTree(proc, {
    platform: 'win32',
    spawnSync: () => ({ status: 1 }),
  })
  assert.deepEqual(proc.kills, ['SIGKILL'])

  const posix = { pid: 8, kills: [], kill(signal) { this.kills.push(signal) } }
  let called = false
  killProcessTree(posix, {
    platform: 'linux',
    signal: 'SIGTERM',
    spawnSync: () => { called = true; return { status: 0 } },
  })
  assert.equal(called, false)
  assert.deepEqual(posix.kills, ['SIGTERM'])
})

test('killProcessTree：空句柄/杀进程抛错不抛出', () => {
  assert.equal(killProcessTree(null), false)
  const proc = { pid: 9, kill() { throw new Error('gone') } }
  assert.equal(killProcessTree(proc, { platform: 'linux' }), false)
})
