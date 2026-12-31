import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { spawnProduct, killProcessTree } from './run.js'

/**
 * 产品 CLI 可用性检测（v0.7.32）。
 *
 * apply 路径不再同步拉起 `--version`（实测 1.9s 阻塞启动）：同步阶段只做
 * 轻量 PATH/可执行检查 + 持久化缓存读取（命中零进程）；PATH 存在但缓存
 * 未命中/过期时先乐观可用，再由调用方在后台异步验证，失败后更新状态并
 * 通过 onUpdate 事件通知。PATH 不存在则同步判不可用。
 *
 * 缓存位置（与 provider-catalog.json 同目录，$DSH_HOME 可覆盖）：
 *   $DSH_HOME/data/dsh-plugin-product-subagents/availability.json
 * 文件形状（版本化）：
 * {
 *   "version": 1,
 *   "updatedAt": "<ISO>",
 *   "entries": {
 *     "<product>": {
 *       "ok": true,
 *       "resolvedPath": "<解析到的可执行文件绝对路径>",
 *       "mtimeMs": 1730000000000,
 *       "size": 12345,
 *       "checkedAt": "<ISO>",
 *       "error": "<失败原因，成功时为 null>"
 *     }
 *   }
 * }
 * 缓存键 = product + resolvedPath + mtimeMs + size（可执行文件被替换/升级
 * 即失效）；TTL 默认 24h，可由 availabilityCacheTtlMs 配置。
 *
 * 负缓存（ok=false）恢复方式：CLI 被替换/升级（mtime/size 变化）、TTL 过期、
 * 或手动删除 availability.json；恢复成功后下一次验证会写回 ok=true 并再次
 * 触发 product-subagents/availability-updated 事件。若原地修复但 mtime/size
 * 未变，需删除缓存文件或等待 TTL 过期。
 */

export const DEFAULT_AVAILABILITY_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS = 10000
export const DEFAULT_VERSION_PROBE_TIMEOUT_MS = DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS
export const DEFAULT_RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000]
const CACHE_VERSION = 1
const FILE_NAME = 'availability.json'
const TRANSIENT_SPAWN_CODES = new Set(['EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN', 'EINTR', 'EBUSY', 'ETIMEDOUT'])

function defaultCacheDir() {
  return path.join(
    process.env.DSH_HOME ?? path.join(homedir(), '.dsh'),
    'data',
    'dsh-plugin-product-subagents',
  )
}

export function availabilityCacheFile(dir = defaultCacheDir()) {
  return path.join(dir, FILE_NAME)
}

function stripOuterQuotes(value) {
  const text = String(value)
  return text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"'
    ? text.slice(1, -1)
    : text
}

/**
 * 生成候选可执行文件绝对路径（纯函数，不碰文件系统，便于跨平台静态测试）。
 * - PATH / Path / path 均可，Windows PATH 里带引号的条目会去引号；
 * - Windows 按 PATHEXT 展开扩展名（命令已带扩展名时不再拼接）；
 * - 所有候选都经 path.resolve 归一化为绝对路径。
 */
export function commandCandidates(command, { env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  if (!command || typeof command !== 'string') return []
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const cleaned = stripOuterQuotes(command.trim())
  if (!cleaned) return []
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ''
  const dirs = String(pathValue)
    .split(pathApi.delimiter)
    .map((entry) => stripOuterQuotes(entry))
    .filter((entry) => entry.length > 0)
  const hasSep = cleaned.includes('/') || (platform === 'win32' && cleaned.includes('\\'))
  const exts = platform === 'win32'
    ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean)
    : ['']
  const names = platform === 'win32' && !pathApi.extname(cleaned)
    ? [...new Set([cleaned, ...exts.map((ext) => cleaned + ext)])]
    : [cleaned]
  const bases = hasSep ? [''] : dirs
  const candidates = []
  for (const base of bases) {
    for (const name of names) {
      const candidate = base ? pathApi.join(base, name) : name
      candidates.push(pathApi.resolve(cwd, candidate))
    }
  }
  return candidates
}

/** 解析可执行文件：绝对/相对路径直接检查；裸命令按 PATH（Windows 走 PATHEXT），返回绝对路径。 */
export function resolveCommand(command, { env = process.env, platform = process.platform, cwd = process.cwd(), isExecutable = isExecutableFile } = {}) {
  for (const candidate of commandCandidates(command, { env, platform, cwd })) {
    if (isExecutable(candidate, platform)) return candidate
  }
  return null
}

function isExecutableFile(file, platform) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return false
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function readCache(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(availabilityCacheFile(dir), 'utf8'))
    if (raw && raw.version === CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
      return { version: CACHE_VERSION, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, entries: raw.entries }
    }
  } catch { /* 缺失/损坏按空缓存处理 */ }
  return { version: CACHE_VERSION, updatedAt: null, entries: {} }
}

function writeCacheEntry(dir, name, entry) {
  const data = readCache(dir)
  data.version = CACHE_VERSION
  data.updatedAt = new Date().toISOString()
  data.entries[name] = entry
  let tmp = null
  try {
    fs.mkdirSync(dir, { recursive: true })
    // 临时文件名带 pid + 随机后缀：并发写入不会互相踩同一个 tmp 文件。
    tmp = path.join(dir, `.${FILE_NAME}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(tmp, 0o600) } catch { /* 平台不支持时忽略 */ }
    fs.renameSync(tmp, availabilityCacheFile(dir))
    tmp = null
    try { fs.chmodSync(availabilityCacheFile(dir), 0o600) } catch { /* 忽略 */ }
    return true
  } catch (err) {
    if (tmp) { try { fs.unlinkSync(tmp) } catch { /* 清理失败忽略 */ } }
    console.warn(`[product-subagents] availability 缓存写入失败（不影响本次检测）: ${err.message}`)
    return false
  }
}

function cachedEntry(entries, name, resolvedPath, stat, ttlMs, now) {
  const entry = entries[name]
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.ok !== 'boolean') return null
  if (entry.resolvedPath !== resolvedPath) return null
  if (entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) return null
  const checked = Date.parse(entry.checkedAt)
  if (!Number.isFinite(checked)) return null
  if (now - checked > ttlMs) return null
  return entry
}

function baseAuth(def) {
  if (def && typeof def.checkAuth === 'function') {
    try { return def.checkAuth() } catch (error) {
      return { ok: false, note: `auth check failed: ${(error && error.message) || error}` }
    }
  }
  return { ok: true, note: 'no auth required' }
}

function reasonFor(def, auth, ok, error) {
  if (!ok) return `command "${def.command}" --version failed: ${error || 'verification failed'}`
  return auth.ok ? 'available' : `command present, but ${auth.note}`
}

function computeDetection(products, options = {}) {
  const dir = options.dir ?? defaultCacheDir()
  const ttlMs = options.ttlMs ?? options.cacheTtlMs ?? DEFAULT_AVAILABILITY_TTL_MS
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now
  const cache = readCache(dir)
  const availability = {}
  const pending = new Map() // name -> { def, resolvedPath, stat }
  for (const [name, def] of Object.entries(products)) {
    const auth = baseAuth(def)
    const resolvedPath = resolveCommand(def.command, { env, platform })
    if (!resolvedPath) {
      availability[name] = {
        registered: false,
        command: false,
        reason: `command "${def.command}" not found on PATH`,
        auth,
      }
      continue
    }
    let stat
    try {
      stat = fs.statSync(resolvedPath)
    } catch {
      availability[name] = {
        registered: false,
        command: false,
        reason: `command "${def.command}" not found on PATH`,
        auth,
      }
      continue
    }
    const cached = cachedEntry(cache.entries, name, resolvedPath, stat, ttlMs, now())
    if (cached) {
      availability[name] = {
        registered: cached.ok,
        command: cached.ok,
        reason: reasonFor(def, auth, cached.ok, cached.error),
        auth,
      }
      continue
    }
    // PATH 存在但缓存未命中/过期：先乐观可用，异步验证后再纠正。
    availability[name] = {
      registered: true,
      command: true,
      reason: reasonFor(def, auth, true, null),
      auth,
    }
    pending.set(name, { def, resolvedPath, stat })
  }
  return { availability, pending, dir }
}

/**
 * 同步可用性检测（兼容导出）：只做 PATH + 缓存，不再 spawnSync。
 * 未命中/过期且 PATH 存在时返回乐观可用；如需验证请用 createAvailabilityMonitor。
 */
export function detectAvailability(products, options = {}) {
  return computeDetection(products, options).availability
}

function runVersionProbe(spawn, command, timeoutMs, registerAbort) {
  return new Promise((resolve) => {
    let proc
    let done = false
    let timer = null
    let unregister = null
    const finish = (result) => {
      if (done) return
      done = true
      if (timer) { clearTimeout(timer); timer = null }
      if (typeof unregister === 'function') {
        try { unregister() } catch { /* 忽略 */ }
        unregister = null
      }
      resolve(result)
    }
    const abort = () => {
      if (done) return
      if (proc) killProcessTree(proc, { signal: 'SIGKILL' })
      finish({ ok: false, error: 'availability probe cancelled', aborted: true })
    }
    if (typeof registerAbort === 'function') unregister = registerAbort(abort)
    try {
      proc = spawn(command, ['--version'], { stdio: 'ignore', shell: false })
    } catch (error) {
      finish({ ok: false, error: (error && error.message) || String(error), spawnCode: error && error.code })
      return
    }
    if (!proc || typeof proc.on !== 'function') {
      finish({ ok: true, error: null })
      return
    }
    timer = setTimeout(() => {
      killProcessTree(proc, { signal: 'SIGKILL' })
      finish({ ok: false, error: `--version timed out after ${timeoutMs}ms`, timedOut: true })
    }, timeoutMs)
    proc.on('error', (error) => {
      finish({ ok: false, error: (error && error.message) || String(error), spawnCode: error && error.code })
    })
    proc.on('close', (code, signal) => {
      if (code === 0) finish({ ok: true, error: null })
      else if (signal) finish({ ok: false, error: `killed by ${signal}`, signal })
      else finish({ ok: false, error: `exit ${code}` })
    })
  })
}

/**
 * 区分瞬态失败与确定性失败：仅确定性失败写 24h 负缓存。
 * - 瞬态：`--version` 超时、被信号杀掉、临时资源不足类 spawn 错误；
 * - 确定性：ENOENT/非零退出码/命令不存在等。
 */
function isTransientFailure(outcome) {
  if (!outcome || outcome.ok) return false
  if (outcome.timedOut || outcome.signal) return true
  if (outcome.spawnCode && TRANSIENT_SPAWN_CODES.has(outcome.spawnCode)) return true
  return false
}

function normalizeRetryDelays(value) {
  if (!Array.isArray(value)) return DEFAULT_RETRY_DELAYS_MS
  return value.filter((delay) => Number.isFinite(delay) && delay >= 0).map((delay) => Number(delay))
}

/**
 * 可用性监视器：同步阶段产出与 detectAvailability 相同的快照，并登记
 * 需要异步验证的 provider（缓存未命中/过期且 PATH 存在）。verifyPending()
 * 按 provider single-flight 串行异步 `--version`，结果写入缓存并更新
 * availability 条目（registered/command/reason），同时触发 onUpdate。
 *
 * 注入 seam（全部可替换，测试不依赖真实 CLI）：dir、ttlMs、env、platform、
 * spawn、timeoutMs、now、onUpdate。
 */
export function createAvailabilityMonitor(products, options = {}) {
  const spawn = typeof options.spawn === 'function' ? options.spawn : spawnProduct
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : null
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const retryDelaysMs = normalizeRetryDelays(options.retryDelaysMs)
  const scheduleTimer = typeof options.setTimeout === 'function'
    ? options.setTimeout
    : (fn, ms) => {
        const timer = setTimeout(fn, ms)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return timer
      }
  const clearTimer = typeof options.clearTimeout === 'function'
    ? options.clearTimeout
    : (timer) => clearTimeout(timer)
  const { availability, pending, dir } = computeDetection(products, options)
  const inFlight = new Map() // provider -> Promise<entry>
  const retryState = new Map() // provider -> { attempts, retryAt, timer }
  const abortHandlers = new Set()
  let cancelled = false

  const clearRetry = (name) => {
    const state = retryState.get(name)
    if (!state) return
    if (state.timer != null) {
      try { clearTimer(state.timer) } catch { /* 忽略 */ }
    }
    retryState.delete(name)
  }

  const registerAbort = (handler) => {
    if (cancelled) {
      try { handler() } catch { /* 忽略 */ }
      return () => {}
    }
    abortHandlers.add(handler)
    return () => { abortHandlers.delete(handler) }
  }

  /**
   * 取消监视器（插件卸载/teardown 调用）：置取消标记 → 触发所有活跃探测
   * 的 abort（清定时器 + kill 活跃 proc，Windows 走 taskkill /T /F）→ 清空
   * 待验证队列。取消后 verifyPending 立即收尾、后续循环不再启动新探测，
   * 且禁止写缓存/改状态/触发 onUpdate。
   */
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    pending.clear()
    for (const name of [...retryState.keys()]) clearRetry(name)
    for (const handler of [...abortHandlers]) {
      try { handler() } catch { /* 忽略 */ }
    }
    abortHandlers.clear()
  }

  const scheduleRetry = (name) => {
    if (cancelled) return
    const previous = retryState.get(name) || { attempts: 0, retryAt: null, timer: null }
    if (previous.timer != null) {
      try { clearTimer(previous.timer) } catch { /* 忽略 */ }
      previous.timer = null
    }
    if (previous.attempts >= retryDelaysMs.length) {
      retryState.delete(name)
      pending.delete(name)
      return
    }
    const delay = retryDelaysMs[previous.attempts]
    const attempts = previous.attempts + 1
    const retryAt = now() + delay
    const timer = scheduleTimer(() => {
      const state = retryState.get(name)
      if (!state || cancelled) return
      state.timer = null
      if (!pending.has(name)) return
      void verifyOne(name)
    }, delay)
    retryState.set(name, { attempts, retryAt, timer })
  }

  const verifyOne = (name) => {
    if (cancelled) return Promise.resolve(availability[name] || null)
    if (inFlight.has(name)) return inFlight.get(name)
    const record = pending.get(name)
    if (!record) return Promise.resolve(availability[name] || null)
    const run = (async () => {
      const { def, resolvedPath, stat } = record
      const outcome = await runVersionProbe(spawn, def.command, timeoutMs, registerAbort)
      // 取消后迟到完成：不得写缓存、不得改状态、不得发 onUpdate。
      if (cancelled || outcome.aborted) return availability[name] || null
      if (isTransientFailure(outcome)) {
        // 瞬态失败（超时/信号/临时资源不足）：不写负缓存、不改变既有状态
        // （未知保持乐观可用），仅登记内存 retryAt 并做有限短退避重试。
        scheduleRetry(name)
        return availability[name] || null
      }
      clearRetry(name)
      const entry = {
        ok: outcome.ok,
        resolvedPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        checkedAt: new Date(now()).toISOString(),
        error: outcome.ok ? null : outcome.error,
      }
      writeCacheEntry(dir, name, entry)
      pending.delete(name)
      const auth = availability[name].auth
      availability[name].registered = outcome.ok
      availability[name].command = outcome.ok
      availability[name].reason = reasonFor(def, auth, outcome.ok, outcome.error)
      if (onUpdate && !cancelled) {
        try {
          onUpdate({
            provider: name,
            availability: availability[name],
            registered: outcome.ok,
            error: outcome.ok ? null : outcome.error,
            at: now(),
          })
        } catch { /* 事件消费方故障不影响可用性状态 */ }
      }
      return availability[name]
    })().finally(() => inFlight.delete(name))
    inFlight.set(name, run)
    return run
  }

  return {
    availability,
    /** 待验证的 provider 名（同步乐观可用但缓存未命中/过期）。 */
    pendingNames() {
      return [...pending.keys()]
    },
    /** 瞬态失败后登记的下一次重试时间戳（毫秒）；无重试计划返回 null。 */
    retryAt(name) {
      const state = retryState.get(name)
      return state ? state.retryAt : null
    },
    /** 单个 provider 异步验证（同一 provider 的并发调用复用同一次探测）。 */
    verify: verifyOne,
    /** 串行验证全部待验证 provider，返回最终 availability 快照。 */
    async verifyPending() {
      if (cancelled) return availability
      for (const name of [...pending.keys()]) {
        if (cancelled) break
        await verifyOne(name)
      }
      return availability
    },
    /** 取消后台验证（teardown 调用）；幂等。 */
    cancel,
    /** cancel 的别名（与 bridge/prober 的 dispose 命名对齐）。 */
    dispose: cancel,
    isCancelled() { return cancelled },
  }
}

const home = () => homedir()

export const authChecks = {
  'claude-code': () => {
    const candidates = [path.join(home(), '.claude', '.credentials.json'), path.join(home(), '.claude.json')]
    const present = candidates.some((p) => fs.existsSync(p))
    return present
      ? { ok: true, note: 'login artifacts present' }
      : { ok: false, note: 'no Claude login artifacts found (~/.claude.json / ~/.claude/.credentials.json)' }
  },
  codex: () => {
    const file = path.join(home(), '.codex', 'auth.json')
    return fs.existsSync(file)
      ? { ok: true, note: 'auth.json present (validity verified at call time)' }
      : { ok: false, note: '~/.codex/auth.json missing — run "codex login"' }
  },
  acp: () => ({ ok: true, note: 'no auth required' }),
}
