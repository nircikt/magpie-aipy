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

import { fetchSelf, fetchBillingBalance, isAccountLoginDead, checkinStatus, dailyTaskStatus } from "../api.mjs"
import { markReloginOn } from "../flags.mjs"
import { QUOTA_PER_STONE } from "../context.mjs"
import { usage as buildUsage, usageWindow } from "../quota.mjs"
import { levelName } from "../activities.mjs"
import { loadLevels } from "../catalog.mjs"

/** 登录令牌已死时的定性文案：说清「什么坏了 / 什么没坏 / 要做什么」 */
export const LOGIN_DEAD_HINT =
  "登录令牌已失效（模型调用不受影响）；签到、活动与账号接口需要重新登录这个账号"

/**
 * 失败原因 → 卡片上的 error 文案。
 * ⚠ 不要自己加「暂时无法获取额度：」—— 那是 **magpie 自己**给 usage.error 加的前缀。
 */
export function usageErrorText(e) {
  if (isAccountLoginDead(e)) return LOGIN_DEAD_HINT
  return String(e?.message ?? e).slice(0, 300)
}

/** 钱包窗口：余额 + 累计消耗（display 只是文字，不参与排序） */
function walletWindow({ stones, used, sourceNote = "", extra = "" }) {
  return usageWindow({
    name: "灵石",
    balance: stones,
    unit: "灵石",
    display: `${stones.toFixed(2)} 灵石（累计消耗 ${used.toFixed(2)}）${sourceNote}${extra}`,
  })
}

/**
 * 今日免费额度的一句话（写进 plan / display）。
 * 三个来源：签到（基准 500,000 quota = 100 灵石，等级与里程碑叠加）、
 * 每日任务（50 / 150 灵石）、活动（活动页单独报名）。
 */
export function freeLine({ checkedIn, cycleDay, level, tasks }) {
  const parts = []
  if (level !== undefined) parts.push(levelName(level))
  if (Number.isFinite(Number(cycleDay)) && Number(cycleDay) > 0) parts.push(`已签 ${cycleDay} 天`)
  parts.push(checkedIn ? "今日已签" : "今日未签")
  const claimable = (tasks ?? []).filter((t) => t?.status === "claimable").length
  if (claimable > 0) parts.push(`${claimable} 个任务奖励可领`)
  return parts.filter(Boolean).join(" · ")
}

export function makeUsage(c, deps = {}) {
  // 依赖可注入：离线测试不该打真上游
  const readSelf = deps.fetchSelf ?? ((token, uid) => fetchSelf(token, uid))
  const readBilling = deps.fetchBilling ?? ((apiKey) => fetchBillingBalance(apiKey))
  const readCheckin = deps.fetchCheckin ?? ((token, uid) => checkinStatus(token, uid))
  const readTasks = deps.fetchTasks ?? ((token, uid) => dailyTaskStatus(token, uid))
  const readLevels = deps.loadLevels ?? (() => loadLevels())

  // 开关读不到就当关：默认绝不改账号状态
  const optionOf = deps.option ?? ((key) => markReloginOn(c.PROVIDER))

  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth) return { error: "未登录", windows: [] }
    if (auth.type === "api") {
      return {
        error: "API Key 登录看不到灵石余额；用手机号登录可显示签到、任务与活动",
        windows: [],
      }
    }

    const token = auth.accountToken || auth.refresh
    const apiKey = auth.apiKey || (auth.type === "oauth" ? auth.access : "")
    /** 第一段（账号接口）的失败原因：决定第二段之后卡片上写什么 */
    let loginError = token ? null : new Error("没有账号 token，请重新登录")

    if (!token && !apiKey) return { error: "没有账号 token，请重新登录", windows: [] }

    // ── ① 首选：账号接口（权威口径，带 used_quota） ──────────────────
    if (token) {
      try {
        const self = await readSelf(token, auth.uid)
        const stones = Number(self?.quota || 0) / QUOTA_PER_STONE
        const used = Number(self?.used_quota || 0) / QUOTA_PER_STONE

        // 签到 / 任务 / 等级是「锦上添花」：任何一步失败都不影响余额这条主线
        let badge = ""
        let extra = ""
        try {
          const [st, tasks, levels] = await Promise.all([
            readCheckin(token, auth.uid).catch(() => null),
            readTasks(token, auth.uid).catch(() => []),
            readLevels().catch(() => []),
          ])
          if (st) {
            badge = freeLine({
              checkedIn: st.checked_in_today === true,
              cycleDay: st.cycle_day,
              level: st.user_level,
              tasks,
            })
            if (st.frozen) extra = " · 签到奖励已冻结（完成 AI 任务解锁）"
            if (st.need_captcha_today) extra += " · 今日签到需图形验证，请在网页签到"
            const gate = st.task_gate
            if (gate?.required && !gate.passed) extra += ` · 任务门槛 ${gate.done}/${gate.need}`
            if (levels.length > 1) extra += ` · 等级 ${levelName(st.user_level)}`
          }
        } catch {
          // 静默：额度条不因为签到接口抖动而报错
        }

        const plan = [stones > 0 ? "灵石制" : "已耗尽", badge].filter(Boolean).join(" · ")
        return buildUsage({
          plan: plan.slice(0, 120),
          windows: [walletWindow({ stones, used, extra })],
        })
      } catch (e) {
        loginError = e
      }
    }

    // ── ② 降级：网关计费（apiKey 永久，模型调用也靠它） ──────────────
    if (apiKey) {
      try {
        const b = await readBilling(apiKey)
        const dead = isAccountLoginDead(loginError)
        const plan = `${b.stones > 0 ? "灵石制" : "已耗尽"}${dead ? " · 无法签到" : ""}`
        return buildUsage({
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
          ...(dead && optionOf("mark-relogin") === true ? { signIn: "expired" } : {}),
        })
      } catch (e) {
        if (!isAccountLoginDead(loginError)) loginError = e
      }
    }

    return { error: usageErrorText(loginError), windows: [] }
  }
}
