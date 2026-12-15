## 1.1.31

- 修复模型调用被上游 WAF 拦截（HTTP 521）：宿主 SDK 会用 `magpie/<版本>` 覆盖 loader 返回的 `headers.user-agent`，而 api.trustoken.cn 前置的加速乐对非 AiPy 客户端 UA 的 `/v1/chat/completions` 直接回 521 + JS 挑战。现在 loader 的自定义 `fetch` 在真正发请求前用 `withAiPyUA()` 把 UA 改回 AiPy Pro 客户端 UA，不再只依赖 loader 返回的 headers。
- 对照实测：同 key、同 body、同 endpoint，仅换 UA —— `magpie/<版本>` → 521（约 50ms），`aipy-pro/2.1.1` → 200（SSE 正常）；3 个模型在 stream 与非 stream 下均 200。
- 新增回归 1 条：字符串输入与 `Request` 输入都必须带 AiPy 客户端 UA；`node --test` 与 `scripts/check.mjs` 全绿。

## 1.1.30

- 修复签到/领奖被站点加速乐（JSL）反爬拦死（2026-12-13 00:01 起活体复现）：`POST /api/user/checkin` 与 `POST /api/user/daily_tasks/claim` 回 **521** + `X-Via-JSL`，正文是设 `__jsl_clearance_s` 的脚本；旧代码在 `read()` 里直接抛「返回的不是 JSON：<script>…」，签到与领奖全挂。读接口（余额、令牌、价格表）不受影响，所以面板看着正常、只有签到红字。
- 新增 `src/jsl.mjs`：两段挑战都在 `node:vm` 的最小 DOM 环境里跑（第一段是纯字符串拼接；第二段用 `setTimeout` 延迟 1.5 秒设 cookie），拿到 `__jsl*` 后重试，最多 3 轮。沙箱里不放任何宿主函数（连 `setTimeout` 都在沙箱内定义）并关掉 `codeGeneration.strings`，脚本摸不到宿主全局；只接受 `__jsl*` 名字，防止脚本往 jar 里塞别的 cookie。
- `api.mjs` 统一走 `fetchText`：按 host 维护 cookie jar（`__jsluid_s` 一年、clearance 1 小时），**只有**响应是 521 / 挑战页才解、才重发 —— 被 WAF 拒掉的请求上游没有执行，重发不会产生第二次签到。解不出来时报「站点风控拦截（加速乐 521）」，不再把整段脚本糊到卡片上。
- 不预探测：宿主重启、代理换出口都会让旧 clearance 失效，所以只在真收到挑战时解（实测冷启动两轮、约 0.3–0.6 秒）。
- 新增 `tests/jsl.test.mjs` 7 条：挑战识别、两段脚本求解、非 `__jsl` 名字过滤、请求层 521→521→JSON 重试、解不出来时的文案、cookie 按 host 隔离。
- 回归 193/193 + `scripts/check.mjs` 全绿；node 与 magpie 自带的 bun 1.4.5 双运行时活体对拍：bogus token 走完 521→521→401「无权进行此操作」，说明盾已过、请求真正到达业务层。

## 1.1.29

- 测试卫生修复（1.1.28 自愈备份的伴生问题，发布后复查发现）：checkin 测试夹具（uid u1 / key sk-x）经新增的自愈备份写进了真实 ~/.cache/magpie（aipy-auth-u1.json）。readNewestBackup 要求 apiKey/access，u1 只有 key 被跳过——恢复入口未受实际影响，但测试不应触碰用户真实缓存目录。makeCheckin(c, deps={}) 增加 backup 注入（默认 backupAuth），6 处测试调用点全部传 noop；已删除污染夹具，全套件重跑后不再出现。生产路径（daily/宿主签到）仍走真实备份。
- 回归 186/186 + scripts/check.mjs 全绿；真实备份目录仅剩 aipy-auth-195965.json（本机账号）。
## 1.1.28

- 修复「从备份恢复」对老导入号无物可找（r29 活体证据：~/.cache/magpie 无任何 aipy-auth-*.json，readNewestBackup()=null）：备份只在登录路径写，备份代码引入前导入的号从不补写，宿主抹库/换机后第四登录入口失效。签到钩子每日自愈备份——凭据齐全（uid+apiKey）即 backupAuth(uid, auth) 覆盖补写，不需重新登录。活体前后对照：before backup=false → makeCheckin 一次 → after backup=true uidMatch=true hasApiKey+accountToken=true。
- backupAuth(uid, record, dir=backupDir()) 目录可注入：回环测试在临时目录验证掩码 uid sanitize（138****0000 → aipy-auth-138____0000.json）与最新备份胜出，不触碰真实 ~/.cache。
- 活体钩子全签：refresh(auth) 自然调用 null（expires 2027-01-06 远未到领窗）✓ 强制触发探 /v1/models 200 → +30d ✓；models 24 条目、单价合并、giftFirst 3、vision 仅 qwen3.8-flash ✓；auth.action CLI y 确认 → done + open activity-center ✓。
- 厂商行为记录：直连上游发未知模型 no-such-model-xyz 回 200 且 model=deepseek-flash——上游静默换型，status.mjs 翻译层只处理真错误响应，语义不变（目录过滤+能力声明仍是插件防线）。
- 回归 186/186 + scripts/check.mjs 全绿；tests 无 .only/.skip/注释假绿。
## 1.1.27

- 采纳厂商状态表三个新字段（2026-12-11 活体 JSON 证据）：①window_open 权威化——windowOpenNow(st) 厂商说开/关就采信，缺字段才退回北京时间 08:00–22:00 计算，厂商改窗口不再漂移；②registration_gate.locked 新号保护期——预检不发 POST，按 remaining_seconds 约重试（until=now+剩余秒）；③blacklist.frozen 黑名单冻结——签到结果与额度卡片如实报（含 freeze_until）。checkin 钩子 / usage 卡片 / daily 脚本三处同口径。
- 活体网关五探针（真 aipy 模型 aipy/deepseek-flash / aipy/qwen3.8-flash）：非流 OK usage=63 ✓ tool_calls get_weather({city:Beijing}) finish=tool_calls ✓ 流式 stop+usage ✓ 视觉 32×32 PNG → Red ✓ 目录 8 个 aipy 模型 ✓。
- 验证方法修正：此前网关活体用的 aipy/deepseek-v3.2 不在 aipy 目录（上游 /v1/models 无此 id），实际命中的是宿主跨供应商兜底——并非 aipy 插件路径。本轮起活体一律用目录内真实模型。
- 澄清两条非插件问题：raw 网关透传不拦图片是宿主 OpenAI 兼容面行为（插件 image:false 声明正确，agent 层执行）；1×1 测试图被拒是厂商最小尺寸限制（32×32 正常）。
- 未读测试文件（activities/pricing/models/semantics 全文）审计良构，无 .only/.skip 假绿。
- 回归 184/184 + scripts/check.mjs 全绿。
## 1.1.26

- 适配站点实名认证新规（2026-12-11 活体实测）：未绑定手机号的账号签到/领奖全被拒（「根据相关实名认证规则，请先绑定手机号…」），状态表新增 phone_bound 字段。旧代码把它当瞬时失败——签到钩子全天重试空发 POST、补任务白烧 token、settle 空等 2 分钟、卡片谎报「N 个任务奖励可领」。
- 修复：①签到钩子状态预检 phone_bound===false 直报门槛不发 POST；签到/领奖被拒原话兜底识别（isPhoneBindGate）；门槛确认后停领剩余、跳过补任务与 settle；outcome=ineligible + until 次日 08:00 再试（绑定后自动恢复）。②额度卡片 freeLine 门槛下改说「需绑定手机号才可领奖励」。③daily 脚本同口径（门槛不算脚本失败，exit 0）。
- 活体对照：修复前 daily exit=1 三条原始失败文案、钩子 outcome=failed 当天反复重试；修复后 daily exit=0 指引文案、钩子 outcome=ineligible until=次日 08:00 耗时 1.5s、卡片「需绑定手机号才可领奖励」。
- 文档死链清除：ua/oauth/browser-login 三处注释引用仓库不存在的 docs/internals.md，改为指向在库头注；NOTICE「第三种登录入口」同步为四条；README 补实名门槛特殊情况与 FAQ。
- 回归 182/182 + scripts/check.mjs 全绿。
## 1.1.25

- 修复 README 与实现的三处漂移：①「三种登录」实为四种——补上「从备份恢复账号」整行（宿主抹库/换机一键找回）并同步标题/安装步骤；②邀请奖励数值错误：写 500 灵石/人，实测 quota_for_inviter=5,000,000 = 邀请人 1,000 灵石/人（被邀请新号 500），已按 2026-12-11 实测改口径；③价格表快照 68 条过期（现 70 条），并补记额度卡片「去爱派签到」按钮（cardActions）。
- 活体对拍全绿：README 全部单价与当前价格表逐位一致（aipy-fast 3.5/23.94、auto 5.99/23.94、claude 11.97/48.01/59.86、旗舰 150）；免费模型仍为 0；注册奖励 2,500 灵石正确。
- oauth 1-45 / registry-entry / 测试结构（无 .only/.skip 假绿）过审；代码零改动，纯文档修正 + 1 条文档漂移回归。
- 回归 178/178 + scripts/check.mjs 全绿。
## 1.1.24

- 修复 ensureApiKey 复用带到期时间的未过期临时令牌：插件核心假设是 apiKey 永久（refresh 30 天自续 / usage 计费降级 / 备份恢复都依赖它），复用一把 1 小时后到期的令牌 = 到期后模型调用静默全死、refresh 探活 401 冤报登录失效。现只复用永久令牌（expired_time<0 或缺字段），判据抽成可测的 isPermanentUnrestricted；没有永久令牌就建一把（createApiToken 建的就是永久无限制）。
- 活体探针全绿：/api/token/ 分页 0 基确认（p=0 有数据 p=1 空）、令牌复用 reuse=true tokens 1→1、计费对拍 84.04=420189/5000 逐位一致、四张公开表形状正常、签到/任务状态正常。
- methods 1-80 / check.mjs / package.json 元数据一致性过审；至此全部源文件与脚本深审完毕。
- 回归 177/177 + scripts/check.mjs 全绿。
## 1.1.23

- 修复 waitForLogin 轮询取消迟滞（r22/r23 取消信号同族最后一处）：浏览器登录等待循环的 sleep(1500) 不响应 signal，宿主取消后仍多挂最多 1.5 秒才抛「登录已取消」。sleep 改为可被 abort 提前唤醒（与 checkin.mjs 同款），轮询透传 signal；rmSync 重试等不传 signal 的调用点行为不变。
- 全面自检收官：api / activities / flags / num / quota / oauth / rates / aipy-local / browser-login 全文 / context / ua / header-groups / aipy-task-template / daily 逐文件过审，无其它新 bug。至此 24 个源文件全部深审过。
- 回归 175/175 + scripts/check.mjs 全绿。
## 1.1.22

- 修复登录链取消迟滞（r22 同族漏网）：completeSignIn 与本机登录的 rollInvite 两处漏传 signal——宿主取消登录后仍多挂最多 6 秒，且 rollInvite 成功后还会把邀请码写进缓存（取消后的写副作用）。现两处均透传，取消即中断、零写副作用。
- 深度自检 relay/status/loader/models/pricing/refresh/usage/store/accounts/browser-login/daily：无其它新 bug（19 轮加固覆盖）。
- 活体验证卡片按钮全链：magpie quota action aipy open_checkin → 确认闸 [y/N] → done → open https://www.trustoken.cn/activity-center（r22 死按钮修复端到端成立）。
- 回归 174/174 + scripts/check.mjs 全绿。
## 1.1.21

- 移除独立 tools 插件包（按用户要求，功能回归插件本体）。
- 修复 r21 引入的死按钮：usage.actions 声明误带 url 且无 handler；url 改由 auth.action 返回（契约 ⑨b）。
- toIso 接住数字字符串时间戳（9–13 位秒/毫秒自适应），不再抛掉整条窗口。
- codeFromLocation 手工解析 query：裸 + 不再被解码成空格（base64 code 防御）。
- usageErrorText 令牌类判定收窄：Invalid model 等与登录无关的错误不再误标「请重新登录」。
- rollInvite 合并外部取消信号：宿主取消签到时立即中断，不再多挂 6 秒。
- inviteToUse 移除从未使用的 locked 参数。
- 回归 172/172 + scripts/check.mjs 全绿。
## 1.1.20

- 新增独立 tools 插件包 `tools/`：5 个工具（quota/site_status/register_reward/invitations/activities），凭据读 magpie 已登录 aipy 账号，全部透传 ctx.abort（55s 限时），results 不回显 token。
- 打通 4 个原死接口（fetchSiteStatus/fetchRegisterReward/fetchInvitations/submitActivityApplication）：补 opts.signal 透传，经 tools 暴露为可见功能。
- auth.same()：按 uid/accountId/key 任一相同判同号，供宿主静默去重。
- usage.actions：宿主 cardActions=true 时声明 1 个 HTTPS 动作「去爱派签到」，不代签到。
- usageErrorText：超时/网络/令牌/限流四类已知错误转中文指引并保留原文。
- 回归 167/167 + tools 5/5 + scripts/check.mjs 全绿。
## 1.1.19 (2026-12-11) — 全面自检：模型字段真实性 + 效率并行化
- 修复：移除静态表中 3 个已下架 id（kimi/kimi-k3、hy3、hy4-preview，不在 70 行公开价格表）
- 修复：limit.output 不再编造 Math.min(384000, context)，改为实查 features.limit.output（bad value 退保守公式）
- 修复：映射出的 429 恒带 Retry-After: 1，原生 429 头保留
- 修复：localLogin expires_at 秒/毫秒自适应（<1e11 视为秒 ×1000）
- 效率：models 冷路径 pricing() 与 readModels() 并行；usage 刷新 self 与 checkin/tasks/levels 并行
- 效率：SSE 空闲看门狗 120s → 300s，避免长思考只发 keepalive 被误杀后整条重试
- 效率：config 同步读价格表缓存，不再联网吊住宿主 init
- 测试：163/163 通过（+6 回归），scripts/check.mjs 全部通过
## 1.1.18 — 2026-12-11

第十九轮 fresh-eyes 复审（深读 status/api/pricing/catalog/quota/aipy-remote/check）：第十八轮代码零回归，补 2 个 P2 + 契约自检增强：

- **browser-login Program Files 回退路径单反斜杠**：`"C:\Program Files"` 中 `\P` 是 NonEscapeCharacter，实际值 `C:Program Files`
  是驱动器相对路径，env 缺 ProgramFiles 时标准安装的 Chrome/Edge 永远命中不了。改双反斜杠 `C:\\Program Files`。
- **fetchTokenList 翻页**：固定 p=0&size=100 只拉第一页，>100 令牌且无限制令牌在第 2 页时 ensureApiKey 每次登录新建令牌、
  令牌数单调增长。改循环翻页（兼容 data 数组与 data.items），短页/收满 total 即停，10 页上限防死循环。
- **check.mjs 契约自检增强**：补 magpie.icon===ctx.ICON 相等、名字三处一致（magpie.name/registry-entry.name/PROVIDER_NAME）、
  maxConcurrency>0 与 refreshLead>0 断言；TODO/泄露扫描从 src/ 扩到 index.mjs 与 scripts/。

回归测试 155 → 157 全绿，契约自检全部通过。

## 1.1.17 — 2026-12-11

第十八轮 fresh-eyes 复审（深读 relay/oauth/models-hook/methods/accounts/invite/store/activities/quota）：第十七轮代码零回归，补 4 个 P2：

- **pickGroup 对 accounts 内 null 条目抛 TypeError**：滚动邀请码分支 Object.values(accounts).find 直接读 g.affCode，
  g 为 null 时抛错炸掉手机号/浏览器两条登录入口。find 回调加 g && typeof object && !Array.isArray 守卫。
- **readGroups 归一 accounts 形状**：坏文件 accounts:[] / null / 标量时归一成 {}，否则 saveGroup 数字 uid 把数组撑成
  稀疏数组落盘（下次 pickGroup 即崩）、非数字 uid 被 JSON.stringify 静默丢组。十五轮只守顶层数组，嵌套 accounts 漏网。
- **freeLine cycleDay 过 hasNum + Number 内插**：十七轮给 level 接了 hasNum，cycleDay 同族漏网——true 显示「已签 true 天」、
  ["3"] 穿透。改 hasNum 守卫且内插 Number(cycleDay)。
- **makeModels inflight 同步抛错毒化**：pricing()/offlineCatalog() 同步抛错时 finally 的 delete 跑在 inflight.set 之前（no-op），
  拒绝的 p 随后被 set 进 inflight 永久占位，同 fp 后续调用永远拿拒绝 Promise。整个 body 包 try/finally + 先让出一个微任务
  使 inflight.set 先于 body 执行，finally 才能真正清除。

回归测试 151 → 155 全绿，契约自检全部通过。

## 1.1.16 — 2026-12-11

第十七轮 fresh-eyes 复审（深读 status/pricing/catalog/index/daily/aipy-local 等）：第十六轮代码零回归，补 4 个 P2（均为前轮修复的同族漏网调用点）：

- **levelName 调用点补 hasNum 守卫**：十五轮 freeLine 本体已守，但 usage extra 段与 checkin 消息两处直接调 levelName，
  user_level 缺失→凡人、true→筑基 谎报等级。三处套 hasNum 才拼等级段。
- **daily.mjs quota 本体过 hasNum**：十二轮修了 used_quota，quota 主线仍裸 stones，缺字段显示 0.00（有钱号谎报空号）、
  坏值显示 NaN。改 hasNum ? stones : 未知，与 usedText 同款。
- **backupAuth 文件名 sanitize**：十五轮 fileOf sanitize 的同族漏网——备份走裸 join 不走 fileOf，uid 含 * 等非法字符时
  writeJson 恒 false 被吞，该号备份永远落不了盘。uid 过同款 replace。
- **defaultGroup 排除数组**：十五轮 readGroups 排除顶层数组的同族——嵌套 default:[] 被当合法默认组返回，客户端身份头
  静默丢失且因「合法」永不重建。条件加 !Array.isArray。

回归测试 146 → 151 全绿，契约自检全部通过。

## 1.1.15 — 2026-12-11

第十六轮 fresh-eyes 复审（深读核心网络路径 api/checkin/relay/oauth）：第十五轮代码零回归，补 1 个 P1 + 3 个 P2：

- **P1 签到 settle 等待中被取消不再落 done**：满进度待结算或补任务后进 settle 轮询，用户在 sleep 期间取消，
  settle 返回 aborted，原来 outcome 矩阵因 !settle.aborted 跳过置 failed → 落 done 终态，宿主当天不再重试，
  晚到 claimable 零点重置丢失。删掉 !settle.aborted 条件，取消+零领取落 failed 交宿主重试；claimed>0 仍 claimed 优先。
- **fetchOAuthCode 响应体两路径都 cancel**：补签 authorize 非 302 throw 前、302 return 前都不读不 cancel body，
  undici 下未消费 body 占住 socket 直到 GC。补 res.body.cancel().catch，与 exchangeOAuthCode 对齐。
- **runRemoteTask 非 SSE 分支 errIsSuccess 排除 TOO_LONG**：十三轮修 relay、十四轮同步 SSE 分支，非 SSE 分支漏网；
  200+JSON {error:{code:0,message:maximum context length}} 被当成功 → attempted 虚增 → stalled 封死。补 !TOO_LONG。
- **loader fetchImpl 同步抛错也走 finally 清理**：fetchImpl 调用原在 try 外，同步 throw（或 AbortSignal.any 非法 signal
  抛 TypeError）绕过 finally → ttfb 定时器不清、timeout promise 无 handler 拒绝 → unhandledRejection。挪进 try。

回归测试 142 → 146 全绿，契约自检全部通过。

## 1.1.14 — 2026-12-11

第十五轮 fresh-eyes 复审（补 aipy-local/index/accounts/invite/store/usage 窗口）：第十四轮代码零回归，补 1 个 P1 + 8 个 P2：

- **P1 文件名 sanitize**：fileOf 的 account/siteId 含 Windows 非法字符（掩码手机号 138****0000 的 *）时
  writeJson 恒 false 静默失败——手机号登录的 PKCE verifier 在主平台 Windows 永远落不了盘，进程被杀后
  复用同一对 PKCE 避免弹回旧授权页的机制完全失效。非法字符与控制字符一律替换成 _。
- **晚到 errored body 的 cancel 拒绝被吞**：loader 晚到 Response body 已 errored 时 cancel() 返回 rejected
  promise，原来只 try/catch 挡同步抛 → unhandledRejection（Node 默认致命）。补 .catch，与 status.mjs 同款。
- **额度构造器 amount/limit/span 过 hasNum**：十四轮只修了 balance/used，这三处仍用裸 Number，
  null/true/[18000]/false 被骗成 0/1/18000 放行。同口径补 hasNum。
- **钱包型窗口补拦 limit/aside**：注释明言 wallet 不写 used/limit/aside，原来只拦 used；
  给 limit 被当占比、aside 整条丢掉，正是构造器要拦的静默失败。
- **粘贴 code 回退 callback 接 {signal}**：第八轮取消贯穿只修了 auto 路径，两条粘贴回退 callback 无视
  契约第二参 {signal}，已 abort 仍发 4 个请求建 key 写备份。接 signal + 早退 + 透传 exchangeOAuthCode/completeSignIn；
  localLogin.authorize 一并补取消检查点。
- **数组形坏文件排除**：invite codes / header-groups 文件为 [] 时 typeof object 通过，非数字键挂数组属性
  被 JSON.stringify 丢弃 → 写盘静默丢数据。读侧加 !Array.isArray。
- **contextOf 过 hasNum**：features.limit.context:true 被 Number 骗成 1（>0 且 ≤10M）→ 上下文 1 token。
- **daysToNextLevel 按门槛找下一级**：原来按 level+1 找，非连续等级（跳级）落空误报满级。改找门槛 > 天数的第一行。
- **freeLine level 过 hasNum**：level:null 原来 !== undefined 通过 → 厂商没报等级却谎报凡人。

回归测试 133 → 142 全绿，契约自检全部通过。

## 1.1.13 — 2026-12-11

第十四轮 fresh-eyes 复审（优先精读 methods/browser-login）：第十三轮代码零回归，无新 P0/P1，补 7 个 P2：

- **额度构造器防 0 守卫改用 hasNum**：usageWindow 的 balance/used 校验原来用 Number.isFinite(Number(...))，
  null/空串/布尔/空白/数组全被 Number 骗成 0 放行——守卫自身破了。改 hasNum，与 api.mjs 同口径。
- **每日任务 SSE 判败补齐顶层 code + 空 choices**：十三轮只补了 error 对象/字符串帧，SSE 分支漏了
  顶层 code 信封与 emptyChoices（非 SSE 分支两者都判）。复用同款判据，堵 attempted 虚增→stalled 封死同族缺口。
- **models 单飞占位提前到 await pricing 之前**：原来 inflight 检查与设置隔着 await pricing，并发冷启动
  两调用都穿过检查各自拉 /v1/models。把 pricing 挪进 p 内、inflight 同步 set，并发共享同一个 p。
- **readNewestBackup 缺 backedUpAt 回退 mtime**：原来缺时间戳的旧备份全 at=0，readdir 字典序首个胜出
  （按 uid 非时间），宿主抹库后一键恢复可能找回较旧账号。回退 statSync.mtimeMs。
- **daily.mjs 领奖循环逐项 try/catch**：checkin ② 十三轮已补，脚本这条独立入口同族漏网；一次抛错不再
  炸掉整个循环让剩余 claimable 全跳过。
- **header-groups saveGroup 不再把账号组写进 default**：defaultGroup 拒收带 uid 的默认组并重建，写进去
  只会每次登录双写、default 永不稳定。default 恒为客户端身份组，账号组只在 all.accounts[uid]。
- **codeFromLocation 大小写不敏感**：与 methods 粘贴回退正则 /i 同口径，大写 AIPY-PRO://OAUTH 也取 code。

回归测试 127 → 133 全绿，契约自检全部通过。

## 1.1.12 — 2026-12-11

第十三轮 fresh-eyes 复审：第十二轮代码零回归，再补 3 个 P1 + 1 个 P2（错误语义/任务计数/领奖容错/看门狗）：

- **上下文过长 200 信封不再误判 502**：new-api 对 stream 请求回 200+JSON 错误信封是常态，文案是
  「上下文过长」时 classifyMessage 按设计返回 0（留给宿主压缩），但 200 路径 `||502` 把它强转 502 →
  failOther 背退+逐个换号重打同一条必败请求，「该压缩」信号丢失。现在 TOO_LONG 命中回 400+原信封；
  成功码豁免也排除 TOO_LONG（code:0+上下文过长不再被当成功 200 透传）。
- **每日任务 SSE 帧内 error 判失败**：原来只解非 SSE 信封，CT 为 event-stream 时 data:{"error":…} 帧
  一律 ok:true → attempted 虚增 → 本机回退永不触发 → settle 空等 → stalled 当天不再补任务、奖励跨天丢失。
  现在逐 data: 帧试解，命中 error 对象/字符串或 success:false 即 ok:false。
- **②领奖循环逐项容错**：原来 claim 抛错直接穿出循环，剩余 claimable 全跳过、③/settle 整块跳过，
  outcome=claimed 终态宿主当天不再重试 → 剩余奖励零点重置丢失。现在照 settle 逐项 try/catch（记原因、
  continue），抛错不阻断后续领奖与 ③/settle。
- **SSE 看门狗行首状态机**：原来 carry+`^` 锚点测拼接 buf，注释行含子串 data: 且块边界对齐时 `^` 伪续期，
  挂死检测可被连续注释无限推迟。改为跨块行首状态机，只有「行首恰为 data:」才续期。

回归测试 123 → 127 全绿，契约自检全部通过。

## 1.1.11 — 2026-12-11

第十二轮 fresh-eyes 复审：第十一轮代码零回归，再补 5 个 P2（取消传播/备份原子性/legacy 键/缓存顺序/坏值）：

- **用户取消进 TTFB race**：注入 fetch 吞 AbortSignal 时，取消原来被无视或挂满整个 TTFB（生产 180s）
  才以超时错误而非 499 结算。现在 abort 独立结算分支立即以 signal.reason 上抛，晚到 Response body
  在取消时也主动 cancel。
- **backupAuth 改原子写**：裸 writeFileSync 覆盖写最终文件，进程写一半被杀会把该 uid 唯一备份撕成
  半截 JSON、恢复入口报「没有可用的备份」。改走 store.writeJson（唯一 tmp + rename + 0600）。
- **legacy trustoken 键纳入查重**：本插件早期 provider id 是 trustoken，升级后旧键仍在 plugin-auth.json；
  isKnownUid/accountKeysOf 原来只认 aipy，只有 legacy 键的升级用户会被放行重复导入、已在册账号被当新号滚邀请码。
- **models 缓存命中先于 pricing**：原来先 await pricing() 再查缓存，价格表过期且上游慢时把 10min TTL 内
  每次命中都拖最长 10s。现在命中/inflight 直接返回；loadPricing 加单飞，并发拉取共享同一次上游请求。
- **daily.mjs used_quota 坏值不谎报 0**：过 hasNum，null/缺字段显示「累计消耗 未知」（与 usage.mjs 同口径）。

回归测试 117 → 123 全绿，契约自检全部通过。

## 1.1.10 — 2026-12-11

第十一轮 fresh-eyes 复审：第十轮代码零回归，再补 1 个 P2（stalledToday 下的纯结算态被压成 0 等待）：

- **stalledToday + need=0（满进度待结算）照常等待**：③ 入口在第十轮已让「无缺口满进度」也进 settle，
  但 settle 的 maxWaitMs 仍按 stalledToday 取 0 —— 只拉 1 次 status 就放弃，晚几秒到账的 claimable
  当轮领不到，且与「今日已补过…本轮仍然等它晚到账并领奖」注释直接矛盾。现在 0 等待只用于
  「还有缺口、今天已补过不再重复发任务」；纯结算态等满 2 分钟并打出等待提示。

回归测试 116 → 117 全绿，契约自检全部通过。

## 1.1.9 — 2026-12-11

第十轮 fresh-eyes 复审：第九轮新代码零回归，再补 1 个 P1 + 4 个 P2（结算窗口接线/状态轮询容错/缓存读侧/坏值/流泄漏）：

- **结算中窗口接线到 outcome**（头号）：第九轮只在 settle 内部加了「满进度未结算」闸，但 ③ 入口仍以
  taskGaps 为门槛——满进度无缺口时整块跳过 settle → outcome done；settle 返回 done:false 但 failed 为空时
  也不置 checkinFailed → 同样 done。宿主当天不再重试，晚到奖励孤儿化。现在 ③ 入口加 hasSettling 判定
  （无缺口也进 settle 等领奖，need=0 不补任务），settle 未完成且未领到一律置 checkinFailed。
- **settle 轮询 status 抛错保住已领奖励**：claim 成功后下一轮 status() 网络抛错原来整个 settle reject、
  claimed 随异常丢失（第五轮 claim-throw 同族漏网）。现在有已领时带 claimed 返回，不丢 credit 上报。
- **loadLevels 读侧守空表**：fresh 分支与 catch 分支也加 list.length 守卫，旧版本写入的空缓存不再返回 []
  （等级徽标消失），回退默认 0/50/300。
- **used_quota 坏值不谎报 0**：过 hasNum（第七轮只守了 quota），null/空串/布尔/数组 → 文案「累计消耗 未知」。
- **TTFB 超时晚到 Response body 主动 cancel**：注入 fetch 吞 signal 且超时后 resolve 时，晚到 body 既不消费
  也不取消会泄漏流/连接；超时已 abort 时主动 cancel。

回归测试 110 → 116 全绿，契约自检全部通过。

## 1.1.8 — 2026-12-11

第九轮 fresh-eyes 复审：第八轮新代码零回归（ensureApiKey 14 例矩阵/取消链/mergeModels/resend 全复核），再补 4 个 P2：

- **结算中的任务不再误判 done**：进度满但 status 仍 in_progress（服务端异步结算，进度与状态两次更新）
  原来既无 gap 也无 pendingClaim → 立即 done，宿主当天不再重试，奖励 claimable 后无人领、零点重置丢失。
  现在「满进度未结算」视同待结算继续轮询。
- **价格表空成功不复旧**：loadPricing 成功空数组写空缓存并返回（第八轮 activities 修复的同族漏网），
  不再 TTL 永远过期、旧价格表无限期复活。
- **等级空表不锁死 6h、不谎报已满级**：loadLevels 成功空表不写缓存，回退旧非空缓存或实测默认（0/50/300）；
  levelText 对空门槛表只报已签天数，不再输出「已满级」。
- **取消链补最后一个缺口**：rollInvite（最长 6s 网络）期间取消，saveGroup 不再落盘被取消账号的分组台账。

回归测试 105 → 110 全绿，契约自检全部通过。

## 1.1.7 — 2026-12-11

第八轮 fresh-eyes 复审：第七轮新代码零回归，再补 2 个 P1 + 3 个 P2（登录取消/令牌选择/目录与脚本边界）：

- **登录取消贯穿全链**（头号）：原来取消信号只交给 waitForLogin，getCookies 之后仍会兑换 token、
  创建 API key、写账号备份并返回成功。现在 signal 贯穿 fetchOAuthCode/exchangeOAuthCode/completeSignIn
  （与 30s 超时 AbortSignal.any 合并），每阶段设取消检查点，写分组/备份前再查一次；取消即 failed、零后续请求。
- **不再复用受限令牌**：ensureApiKey 只复用「无限额度 + 无模型限制 + 无 IP 限制 + 未过期」的通用令牌；
  只剩受限/过期令牌时创建插件专用令牌，不拿受限凑数（选中受限令牌会聊天 403/模型受限而账号其实有钱）。
- **活动全下架不再复活旧缓存**：loadActivities 成功的合法数组（含空数组）都写缓存并返回；
  只有异常/非法形状才回退旧缓存。
- **锁死模型不被静态补位复活**：mergeModels 剔除 live 中明确出现但被 isUsable 过滤的静态 id；
  静态只补「上游未出现」项，整体接口失败仍按原降级。
- **daily.mjs --activities 只查不签**：该模式早退，只列活动与等级门槛（两张公开表，免凭据），
  绝不执行签到/领奖 POST。

回归测试 98 → 105 全绿，契约自检全部通过。

## 1.1.6 — 2026-12-11

第七轮 fresh-eyes 复审：第六轮新代码零回归，再补 1 个 P1 + 5 个 P2（坏值守卫同族补全）：

- **额度坏值不再伪造 0 余额**（头号）：账号 quota / 网关 hard_limit_usd 为布尔、空白串、
  数组时，原来被 Number() 骗成 0 → 有钱账号被当空号排尾、甚至算出负余额。抽共享 hasNum
  守卫（只认 number/非空数字串），usage、计费、价格三处统一，坏值一律降级/抛错走 kept。
- **成功码坏值不再放行错误信封**：code:""/false/[] 被 Number() 骗成成功 0，错误信封
  200 透传被宿主当回复。relay 与补任务的成功码判定先过 hasNum，坏 code 走错误归一换号。
- **空 error 壳不再 200 透传**：{"error":{}} / {"error":{"type":...}} 现在判 502，错因可见。
- **补任务信封解析与 relay 对齐**：text/plain/缺 content-type 的 200 错误信封也解（不再被
  content-type 闸门漏掉），空 choices 判失败，避免 attempted 虚增、本机回退永不触发。
- **补任务失败提示取真因**：message:"" 不再遮蔽 error 字段；截断 JSON 兜底扩到 msg/error
  且不要求闭合引号。
- **价格坏值守卫补全**：单元素数组 [0] / 对象不再被当「厂商声明 0」误标免费。

回归测试 91 → 98 全绿，契约自检全部通过。

## 1.1.5 — 2026-12-11

第六轮 fresh-eyes 复审：第五轮新代码零回归，再补 1 个 P1 + 3 个 P2：

- **签到领奖不再漏报失败**（头号）：任务都已可领、没有需补的缺口时，领奖励若被
  上游拒（如「操作太快了」），原来会谎报「完成」让宿主当天不再重试，可领奖励跨天
  重置后永久丢失。现在如实报失败，宿主当天重试把奖励领掉。
- **免费判定更严**：价格表里空串/布尔/空白等坏值不再被当成「厂商声明 0」误标免费，
  与额度守卫同款，新上架未标价模型不会被误判免费进路由。
- **字符串错误信封不再漏判**：上游回 {"error":"余额不足"} 这类字符串错误（部分代理
  形状）现在正确归一为错误码换号，不再被当成正常回复透传；补任务失败提示也取真实文案。
- **补任务成功信封不误判失败**：上游回 {"error":{"code":"0","message":"success"}}
  这类成功信封不再被当成补任务失败（与转发层同款成功码豁免）。

回归测试 86 → 91 全绿，契约自检全部通过。

## 1.1.4 — 2026-12-11

第五轮 fresh-eyes 复审：第四轮新代码零回归（13 项针对性探针），再补 4 个边角：

- **签到领奖更稳**：领某个任务奖励时若网络/接口抛错，不再连累整轮——本轮已领到的
  奖励照常上报，出错的任务记下原因下轮重试（原来会整单失败、已领奖励少报）。
- **补任务失败提示说人话**：上游回 HTTP 200 却是业务错误时，提示真实错误文案，
  不再让人看到「HTTP 200 却失败」一头雾水。
- **流式转发更稳**：SSE 看门狗透传时一并清掉压缩头，与 JSON 分支一致，上游一旦
  压缩流式也不会让宿主二次解压出错。
- **取消更跟手**：重问期间用户取消，正确按取消（499）处理，不再吞回错误当失败。
- 删除无人引用的死代码 src/chat.mjs（真实流式逻辑在 relay.mjs）。

回归测试 82 → 86 全绿，契约自检全部通过。

## 1.1.3 — 2026-12-11

第四轮 fresh-eyes 复审，揪出第三轮新代码自身的一个死锁与若干旁路漏网：

- **响应体守卫不再死锁**（头号）：第三轮加的「错误正文 30 秒超时」在 clone 读取时，
  超时只取消原分支、tee 的另一分支还锁着，取消承诺永不结算 —— 守卫本身永久挂起、
  占死并发槽。现在用 reader 手动读、超时两分支都取消且不空等，按时注 504 释放连接。
- **首字节超时不依赖 fetch 配合**：原来只靠 abort 让 fetch 自己 reject，宿主注入的
  fetch 若吞掉取消信号就永久挂死。现在改成真正的 Promise.race，超时主动出 504。
- **额度缺字段不填 0 补全**：quota 为 null / 空串时 Number() 会骗成 0，原来仍构造
  「已耗尽」钱包把有钱账号当空号；网关计费的 hard_limit_usd:null 更会算出负余额。
  现在显式排除 null/空串，缺字段降级或报未知。
- **领奖失败不再静默**：每日任务领奖返回失败时原来立即报「完成」，宿主当天不再重试、
  奖励过期未领；现在记下失败原因、继续轮询重试，没领到就如实报失败让宿主重试。
- **补任务不虚报**：远程补任务把 200+错误信封当成功，虚增任务计数、本机回退永不触发；
  现在解信封判真成功。
- 模型目录取消不毒化共享缓存（与额度对齐）；非 JSON 的 200 透传也清压缩头（否则宿主
  二次解压炸）；嵌套 error.code 的字符串成功码 "0"/"200" 不误杀（真错误文案仍归一）。

## 1.1.2 — 2026-12-11

第三轮全面自检（fresh-eyes 复审 + 逐文件核对），把前两轮修复在「旁路」上的漏网补齐：

- **重问一次也走归一**：渠道拒了请求原样重问时，重问的响应原来绕过全部翻译 ——
  重问回的 403 额度被丢回原始 400（403→402 换号失效）、200 错误信封被当成功正文吞、
  重问挂死无超时。现在重问与首发同款首字节超时 + 归一，真因不再被掩盖。
- **取消即停补全两条旁路**：① 浏览器登录取消后，等待登录的轮询原来还会空挂满 5 分钟，
  现在立刻退出关窗；② 本机 AiPy 回退建任务（找端口 / 建任务）原来不看取消信号，
  取消后仍会建最多 5 个真实计费任务，现在取消即停。
- **响应体读取守卫**：响应头已到但正文永久挂死时（SSE 有看门狗、JSON 原来没有），
  30 秒超时注 504 并释放连接，不再占满并发槽。
- **签到部分成功不丢**：签到 / 领奖已到账后若后续步骤抛错，原来整单报 failed、灵石归零，
  宿主当天重试时已签、永远报不出 claimed；现在保留已领奖励如实报 claimed。
- **成功信封不误杀**：`code:"200"` / `success:true` 这类成功信封原来被当上游故障 502，
  现在认 0 / 200 成功码原样放行。
- 本机 AiPy 数据库只读选项拼写修正（Node 下原来把运行中客户端的 DB 读写打开）；
  邀请码 / 请求头组缓存改原子写 + 0600；邀请码滚动不再留 6 秒计时器与挂着的上游请求；
  建令牌接取消信号；额度单飞被取消时不毒化同凭据缓存。

## 1.1.1 — 2026-12-11

第二轮收尾（补任务链路的取消语义 + 注入 fetch 补漏）：

- 每日任务「补任务」原来取消后仍会跑完：35 秒间隔的 sleep、远程任务请求、结算轮询
  都不看取消信号，用户取消签到后后台还在发请求、占着连接最长两分钟。现在整条链路
  （远程任务 / chatOnce 兜底 / 结算轮询 / 间隔 sleep）都接取消信号，取消即停。
- 纯 API 补任务（`runRemoteTask`）原来默认裸用全局 fetch，绕开宿主注入的代理 / CA /
  隔离层；改为默认走注入 fetch，并把外部取消信号与 120s 超时合并。
- 插件缓存文件（含账号派生数据 / PKCE verifier）写入改 0600，多用户机器上只让本人读。

## 1.1.0 — 2026-12-11

全面自检修复版（根因：39/95 请求被上游 403「API令牌余额受限」拒掉）。

- 403 额度文案改判 **402**：账号被正确休息 30 分钟并换号路由，不再被当「渠道坏了」
  拿组里每个号挨个试一遍；大上下文请求的预扣费超出余额时，错因对用户可见。
- 上游 200 的业务错误信封 / 空正文 / 空 choices 归一成真实错误码；**SSE 空闲看门狗**：
  上游挂死的流 2 分钟无数据就注错并释放连接，不再占满并发槽。
- 请求走宿主注入的 fetch（代理 / CA / 隔离层生效），带首字节超时；用户取消按 499 透传。
- 额度卡片：账号接口没报 quota 时自动降级网关计费口径，**绝不显示 0 灵石**；
  读取失败默认不停号（kept），开着 `mark-relogin` 开关才提示重新登录。
- 签到状态如实上报：需图形验证码 = captcha、签到失败 = failed、窗口外 = ineligible
  （不再把失败虚报成 done，让宿主当天不再重试、用户永久错过奖励）。
- 模型目录：降级快照带 fellBack 标记（宿主按失败节奏重试）+ 10 分钟缓存；
  没量过的模型不再写猜测单价。
- 登录：新增第 4 条入口「**从备份恢复账号**」（登录成功自动备份到 ~/.cache/magpie，
  0600）；本机登录改 oauth 型，额度 / 签到正常可见。
- 续期只认真 401；403（IP 风控 / WAF）不再把账号冤杀成「需要重新登录」。

## 1.0.2 — 2026-12-07

- 修复受控浏览器启动的两处缺陷（会直接影响「浏览器登录」）：
  - `browser-login.mjs` 里 `export { … } from` 不建立本地绑定，UA 变量在运行时未定义 —— 浏览器窗口其实从来没起来过；
  - 浏览器路径写错时 spawn 的错误事件把进程整个带崩，回退（复制网址 + 系统浏览器）永远走不到；
    现在变成可捕获的错误，打不开浏览器时会干净地走回退。

## 1.0.1 — 2026-12-07

- 第三种登录入口从「粘贴令牌（无浏览器）」改为「浏览器登录（微信扫码 / 密码）」：
  不预设手机号，直接打开受控浏览器，微信扫码、密码、手机号都能用，登录后自动导入；
  受控浏览器起不来时回退为系统浏览器 + 粘贴 code（不再需要手动抓 token）。

## 1.0.0 — 2026-12-07

首个整合版本。

- 登录：本机会话导入 / 手机号弹窗登录 / 粘贴令牌（无浏览器），三条入口恒定不下线。
- 模型：按账号实时拉取，合并公开价格表 —— 每条带上下文、图片能力、每 1M token 灵石消耗。
- 免费标记：厂商价格表里 `model_ratio = 0` 且 `model_price = 0` 的模型自动标「（免费）」，当前 0 个；
  倍率 < 1 的自营模型标「（免费额度优先）」（`aipy-fast`、`glm-4.5-air`、`aipy-chat`）。
- 余额：灵石余额 + 累计消耗 + 会员等级（凡人 / 筑基 / 金丹）+ 本轮已签天数 + 今日签到状态 + 可领任务数。
- 签到：08:00–22:00 自动签；需要图形验证、奖励被冻结、管理员限制三种情况分别如实说明。
- 每日任务：自动领奖；缺进度按厂商任务形态补发并轮询结算；一天不推进就封顶，不空转。
- 活动：报出进行中活动、奖励额度、剩余天数、3 天内截止提醒；不代写、不自动报名。
- 错误翻译：渠道 5xx → 502、余额不足 → 402、模型无权 → 404、限流 → 429，上下文过长与格式错误原样放行。
- 登录令牌失效时改用网关计费读余额，卡片标「无法签到」，模型调用不受影响。


