// ⑤ auth.usage(getAuth) —— 额度 → 卡片
//
// 口径（全部实测，2026-12-07 复核）：
//   500,000 quota = 1 元；100 灵石 = 1 元 ⇒ 灵石 = quota / 5000
//   `/api/user/self` 的 `quota` 是余额、`used_quota` 是累计消耗
//
// 卡片上**真正会被渲染**的只有三处：`plan` 徽标、窗口名、钱包余额。
// 钱包型窗口的 `display` 实测不渲染（面板自己拼「剩余 X」），所以关键信息写进 plan：
//
//   plan = "灵石制 · 筑基 · 今日已签"
//
// 登录令牌失效时的降级路径保留（见下）：账号接口读不到就改用网关计费读余额，
// 并在 plan 上直说「无法签到」—— 不假装一切正常，也不把还能跑模型的号停掉。

import { createHash } from "node:crypto"
import { fetchSelf, fetchBillingBalance, isAccountLoginDead, checkinStatus, dailyTaskStatus } from "../api.mjs"
import { markReloginOn } from "../flags.mjs"
import { QUOTA_PER_STONE } from "../context.mjs"
import { hasNum } from "../num.mjs"
import { usage as buildUsage, usageWindow } from "../quota.mjs"
import { levelName } from "../activities.mjs"
import { loadLevels } from "../catalog.mjs"

/** 登录令牌已死时的定性文案：说清「什么坏了 / 什么没坏 / 要做什么」 */
export const LOGIN_DEAD_HINT =
  "登录令牌已失效（模型调用不受影响）；签到、活动与账号接口需要重新登录这个账号"

/** 成功缓存 60s / 失败 5s（skill §4）；挂 globalThis 跨网关/GUI 多实例共享 */
const USAGE_OK_TTL = 60_000
const USAGE_FAIL_TTL = 5_000
const usageState = () => {
  const k = Symbol.for("magpie-aipy.usage-cache.v1")
  return (globalThis[k] ??= { cache: new Map(), inflight: new Map() })
}
const fpOf = (token, apiKey) =>
  createHash("sha256").update(`${token || ""}|${apiKey || ""}`).digest("hex").slice(0, 24)

/**
 * 失败原因 → 卡片上的 error 文案。
 * ⚠ 不要自己加「暂时无法获取额度：」—— 那是 **magpie 自己**给 usage.error 加的前缀。
 */
export function usageErrorText(e) {
  if (isAccountLoginDead(e)) return LOGIN_DEAD_HINT
  const raw = String(e?.message ?? e).slice(0, 300)
  // 人话化：已知错误类给中文动作指引，但要附上原文明细（排障用），不吞原文（第十八轮同类）。
  const lower = raw.toLowerCase()
  if (/timeout|timed?\s*out|etimedout/.test(lower)) return `上游接口超时，请稍后刷新重试（${raw}）`
  if (/enotfound|eai_again|getaddrinfo|network|fetch failed|econnreset|socket/.test(lower)) return `网络连不上爱派接口，请检查网络/代理后重试（${raw}）`
  // 令牌类要收窄：裸 "invalid"/"token" 会把「Invalid model」这类与登录无关的错误
  // 误标成「请重新登录」（r22 自检）。只认明确的鉴权失败信号。
  if (/\b401\b|unauthorized|invalid[ _-]?(api[ _-]?)?(token|key)|(token|key)[ _-]?(invalid|expired)|access token|令牌.{0,6}(无效|失效)/.test(lower)) return `账号令牌可能已失效，请重新登录爱派账号（${raw}）`
  if (/rate.?limit|429|too many requests/.test(lower)) return `爱派接口限流，请稍后再试（${raw}）`
  return raw
}

/** 钱包窗口：余额 + 累计消耗（display 只是文字，不参与排序） */
function walletWindow({ stones, used, sourceNote = "", extra = "" }) {
  return usageWindow({
    name: "灵石",
    balance: stones,
    unit: "灵石",
    display: `${stones.toFixed(2)} 灵石（累计消耗 ${Number.isFinite(used) ? used.toFixed(2) : "未知"}）${sourceNote}${extra}`,
  })
}

/**
 * 今日免费额度的一句话（写进 plan / display）。
 * 三个来源：签到（基准 500,000 quota = 100 灵石，等级与里程碑叠加）、
 * 每日任务（50 / 150 灵石）、活动（活动页单独报名）。
 */
export function freeLine({ checkedIn, cycleDay, level, tasks, phoneBound }) {
  const parts = []
  if (hasNum(level)) parts.push(levelName(level))
  if (hasNum(cycleDay) && Number(cycleDay) > 0) parts.push(`已签 ${Number(cycleDay)} 天`)
  parts.push(checkedIn ? "今日已签" : "今日未签")
  const claimable = (tasks ?? []).filter((t) => t?.status === "claimable").length
  if (phoneBound === false) {
    // 站点实名认证新规（2026-12-11 实测）：未绑手机号的号签到/领奖全被拒。
    // 这时「N 个任务奖励可领」是误导（领不了），改说门槛本身。
    parts.push("需绑定手机号才可领奖励")
  } else if (claimable > 0) parts.push(`${claimable} 个任务奖励可领`)
  return parts.filter(Boolean).join(" · ")
}

export function makeUsage(c, deps = {}) {
  // 卡片按钮只在宿主明确声明支持时才给出（契约 §P4.3：magpie?.cardActions===true）。
  // 声明字段只有 {id,label,confirm}——url 属于 auth.action() 的返回值，写进声明会被宿主
  // 忽略、点击时无 handler 可执行 = 死按钮（r22 自检修复）。handler 在 index.mjs auth.action。
  const actions = deps.cardActions === true
    ? [{ id: "open_checkin", label: "去爱派签到", confirm: "将打开爱派官网签到页（浏览器），不会代为签到或领取验证码。" }]
    : undefined
  const withActions = (u) => (actions ? { ...u, actions } : u)
  // 依赖可注入：离线测试不该打真上游
  const readSelf = deps.fetchSelf ?? ((token, uid, o) => fetchSelf(token, uid, o))
  const readBilling = deps.fetchBilling ?? ((apiKey, o) => fetchBillingBalance(apiKey, o))
  const readCheckin = deps.fetchCheckin ?? ((token, uid, o) => checkinStatus(token, uid, o))
  const readTasks = deps.fetchTasks ?? ((token, uid, o) => dailyTaskStatus(token, uid, o))
  const readLevels = deps.loadLevels ?? (() => loadLevels())

  // 开关读不到就当关：默认绝不改账号状态
  const optionOf = deps.option ?? ((key) => markReloginOn(c.PROVIDER))

  // 注入了依赖（离线测试）→ 实例本地缓存，避免跨测试同凭据串缓存；
  // 生产 makeUsage(c) 无注入 → globalThis 共享（跨网关/GUI 多实例，陷阱 #90）。
  const injected = !!(deps.fetchSelf || deps.fetchBilling || deps.fetchCheckin || deps.fetchTasks || deps.loadLevels || deps.option)
  const localState = injected ? { cache: new Map(), inflight: new Map() } : null

  /** 真正读额度。任何失败都返回带 signIn:"kept" 的结果，绝不裸抛 / 绝不让 error 文案触发标记。 */
  async function compute(auth, signal) {
    if (!auth) return { error: "未登录", windows: [], signIn: "kept" }
    if (auth.type === "api") {
      return {
        error: "API Key 登录看不到灵石余额；用手机号登录可显示签到、任务与活动",
        windows: [],
        signIn: "kept",
      }
    }

    const token = auth.accountToken || auth.refresh
    const apiKey = auth.key || auth.apiKey || (auth.type === "oauth" ? auth.access : "")
    /** 第一段（账号接口）的失败原因：决定第二段之后卡片上写什么 */
    let loginError = token ? null : new Error("没有账号 token，请重新登录")

    if (!token && !apiKey) return { error: "没有账号 token，请重新登录", windows: [], signIn: "kept" }

    // ── ① 首选：账号接口（权威口径，带 used_quota） ──────────────────
    if (token) {
      try {
        // self 与 checkin/tasks/levels 互不依赖，并行省 1 个串行 RTT（第十九轮效率优化）。
        // self 不 catch：它失败仍走降级计费（loginError 语义不变）；其余各自 catch，抖动不影响余额主线。
        const [self, st, tasks, levels] = await Promise.all([
          readSelf(token, auth.uid, { signal }),
          readCheckin(token, auth.uid, { signal }).catch(() => null),
          readTasks(token, auth.uid, { signal }).catch(() => []),
          readLevels().catch(() => []),
        ])
        // 厂商没报 quota（null/缺字段/坏值）绝不填 0 当空号（skill §4 铁律②）：
        // 降级到网关计费；都没有就报未知，不构造 balance:0 窗口。
        // hasNum 统一排除 null/空串/布尔/空白/数组（Number 会把这些骗成 0，第七轮 P1）。
        if (self && hasNum(self.quota)) {
          const stones = Number(self.quota) / QUOTA_PER_STONE
          // used_quota 同样过 hasNum：null/空串/布尔/数组被 Number 骗成 0，把「未知」说成「零消耗」
          // （第十轮 P2，第七轮 hasNum 只守了 quota）。坏值 → null，文案显示「未知」。
          const used = hasNum(self.used_quota) ? Number(self.used_quota) / QUOTA_PER_STONE : null

          // 签到 / 任务 / 等级是「锦上添花」：字段异常不影响余额这条主线
          let badge = ""
          let extra = ""
          try {
            if (st) {
              badge = freeLine({
                checkedIn: st.checked_in_today === true,
                cycleDay: st.cycle_day,
                level: st.user_level,
                tasks,
                phoneBound: st.phone_bound,
              })
              if (st.frozen) extra = " · 签到奖励已冻结（完成 AI 任务解锁）"
              if (st.need_captcha_today) extra += " · 今日签到需图形验证，请在网页签到"
              if (st.blacklist?.frozen) extra += " · 账号黑名单冻结，奖励不可领"
              if (st.registration_gate?.locked) extra += " · 新号保护期，暂不能签到"
              const gate = st.task_gate
              if (gate?.required && !gate.passed) extra += ` · 任务门槛 ${gate.done}/${gate.need}`
              if (levels.length > 1 && hasNum(st.user_level)) extra += ` · 等级 ${levelName(st.user_level)}`
            }
          } catch {
            // 静默：额度条不因为签到接口抖动而报错
          }

          const plan = [stones > 0 ? "灵石制" : "已耗尽", badge].filter(Boolean).join(" · ")
          return withActions(buildUsage({
            plan: plan.slice(0, 120),
            windows: [walletWindow({ stones, used, extra })],
          }))
        }
        loginError = new Error("账号接口未返回 quota 字段")
      } catch (e) {
        loginError = e
      }
    }

    // ── ② 降级：网关计费（apiKey 永久，模型调用也靠它） ──────────────
    if (apiKey) {
      try {
        const b = await readBilling(apiKey, { signal })
        const dead = isAccountLoginDead(loginError)
        const plan = `${b.stones > 0 ? "灵石制" : "已耗尽"}${dead ? " · 无法签到" : ""}`
        return withActions(buildUsage({
          plan,
          windows: [
            walletWindow({
              stones: b.stones,
              used: b.used,
              sourceNote: dead ? " · 网关计费口径（登录已失效，签到不可用）" : " · 网关计费口径",
            }),
          ],
          // 开关开 = 换成官方的「登录已失效，点此重新登录」按钮。
          // 代价：标记后 magpie 在重新登录前不再用这个号（模型调用其实还好的），所以默认关。
          // 开关关 = 显式 kept，压过宿主对 error 文案的「重新登录」启发式（A1：默认不停号）。
          ...(dead && optionOf("mark-relogin") === true ? { signIn: "expired" } : { signIn: "kept" }),
        }))
      } catch (e) {
        if (!isAccountLoginDead(loginError)) loginError = e
      }
    }

    return { error: usageErrorText(loginError), windows: [], signIn: "kept" }
  }

  return async (getAuth, _provider, opts = {}) => {
    const auth = await getAuth()
    const signal = opts?.signal
    const token = auth?.accountToken || auth?.refresh || ""
    const apiKey = auth?.key || auth?.apiKey || auth?.access || ""
    // 未登录 / API Key / 无任何令牌：即时返回，不走缓存与单飞
    if (!auth || auth.type === "api" || (!token && !apiKey)) return compute(auth, signal)

    const fp = fpOf(token, apiKey)
    const st = localState ?? usageState()
    const hit = st.cache.get(fp)
    if (hit && Date.now() - hit.at < (hit.ok ? USAGE_OK_TTL : USAGE_FAIL_TTL)) return hit.value
    if (st.inflight.has(fp)) return st.inflight.get(fp)

    const p = (async () => {
      try {
        const value = await compute(auth, signal)
        // 单飞共享首个调用者的 signal：它被取消时结果可能是 AbortError 兜底 ——
        // 不落缓存，免得一次取消把同凭据所有调用者的额度条毒化 5 秒。
        if (!signal?.aborted) {
          const ok = Array.isArray(value?.windows) && value.windows.length > 0 && !value?.error
          st.cache.set(fp, { at: Date.now(), ok, value })
          if (st.cache.size > 64) st.cache.delete(st.cache.keys().next().value)
        }
        return value
      } finally {
        st.inflight.delete(fp)
      }
    })()
    st.inflight.set(fp, p)
    return p
  }
}
