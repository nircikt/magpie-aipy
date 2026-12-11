import test from "node:test"
import assert from "node:assert/strict"

import { usageWindow, usage, toIso, QuotaShapeError } from "../src/quota.mjs"
import { ApiError } from "../src/api.mjs"
import { taskGaps, settleDailyTasks, progressSum, shouldStall, beijingDay } from "../src/hooks/checkin.mjs"
import { freeLine } from "../src/hooks/usage.mjs"
import { makeMethods } from "../src/hooks/methods.mjs"
import { makeUsage } from "../src/hooks/usage.mjs"
import { ctx } from "../src/context.mjs"

// ── 额度窗口：五类「写错不报错、但 GUI 与路由会坏」的写法必须 throw ──────────
test("缺 used 的窗口抛错（漏了会被当 0% = 满额，空号排到队首）", () => {
  assert.throws(() => usageWindow({ name: "窗口" }), QuotaShapeError)
})

test("aside 窗口不许给 amount/limit（整条会被丢掉，路由当这个号不存在）", () => {
  assert.throws(() => usageWindow({ name: "窗口", aside: true, amount: 1, limit: 2 }), QuotaShapeError)
})

test("钱包型窗口不许再给 used", () => {
  assert.throws(() => usageWindow({ name: "灵石", balance: 10, used: 1 }), QuotaShapeError)
})

test("厂商原样时间会抛：只认 ISO / 时间戳", () => {
  assert.throws(() => usageWindow({ name: "x", used: 1, resetsAt: "下周一" }), QuotaShapeError)
  assert.equal(toIso(1_765_000_000), new Date(1_765_000_000_000).toISOString(), "10 位按秒")
})

test("正常窗口：钱包型只给 balance，占比型 used + limit", () => {
  const wallet = usageWindow({ name: "灵石", balance: 1234.5, unit: "灵石", display: "1234.50 灵石" })
  assert.equal(wallet.balance, 1234.5)
  const ratio = usageWindow({ name: "今日免费", used: 1, limit: 3, amount: 1, span: 86400 })
  assert.equal(ratio.used, 1)
  assert.throws(() => usage({ windows: "nope" }), QuotaShapeError)
})

// ── 每日任务：locked 必须算 gap ───────────────────────────────────────────
test("taskGaps 把 locked 和 in_progress 都算成缺口", () => {
  const tasks = [
    { task_type: "daily_ai_1", status: "locked", progress: 0, target: 1 },
    { task_type: "daily_ai_5", status: "in_progress", progress: 1, target: 5 },
    { task_type: "daily_ai_x", status: "claimable", progress: 1, target: 1 },
    { task_type: "daily_ai_y", status: "claimed", progress: 5, target: 5 },
  ]
  assert.deepEqual(taskGaps(tasks).map((t) => t.task_type), ["daily_ai_1", "daily_ai_5"])
})

test("settleDailyTasks 见到 claimable 立刻领，领完就结束", async () => {
  let round = 0
  const frames = [
    [{ task_type: "daily_ai_1", title: "完成 1 次 AI 任务", status: "claimable", progress: 1, target: 1 }],
    [{ task_type: "daily_ai_1", title: "完成 1 次 AI 任务", status: "claimed", progress: 1, target: 1 }],
  ]
  const claimed = []
  const r = await settleDailyTasks({
    status: async () => frames[Math.min(round++, frames.length - 1)],
    claim: async (t) => {
      claimed.push(t)
      return { success: true, data: { reward: 250_000 } }
    },
    maxWaitMs: 1_000,
    intervalMs: 1,
    sleepFn: async () => {},
  })
  assert.equal(r.done, true)
  assert.deepEqual(claimed, ["daily_ai_1"])
  assert.equal(r.claimed.length, 1)
})

test("一格都没推进就要当天封顶（防空转）", () => {
  const before = [{ status: "in_progress", progress: 1, target: 5 }]
  const same = [{ status: "in_progress", progress: 1, target: 5 }]
  const moved = [{ status: "in_progress", progress: 2, target: 5 }]
  assert.equal(progressSum(before), 1)
  assert.equal(shouldStall(before, same), true)
  assert.equal(shouldStall(before, moved), false)
})

test("北京日期按 +8 换天", () => {
  assert.equal(beijingDay(new Date("2026-12-06T17:30:00Z")), "2026-12-07")
})

// ── 卡片文案 ────────────────────────────────────────────────────────────
test("freeLine 说清等级 / 已签天数 / 今日状态 / 可领奖励", () => {
  const line = freeLine({
    checkedIn: true,
    cycleDay: 63,
    level: 1,
    tasks: [{ status: "claimable" }, { status: "claimed" }],
  })
  assert.match(line, /筑基/)
  assert.match(line, /已签 63 天/)
  assert.match(line, /今日已签/)
  assert.match(line, /1 个任务奖励可领/)
})

// ── 登录入口：集合恒定，顺序固定（只增不减）────────────────────────────
test("methods 恒定四条且顺序固定（index 位置漂移会让第二个号加不上）", () => {
  const a = makeMethods(ctx).map((m) => m.label)
  const b = makeMethods(ctx).map((m) => m.label)
  assert.deepEqual(a, b)
  assert.equal(a.length, 4)
  assert.match(a[0], /本机登录/)
  assert.match(a[1], /手机号登录/)
  assert.match(a[2], /浏览器登录/)
  assert.match(a[3], /从备份恢复/)
})

test("本机没有 AiPy 会话时明确报错，不静默", async () => {
  const [local] = makeMethods(ctx, { readToken: async () => null })
  await assert.rejects(() => local.authorize(), /本机没有 AiPy 登录态/)
})

test("浏览器登录：受控浏览器起不来时回退为系统浏览器 + 粘贴 code", async () => {
  const [, , third] = makeMethods(ctx, {
    launchWindow: async () => {
      throw new Error("没有找到 Chromium 内核浏览器")
    },
    copyToClipboard: async () => {},
  })
  const r = await third.authorize()
  assert.equal(r.opened, false)
  assert.equal(r.method, "code")
  assert.ok(r.url.startsWith("https://www.trustoken.cn/api/oauth/authorize"))
  assert.match(r.instructions, /已复制到剪贴板/)
  const failed = await r.callback("")
  assert.equal(failed.type, "failed")
})

test("本机登录查重：同一个号已存在时明确报错", async () => {
  const [local] = makeMethods(ctx, {
    readToken: async () => ({ access_token: "t", expires_at: Date.now() + 1e6 }),
    fetchSelf: async () => ({ id: 42, username: "13800001111" }),
    isKnown: () => true,
  })
  await assert.rejects(() => local.authorize(), /已经在 magpie 里/)
})

// ── usage：登录令牌失效时的降级与文案 ──────────────────────────────────
test("账号接口活着：plan 带等级与今日签到，窗口是钱包型", async () => {
  const u = makeUsage(ctx, {
    fetchSelf: async () => ({ quota: 10_000_000, used_quota: 2_000_000 }),
    fetchCheckin: async () => ({ checked_in_today: true, cycle_day: 63, user_level: 1 }),
    fetchTasks: async () => [{ status: "claimable" }],
    loadLevels: async () => [{ level: 0, threshold: 0 }, { level: 1, threshold: 50 }, { level: 2, threshold: 300 }],
  })
  const r = await u(async () => ({ type: "oauth", accountToken: "tok", uid: "1", apiKey: "k" }))
  assert.match(r.plan, /灵石制/)
  assert.match(r.plan, /筑基/)
  assert.match(r.plan, /今日已签/)
  assert.equal(r.windows.length, 1)
  assert.equal(r.windows[0].name, "灵石")
  assert.equal(r.windows[0].balance, 2000) // 10,000,000 / 5000
})

test("登录令牌作废：改用网关计费读余额，plan 直说「无法签到」", async () => {
  const u = makeUsage(ctx, {
    fetchSelf: async () => {
      throw new ApiError("无权进行此操作，access token 无效", { status: 200 })
    },
    fetchBilling: async () => ({ stones: 2052.7, used: 7347.3 }),
    fetchCheckin: async () => {
      throw new Error("should not be called")
    },
    loadLevels: async () => [],
  })
  const r = await u(async () => ({ type: "oauth", accountToken: "tok", uid: "1", apiKey: "k" }))
  assert.match(r.plan, /无法签到/)
  assert.equal(r.windows[0].balance, 2052.7)
  assert.match(r.windows[0].display, /网关计费口径/)
  assert.equal(r.signIn, "kept", "默认 kept 压过宿主对 error 文案的启发式，不停号")
})

test("API Key 登录不显示灵石（说明原因，不报错）", async () => {
  const u = makeUsage(ctx, {})
  const r = await u(async () => ({ type: "api", key: "k" }))
  assert.match(r.error, /API Key/)
  assert.deepEqual(r.windows, [])
})



