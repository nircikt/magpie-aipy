#!/usr/bin/env node
// scripts/daily.mjs —— 不装 magpie 也能跑的一键脚本
//
//   node scripts/daily.mjs                    # 用本机 AiPy 客户端会话
//   node scripts/daily.mjs --token <token>    # 直接给 access_token
//   node scripts/daily.mjs --dry-run          # 只看不签
//   node scripts/daily.mjs --activities       # 只列活动与等级
//
// 适合交给系统的任务计划每天跑一次（Windows 任务计划 / cron / launchd）。
// 退出码：0 = 一切正常（含「今天已签」）；1 = 有步骤失败；2 = 没有可用凭据。
//
// ⚠ 这个脚本刻意**不**去做「图形验证」与「活动报名」：
//   验证码只在网页可解，活动要提交内容 —— 它们该由你本人做。

import { checkinStatus, doCheckin, dailyTaskStatus, claimDailyTask, fetchSelf } from "../src/api.mjs"
import { isPhoneBindGate, windowOpenNow } from "../src/hooks/checkin.mjs"
import { QUOTA_PER_STONE, PROVIDER_NAME } from "../src/context.mjs"
import { readTrustokenToken } from "../src/aipy-local.mjs"
import { loadActivities, loadLevels } from "../src/catalog.mjs"
import { activitySummary, levelText, levelName } from "../src/activities.mjs"
import { hasNum } from "../src/num.mjs"

for (const s of [process.stdout, process.stderr]) {
  try {
    s.reconfigure?.({ encoding: "utf-8", errors: "replace" })
  } catch {
    // 老 node 没有 reconfigure
  }
}

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const valueOf = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : ""
}

const stones = (q) => Number(q || 0) / QUOTA_PER_STONE
const beijingHour = (d = new Date()) => new Date(d.getTime() + 8 * 3600_000).getUTCHours()
const mask = (p) => String(p || "").replace(/^(\d{3})\d{4}(\d{4})$/, "$1****$2")

async function main() {
  const dry = flag("--dry-run")

  // --activities：只列活动与等级（两张表均公开，免凭据；绝不签到/领奖，第八轮 P2）。
  if (flag("--activities")) {
    const levels = await loadLevels()
    const acts = await loadActivities({ force: true })
    console.log(`活动：${activitySummary(acts, Date.now(), 5) || "暂无进行中的活动"}`)
    console.log(`等级门槛：${levels.map((r) => `${levelName(r.level)} ${r.threshold} 天`).join("；") || "无"}`)
    process.exit(0)
  }

  const pkgToken = valueOf("--token")
  const local = pkgToken ? null : await readTrustokenToken()
  const token = pkgToken || local?.access_token || String(process.env.TRUSTOKEN_TOKEN || "").trim()
  if (!token) {
    console.error("没有凭据：先在 AiPy Pro 客户端登录，或用 --token 给一个 access_token，或设 TRUSTOKEN_TOKEN")
    process.exit(2)
  }

  const self = await fetchSelf(token, "")
  console.log(`账号：${mask(self?.username) || self?.id}  ·  ${PROVIDER_NAME}`)
  // used_quota / quota 坏值（null/缺字段/空串/布尔/数组）都过 hasNum，不拿 Number 骗成 0.00/NaN
  // （第十二轮 used_quota P2 + 第十七轮 quota 本体同族补齐，与 usage.mjs 同口径）：缺字段显示「未知」，
  // 有钱号不被谎报空号、坏值不显示 NaN。
  const usedText = hasNum(self?.used_quota) ? stones(self.used_quota).toFixed(2) : "未知"
  const quotaText = hasNum(self?.quota) ? stones(self.quota).toFixed(2) : "未知"
  console.log(`灵石：${quotaText}（累计消耗 ${usedText}）`)

  const levels = await loadLevels()
  const st = await checkinStatus(token, self?.id ?? "")
  if (st?.cycle_day !== undefined) console.log(`等级：${levelText(Number(st.cycle_day || 0), levels)}`)

  let bad = 0

  // ── 签到 ──
  if (st?.checked_in_today) {
    console.log("签到：今天已签（本轮第 %d 天）", Number(st?.cycle_day || 0))
  } else if (st?.need_captcha_today) {
    console.log("签到：今天需要图形验证 —— 请到 trustoken.cn 控制台手动签一次（脚本不代解验证）")
  } else if (st?.phone_bound === false) {
    // 实名认证新规（2026-12-11 实测）：没绑手机号的号签到/领奖全被拒，如实报门槛，不发注定被拒的 POST
    console.log("签到：需先绑定手机号（站点实名认证新规）—— 请到 trustoken.cn 控制台或 AiPy 客户端绑定后再领")
  } else if (st?.registration_gate?.locked) {
    console.log(`签到：新号注册保护期（约剩 ${Math.max(1, Math.ceil(Number(st.registration_gate.remaining_seconds || 0) / 60))} 分钟），暂不能签到`)
  } else {
    if (!windowOpenNow(st)) {
      console.log(`签到：不在窗口内（北京时间 08:00–22:00，现在 ${beijingHour()} 点）`)
    } else if (dry) {
      console.log("签到：--dry-run，跳过")
    } else {
      const r = await doCheckin(token, self?.id ?? "")
      if (r?.success) {
        const total = stones(r?.data?.total_reward)
        console.log(
          total > 0
            ? `签到：+${total} 灵石${Number(r?.data?.milestone_reward) > 0 ? `（里程碑 ${stones(r.data.milestone_reward)}）` : ""}`
            : "签到：成功，但奖励被冻结（完成本周期 AI 任务后解锁）",
        )
      } else {
        console.log(`签到：失败 —— ${r?.message || "未知原因"}`)
        bad++
      }
    }
  }

  // ── 每日任务 ──
  const tasks = await dailyTaskStatus(token, self?.id ?? "")
  for (const t of tasks) {
    if (t?.status !== "claimable") continue
    if (dry) {
      console.log(`任务：${t.title} 可领（--dry-run，跳过）`)
      continue
    }
    let r
    try {
      r = await claimDailyTask(token, self?.id ?? "", t.task_type)
    } catch (e) {
      // 逐项容错：一次网络抛错不能炸掉整个循环让剩余 claimable 全跳过（第十四轮 P2，
      // checkin.mjs ② 十三轮已补，脚本这条独立入口同族漏网）。脚本可重跑，记 bad continue。
      console.log(`任务：${t.title} 领取异常 —— ${String(e?.message ?? e).slice(0, 120)}`)
      bad++
      continue
    }
    if (r?.success) console.log(`任务：${t.title} +${stones(r?.data?.reward)} 灵石`)
    else if (isPhoneBindGate(r?.message)) {
      // 实名门槛是账号状态问题（与验证码同类）：如实报、不算脚本失败
      console.log(`任务：${t.title} 领取需先绑定手机号（站点实名认证新规）`)
    } else {
      console.log(`任务：${t.title} 领取失败 —— ${r?.message || "未知原因"}`)
      bad++
    }
  }
  console.log(`任务进度：${tasks.map((t) => `${t.title} ${t.progress}/${t.target}`).join("；") || "无"}`)

  // ── 活动 ──
  const acts = await loadActivities({ force: flag("--activities") })
  const summary = activitySummary(acts, Date.now(), 5)
  console.log(`活动：${summary || "暂无进行中的活动"}`)

  process.exit(bad ? 1 : 0)
}

main().catch((e) => {
  console.error("失败：", e?.message ?? e)
  process.exit(1)
})
