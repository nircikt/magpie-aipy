// src/activities.mjs —— 活动中心 + 等级
//
// 站点上「活动中心」（/activity-center）背后是两个**公开**端点，不用登录就能读：
//   GET /api/activity_list     活动列表（id / name / desc / quota / start_date / end_date）
//   GET /api/level_benefits    等级门槛 {0:{threshold:0},1:{threshold:50},2:{threshold:300}}
//
// 报名 / 提交作品才需要登录：
//   POST /api/activity/application        { activity_id, content }   提交申请
//   PUT  /api/activity/application/<id>   { content }                改待审核的那条
//
// 这一层的职责只有三件，全部是**纯函数**（可离线测）：
//   ① 把厂商的秒级时间戳与 quota 换成「还剩几天 / 多少灵石」
//   ② 挑出「进行中」和「快截止」的活动，好让卡片和签到消息提示别错过
//   ③ 等级名与到下一级还差几天（凡人 / 筑基 / 金丹）

import { QUOTA_PER_STONE, LEVEL_NAMES } from "./context.mjs"

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 秒级时间戳 → 毫秒（厂商一律给 10 位秒） */
export function msOf(ts) {
  const n = num(ts)
  if (!n) return 0
  return n < 1e12 ? n * 1000 : n
}

/**
 * 一条活动 → 展示用的形状。
 * `active` 只看**时间窗**；厂商的 `status` 是上架开关，单独保留成 `listed`。
 */
export function normalizeActivity(raw, now = Date.now()) {
  const startAt = msOf(raw?.start_date)
  const endAt = msOf(raw?.end_date)
  const quota = num(raw?.quota)
  const active = !!raw?.status && (!startAt || now >= startAt) && (!endAt || now <= endAt)
  const daysLeft = endAt ? Math.max(0, Math.ceil((endAt - now) / 86_400_000)) : null
  return {
    id: String(raw?.id ?? ""),
    name: String(raw?.name ?? "").trim(),
    desc: String(raw?.desc ?? ""),
    quota,
    stones: Math.round((quota / QUOTA_PER_STONE) * 100) / 100,
    listed: raw?.status === true,
    startAt,
    endAt,
    active,
    daysLeft,
    application: raw?.user_application ?? null,
  }
}

/** 进行中的活动（按截止时间升序 —— 快到期的排前面） */
export function activeActivities(list, now = Date.now()) {
  return (Array.isArray(list) ? list : [])
    .map((a) => normalizeActivity(a, now))
    .filter((a) => a.active && a.name)
    .sort((a, b) => (a.endAt || Infinity) - (b.endAt || Infinity))
}

/** 快截止的（默认 3 天内），用于「别错过」提醒 */
export function endingSoon(list, now = Date.now(), withinDays = 3) {
  return activeActivities(list, now).filter((a) => a.daysLeft !== null && a.daysLeft <= withinDays)
}

/** 一行活动文案：`爱派AIGC创作节（最高 10000 灵石，剩 12 天）` */
export function activityLine(a) {
  const money = a.stones > 0 ? `最高 ${a.stones} 灵石` : "奖励见活动页"
  const left = a.daysLeft === null ? "长期" : `剩 ${a.daysLeft} 天`
  return `${a.name}（${money}，${left}）`
}

/**
 * 卡片/签到消息里的一句话摘要。
 * 没有活动时不返回空串以外的任何东西（调用方据此决定要不要写进消息）。
 */
export function activitySummary(list, now = Date.now(), limit = 3) {
  const all = activeActivities(list, now)
  if (!all.length) return ""
  const soon = endingSoon(list, now, 3)
  const head = `${all.length} 个活动进行中`
  const soonText = soon.length ? `，${soon.length} 个 3 天内截止（${soon[0].name}）` : ""
  const listed = all.slice(0, limit).map(activityLine).join("；")
  return `${head}${soonText}：${listed}`
}

/** 活动申请状态：0 待审核 / 1 已通过 / 2 已拒绝 / 没有 = 未申请 */
export function applicationState(app) {
  if (!app) return "未申请"
  switch (num(app.status)) {
    case 0:
      return "待审核"
    case 1:
      return "已通过"
    case 2:
      return "已拒绝"
    default:
      return "未申请"
  }
}

// ── 等级 ─────────────────────────────────────────────────────────────

/**
 * `/api/level_benefits` 的 data → `[{level, threshold}]`（按 level 升序）。
 * 2026-12-07 实测：{0:{threshold:0},1:{threshold:50},2:{threshold:300}}，
 * 门槛单位是**本轮签到周期已签天数**。
 */
export function levelThresholds(data) {
  const rows = []
  for (const [k, v] of Object.entries(data || {})) {
    const level = Number(k)
    if (!Number.isFinite(level)) continue
    rows.push({ level, threshold: num(v?.threshold) })
  }
  return rows.sort((a, b) => a.level - b.level)
}

export function levelName(level) {
  const n = num(level)
  return LEVEL_NAMES[n] ?? `Lv${n}`
}

/** 当前天数对应的等级（取门槛 ≤ 天数的最高一级） */
export function levelOf(day, thresholds) {
  const rows = Array.isArray(thresholds) && thresholds.length ? thresholds : [{ level: 0, threshold: 0 }]
  let cur = rows[0]
  for (const r of rows) if (num(day) >= r.threshold) cur = r
  return cur
}

/** 到下一级还差几天；已满级返回 null。按「门槛 > 当前天数的第一行」找下一级，
 *  非连续等级（跳级）也不误报满级（第十五轮 P2，原来按 level+1 找，跳级即落空）。 */
export function daysToNextLevel(day, thresholds) {
  const rows = Array.isArray(thresholds) && thresholds.length ? thresholds : []
  const d = num(day)
  const next = rows
    .filter((r) => num(r.threshold) > d)
    .sort((a, b) => num(a.threshold) - num(b.threshold))[0]
  if (!next) return null
  return Math.max(0, num(next.threshold) - d)
}

/** `筑基（已签 63 天，距金丹还差 237 天）` */
export function levelText(day, thresholds) {
  const cur = levelOf(day, thresholds)
  const name = levelName(cur.level)
  // 空门槛表＝等级读不到，不能谎报「已满级」（第九轮 P2）。
  if (!Array.isArray(thresholds) || thresholds.length === 0) return `${name}（已签 ${num(day)} 天）`
  const gap = daysToNextLevel(day, thresholds)
  if (gap === null) return `${name}（已签 ${num(day)} 天，已满级）`
  const d = num(day)
  const next = thresholds
    .filter((r) => num(r.threshold) > d)
    .sort((a, b) => num(a.threshold) - num(b.threshold))[0]
  return `${name}（已签 ${num(day)} 天，距${levelName(next.level)}还差 ${gap} 天）`
}
