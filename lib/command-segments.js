import fs from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { homedir } from 'node:os'

/**
 * v0.7.28：命令正文的**分段器**（保留分隔符）。
 *
 * 为什么单独一个文件、且不复用 `lib/dangerous-commands.js` 的 `splitSubCommands`：
 * 那个函数只给「段文本」，**丢掉分隔符**；而工作区档的新判据需要知道「这一段是不是
 * 管道右侧」（`curl x | sh` 的 `sh` 必须转人工，`echo a | head` 则不必）。
 * 两份实现的分段口径**必须**一致，故这里逐字复刻它的扫描规则：
 *   · `;` `|` `||` `&` `&&` 与换行切段；
 *   · 单/双引号内部不切 `;` `|` `&`（反斜杠转义按"前一个字符不是 `\`"粗略处理）；
 *   · **换行一律切段并重置引号状态**（与那边 v0.7.14 的裁定逐字一致：
 *     `bash -c "true` ⏎ `rm -rf /tmp/x"` 的第二行必须独立判定）。
 * 与那边的唯一差别是返回值：`[{ text, sep }]`，`sep` 是**本段之前**的那个分隔符
 * （首段为 `'start'`），供调用方判"管道右侧"。
 *
 * v0.7.31【终审】：切段前先做**逻辑行归一**（`normalizeLogicalLines`）——行尾 `\`
 * 续行与 `#` 注释会改变真实的分隔符归属，不归一就会把 `cd lib && # c` ⏎ `true & …`
 * 里的 `&` 后台列表藏起来（终审 fail-open）。
 *
 * 纯词法、无 IO（除家目录展开外）—— 可被 `permission-rules.js` 直接单测。
 *
 * @param {string} text 命令正文
 * @returns {{text: string, sep: 'start'|';'|'|'|'||'|'&'|'&&'|'\n'}[]}
 */
export function splitCommandSegments(text) {
  if (typeof text !== 'string' || !text) return []
  const src = normalizeLogicalLines(text)
  const out = []
  let buffer = ''
  let quote = ''
  let pending = 'start'
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    // 换行是 shell 的命令分隔符，**引号里也切**并重置引号状态（见文件头）。
    if (ch === '\n') {
      out.push({ text: buffer, sep: pending })
      buffer = ''
      quote = ''
      pending = '\n'
      continue
    }
    if (quote) {
      buffer += ch
      if (ch === quote && src[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buffer += ch
      continue
    }
    // v0.7.30【重定向】：`&>` / `&>>` 是重定向，不是后台 `&` 列表边界。
    if (ch === '&' && src[i + 1] === '>') {
      buffer += '&>'
      i += 1
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      let sep = ch
      if (ch === '|' && src[i + 1] === '&') {
        // v0.7.30：`|&` = 管道（stdout+stderr），不是 `|` + 后台 `&`。
        i += 1
      } else if ((ch === '|' || ch === '&') && src[i + 1] === ch) {
        sep = ch + ch
        i += 1
      }
      out.push({ text: buffer, sep: pending })
      buffer = ''
      pending = sep
      continue
    }
    buffer += ch
  }
  out.push({ text: buffer, sep: pending })
  return out
}

/**
 * v0.7.31【终审】：**逻辑行归一** —— shell「读取阶段」的等价变换，必须在切段前做。
 *
 * 不归一的两类 fail-open（终审均复现）：
 *   · `cd lib && \` ⏎ `true & cat ../x`：未转义 `\`+换行是**续行**，真实语义是
 *     `cd lib && true &` —— 整条 AND-OR 列表被 `&` 后台化，cd 不得写回主 shell；
 *   · `cd lib && # c` ⏎ `true & cat ../x`：`#` 注释到行尾，换行后 `&&` 悬空，
 *     同样必须把 `&` 归到同一列表。
 *
 * 变换（与 bash 读取阶段一致，方向保守）：
 *   · 删除未转义 `\`+换行（单引号内不删：那里反斜杠是字面量）；
 *   · 删除**词首** `#` 到行尾（引号内不删；`a#b` 这类词中 `#` 不是注释）；
 *   · 只含注释的整行自然变成空行，切段后由 `normalizeSegments` 丢弃。
 *
 * @param {string} text 命令正文
 * @returns {string} 归一后的命令正文
 */
function normalizeLogicalLines(text) {
  if (typeof text !== 'string' || !text) return text
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    // 双引号内 `\`+换行同样被剥离（bash 只在 `$` `` ` `` `"` `\` 换行前保留转义义）。
    if (ch === '\\' && text[i + 1] === '\n' && text[i - 1] !== '\\' && quote !== "'") {
      i += 1
      continue
    }
    if (quote) {
      out += ch
      if (ch === quote && text[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      continue
    }
    // 词首 `#` 起注释：行首 / 空白 / 操作符之后。引号内已在上面拦掉。
    if (ch === '#' && (i === 0 || /[\s;&|(){}<>]/.test(text[i - 1]))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1
      continue
    }
    out += ch
  }
  return out
}

/**
 * v0.7.29：解析**段首 `cd <target>`**（`builtin cd` / `cd --` 也认）。
 *
 * 返回 `{ target, rest, stray }`：`rest` 是目标之后的原始剩余文本；`stray` 是
 * 去掉**无害重定向/注释**（`2>/dev/null`、`&>/dev/null`、`# …`）后的剩余文本。
 * shell 的 `cd` 只接受一个操作数，`cd a b` 会**失败**（cwd 不变）——所以调用方
 * 必须把非空 `stray` 视为「cd 未生效」，不得拿 `target` 折算后续相对路径
 * （否则 `cd sub extra; cat ../x` 会把 `../x` 按 `sub` 解析成工作区内的假路径
 * ⇒ fail-open，终审已复现）。
 *
 * @param {string} text 单段命令文本（`splitCommandSegments` 的产物）
 * @returns {{target: string, rest: string, stray: string}|null} 不是 `cd` 段时 null
 */
export function parseCdSegment(text) {
  if (typeof text !== 'string') return null
  let s = text.trimStart()
  // v0.7.29【词边界】：`cdk deploy` / `cdrom/x` 不是 `cd`（旧正则把 `cd` 之后整段当
  // 目标，误判 cd-invalid ⇒ 无谓弹窗）。
  const head = /^(?:builtin\s+)?cd(?=\s|$)/.exec(s)
  if (!head) return null
  s = s.slice(head[0].length)
  // v0.7.29【cd 选项/重定向】：`cd -P lib`、`cd -- lib` 是合法 cd；
  // `cd lib 2>/dev/null`、`cd lib >/dev/null` 的目标仍是 lib。
  for (;;) {
    const m = /^\s+(--|-[LP]+)(?=\s|$)/.exec(s)
    if (!m) break
    s = s.slice(m[0].length)
    if (m[1] === '--') break
  }
  s = s.trimStart()
  const tm = /^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|<>]+)/.exec(s)
  const target = tm ? tm[0] : ''
  if (tm) s = s.slice(tm[0].length)
  const rest = s.trim()
  return { target, rest, stray: cdStray(rest) }
}

/** 去掉 `cd` 目标之后的**无害**重定向与注释，返回剩余文本（非空 ⇒ cd 无效）。 */
function cdStray(rest) {
  if (!rest) return ''
  return rest
    .replace(/(?:^|\s)(?:\d*>>?|&>>?)\s*[^\s;&|]+/g, '')
    .replace(/(?:^|\s)\d*>&\d+/g, '')
    .replace(/(?:^|\s)<\s*[^\s;&|]+/g, '')
    .replace(/(?:^|\s)#.*$/g, '')
    .trim()
}

/**
 * v0.7.29：`cd` 目标的**生效判定** —— 只有目标**真实存在且是目录**时才折算。
 *
 * 词法折算（`~` 展开 + `resolve`）之上加**磁盘事实**校验。必须加的原因
 * （终审 fail-open）：`cd missing; cat ../out/x`
 * 里 `cd` 实际失败、cwd 不变，但按 `missing` 折算会把 `../out/x` 解析成
 * `<cwd>/out/x`（工作区内）⇒ 越界被伪装成区内。`cd` 未生效时返回 null，调用方
 * 保持**上一段生效目录**（shell 语义）或转人工（闸门语义）。
 *
 * 绝对目标（`cd /x`）在缺 session cwd 时也能折算：`resolve` 不依赖基准。
 *
 * @param {string|null} cwd 折算基准（上一段的生效目录）
 * @param {string} raw `cd` 的目标 token（可带成对引号）
 * @param {{fsImpl?: object}} [opts]
 * @returns {string|null} 绝对目录；判不出 / 不存在 / 不是目录时 null
 */
export function resolveCdDir(cwd, raw, opts = {}) {
  const fsImpl = opts && opts.fsImpl ? opts.fsImpl : fs
  const target = typeof raw === 'string' ? raw.replace(/^["']|["']$/g, '') : ''
  if (!target || target === '-' || /[`$]/.test(target)) return null
  const expanded = target === '~' || target.startsWith('~/') || target.startsWith('~\\')
    ? homedir() + target.slice(1)
    : target
  let abs = null
  try {
    if (isAbsolute(expanded)) abs = resolve(expanded)
    else if (typeof cwd === 'string' && cwd) abs = resolve(cwd, expanded)
    else return null
  } catch {
    return null
  }
  try {
    if (!fsImpl.statSync(abs).isDirectory()) return null
  } catch {
    return null
  }
  // v0.7.29【终审】：必须真正**可进入**。`chmod 000 sub` 时 statSync 仍能确认它是
  // 目录，但 `cd sub` 在真实 shell 里会 Permission denied、cwd 不变；不校验会导致
  // 后续 `cat ../x.txt` 被按 sub 折算成假路径。X_OK 需逐级检查祖先（搜索权限）。
  if (typeof fsImpl.accessSync === 'function') {
    let cur = abs
    for (;;) {
      try {
        fsImpl.accessSync(cur, fs.constants.X_OK)
      } catch {
        return null
      }
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return abs
}

/** Windows 盘符 / UNC 形态（只有这些形态下反斜杠才是分隔符，见 `hasPathSeparator`） */
export const WINDOWS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/

/**
 * v0.7.29：`\` 是否是路径分隔符 —— **平台感知**。
 *
 * POSIX shell 里 `\` 是转义符（`grep "a\|b"`），把它当分隔符会把 `NoteFromClearErr\`
 * 这类正则残片 resolve 成工作区内的假路径。Windows 下 `..\outside\f` 却是真实相对
 * 路径，必须识别（否则不进 paths / 形状闸门判成"区内"，绕过授权）。
 *
 * @param {unknown} raw
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function hasPathSeparator(raw, platform = process.platform) {
  if (typeof raw !== 'string') return false
  if (raw.includes('/')) return true
  if (WINDOWS_PATH_RE.test(raw)) return raw.includes('\\')
  return platform === 'win32' && raw.includes('\\')
}

/**
 * v0.7.31【终审】：`\` 结尾的 **shell 转义/续行残片**（`NoteFromClearErr\`）。
 *
 * 只有**裸词**才算残片：不含 `/`、不含其它 `\`、不以 `~` 开头、不是盘符/UNC、
 * 也不是结构化相对路径（`.` / `..`）。
 *
 * 为什么必须收窄（终审 fail-open）：旧实现「POSIX 下凡尾随 `\` 即残片」，于是
 * `cat /etc/passwd\`、`head -1 ../agentmemory/Makefile\`、`ls /Library/Application\ Support/`
 * 里的路径 token 被整条丢弃 ⇒ `paths:[]` ⇒ 工作区自动档按"命令无路径"放行。
 * 含 `/`、`~`、`..` 的尾 `\` token 是真实路径客体（真实 bash 读入时会剥离行尾 `\`），
 * 必须交给 `stripTrailingBackslashEscape` 剥成原路径后再判定。
 *
 * @param {unknown} raw
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function isBackslashFragment(raw, platform = process.platform) {
  if (typeof raw !== 'string' || !/\\$/.test(raw)) return false
  if (WINDOWS_PATH_RE.test(raw)) return false
  // v0.7.29【平台感知】：Windows 上 `dir\` 是真实相对目录，不是转义残片；
  // 只有 POSIX shell 里尾随 `\` 才是转义/续行遗留。
  if (platform === 'win32') return false
  const body = raw.replace(/\\+$/, '')
  if (!body) return false
  // 含 `/`、`~`、其它 `\`，或 `.`/`..` 这类结构化相对路径 ⇒ 是路径客体，不是残片。
  if (body.includes('/') || body.includes('\\') || body.startsWith('~')) return false
  if (body === '.' || body === '..') return false
  // 只有"裸词"（标识符/文件名形态）才当转义残片丢弃。
  return /^[A-Za-z0-9_.-]+$/.test(body)
}

/**
 * v0.7.31【终审】：剥掉 POSIX 行尾**未转义**的单个 `\`（bash 读取时剥离）。
 *
 * 只用于 shell token；Windows 形态与 win32 平台原样返回（那里 `\` 是分隔符）。
 * 这是 `isBackslashFragment` 的互补动作：路径形态的尾 `\` token 不被丢弃，而是
 * 还原成真实操作数（`/etc/passwd\` ⇒ `/etc/passwd`）再判归属。
 *
 * @param {string} raw
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function stripTrailingBackslashEscape(raw, platform = process.platform) {
  if (typeof raw !== 'string' || !raw) return raw
  if (platform === 'win32') return raw
  if (WINDOWS_PATH_RE.test(raw)) return raw
  return raw.replace(/\\$/, '')
}

/**
 * v0.7.29【终审】：token 的**路径语义值**（选项取值）——闸门与提取层共用口径。
 *
 * 形态：
 *   · 长选项 `=`：取**第一个** `=` 之后（`--file=/etc/a=b` ⇒ `/etc/a=b`）；
 *   · **粘连短选项**：从选项字母后第一个路径起始符（`/`、`\`、`../`、`./`）开始；
 *     裸 tail `-t..`、`-C..` 也是取值；
 *   · 非选项 `name=value`（`dd if=/etc/hosts`）：仅标识符前缀且取值像路径时拆分；
 *   · 普通路径里的 `=` 不剥离（`/etc/a=b.txt` 是完整文件名）。
 * 其余 token 原样返回（`value === raw`，`glued === false`）。
 *
 * 返回值 `glued` 只表示"这条 token 的路径客体不是整条 token"：调用方不得再拿整条
 * token 去 `path.resolve`（否则 `-t../outside` 会被拼成 `<cwd>/-t../outside`，
 * 恰好落在工作区内 ⇒ 越界被吞，终审复现）。
 *
 * @param {string} raw
 * @returns {{value: string, glued: boolean}}
 */
export function tokenPathValue(raw) {
  if (typeof raw !== 'string' || !raw) return { value: raw, glued: false }
  // v0.7.29【终审】：短选项**优先**按粘连路径解析（`-o../a=b` 的值是 `../a=b`，
  // 不能被 `=` 截成 `b`）；长选项取**第一个** `=`（`--file=/etc/a=b` ⇒ `/etc/a=b`）。
  // 普通路径（`/etc/a=b.txt`）里的 `=` 不剥离——它是文件名的一部分。
  if (raw.startsWith('-') && !raw.startsWith('--')) {
    const rest = raw.slice(1)
    const m = /(\.\.[/\\]|\.\/|[/\\])/.exec(rest)
    if (m) return { value: rest.slice(m.index), glued: true }
    // v0.7.30【终审】：裸 `..`/`.` 取值（`-t..`、`-C..`、`make -C..`）。
    // 短选项按「字母 + 取值」切分，tail 是 `.`/`..` 时同样是路径客体。
    const bare = /^[A-Za-z]+(\.{1,2})$/.exec(rest)
    if (bare) return { value: bare[1], glued: true }
    return { value: raw, glued: false }
  }
  if (raw.startsWith('--')) {
    const eq = raw.indexOf('=')
    if (eq > 2 && eq < raw.length - 1) return { value: raw.slice(eq + 1), glued: true }
    return { value: raw, glued: false }
  }
  // 非选项的 `name=value`（`dd if=/etc/hosts`、`FOO=/x cmd`）：只有**标识符前缀**
  // 且取值像路径时才拆。`/etc/a=b.txt` 的 `=` 前是路径，不拆（它是文件名字符）。
  const eq = raw.indexOf('=')
  if (eq > 0 && eq < raw.length - 1) {
    const name = raw.slice(0, eq)
    const value = raw.slice(eq + 1)
    const valueLooksPath = /^(?:~|\/|\.{1,2}[/\\]|[A-Za-z]:[\\/])/.test(value) || /[/\\]/.test(value)
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && valueLooksPath) return { value, glued: true }
  }
  return { value: raw, glued: false }
}

/**
 * v0.7.30【终审】：有效分隔符归一 —— `&&` / `||` / `|` 后的换行是 shell **续行**，
 * 不结束 AND-OR 列表，也不能破坏管道语义。切段器把 `&&⏎` 拆成「空段(sep=&&) +
 * 下一段(sep=\n)」，这里把悬空操作符带到下一段，并丢弃空段。
 *
 * 反例（终审 fail-open）：`cd lib &&⏎true & cat ../x` 若不归一，`listEndsWithAmp`
 * 扫到 `\n` 就停 ⇒ 后台列表没被识别 ⇒ cd 被写回主 shell ⇒ `../x` 假区内。
 *
 * @param {{text: string, sep: string}[]} segments `splitCommandSegments` 产物
 * @returns {{text: string, sep: string}[]} 归一后的段（首段 sep 恒为 'start'）
 */
function normalizeSegments(segments) {
  const out = []
  let carry = null
  for (const seg of segments) {
    if (!seg.text.trim()) {
      if (seg.sep === '&&' || seg.sep === '||' || seg.sep === '|') carry = seg.sep
      // v0.7.30：`&` 是列表边界信息（`A &⏎B` 的 A 仍在后台），不能随空段丢弃。
      else if (seg.sep === '&') out.push(seg)
      continue
    }
    let sep = seg.sep
    if (carry && (sep === '\n' || sep === 'start')) sep = carry
    carry = null
    out.push({ text: seg.text, sep })
  }
  if (!out.length) return segments
  if (out[0].sep !== 'start') out[0] = { text: out[0].text, sep: 'start' }
  return out
}

/**
 * v0.7.31【终审】：段的 `(` / `{` **分组深度增量**（引号内、转义字符不计）。
 *
 * 用来回答"这条 `cd` 是主 shell 还是子 shell / 花括号组里"。`$(…)`、`${…}` 也会
 * 计入，但它们是成对的，净增量为 0；不平衡时深度只增不减或只减不增，方向都是
 * 保守的（组内的 cd 不写回主 shell）。
 *
 * @param {string} text 单段命令文本
 * @returns {number} 净增量（`(` / `{` 为 +1，`)` / `}` 为 -1）
 */
function groupDepthDelta(text) {
  if (typeof text !== 'string' || !text) return 0
  let delta = 0
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '{') delta += 1
    else if (ch === ')' || ch === '}') delta -= 1
  }
  return delta
}

/**
 * v0.7.29【终审】：**逐段生效目录计划**（提取层 / 形状闸门 / `executeScopeOf` 共用）。
 *
 * 为什么必须共用：`cd` 的真实语义不是"沿整条命令线性传递"——
 *   · `;` / `&&` / `||` / 换行 是**同一个 shell**：`cd` 会延续到后续段；
 *   · `|` 两侧、**以 `&` 结尾的整条 AND-OR 列表**（`a && b &`）都在**子 shell** 里：
 *     其中的 `cd` 不得影响后续段；后台列表内部仍按 `&&` 语义传播给同列表后续段；
 *   · `&` 右侧回到主 shell：它自己的 `cd` 才延续；
 *   · **`(` / `{` 分组内**（v0.7.31 终审补）：`(\ncd lib\n); cat ../x`、`{\ncd lib\n} | cat ../x`
 *     里的 `cd` 在子 shell / 分组/管道左，同样不得写回主 shell，且组结束后组内
 *     目录不得外泄。
 * 第一轮实现无条件把段首 cd 延续到所有后续段，于是 `cd sub | cat ../x.txt`、
 * `cd sub && echo a & cat ../x.txt` 把右侧的相对路径按 sub 解析（假区内路径）⇒ allow。
 *
 * 返回每段的：
 *   · `baseCwd` —— 执行该段 `cd` **之前**的生效目录；
 *   · `cwd`     —— 该段 `cd` 生效后的目录（`cd` 失败时保持 `baseCwd`，shell 语义）；
 *   · `cdTarget`/`cdReason` —— 段首 cd 的目标原文与失败原因（`null` = 无 cd / 成功）。
 *
 * @param {string} text 命令正文
 * @param {string|null} startCwd 起始目录
 * @param {{fsImpl?: object}} [opts]
 * @returns {{seg: {text: string, sep: string}, baseCwd: string|null, cwd: string|null,
 *            cdTarget: string|null, cdReason: string|null}[]}
 */
export function planSegmentCwds(text, startCwd, opts = {}) {
  const fsImpl = opts && opts.fsImpl ? opts.fsImpl : fs
  const segments = normalizeSegments(splitCommandSegments(text))
  // 进入每段之前的 `(` / `{` 深度（组内的 cd 不得提交到主 shell）。
  const deltas = segments.map((s) => groupDepthDelta(s.text))
  const preDepth = []
  let depth = 0
  for (let i = 0; i < segments.length; i += 1) {
    preDepth.push(depth)
    depth = Math.max(0, depth + deltas[i])
  }
  // v0.7.31【终审 Blocker A】：POSIX 下 `..` 是**解析软链之后**的父目录。`resolveCdDir`
  // 返回的是字面 `resolve()` 路径（`WS/link-out`），拿它做 `resolve(base, '../x')`
  // 会得到 `WS/x`，而真实 shell 读的是 `OUT/../x`（= 链外目录的父级）。故额外给出
  // 每个生效目录的**物理真身**，供"含 `..` 的相对 token"按真实落点解析（三处消费者共用）。
  // `fsImpl` 无 realpathSync（测试假 fs）时退回字面路径。
  const physicalDir = (p) => {
    if (typeof p !== 'string' || !p) return p
    if (typeof fsImpl.realpathSync !== 'function') return p
    try {
      const r = fsImpl.realpathSync(p)
      return typeof r === 'string' && r ? r.replace(/[/\\]+$/, '') || r : p
    } catch {
      return p
    }
  }
  const plans = []
  let committed = typeof startCwd === 'string' && startCwd ? startCwd : null
  let listCwd = committed
  let pipelineBase = null

  // v0.7.29【`&` 异步列表】：`A && B & C` 里 **A/B 整条 AND-OR 列表**都在后台子 shell，
  // 它们的 cd 不得影响主 shell（终审复现 `cd sub && echo a & cat ../x` allow）。
  // 列表边界是 `;` / 换行 / `&`；列表内部由 `&&` / `||` / `|` 连接。
  // v0.7.31：**组内**的换行/分号不结束外层列表（`cd lib && (\ntrue\n) & cat ../x`），
  // 只有回到深度 0 的边界才算数。
  const listEndsWithAmp = (from) => {
    for (let j = from; j < segments.length; j += 1) {
      const nextIdx = j + 1
      const sep = nextIdx < segments.length ? segments[nextIdx].sep : null
      if (sep === null) return false
      if (preDepth[nextIdx] > 0) continue
      if (sep === ';' || sep === '\n' || sep === '&') return sep === '&'
    }
    return false
  }
  const listStarts = (sep) => sep === 'start' || sep === ';' || sep === '\n' || sep === '&'

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    const next = segments[i + 1] || null
    const inPipe = seg.sep === '|'
    const inGroup = preDepth[i] > 0
    const closesGroup = inGroup && preDepth[i] + deltas[i] <= 0
    if (closesGroup) {
      // v0.7.31：本段**关闭**分组 ⇒ 该段（及管道右侧）已在主 shell，先回到 committed，
      // 再算 baseCwd / 管道基准。否则 `{\ncd lib\n} | cat ../x` 会把组内的 lib 当管道基准。
      listCwd = committed
      pipelineBase = null
    }
    const background = !inGroup && listEndsWithAmp(i)
    if (!inGroup && listStarts(seg.sep)) {
      // 新列表：`&` 之后回到主 shell 的目录；后台列表也在自己的子 shell 里从主目录起步。
      listCwd = committed
      pipelineBase = null
    }
    const startsPipe = !inPipe && !!next && next.sep === '|'
    const baseCwd = inPipe ? (pipelineBase !== null ? pipelineBase : listCwd) : listCwd
    if (startsPipe) pipelineBase = listCwd

    const cd = parseCdSegment(seg.text)
    let cwd = baseCwd
    let cdReason = null
    if (cd) {
      if (cd.stray) {
        cdReason = 'cd-invalid'
      } else {
        const target = cd.target.replace(/^["']|["']$/g, '')
        if (!target || target === '-') cdReason = 'cd-unknown'
        else if (/[`$]/.test(target)) cdReason = 'variable-expansion'
        else {
          const nextDir = resolveCdDir(baseCwd, target, { fsImpl })
          if (nextDir) cwd = nextDir
          else cdReason = 'cd-unresolved'
        }
      }
    }
    plans.push({
      seg, baseCwd, cwd,
      basePhysCwd: physicalDir(baseCwd),
      physCwd: physicalDir(cwd),
      cdTarget: cd ? cd.target : null,
      cdReason,
    })

    // 管道组件在子 shell：不影响列表；后台列表只更新自己的 listCwd（列表内 `&&`
    // 仍能看到前一段的 cd），绝不写回主 shell 的 committed。
    // v0.7.31：**分组内**的 cd 同理——只更新组内 listCwd，不提交 committed。
    if (!inPipe && !startsPipe) {
      listCwd = cwd
      if (!background && !inGroup) committed = cwd
    }
    if (!next || next.sep !== '|') pipelineBase = null
  }
  return plans
}
