import test from "node:test"
import assert from "node:assert/strict"

import {
  normalizeActivity,
  activeActivities,
  endingSoon,
  activitySummary,
  applicationState,
  levelThresholds,
  levelName,
  levelOf,
  daysToNextLevel,
  levelText,
} from "../src/activities.mjs"

const NOW = Date.parse("2026-12-07T12:00:00+08:00")
const sec = (iso) => Math.floor(Date.parse(iso) / 1000)

const LONG = { id: "a1", status: true, name: "爱派AIGC创作节", quota: 50_000_000, start_date: sec("2026-11-01T00:00:00+08:00"), end_date: sec("2027-11-01T00:00:00+08:00") }
const SOON = { id: "a2", status: true, name: "内测反馈", quota: 1, start_date: sec("2026-12-01T00:00:00+08:00"), end_date: sec("2026-12-09T00:00:00+08:00") }
const ENDED = { id: "a3", status: true, name: "已结束活动", quota: 100, start_date: sec("2026-10-01T00:00:00+08:00"), end_date: sec("2026-11-01T00:00:00+08:00") }
const UNLISTED = { id: "a4", status: false, name: "下架", quota: 100, start_date: sec("2026-12-01T00:00:00+08:00"), end_date: sec("2027-12-01T00:00:00+08:00") }

test("normalizeActivity 换算灵石与剩余天数", () => {
  const a = normalizeActivity(LONG, NOW)
  assert.equal(a.stones, 10000) // 50,000,000 quota ÷ 5,000
  assert.equal(a.active, true)
  assert.ok(a.daysLeft > 300)
  assert.equal(activityLineSafe(a), true)
})

function activityLineSafe(a) {
  return typeof a.name === "string" && a.name.length > 0
}

test("activeActivities 只留时间窗内且上架的，按截止升序", () => {
  const list = activeActivities([LONG, SOON, ENDED, UNLISTED], NOW)
  assert.deepEqual(list.map((a) => a.id), ["a2", "a1"])
})

test("endingSoon 抓 3 天内截止的", () => {
  const soon = endingSoon([LONG, SOON, ENDED], NOW, 3)
  assert.deepEqual(soon.map((a) => a.id), ["a2"])
})

test("activitySummary 说清「几个进行中 / 快截止 / 最近一个」", () => {
  const text = activitySummary([LONG, SOON], NOW, 2)
  assert.match(text, /2 个活动进行中/)
  assert.match(text, /1 个 3 天内截止/)
  assert.match(text, /内测反馈/)
  assert.equal(activitySummary([], NOW), "", "没有活动时不产生噪音")
})

test("活动申请状态四种", () => {
  assert.equal(applicationState({ status: 0 }), "待审核")
  assert.equal(applicationState({ status: 1 }), "已通过")
  assert.equal(applicationState({ status: 2 }), "已拒绝")
  assert.equal(applicationState(null), "未申请")
})

test("等级门槛按 level 升序，默认值来自实测", () => {
  const rows = levelThresholds({ 2: { threshold: 300 }, 0: { threshold: 0 }, 1: { threshold: 50 } })
  assert.deepEqual(rows.map((r) => r.level), [0, 1, 2])
  assert.equal(levelName(0), "凡人")
  assert.equal(levelName(1), "筑基")
  assert.equal(levelName(2), "金丹")
  assert.equal(levelName(9), "Lv9")
})

test("levelOf / daysToNextLevel / levelText", () => {
  const rows = levelThresholds({ 0: { threshold: 0 }, 1: { threshold: 50 }, 2: { threshold: 300 } })
  assert.equal(levelOf(0, rows).level, 0)
  assert.equal(levelOf(49, rows).level, 0)
  assert.equal(levelOf(50, rows).level, 1)
  assert.equal(levelOf(999, rows).level, 2)
  assert.equal(daysToNextLevel(49, rows), 1)
  assert.equal(daysToNextLevel(300, rows), null)
  assert.match(levelText(63, rows), /筑基（已签 63 天，距金丹还差 237 天）/)
  assert.match(levelText(300, rows), /已满级/)
})
