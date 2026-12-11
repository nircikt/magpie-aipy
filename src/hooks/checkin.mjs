// ⑥ auth.checkin(getAuth, provider) —— 签到 + 每日任务
//
// Trustoken 每天 08:00–22:00（北京时间）可签到：
//   POST /api/user/checkin            → data.total_reward（quota）
//   GET  /api/user/daily_tasks/status → 每日任务进度与可领取状态
//   POST /api/user/daily_tasks/claim  → 领奖励
//
// 每日任务（daily_ai_1 / daily_ai_5）的 progress 由 trustoken 服务端统计「AI 任务」。
// 实测：普通 /chat/completions 请求、带 Aipy-Task-ID 的请求，都不增加 progress；
// 只有 AiPy 客户端里真正完成的任务才算。
// 2026-10-31 实测：任务未开始时服务端返回 `locked`（不是 `in_progress`），建 AiPy 任务会推进它
// —— `locked` 必须算 gap，否则 ensureAipyTasks 永远不触发（0.3.14 修复）。所以插件在这里做的是：
//   ① 领取已经可领的奖励（确定有效）
//   ② 用最低消费模型（qwen3.8-flash）补 gap 次极小请求（best effort）
//   ③ 把服务端实际进度写回 message —— 不谎报完成

import { randomBytes } from "node:crypto"
import { checkinStatus, doCheckin, dailyTaskStatus, claimDailyTask, chatOnce, isAccountLoginDead } from "../api.mjs"
import { QUOTA_PER_STONE, CHECKIN_WINDOW } from "../context.mjs"
import { CHEAPEST_MODEL } from "../rates.mjs"
import { rollInvite } from "../invite.mjs"
import { fileOf, readJson, writeJson, removeJson } from "../store.mjs"
import { levelName, activitySummary } from "../activities.mjs"
import { loadActivities } from "../catalog.mjs"
import { hasNum } from "../num.mjs"
import { backupAuth } from "./methods.mjs"

const stones = (quota) => Number(quota || 0) / QUOTA_PER_STONE
/** 可被取消信号提前唤醒的 sleep（取消不抛错，由调用方在循环边界查 signal.aborted 退出） */
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(t)
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }
    const onAbort = () => done()
    const t = setTimeout(done, ms)
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })

function beijingHour(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600_000).getUTCHours()
}

/** 北京日期 YYYY-MM-DD —— 每日任务按北京时间跨天重置，冷却记录也按它分天 */
export function beijingDay(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 10)
}

/** 进度总和：比较「补任务前 / 后」有没有真的推进 */
export function progressSum(tasks) {
  return (tasks ?? []).reduce((s, t) => s + Number(t.progress || 0), 0)
}

/** 补了任务却一格进度都没动 → 当天别再自动补（防空转，见 0.4.0 CHANGELOG） */
export function shouldStall(before, after) {
  return progressSum(after) <= progressSum(before)
}

function taskId() {
  return randomBytes(16).toString("base64url").replace(/[-_]/g, "x").slice(0, 21)
}

/**
 * 哪些每日任务还需要「建 AiPy 任务」来推进。
 *
 * 2026-10-31 实测：服务端把未开始的任务标成 `locked`（不是 `in_progress`）——
 * 建 1 个 AiPy 任务后 locked 0/1 → claimable 1/1、locked 0/5 → in_progress 1/5。
 * 前端 bundle 的 `Jb` 组件也把 `locked` 落到「去完成」分支（点击打开 AiPy 主界面）。
 * ⇒ `locked` 是「今天还没开始」的正常初始态，必须和 `in_progress` 一样算 gap；
 *   漏掉它会让 ensureAipyTasks 一次都不触发（旧 bug）。
 */
export function taskGaps(tasks) {
  return (tasks ?? []).filter(
    (t) =>
      (t.status === "in_progress" || t.status === "locked") &&
      Number(t.progress) < Number(t.target),
  )
}

/** 进度满但 status 未到 claimed/claimable ＝ 服务端异步结算中（进度与状态是两次更新，间隔 12–20s）。
 *  与 settle 内部 settling 闸同判据；③ 入口也用它，确保「进得了 settle」（第十轮 P1）。 */
export function hasSettling(tasks) {
  return (tasks ?? []).some(
    (t) => Number(t.target) > 0 && Number(t.progress) >= Number(t.target) && t.status !== "claimed" && t.status !== "claimable",
  )
}

/**
 * 等每日任务结算并逐项领奖（0.4.1）。
 *
 * 任务完成是**异步结算**的：重放请求 12–20 秒常见，本机客户端任务更慢。
 * 旧代码只等 30 秒就判「没进展」并把当天封死 —— 奖励晚到账就永远没人领。
 * 这里按结算节奏轮询，一看到 `claimable` 立刻领，最多等 `maxWaitMs`；
 * 没等到也不算失败：任务已经发出去了，下一次签到会接着等、接着领。
 *
 * 依赖全部注入，便于离线测试（status / claim / sleepFn）。
 * 返回 { done, tasks, claimed: [{ title, reward }] }。
 */
export async function settleDailyTasks({
  status,
  claim,
  maxWaitMs = 120_000,
  intervalMs = 12_000,
  signal,
  sleepFn = (ms) => sleep(ms, signal),
}) {
  const started = Date.now()
  const claimed = []
  const failMsg = new Map() // task_type → 最近一次领取失败原因（成功即清除）
  let tasks = await status()

  for (;;) {
    if (signal?.aborted) return { done: false, tasks, claimed, aborted: true, failed: failedList(tasks, failMsg) }
    for (const t of tasks) {
      if (t.status !== "claimable") continue
      let r
      try {
        r = await claim(t.task_type)
      } catch (e) {
        // claim 抛错（网络/HTTP）不能炸掉整个 settle：本轮已领到的奖励会丢上报（第五轮 P2）。
        // 用户取消则上抛；其余记下原因继续下一个任务，保持 claimable 下轮重试。
        if (signal?.aborted) throw e
        failMsg.set(t.task_type, String(e?.message ?? "领取请求异常").slice(0, 120))
        continue
      }
      if (r?.success) {
        claimed.push({ title: t.title, reward: Number(r?.data?.reward || 0) })
        // 本地同步，避免同一轮里重复 claim
        t.status = "claimed"
        t.progress = t.target
        failMsg.delete(t.task_type)
      } else {
        // 领取失败不能静默：claimable 不在 taskGaps 里，若不记下来会立即 done:true，
        // 宿主当天不再重试、奖励过期未领（第四轮 P2）。记下原因，保持 claimable 继续轮询重试。
        failMsg.set(t.task_type, String(r?.message ?? "未知原因").slice(0, 120))
      }
    }
    // 还有 claimable（领过但失败、或新结算出来的）就不算 done
    const pendingClaim = tasks.some((t) => t.status === "claimable")
    // 进度满但 status 还没到 claimed/claimable ＝ 服务端结算中（进度与状态是两次更新，间隔 12–20s）。
    // 此时不能判 done：否则宿主当天不再重试，claimable 出来后无人领，零点重置即丢奖励（第九轮 P2）。
    const settling = hasSettling(tasks)
    if (taskGaps(tasks).length === 0 && !pendingClaim && !settling) return { done: true, tasks, claimed, failed: [] }
    if (Date.now() - started >= maxWaitMs) {
      return { done: false, tasks, claimed, claimFailed: failMsg.size > 0, failed: failedList(tasks, failMsg) }
    }
    await sleepFn(intervalMs)
    if (signal?.aborted) return { done: false, tasks, claimed, aborted: true, failed: failedList(tasks, failMsg) }
    try {
      tasks = await status()
    } catch (e) {
      if (signal?.aborted) throw e
      // 轮询读状态失败：已领到的奖励不能随异常丢失（第十轮 P2，第五轮 claim-throw 同族漏网）。
      // 有已领 → 带着 claimed 返回让宿主上报 credit；什么都没领 → 上抛交 makeCheckin 分类。
      if (claimed.length) return { done: false, tasks, claimed, failed: failedList(tasks, failMsg) }
      throw e
    }
  }
}

/** 把仍在失败的任务整理成 [{title, message}]（标题取最新 tasks，缺则用 task_type） */
function failedList(tasks, failMsg) {
  return [...failMsg.entries()].map(([type, message]) => ({
    title: tasks.find((t) => t.task_type === type)?.title ?? type,
    message,
  }))
}

/** 补任务失败原因：HTTP 非 200 报状态码；200 但 ok:false 是业务错误信封，取真实 message
 *  （否则用户看到「HTTP 200 却失败」一头雾水，第五轮 P2）。tail 是末 200 字符，可能截断。 */
export function taskFailWhy(r) {
  if (r.status !== 200) return `HTTP ${r.status}`
  const t = r.tail ?? ""
  try {
    const j = JSON.parse(t)
    // 用 || 而非 ??：message:"" 不能遮蔽后面的 error 真因（第七轮 P2）。
    const m = j?.message || j?.msg || (typeof j?.error === "string" ? j.error : j?.error?.message)
    if (m) return String(m).slice(0, 120)
  } catch {
    /* 截断的 JSON 走正则兜底 */
  }
  // 兜底扩到 msg/error（error 为对象时后面跟 { 不匹配，只救字符串 error）；不要求闭合引号，
  // 截断的 JSON（tail 末 200 字符可能缺尾引号）也能取真因（[^"]+ 自身止于下一个引号）。
  const m = t.match(/"(?:message|msg|error)"\s*:\s*"([^"]+)/)
  return m ? m[1].slice(0, 120) : "上游业务错误（HTTP 200 信封）"
}

/** 签到窗口开没开：厂商状态表 window_open 是权威（2026-12-11 实测新增字段），
 *  缺字段（旧响应）才退回北京时间 08:00–22:00 计算。厂商改窗口时不再漂移。 */
export function windowOpenNow(st, hour = beijingHour()) {
  if (st?.window_open === true) return true
  if (st?.window_open === false) return false
  return hour >= CHECKIN_WINDOW.startHour && hour < CHECKIN_WINDOW.endHour
}

/** 站点实名认证门槛（2026-12-11 实测）：签到/领奖被拒原话
 *  「根据相关实名认证规则，请先绑定手机号，绑定手机号后才可领取奖励」。
 *  这是账号状态门槛而非瞬时失败：当天重试不会好，报 ineligible + 次日再试，不空转 POST。 */
export function isPhoneBindGate(msg) {
  return /绑定手机号|实名认证/.test(String(msg ?? ""))
}

/** 下一个北京时间 08:00 的 epoch ms（签到窗口开门 / captcha 次日重试的 until） */
export function nextBeijing8(now = Date.now()) {
  const bj = new Date(now + 8 * 3600_000)
  const y = bj.getUTCFullYear(), m = bj.getUTCMonth(), d = bj.getUTCDate()
  let open = Date.UTC(y, m, d, 0, 0, 0) // 北京 08:00 = UTC 00:00
  if (now >= open) open += 86400_000
  return open
}

export function makeCheckin(c, deps = {}) {
  // 测试注入 noop，避免夹具写进真实 ~/.cache/magpie（r29：u1 夹具污染事故）
  const backup = deps.backup ?? backupAuth
  return async (getAuth, _provider, opts = {}) => {
    const auth = await getAuth()
    const signal = opts?.signal
    if (!auth) return { outcome: "inactive", message: "未登录" }
    if (auth.type === "api") {
      return { outcome: "ineligible", message: "API Key 登录不参与签到；请用手机号验证码登录" }
    }

    const token = auth.accountToken || auth.refresh
    const uid = auth.uid
    const apiKey = auth.key || auth.apiKey || auth.access
    if (!token) return { outcome: "inactive", message: "没有账号 token，请重新登录" }

    // 自愈备份（r29）：备份只在登录路径写——备份代码引入前导入的老号永远没有备份，
    // 「从备份恢复」对它们无物可找。签到每天必跑，凭据齐全就补写一份（覆盖旧备份保持新鲜），
    // 宿主抹库/换机后一键找回不再要求先重新登录。写失败不影响签到（backupAuth 内部吞错）。
    if (uid && apiKey) backup(uid, auth)

    const parts = []
    let credit = 0
    let claimed = false
    let windowOpen = true
    let captcha = false
    let phoneBind = false
    let checkinFailed = false
    let gateUntil = 0

    try {
      // ── ① 签到 ───────────────────────────────────────────────────
      //
      // 2026-12-07 复核的状态字段（/api/user/checkin/status）：
      //   cycle_day            本轮（30 天）已签第几天
      //   checked_in_today     今天签过没有
      //   today_base_reward    今天的基础奖励（quota，默认 500,000 = 100 灵石）
      //   today_total_reward   基础 + 叠加（等级/里程碑）
      //   ladder / next_milestone   阶梯加赠表与下一个里程碑
      //   user_level           0 凡人 / 1 筑基 / 2 金丹（门槛见 /api/level_benefits）
      //   need_captcha_today   今天要不要图形验证 —— **要就交给网页**，插件不代解
      //   frozen / freeze_progress / block_reason / can_sign
      //   task_gate            第 21 天起要求本周期内完成 N 个 AI 任务才发奖励
      const st = await checkinStatus(token, uid, { signal })
      const cycleDay = Number(st?.cycle_day || 0)
      const level = st?.user_level
      const gate = st?.task_gate

      if (st?.checked_in_today) {
        parts.push(`今天已签到（本轮第 ${cycleDay} 天${hasNum(level) ? `，${levelName(level)}` : ""}）`)
      } else if (st?.need_captcha_today) {
        // 验证码只在网页端可解；插件不去猜、不去爆破，如实说清楚该去哪签
        captcha = true
        parts.push("今日签到需要图形验证：请在 trustoken.cn 控制台签到一次（插件不代解验证）")
      } else if (st?.phone_bound === false) {
        // 实名认证新规（2026-12-11 实测 phone_bound:false 时签到/领奖全被拒）：
        // 状态表已直说没绑手机号，不必再发注定被拒的 POST；如实报门槛，次日再试。
        phoneBind = true
        parts.push("签到与任务奖励需先绑定手机号（站点实名认证新规）：请到 trustoken.cn 控制台或 AiPy 客户端绑定后再领；插件不代办实名")
      } else if (st?.registration_gate?.locked) {
        // 新号注册保护期（2026-12-11 实测新增字段）：期内签到不可用，按剩余秒数约重试
        windowOpen = false
        const secs = Number(st.registration_gate.remaining_seconds || 0)
        gateUntil = secs > 0 ? Date.now() + secs * 1000 : nextBeijing8()
        parts.push(`新号注册保护期（约剩 ${Math.max(1, Math.ceil(secs / 60))} 分钟），暂不能签到`)
      } else {
        if (!windowOpenNow(st)) {
          // 窗口外仍然去领任务奖励；签到本身留给 magpie 当天重试
          windowOpen = false
          parts.push(`未到签到窗口（每日 08:00–22:00 北京时间，现在 ${beijingHour()} 点）`)
        } else {
          const r = await doCheckin(token, uid, { signal })
          if (r?.success) {
            const total = stones(r?.data?.total_reward)
            const milestone = stones(r?.data?.milestone_reward)
            credit += total
            if (total > 0) {
              claimed = true
              parts.push(
                `签到 +${total} 灵石${milestone > 0 ? `（含里程碑加赠 ${milestone}）` : ""} · 本轮第 ${cycleDay} 天${hasNum(level) ? ` · ${levelName(level)}` : ""}`,
              )
            } else {
              // total_reward = 0 = 奖励被冻结：要么管理员限制，要么没完成本周期任务门槛
              const need = Math.max(0, Number(st?.freeze_progress?.need ?? gate?.need ?? 0) - Number(st?.freeze_progress?.done ?? gate?.done ?? 0))
              parts.push(
                st?.block_reason === "manual_frozen"
                  ? "签到成功，但奖励发放已被管理员限制（请联系站点管理员）"
                  : `签到成功，奖励已冻结：完成 ${need || "剩余"} 个 AI 任务即可解锁`,
              )
            }
          } else if (isPhoneBindGate(r?.message)) {
            // 状态表没给 phone_bound 字段时的兜底：按被拒原话识别实名门槛
            phoneBind = true
            parts.push("签到需先绑定手机号（站点实名认证新规）：请到 trustoken.cn 控制台或 AiPy 客户端绑定；插件不代办实名")
          } else {
            checkinFailed = true
            parts.push(`签到未成功：${r?.message || "未知原因"}`)
          }
        }
      }

      if (st?.blacklist?.frozen) {
        // 黑名单冻结（2026-12-11 实测新增字段）：如实报，不假装正常
        parts.push(`账号已被站点黑名单冻结${st.blacklist.freeze_until ? `（至 ${st.blacklist.freeze_until}）` : ""}，签到奖励不可领`)
      }

      if (gate?.required && gate.passed === false) {
        parts.push(`本周期任务门槛 ${gate.done}/${gate.need}（未达标时签到奖励会冻结）`)
      }

      // ── ② 领取可领取的每日任务奖励 ────────────────────────────────
      let tasks = await dailyTaskStatus(token, uid, { signal })
      for (const t of tasks) {
        if (t.status !== "claimable") continue
        if (phoneBind) break // 实名门槛已确认：剩余领取注定被拒，不再空发 POST
        let r
        try {
          r = await claimDailyTask(token, uid, t.task_type, { signal })
        } catch (e) {
          // claim 抛错（瞬时 502/网络抖动）不能炸掉 ② 循环：否则剩余 claimable 全跳过、
          // ③补任务与 settle（含其内建逐项容错重试）整块跳过，outcome=claimed 是终态宿主
          // 当天不再重试 → 剩余奖励零点重置丢失（第十三轮 P1，第五轮只给 settle 内部做了
          // 容错，②同族漏网）。用户取消上抛；其余记原因 continue，settle 会再领剩余 claimable。
          if (signal?.aborted) throw e
          checkinFailed = true
          parts.push(`${t.title} 领取异常：${String(e?.message ?? e).slice(0, 120)}`)
          continue
        }
        if (r?.success) {
          const s = stones(r?.data?.reward)
          credit += s
          claimed = true
          parts.push(`${t.title} 领取 +${s} 灵石`)
        } else if (isPhoneBindGate(r?.message)) {
          phoneBind = true
          parts.push(`${t.title} 领取需先绑定手机号（站点实名认证新规）`)
        } else {
          // 领取失败不能静默：任务全 claimable/claimed（无 gap）时③整块跳过、settle 不跑，
          // 若不置 checkinFailed，outcome 落 done → 宿主当天不再重试、claimable 奖励跨天重置丢失
          // （第六轮 P1，第四轮只修了 settle 路径，②同族漏网）。claimed 优先仍会盖过它。
          checkinFailed = true
          parts.push(`${t.title} 领取失败：${r?.message || "未知原因"}`)
        }
      }

      // ── ③ 补每日任务：纯 API 完整形态优先，本机 AiPy 回退 ─────────
      //
      // 0.4.0（2026-11-04 抓包 + 对照实验）：trustoken 按**完整任务形态**的
      // /chat/completions 请求计数 —— OpenAI/Python SDK 头组 + aipy-task-id/depth
      // + x-aipy-task-id/x-aipy-task-type + 完整任务 prompt + stream(include_usage)。
      // 100% 重放可完成 daily_ai_1 / daily_ai_5 并领奖（实测 189 号 0/5 → 5/5 claimed）。
      // ⇒ 不再依赖 AiPy 客户端；本机 createTask 仅作无 apiKey / 纯 API 全失败时的回退。
      tasks = await dailyTaskStatus(token, uid, { signal })
      const gaps = taskGaps(tasks)
      // 进度满但未结算也要进 settle 等领奖：否则整块跳过 → outcome done → 晚到奖励孤儿化
      // （第十轮 P1：第九轮只在 settle 内部加闸，没接住「进不了 settle」这条路）。
      // 实名门槛下补任务/等结算都没有意义（领不了），整块跳过省 token 与 2 分钟轮询
      if ((gaps.length || hasSettling(tasks)) && !phoneBind) {
        const need = gaps.length ? Math.max(...gaps.map((t) => Number(t.target) - Number(t.progress))) : 0
        // 状态文件按 provider + uid 隔离；uid 缺失时不落盘（避免多账号共享 stalled 标记）
        const stateFile = uid ? fileOf("aipy-daily", { siteId: c.PROVIDER, account: uid }) : null
        const today = beijingDay()
        const state = stateFile ? readJson(stateFile) : null
        const stalledToday = state?.day === today && state?.stalled === true
        let attempted = 0

        // need=0（仅结算中、无缺口）时不补任务，直接进 settle 等领奖。
        if (need > 0) {
        if (stalledToday) {
          // 今天补过、服务端一直没认：不再重复发任务（防空转），但本轮仍然等它晚到账并领奖
          parts.push("今日已补过任务、服务端尚未结算：本轮不再重复补，继续等待并领取")
        } else {
          // 主路径：纯 API 补任务（不读 AiPy 本机登录态，多账号各自独立）
          if (apiKey) {
            const { runRemoteTask, TASK_INTERVAL_MS } = await import("../aipy-remote.mjs")
            for (let i = 0; i < need; i++) {
              if (signal?.aborted) break
              try {
                const r = await runRemoteTask({ apiKey, model: CHEAPEST_MODEL, signal })
                if (!r.ok) {
                  parts.push(`补任务第 ${i + 1} 次请求失败（${taskFailWhy(r)}）`)
                  break
                }
                attempted++
              } catch (e) {
                if (signal?.aborted) break
                parts.push(`补任务第 ${i + 1} 次请求异常：${String(e?.message ?? e).slice(0, 120)}`)
                break
              }
              // 结算节奏：过密会漏计（实测 35–40 秒间隔稳定每次 +1）；取消可提前唤醒
              if (i < need - 1) await sleep(TASK_INTERVAL_MS, signal)
            }
            if (attempted > 0) {
              parts.push(`以完整任务形态补发 ${attempted} 个 AI 任务（${CHEAPEST_MODEL}，纯 API）`)
            }
          }

          // 回退：本机 AiPy 客户端建任务（需客户端登录的是同一个号，否则建了也记别人头上）
          if (attempted === 0) {
            const { ensureAipyTasks, readAipyProfile, sameAipyAccount } = await import("../aipy-local.mjs")
            const profile = await readAipyProfile()
            const match = sameAipyAccount(profile, uid)
            if (match === false) {
              parts.push(
                `AiPy 客户端当前登录的是 ${profile?.phone ? `${profile.phone.slice(0, 3)}****${profile.phone.slice(-4)}` : "另一个账号"}，` +
                  `与本账号不一致，跳过本机建任务（建了也只会记到那个号上）`,
              )
            } else {
              const local = await ensureAipyTasks({ n: need, model: CHEAPEST_MODEL, signal })
              if (local.created > 0) {
                attempted = local.created
                parts.push(`用最低价 ${CHEAPEST_MODEL} 在 AiPy 建了 ${local.created} 个任务（会话）`)
              } else {
                parts.push(`AiPy 本机任务不可用（${local.reason}）`)
                // filler 兜底（主人要求保留；实测不推进进度，只作尽力而为）
                if (apiKey) {
                  for (let i = 0; i < need; i++) {
                    if (signal?.aborted) break
                    try {
                      await chatOnce(apiKey, {
                        model: CHEAPEST_MODEL,
                        content: `只回复 OK（${i + 1}）`,
                        max_tokens: 4,
                        signal,
                        headers: {
                          "Aipy-Task-ID": `${taskId()}/2.1.1`,
                          "Aipy-Task-Depth": "0",
                          "Aipy-Task-Type": "task",
                        },
                      })
                    } catch {}
                  }
                }
              }
            }
          }
        }
        }

        // ── 等结算 + 逐项领奖（0.4.1）────────────────────────────────
        // 任务完成是异步结算的：实测 12–20 秒常见，慢的会更久。这里按结算节奏轮询，
        // 一看到 claimable 立刻领，最多等 2 分钟；没等到也不丢——当天记录已补过，
        // 下一次签到会接着等并与 ② 一起把晚到账的奖励领掉。
        // stalledToday 的 0 等待只适用于「还有缺口、今天已经补过不再重复发任务」；
        // need=0 纯结算态（满进度待结算）必须照常等，否则只拉一次 status 就放弃，
        // 晚几秒到账的 claimable 当轮领不到（第十一轮 P2）。
        if (stalledToday && need === 0) parts.push("今日已补过任务、服务端结算中：本轮只等待并领取")
        const settle = await settleDailyTasks({
          status: () => dailyTaskStatus(token, uid, { signal }),
          claim: (task_type) => claimDailyTask(token, uid, task_type, { signal }),
          maxWaitMs: stalledToday && need > 0 ? 0 : 120_000,
          signal,
        })
        for (const cl of settle.claimed) {
          const s = stones(cl.reward)
          credit += s
          claimed = true
          parts.push(`${cl.title} 领取 +${s} 灵石`)
        }
        if (settle.failed?.length) {
          for (const f of settle.failed) parts.push(`${f.title} 领取失败：${f.message}`)
          // 什么都没领到且领奖失败 → 报 failed 让宿主当天重试（重试会再领 claimable），
          // 不再静默走 done 让奖励过期（第四轮 P2）。
          if (!claimed) checkinFailed = true
        }
        // settle 没完成（结算中/超时/被取消）且什么都没领到 → 报 failed 让宿主当天重试，
        // 不能静默 done 让晚到奖励孤儿化（第十轮 P1；第十六轮 P1：aborted 分支也曾漏网，
        // 取消落 done 终态宿主当天不再重试，晚到 claimable 零点重置丢失）。claimed>0 仍按 claimed 优先。
        if (!settle.done && !claimed) checkinFailed = true
        parts.push(`每日任务进度 ${settle.tasks.map((t) => `${t.progress}/${t.target}`).join("、")}`)

        if (stateFile) {
          if (settle.done) {
            removeJson(stateFile)
          } else if (attempted > 0) {
            // 有推进（只是没等满）→ 下次签到继续补剩余；一格没动 → 当天不再重复补
            if (shouldStall(tasks, settle.tasks)) writeJson(stateFile, { day: today, stalled: true, at: Date.now() })
            else removeJson(stateFile)
          }
        }
      }

      // 每天顺带滚一次邀请码（签到是每天必跑的那个钩子）
      const ownInvite = await rollInvite(auth, { signal })
      if (ownInvite) parts.push(`邀请码 ${ownInvite}`)

      // ── ④ 活动：只报「进行中 / 快截止」，不代替用户报名 ──────────────
      // 活动要提交内容（作品链接、案例等），插件不去猜文案；这里只保证用户不会错过。
      try {
        const acts = await loadActivities()
        const summary = activitySummary(acts, Date.now(), 2)
        if (summary) parts.push(summary)
      } catch {
        // 活动读不到不影响签到
      }

      // outcome 矩阵（skill §P1.2 ⑥）：领到→claimed；需验证码→captcha；
      // 实名门槛→ineligible（账号状态问题，当天重试无益，until 次日再试）；
      // 签到 POST 失败→failed；窗口外→ineligible；其余（已签/冻结但成功）→done。
      // 绝不把「需验证码 / 签到失败」谎报成 done（done 让宿主当天不再重试，用户永久错过）。
      const outcome = claimed ? "claimed"
        : captcha ? "captcha"
        : phoneBind ? "ineligible"
        : checkinFailed ? "failed"
        : !windowOpen ? "ineligible"
        : "done"
      const until = captcha || phoneBind ? nextBeijing8() : !windowOpen ? (gateUntil || nextBeijing8()) : undefined
      return {
        outcome,
        credit: credit || undefined,
        message: parts.join("；"),
        ...(until ? { until } : {}),
      }
    } catch (e) {
      // 登录令牌作废：原话「无权进行此操作，access token 无效」是**必须重新登录**，
      // 重试一辈子也不会好。报 inactive（不是 failed，避免宿主当天反复重试死令牌）。
      if (isAccountLoginDead(e)) {
        return {
          outcome: "inactive",
          message: "签到需要有效的账号登录：当前 access token 已失效（模型调用不受影响），请重新登录这个账号后再签到",
        }
      }
      // 部分成功不能吞（第三轮 P2）：签到 / 领奖已到账，后续步骤抛错时仍按已累计的
      // credit/parts 报 claimed —— 否则宿主以为没领到，当天重试时已签，永远报不出 claimed。
      const errText = String(e?.message ?? e).slice(0, 200)
      if (claimed) {
        return {
          outcome: "claimed",
          credit: credit || undefined,
          message: [...parts, `后续步骤异常（已领奖励不受影响）：${errText}`].join("；"),
        }
      }
      if (captcha) {
        return { outcome: "captcha", message: parts.join("；"), until: nextBeijing8() }
      }
      if (phoneBind) {
        return { outcome: "ineligible", message: parts.join("；"), until: nextBeijing8() }
      }
      // 没领到：报 failed 让宿主当天重试（重试会看到已签并把晚到账的奖励领掉），
      // 但保留已累计的 parts，用户能看到签到本身已成功。
      return { outcome: "failed", message: [...parts, errText].filter(Boolean).join("；").slice(0, 600) }
    }
  }
}

