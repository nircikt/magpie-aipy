// 回归测试 —— 2026-12-11 全面自检修复项（每条钉一个已确认 bug，防复发）
//
// 覆盖：403 额度→402（头号实 bug）、200 业务信封归一、SSE 空闲看门狗、
// free 只认厂商声明、quota 缺字段不填 0、usage 失败 kept、模型目录 fellBack、
// uid 查重按 provider 隔离、store 唯一 tmp、refresh 403 不冤杀、loader 注入 fetch + TTFB、
// 登录入口 type/key/备份恢复。

import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, utimesSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname, basename } from "node:path"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"

import { classifyRefusal, classifyMessage, readBodyText, bodyTimeoutResponse, rewriteRefusal } from "../src/status.mjs"
import { normalizeUpstream, wrapSseWatchdog, IDLE_MS } from "../src/relay.mjs"
import { pricingIndex } from "../src/pricing.mjs"
import { makeUsage, usageErrorText } from "../src/hooks/usage.mjs"
import { _internal as indexInternal } from "../index.mjs"
import { makeModels } from "../src/hooks/models.mjs"
import { makeRefresh } from "../src/hooks/refresh.mjs"
import { makeLoader } from "../src/hooks/loader.mjs"
import { AIPY_UA } from "../src/ua.mjs"
import { makeMethods, readNewestBackup, loginCallback, backupAuth } from "../src/hooks/methods.mjs"
import { isKnownUid } from "../src/accounts.mjs"
import { writeJson, readJson, fileOf } from "../src/store.mjs"
import { nextBeijing8, settleDailyTasks, taskFailWhy, makeCheckin, hasSettling, beijingDay } from "../src/hooks/checkin.mjs"
import { runRemoteTask } from "../src/aipy-remote.mjs"
import { ensureAipyTasks } from "../src/aipy-local.mjs"
import { ApiError, configureFetch, createApiToken, fetchBillingBalance, ensureApiKey } from "../src/api.mjs"
import { mergeModels, offlineCatalog, contextOf, outputOf, entryFor } from "../src/models.mjs"
import { loadActivities, loadPricing, loadLevels } from "../src/catalog.mjs"
import { levelText, daysToNextLevel } from "../src/activities.mjs"
import { freeLine } from "../src/hooks/usage.mjs"
import { readAccountCodes } from "../src/invite.mjs"
import { fetchOAuthCode, exchangeOAuthCode, codeFromLocation } from "../src/oauth.mjs"
import { usageWindow, QuotaShapeError } from "../src/quota.mjs"
import { saveGroup, defaultGroup, readGroups, pickGroup } from "../src/header-groups.mjs"
import { ctx } from "../src/context.mjs"
import { winBrowserCandidatePaths } from "../src/browser-login.mjs"
import { makeConfig } from "../src/hooks/config.mjs"

const tmpDirs = []
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "aipy-reg-"))
  tmpDirs.push(d)
  return d
}
after(() => {
  for (const d of tmpDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

const jsonRes = (status, obj, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })

// ── 头号实 bug：403「API令牌余额受限」→ 402（failCredit 休息账号 + 换号）──────────
test("403 令牌余额受限 → 402；其它 403（WAF/风控）原样放行", () => {
  assert.equal(classifyRefusal(403, "API令牌余额受限，请确认余额是否充足。"), 402)
  assert.equal(classifyRefusal(403, "余额受限"), 402)
  assert.equal(classifyRefusal(403, "Forbidden: WAF blocked your request"), 0)
  assert.equal(classifyRefusal(403, "无权访问该资源"), 0)
  assert.equal(classifyMessage("API令牌余额受限，请确认余额是否充足。"), 402)
})

test("normalizeUpstream：403 额度文案改写成 402 并带真因提示头", async () => {
  const res = jsonRes(403, { error: { message: "API令牌余额受限，请确认余额是否充足。" } })
  const out = await normalizeUpstream(res)
  assert.equal(out.status, 402)
  assert.equal(out.headers.get("x-trustoken-vendor-status"), "403")
  assert.match(out.headers.get("x-trustoken-hint") || "", /pre-charge/)
})

// ── 200 业务信封 / 空正文归一（new-api 对 stream 回 200+JSON 错误是常态）──────────
test("normalizeUpstream：200 空正文 → 502 empty_content", async () => {
  const out = await normalizeUpstream(new Response("", { status: 200, headers: { "content-type": "application/json" } }))
  assert.equal(out.status, 502)
  assert.match(await out.text(), /empty_content/)
})

test("normalizeUpstream：200 错误信封（额度）→ 402", async () => {
  const out = await normalizeUpstream(jsonRes(200, { error: { message: "余额不足，请充值", code: "insufficient_quota" } }))
  assert.equal(out.status, 402)
})

test("normalizeUpstream：200 空 choices → 502；正常完成体原样 200", async () => {
  const empty = await normalizeUpstream(jsonRes(200, { choices: [] }))
  assert.equal(empty.status, 502)
  const ok = await normalizeUpstream(jsonRes(200, { choices: [{ message: { content: "hi" } }], usage: { total_tokens: 3 } }))
  assert.equal(ok.status, 200)
  assert.match(await ok.text(), /hi/)
})

// ── SSE 空闲看门狗：只有真实 data: 续期，挂死注错 ──────────────────────────────
test("wrapSseWatchdog：无 data: 帧空闲超时 → 流注错", async () => {
  // 一个永不投递的 body
  const body = new ReadableStream({ start() {} })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const wrapped = wrapSseWatchdog(res, 40)
  const reader = wrapped.body.getReader()
  await assert.rejects(() => reader.read(), /空闲超时/)
})

test("wrapSseWatchdog：keepalive 注释不续期，真实 data: 续期", async () => {
  const enc = new TextEncoder()
  let push
  const body = new ReadableStream({
    start(c) {
      push = (s) => c.enqueue(enc.encode(s))
      // 先只发 keepalive（不应续期）
      push(": keepalive\n\n")
    },
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const wrapped = wrapSseWatchdog(res, 60)
  const reader = wrapped.body.getReader()
  // 读掉 keepalive
  await reader.read()
  // 在超时前投递真实 data: 帧 → 续期，不应注错
  setTimeout(() => push("data: {\"x\":1}\n\n"), 30)
  const second = await reader.read()
  assert.equal(second.done, false)
  assert.match(new TextDecoder().decode(second.value), /data:/)
  await reader.cancel()
})

// ── free 只认厂商两项都明确报 0（缺字段 ≠ 免费）────────────────────────────────
test("pricingIndex：缺字段/null 不标免费；两项明确 0 才免费", () => {
  const idx = pricingIndex([
    { model_name: "a", model_ratio: 0, model_price: 0 },
    { model_name: "b", model_ratio: 0 }, // 缺 price
    { model_name: "c", model_price: 0 }, // 缺 ratio
    { model_name: "d", model_ratio: null, model_price: null },
    { model_name: "e", model_ratio: 37.5, model_price: 0 },
  ])
  assert.equal(idx.get("a").free, true)
  assert.equal(idx.get("b").free, false)
  assert.equal(idx.get("c").free, false)
  assert.equal(idx.get("d").free, false)
  assert.equal(idx.get("e").free, false)
})

// ── usage：quota 缺字段不填 0；失败一律 kept（不停号）──────────────────────────
test("usage：账号接口未报 quota → 降级网关计费，绝不构造 balance:0", async () => {
  const u = makeUsage(ctx, {
    fetchSelf: async () => ({ used_quota: 100 }), // 无 quota
    fetchBilling: async () => ({ stones: 88.5, used: 10 }),
    fetchCheckin: async () => null,
    loadLevels: async () => [],
  })
  const r = await u(async () => ({ type: "oauth", accountToken: "tokA", uid: "1", apiKey: "kA" }))
  assert.equal(r.windows[0].balance, 88.5)
  assert.notEqual(r.windows[0].balance, 0)
})

test("usage：quota 缺字段且无 apiKey → 报未知，不构造 balance:0 窗口", async () => {
  const u = makeUsage(ctx, {
    fetchSelf: async () => ({}),
    fetchCheckin: async () => null,
    loadLevels: async () => [],
  })
  const r = await u(async () => ({ type: "oauth", accountToken: "tokB", uid: "1" }))
  assert.deepEqual(r.windows, [])
  assert.ok(r.error)
  assert.equal(r.signIn, "kept")
})

test("usage：读取失败返回 signIn:kept（压过宿主对 error 文案的启发式）", async () => {
  const u = makeUsage(ctx, {
    fetchSelf: async () => {
      throw new Error("网络抖动，请重新登录试试")
    },
    fetchCheckin: async () => null,
    loadLevels: async () => [],
  })
  const r = await u(async () => ({ type: "oauth", accountToken: "tokC", uid: "1" }))
  assert.equal(r.signIn, "kept")
  assert.deepEqual(r.windows, [])
})

// ── 模型目录：降级打 fellBack 标记；成功不打 ───────────────────────────────────
test("makeModels：上游失败 → 静态目录带 magpie.fellBack；成功不带", async () => {
  const FB = Symbol.for("magpie.fellBack")
  const fail = makeModels(ctx, { readModels: async () => { throw new Error("down") }, loadPricing: async () => new Map() })
  const fb = await fail(null, { auth: { key: "kFB" } })
  assert.equal(fb[FB], true)
  assert.ok(Object.keys(fb).length >= 20)

  const ok = makeModels(ctx, {
    readModels: async () => [{ id: "aipy-fast", name: "AiPy Fast" }],
    loadPricing: async () => new Map(),
  })
  const live = await ok(null, { auth: { key: "kOK" } })
  assert.notEqual(live[FB], true)
  assert.ok(live["aipy-fast"])
})

// ── uid 查重按 provider 隔离（别家同号 uid 不误报）─────────────────────────────
test("isKnownUid：只认本 provider 的账号，别家同号 uid 不算", () => {
  const dir = mkTmp()
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ other: { uid: "42" } }))
  assert.equal(isKnownUid("42", "aipy", { dir }), false)
  assert.equal(isKnownUid("42", "other", { dir }), true)
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ aipy: { uid: "42" }, "aipy#slot2": { uid: "7" } }))
  assert.equal(isKnownUid("42", "aipy", { dir }), true)
  assert.equal(isKnownUid("7", "aipy", { dir }), true)
  assert.equal(isKnownUid("99", "aipy", { dir }), false)
})

// ── store：唯一 tmp，并发写不撕裂 ──────────────────────────────────────────────
test("writeJson：并发写同一文件都成功，无 .tmp 残留，内容完整", async () => {
  const dir = mkTmp()
  const file = join(dir, "x.json")
  await Promise.all(Array.from({ length: 8 }, (_, i) => writeJson(file, { i, pad: "x".repeat(1000) })))
  const v = readJson(file)
  assert.ok(v && typeof v.i === "number")
  assert.equal(readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0)
})

// ── refresh：403 不冤杀（kept），401 才 expired ────────────────────────────────
test("makeRefresh：403 返回 undefined 保留登录态；401 抛 signIn:expired", async () => {
  const auth = { key: "k", expires: Date.now() - 1000 }
  const r403 = makeRefresh(ctx, { probe: async () => { throw new ApiError("WAF", { status: 403 }) } })
  assert.equal(await r403(auth), undefined)
  const r401 = makeRefresh(ctx, { probe: async () => { throw new ApiError("dead", { status: 401 }) } })
  await assert.rejects(() => r401(auth), (e) => e.signIn === "expired")
  const rOk = makeRefresh(ctx, { probe: async () => [] })
  const out = await rOk(auth)
  assert.ok(out.expires > Date.now())
})

// ── loader：走注入 fetch（铁律 3）+ TTFB 超时 504 kept + 403 归一 ───────────────
test("makeLoader：用注入的 fetchImpl，不裸用 globalThis.fetch", async () => {
  let called = 0
  const loader = makeLoader(ctx, {
    fetchImpl: async () => {
      called++
      return jsonRes(200, { choices: [{ message: { content: "ok" } }] })
    },
  })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(called, 1)
  assert.equal(res.status, 200)
})

test("makeLoader：首字节超时 → 504 + x-magpie-sign-in:kept", async () => {
  // mock 必须像真 fetch 一样在 abort 时 reject（never-resolving 纯 Promise 不会醒）
  const loader = makeLoader(ctx, {
    fetchImpl: (_input, init) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener?.("abort", () => rej(new Error("aborted")), { once: true })
      }),
    ttfbMs: 30,
  })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("makeLoader：上游 403 额度文案经 loader.fetch 归一成 402", async () => {
  const loader = makeLoader(ctx, { fetchImpl: async () => jsonRes(403, { error: { message: "API令牌余额受限，请确认余额是否充足。" } }) })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 402)
})

// ── loader：宿主用 magpie/<版本> 覆盖 UA 时，发请求前改回 AiPy 客户端 UA ─────────
// 上游 api.trustoken.cn 前置 WAF 对非 AiPy 客户端 UA 回 521 + JS 挑战，而宿主 SDK
// 会覆盖 loader 返回的 headers.user-agent；只写 headers 不够（活体复现过）。
test("makeLoader：fetch 发出的请求带 AiPy 客户端 UA，而不是宿主覆盖的 magpie UA", async () => {
  const seen = []
  const loader = makeLoader(ctx, {
    fetchImpl: async (_input, init) => {
      seen.push(new Headers(init?.headers))
      return jsonRes(200, { choices: [{ message: { content: "ok" } }] })
    },
  })
  const cfg = await loader(async () => ({ key: "k" }))
  await cfg.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: "{}",
    headers: { "user-agent": "magpie/0.1.6465", "x-aipy-session": "s" },
  })
  await cfg.fetch(new Request("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: "{}",
    headers: { "user-agent": "magpie/0.1.6465" },
  }))
  assert.equal(seen.length, 2)
  for (const h of seen) assert.equal(h.get("user-agent"), AIPY_UA)
  assert.equal(seen[0].get("x-aipy-session"), "s")
})

// ── 登录入口：本机登录 oauth 型 + 备份恢复入口 + 备份读写 ───────────────────────
test("makeMethods：本机登录是 oauth 型（usage 才显示余额），第四条是备份恢复", () => {
  const ms = makeMethods(ctx)
  assert.equal(ms[0].type, "oauth")
  assert.equal(ms.length, 4)
  assert.match(ms[3].label, /从备份恢复/)
})

test("readNewestBackup：取 backedUpAt 最新的一份；无备份返回 null", () => {
  const dir = mkTmp()
  assert.equal(readNewestBackup(dir), null)
  writeFileSync(join(dir, "aipy-auth-1.json"), JSON.stringify({ apiKey: "old", backedUpAt: 100 }))
  writeFileSync(join(dir, "aipy-auth-2.json"), JSON.stringify({ apiKey: "new", backedUpAt: 200 }))
  assert.equal(readNewestBackup(dir).apiKey, "new")
})

// ── 签到窗口 until：下一个北京 08:00 ───────────────────────────────────────────
test("nextBeijing8：返回未来的北京 08:00（UTC 00:00）", () => {
  const now = Date.UTC(2026, 11, 11, 5, 0, 0) // 北京 13:00，已过今日 08:00
  const next = nextBeijing8(now)
  assert.ok(next > now)
  assert.equal(new Date(next).getUTCHours(), 0)
  assert.equal(next - now, 19 * 3600_000) // 到次日 UTC 00:00 还有 19h
})

// ── 第二轮：每日任务补任务的取消语义 + 远程任务走注入 fetch ─────────────────────
test("settleDailyTasks：已取消的信号 → 立刻 aborted 返回，不领奖不空等", async () => {
  const ctl = new AbortController()
  ctl.abort()
  let claims = 0
  const r = await settleDailyTasks({
    status: async () => [{ task_type: "daily_ai_1", status: "claimable", progress: 1, target: 1, title: "T" }],
    claim: async () => {
      claims++
      return { success: true, data: { reward: 5000 } }
    },
    signal: ctl.signal,
    intervalMs: 60_000,
  })
  assert.equal(r.aborted, true)
  assert.equal(r.done, false)
  assert.equal(claims, 0) // 取消后不再领奖
})

test("settleDailyTasks：轮询间隔中被取消 → 提前唤醒（不等满 interval）", async () => {
  const ctl = new AbortController()
  const started = Date.now()
  setTimeout(() => ctl.abort(), 20)
  const r = await settleDailyTasks({
    status: async () => [{ task_type: "daily_ai_1", status: "in_progress", progress: 0, target: 5, title: "T" }],
    claim: async () => ({ success: false }),
    signal: ctl.signal,
    intervalMs: 60_000, // 没有取消唤醒就会挂 60s
    maxWaitMs: 120_000,
  })
  assert.equal(r.aborted, true)
  assert.ok(Date.now() - started < 2000, `应提前唤醒，实际耗时 ${Date.now() - started}ms`)
})

test("runRemoteTask：外部取消信号合并进请求 signal（AbortSignal.any 传播）", async () => {
  const ctl = new AbortController()
  let captured
  const r = await runRemoteTask({
    apiKey: "k",
    model: "qwen3.8-flash",
    signal: ctl.signal,
    fetchImpl: async (_url, init) => {
      captured = init.signal
      return { ok: true, status: 200, text: async () => "" }
    },
  })
  assert.equal(r.ok, true)
  assert.ok(captured, "请求应带 signal")
  assert.equal(captured.aborted, false)
  ctl.abort()
  assert.equal(captured.aborted, true) // 外部取消传播到合并 signal
})

// ── 第三轮：resend 也必须归一（P1：重问路径曾绕过 403→402 / 200 信封 / TTFB）──────
test("resend：首发渠道 400 → 重问 403 额度 → 最终 402（不再丢回原始 400）", async () => {
  let n = 0
  const loader = makeLoader(ctx, {
    fetchImpl: async () => {
      n++
      return n === 1
        ? jsonRes(400, { error: { message: "bad response status code 400 (request id: x)" } })
        : jsonRes(403, { error: { message: "API令牌余额受限，请确认余额是否充足。" } })
    },
  })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(n, 2, "应重问一次")
  assert.equal(res.status, 402)
})

test("resend：重问回 200 错误信封 → 归一成 402，不当成功正文吞", async () => {
  let n = 0
  const loader = makeLoader(ctx, {
    fetchImpl: async () => {
      n++
      return n === 1
        ? jsonRes(400, { error: { message: "bad response status code 400" } })
        : jsonRes(200, { error: { message: "余额不足，请充值", code: "insufficient_quota" } })
    },
  })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 402)
})

test("resend：重问挂死 → 同款 TTFB 504（不再永久占并发槽）", async () => {
  let n = 0
  const loader = makeLoader(ctx, {
    ttfbMs: 30,
    fetchImpl: (_input, init) => {
      n++
      if (n === 1) return Promise.resolve(jsonRes(400, { error: { message: "bad response status code 400" } }))
      return new Promise((_res, rej) => {
        init?.signal?.addEventListener?.("abort", () => rej(new Error("aborted")), { once: true })
      })
    },
  })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

// ── 第三轮：响应体读取守卫（P2：头已到但 body 挂死）──────────────────────────────
test("readBodyText：body 挂死 → 超时抛 body_read_timeout；bodyTimeoutResponse 504+kept", async () => {
  const body = new ReadableStream({ start() {} }) // 永不投递
  const res = new Response(body, { status: 200, headers: { "content-type": "application/json" } })
  await assert.rejects(() => readBodyText(res, { ms: 30 }), /body_read_timeout/)
  const t = bodyTimeoutResponse()
  assert.equal(t.status, 504)
  assert.equal(t.headers.get("x-magpie-sign-in"), "kept")
})

// ── 第三轮：成功信封 code:"200"/"0" 不误判 502（skill F3）────────────────────────
test("normalizeUpstream：成功信封 code:\"200\"/success:true 原样 200，不当错误", async () => {
  const a = await normalizeUpstream(jsonRes(200, { code: "200", message: "success", data: { x: 1 } }))
  assert.equal(a.status, 200)
  const b = await normalizeUpstream(jsonRes(200, { success: true, code: 200, data: {} }))
  assert.equal(b.status, 200)
  const c = await normalizeUpstream(jsonRes(200, { code: 500, message: "上游错误" }))
  assert.equal(c.status, 502) // 真错误码仍归一
})

// ── 第三轮：本机建任务链路接取消（P1：取消后不能再建真实计费任务）────────────────
test("ensureAipyTasks：信号已取消 → created 0 / 已取消，不发任何请求", async () => {
  const ctl = new AbortController()
  ctl.abort()
  const r = await ensureAipyTasks({ n: 5, signal: ctl.signal })
  assert.equal(r.created, 0)
  assert.match(r.reason, /取消/)
})

// ── 第五轮 P2：claim 抛错不炸整单，已领奖励保留 ─────────────────────────────────
test("settleDailyTasks：claim 抛错（非 success:false）保留已领 + 记下失败任务", async () => {
  const r = await settleDailyTasks({
    status: async () => [
      { task_type: "a", title: "A", status: "claimable", progress: 1, target: 1 },
      { task_type: "b", title: "B", status: "claimable", progress: 1, target: 1 },
    ],
    claim: async (type) => {
      if (type === "a") return { success: true, data: { reward: 500000 } }
      throw new Error("network reset")
    },
    maxWaitMs: 0,
    sleepFn: async () => {},
  })
  assert.equal(r.done, false)
  assert.equal(r.claimed.length, 1)
  assert.equal(r.claimed[0].title, "A")
  assert.equal(r.claimFailed, true)
  assert.ok(r.failed.some((f) => f.title === "B"))
})

// ── 第五轮 P2：补任务 200 信封失败取真实 message，不误导「HTTP 200 失败」──────────
test("taskFailWhy：200 信封取 message；非 200 报状态码；截断 JSON 正则兜底", () => {
  assert.equal(taskFailWhy({ status: 200, tail: '{"code":500,"message":"上游错误"}' }), "上游错误")
  assert.equal(taskFailWhy({ status: 429, tail: "" }), "HTTP 429")
  assert.match(taskFailWhy({ status: 200, tail: '..."message":"渠道忙"' }), /渠道忙/)
  assert.ok(taskFailWhy({ status: 200, tail: "garbage" }))
})

// ── 第五轮 P2：SSE 看门狗透传也删压缩头（与 normalize200Json 一致）────────────────
test("wrapSseWatchdog：SSE 透传删 content-encoding/length，保留 content-type", async () => {
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'))
      c.close()
    },
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "content-encoding": "gzip", "content-length": "99" } })
  const out = await normalizeUpstream(res)
  assert.equal(out.headers.get("content-encoding"), null)
  assert.equal(out.headers.get("content-length"), null)
  assert.equal(out.headers.get("content-type"), "text/event-stream")
})

// ── 第五轮 P2：resend 期间用户取消上抛 AbortError，不吞回 4xx ────────────────────
test("rewriteRefusal：resend 抛 AbortError → 上抛（宿主感知 499）", async () => {
  const res = jsonRes(400, { error: { message: "bad response status code 400" } })
  const abortErr = new Error("aborted")
  abortErr.name = "AbortError"
  await assert.rejects(
    () => rewriteRefusal(res, { resend: async () => { throw abortErr } }),
    (e) => e.name === "AbortError",
  )
})

// ── 第四轮 P0：readBodyText clone 超时不死锁（tee 单分支 cancel 会永久 await）──────
test("readBodyText：clone 读挂死 body → 按时抛 body_read_timeout，不死锁", async () => {
  const body = new ReadableStream({ start() {} }) // 永不投递
  const res = new Response(body, { status: 403, headers: { "content-type": "application/json" } })
  const guard = new Promise((_r, rej) => setTimeout(() => rej(new Error("DEADLOCK: readBodyText 未按时返回")), 2000))
  await assert.rejects(() => Promise.race([readBodyText(res, { clone: true, ms: 30 }), guard]), /body_read_timeout/)
})

// ── 第四轮 P1：TTFB 用 Promise.race，注入 fetch 吞 signal 也能超时 ─────────────────
test("makeLoader：注入 fetch 吞 AbortSignal（永不结算）→ TTFB 仍出 504", async () => {
  const loader = makeLoader(ctx, { fetchImpl: () => new Promise(() => {}), ttfbMs: 30 })
  const cfg = await loader(async () => ({ key: "k" }))
  const res = await cfg.fetch("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

// ── 第四轮 P1：quota:null/"" 不被 Number 骗成 0（缺字段不填 0 修复补全）─────────────
test("usage：quota:null / quota:\"\" → 降级网关计费，绝不 balance:0", async () => {
  for (const q of [null, ""]) {
    const u = makeUsage(ctx, {
      fetchSelf: async () => ({ quota: q, used_quota: 100 }),
      fetchBilling: async () => ({ stones: 88.5, used: 10 }),
      fetchCheckin: async () => null,
      loadLevels: async () => [],
    })
    const r = await u(async () => ({ type: "oauth", accountToken: "tokQ", uid: "1", apiKey: "kQ" }))
    assert.equal(r.windows[0].balance, 88.5, `quota=${JSON.stringify(q)} 应降级到 88.5`)
  }
})

// ── 第七轮 fresh-eyes 回归（坏值守卫同族补全）──────────────────────────────
test("usage：quota 布尔/空白/数组/对象坏值 → 降级网关计费，绝不 balance:0（第七轮 P1）", async () => {
  for (const q of [true, false, "   ", [0], {}]) {
    const u = makeUsage(ctx, {
      fetchSelf: async () => ({ quota: q, used_quota: 100 }),
      fetchBilling: async () => ({ stones: 88.5, used: 10 }),
      fetchCheckin: async () => null,
      loadLevels: async () => [],
    })
    const r = await u(async () => ({ type: "oauth", accountToken: "tokQ", uid: "1", apiKey: "kQ" }))
    assert.equal(r.windows[0].balance, 88.5, `quota=${JSON.stringify(q)} 应降级到 88.5`)
  }
})

test("pricingIndex：单元素数组/对象坏值不判免费（第七轮 P2，hasNum 共享守卫）", () => {
  const idx = pricingIndex([
    { model_name: "arr", model_ratio: [0], model_price: [0] },
    { model_name: "obj", model_ratio: {}, model_price: {} },
    { model_name: "arr0", model_ratio: [0], model_price: 0 },
    { model_name: "zero", model_ratio: 0, model_price: 0 },
  ])
  assert.equal(idx.get("arr").free, false)
  assert.equal(idx.get("obj").free, false)
  assert.equal(idx.get("arr0").free, false)
  assert.equal(idx.get("zero").free, true)
})

test("normalizeUpstream：code 空串/布尔/数组不被当成功 0（第七轮 P2，错误信封归一）", async () => {
  for (const code of ["", false, []]) {
    const r = await normalizeUpstream(jsonRes(200, { code, message: "余额不足，请充值" }))
    assert.equal(r.status, 402, `code=${JSON.stringify(code)} 应归一 402`)
  }
  const ok = await normalizeUpstream(jsonRes(200, { code: "0", message: "success", choices: [{ message: { content: "hi" } }] }))
  assert.equal(ok.status, 200)
})

test("normalizeUpstream：空 error 对象/只有 type 的壳 → 502（第七轮 P2，不再 200 透传）", async () => {
  assert.equal((await normalizeUpstream(jsonRes(200, { error: {} }))).status, 502)
  assert.equal((await normalizeUpstream(jsonRes(200, { error: { type: "upstream_error" } }))).status, 502)
  assert.equal((await normalizeUpstream(jsonRes(200, { error: { code: "0", message: "success" } }))).status, 200)
})

test("runRemoteTask：text/plain 错误信封 + 空 choices 判失败（第七轮 P2，与 relay 对齐）", async () => {
  const tp = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => jsonRes(200, { error: { code: 500, message: "上游错误" } }, { "content-type": "text/plain" }) })
  assert.equal(tp.ok, false)
  const empty = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => jsonRes(200, { choices: [] }) })
  assert.equal(empty.ok, false)
  const sse = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }) })
  assert.equal(sse.ok, true)
})

test("taskFailWhy：message:\"\" 不遮蔽 error 真因 + 截断 error 兜底（第七轮 P2）", () => {
  assert.equal(taskFailWhy({ status: 200, tail: '{"message":"","error":"余额不足，请充值"}' }), "余额不足，请充值")
  assert.equal(taskFailWhy({ status: 200, tail: '{"msg":"","error":{"message":"任务已完成"}}' }), "任务已完成")
  assert.equal(taskFailWhy({ status: 200, tail: '{"error":"余额不足，请充' }), "余额不足，请充")
})

// ── 第四轮 P2：models 取消不毒化共享目录缓存（与 usage 对齐）──────────────────────
test("makeModels：首次取消的 fallback 不落缓存，换活 signal 再调重新拉 live", async () => {
  let calls = 0
  const m = makeModels(ctx, {
    readModels: async (_k, { signal } = {}) => {
      calls++
      if (signal?.aborted) throw new Error("aborted")
      return [{ id: "live-x", name: "Live X" }]
    },
    loadPricing: async () => new Map(),
  })
  const ctl = new AbortController()
  ctl.abort()
  await m(null, { auth: { key: "kM" }, signal: ctl.signal })
  const live = await m(null, { auth: { key: "kM" } })
  assert.equal(calls, 2, "取消那次不应落缓存，第二次应重新拉")
  assert.ok(live["live-x"])
})

// ── 第四轮 P2：settle 领奖失败不再静默 done:true ─────────────────────────────────
test("settleDailyTasks：claim 恒 success:false → done:false / claimFailed / failed 非空", async () => {
  const r = await settleDailyTasks({
    status: async () => [{ task_type: "ai5", title: "AI任务", status: "claimable", progress: 5, target: 5 }],
    claim: async () => ({ success: false, message: "领取失败" }),
    maxWaitMs: 0,
    sleepFn: async () => {},
  })
  assert.equal(r.done, false)
  assert.equal(r.claimFailed, true)
  assert.equal(r.failed.length, 1)
  assert.equal(r.claimed.length, 0)
})

// ── 第四轮 P2：非 JSON 200 透传也清 content-encoding/length（否则宿主二次解压炸）─────
test("normalizeUpstream：200 非 JSON（HTML+gzip 头）→ 删 content-encoding/length", async () => {
  const res = new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html", "content-encoding": "gzip", "content-length": "99" } })
  const out = await normalizeUpstream(res)
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("content-encoding"), null)
  assert.equal(out.headers.get("content-length"), null)
})

// ── 第四轮 P2：嵌套 error.code 字符串成功码 "0" 豁免；真错误文案不豁免 ──────────────
test("normalizeUpstream：error.code:\"0\"+success 文案 → 200；code:\"0\"+余额不足 → 402", async () => {
  const ok = await normalizeUpstream(jsonRes(200, { error: { code: "0", message: "success" } }))
  assert.equal(ok.status, 200)
  const money = await normalizeUpstream(jsonRes(200, { error: { code: "0", message: "余额不足，请充值" } }))
  assert.equal(money.status, 402)
})

// ── 第四轮 P2：runRemoteTask 200+错误信封 → ok:false（补任务不虚报）─────────────────
test("runRemoteTask：200+JSON 错误信封 code:500 → ok:false", async () => {
  const r = await runRemoteTask({
    apiKey: "k",
    model: "qwen3.8-flash",
    fetchImpl: async () => jsonRes(200, { code: 500, message: "上游错误" }),
  })
  assert.equal(r.ok, false)
  assert.equal(r.status, 200)
})

// ── 第三轮：登录 auto callback 取消即停（不再空挂 5 分钟）─────────────────────
test("loginCallback：取消信号传给 run，waitForLogin 提前退出 → 立刻返回「登录已取消」并关窗", async () => {
  let closed = 0
  let runGotSignal = null
  const win = { close: async () => { closed++ } }
  const cb = loginCallback(win, async (signal) => {
    runGotSignal = signal
    // 模拟 waitForLogin：只在 signal 取消时退出（否则永久挂着 = 旧 bug 的空轮询）
    await new Promise((_res, rej) => {
      if (signal?.aborted) return rej(new Error("登录已取消"))
      signal?.addEventListener?.("abort", () => rej(new Error("登录已取消")), { once: true })
    })
    return { type: "success" }
  })
  const ctl = new AbortController()
  const started = Date.now()
  const p = cb({ signal: ctl.signal })
  setTimeout(() => ctl.abort(), 20)
  const out = await p
  assert.equal(out.type, "failed")
  assert.match(out.error, /取消/)
  assert.ok(runGotSignal, "run 应收到 signal")
  assert.ok(closed >= 1, "窗口应被关闭")
  assert.ok(Date.now() - started < 2000, `应提前退出，实际 ${Date.now() - started}ms`)
})

test("loginCallback：信号已取消 → 不调用 run，直接关窗返回取消", async () => {
  let closed = 0
  let ran = 0
  const win = { close: async () => { closed++ } }
  const cb = loginCallback(win, async () => { ran++; return { type: "success" } })
  const ctl = new AbortController()
  ctl.abort()
  const out = await cb({ signal: ctl.signal })
  assert.equal(out.type, "failed")
  assert.match(out.error, /取消/)
  assert.equal(ran, 0)
  assert.ok(closed >= 1)
})

test("createApiToken：取消信号透传到建令牌 POST（登录取消不再跑完建令牌）", async () => {
  let captured = null
  configureFetch(async (_url, init) => {
    captured = init?.signal
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { key: "sk-x" } }) }
  })
  const ctl = new AbortController()
  await createApiToken("tok", "uid", "magpie-x", { signal: ctl.signal })
  assert.ok(captured, "建令牌请求应带 signal")
  assert.equal(captured.aborted, false)
  ctl.abort()
  assert.equal(captured.aborted, true)
})

test("fetchBillingBalance：hard_limit_usd:null → 抛 ApiError（不算负余额）", async () => {
  configureFetch(async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(String(url).includes("subscription") ? { hard_limit_usd: null } : { total_usage: 100 }),
  }))
  await assert.rejects(() => fetchBillingBalance("k"), ApiError)
})

// ⚠ 放在最后：configureFetch 设的是 api.mjs 模块级单例，避免影响同进程其它用例
test("runRemoteTask：默认 fetchImpl 走宿主注入的 fetch（铁律 3，不再裸用全局 fetch）", async () => {
  let called = 0
  configureFetch(async () => {
    called++
    return { ok: true, status: 200, text: async () => "" }
  })
  const r = await runRemoteTask({ apiKey: "k", model: "qwen3.8-flash" }) // 不传 fetchImpl
  assert.equal(called, 1)
  assert.equal(r.ok, true)
})

// ── 第六轮 fresh-eyes 回归 ──────────────────────────────────────────────
test("pricingIndex：空串/布尔/空白坏值不判免费（第六轮 P2，free 只认厂商明确报 0）", () => {
  const idx = pricingIndex([
    { model_name: "empty", model_ratio: "", model_price: 0 },
    { model_name: "bool", model_ratio: false, model_price: 0 },
    { model_name: "blank", model_ratio: " ", model_price: " " },
    { model_name: "null", model_ratio: null, model_price: 0 },
    { model_name: "zero", model_ratio: 0, model_price: 0 },
    { model_name: "strzero", model_ratio: "0", model_price: "0" },
  ])
  assert.equal(idx.get("empty").free, false)
  assert.equal(idx.get("bool").free, false)
  assert.equal(idx.get("blank").free, false)
  assert.equal(idx.get("null").free, false)
  assert.equal(idx.get("zero").free, true)
  assert.equal(idx.get("strzero").free, true)
})

test("normalizeUpstream：200 字符串 error 信封归一为错误（第六轮 P2，不再当 completion 透传）", async () => {
  const credit = await normalizeUpstream(jsonRes(200, { error: "余额不足，请充值" }))
  assert.equal(credit.status, 402)
  const generic = await normalizeUpstream(jsonRes(200, { error: "upstream exploded" }))
  assert.equal(generic.status, 502)
  // 成功信封仍 200（字符串 error 豁免不误杀正常响应）
  const ok = await normalizeUpstream(jsonRes(200, { choices: [{ message: { content: "hi" } }], usage: { total_tokens: 1 } }))
  assert.equal(ok.status, 200)
})

test("taskFailWhy：200 字符串 error 信封取真实文案（第六轮 P2）", () => {
  assert.equal(taskFailWhy({ status: 200, tail: '{"error":"余额不足，请充值"}' }), "余额不足，请充值")
  assert.equal(taskFailWhy({ status: 200, tail: '{"error":{"message":"任务已完成"}}' }), "任务已完成")
  assert.equal(taskFailWhy({ status: 500, tail: "" }), "HTTP 500")
})

test("runRemoteTask：嵌套成功码豁免 + 字符串 error 判错（第六轮 P2，与 relay 同款）", async () => {
  const okEnv = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => jsonRes(200, { error: { code: "0", message: "success" } }) })
  assert.equal(okEnv.ok, true)
  const strErr = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => jsonRes(200, { error: "余额不足，请充值" }) })
  assert.equal(strErr.ok, false)
  const realErr = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => jsonRes(200, { error: { code: 500, message: "上游错误" } }) })
  assert.equal(realErr.ok, false)
})

// ⚠ 放在最后：configureFetch 设的是 api.mjs 模块级单例，避免影响同进程其它用例
test("makeCheckin：②领奖失败 + 无任务 gap → outcome failed（第六轮 P1，不谎报 done 让奖励过期）", async () => {
  const j = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) })
  configureFetch(async (url) => {
    const u = String(url)
    if (u.includes("/api/user/checkin/status")) return j({ success: true, data: { checked_in_today: true, cycle_day: 5, user_level: 0 } })
    if (u.includes("/api/user/daily_tasks/status")) return j({ success: true, data: { tasks: [{ task_type: "daily_ai_1", title: "完成 1 次 AI 任务", status: "claimable", progress: 1, target: 1 }] } })
    if (u.includes("/api/user/daily_tasks/claim")) return j({ success: false, message: "操作太快了，稍后再试" })
    return j({ success: true, data: {} })
  })
  const hook = makeCheckin({ PROVIDER: "aipy" }, { backup: () => {} })
  const r = await hook(async () => ({ type: "oauth", accountToken: "tok", uid: "u1", key: "sk-x" }), {}, {})
  assert.equal(r.outcome, "failed", "领奖失败且无 gap 时必须 failed 让宿主当天重试，不能 done")
  assert.match(r.message, /领取失败/)
})

test("fetchBillingBalance：hard_limit_usd 空白/布尔/数组 → 抛 ApiError（第七轮 P1，不算负余额/凭空灵石）", async () => {
  for (const v of ["   ", true, false, [0]]) {
    configureFetch(async (url) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(String(url).includes("subscription") ? { hard_limit_usd: v } : { total_usage: 100 }),
    }))
    await assert.rejects(() => fetchBillingBalance("k"), ApiError, `hard_limit_usd=${JSON.stringify(v)} 应抛错`)
  }
})

// ── 第八轮（1.1.7）──────────────────────────────────────────────────────

test("mergeModels：上游明确 lock 的模型不被静态补位复活；静态独有项保留（第八轮 P2）", () => {
  const pricing = new Map()
  const live = [
    { id: "qwen3.8-flash", tags: [{ value: "lock" }] },
    { id: "brand-new-model", name: "新模型" },
  ]
  const merged = mergeModels(live, pricing)
  assert.equal(merged["qwen3.8-flash"], undefined, "上游已锁死的模型不能留在目录里")
  assert.ok(merged["brand-new-model"], "上游新模型要进目录")
  const staticOnly = Object.keys(offlineCatalog(pricing)).find((id) => !live.some((m) => m.id === id))
  assert.ok(merged[staticOnly], "上游未出现的静态项仍补位")
  // 整体接口失败（live=[]）→ 静态兜底完整，不删任何项
  assert.deepEqual(Object.keys(mergeModels([], pricing)).sort(), Object.keys(offlineCatalog(pricing)).sort())
})

test("loadActivities：成功空数组（活动全下架）写空缓存并返回空，不复旧活动（第八轮 P2）", async () => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const f = fileOf("activities", { siteId: "aipy" })
    mkdirSync(dirname(f), { recursive: true })
    writeJson(f, { at: "2000-01-01T00:00:00.000Z", list: [{ id: 9, name: "已下架活动", status: true }] })
    let hits = 0
    const out = await loadActivities({ force: true, loader: async () => { hits++; return [] } })
    assert.equal(hits, 1)
    assert.deepEqual(out, [], "成功的空数组就是真相，不能拿旧缓存顶替")
    const saved = readJson(f, null)
    assert.deepEqual(saved.list, [])
    assert.ok(Date.parse(saved.at) > Date.parse("2020-01-01"), "缓存时间要更新")
    // loader 抛错 → 仍回退缓存（此时是空缓存）
    const out2 = await loadActivities({ force: true, loader: async () => { throw new Error("net down") } })
    assert.deepEqual(out2, [])
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

test("daily.mjs --activities：只列活动与等级，零签到/领奖 POST，免凭据（第八轮 P2）", () => {
  const home = mkTmp()
  const log = join(home, "req.log")
  writeFileSync(log, "")
  const daily = join(import.meta.dirname, "..", "scripts", "daily.mjs")
  const stub = pathToFileURL(join(import.meta.dirname, "fixtures", "daily-stub.mjs")).href
  const r = spawnSync(process.execPath, ["--import", stub, daily, "--activities"], {
    env: { ...process.env, USERPROFILE: home, AIPY_TEST_LOG: log },
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(r.status, 0, `退出码应为 0：${r.stderr}`)
  const lines = readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
  assert.ok(lines.length >= 2, "等级与活动两张公开表都要查")
  assert.ok(lines.every((l) => l.startsWith("GET ")), `只允许 GET：${lines.join(" | ")}`)
  assert.ok(!lines.some((l) => /checkin|claim/.test(l)), "绝不能签到/领奖")
  assert.match(r.stdout, /活动：/)
  assert.match(r.stdout, /等级门槛：/)
})

test("ensureApiKey：限模型/限 IP 的无限令牌不复用，选通用无限制令牌（第八轮 P1）", async () => {
  const calls = []
  configureFetch(async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${url}`)
    return jsonRes(200, { success: true, data: [
      { status: 1, key: "sk-restricted", unlimited_quota: true, model_limits_enabled: true, model_limits: "only-one-model", allow_ips: "192.0.2.1", expired_time: -1 },
      { status: 1, key: "sk-clean", unlimited_quota: true, model_limits_enabled: false, allow_ips: "", expired_time: -1 },
    ] })
  })
  const key = await ensureApiKey("tok", 1)
  assert.equal(key, "sk-clean", "受限令牌会让聊天 403/模型受限，必须跳过")
  assert.equal(calls.length, 1)
  assert.ok(calls[0].startsWith("GET "), "有通用令牌时不创建")
})

test("ensureApiKey：只剩受限/过期令牌 → 创建插件专用令牌，不拿受限凑数（第八轮 P1）", async () => {
  const calls = []
  configureFetch(async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${url}`)
    if ((init.method || "GET") === "POST") return jsonRes(200, { success: true, data: { key: "sk-fresh" } })
    return jsonRes(200, { success: true, data: [
      { status: 1, key: "sk-model-limited", unlimited_quota: true, model_limits_enabled: true, allow_ips: "", expired_time: -1 },
      { status: 1, key: "sk-expired", unlimited_quota: true, model_limits_enabled: false, allow_ips: "", expired_time: 1 },
      { status: 1, key: "sk-ips", unlimited_quota: true, model_limits_enabled: false, allow_ips: "192.0.2.1", expired_time: -1 },
    ] })
  })
  const key = await ensureApiKey("tok", 1)
  assert.equal(key, "sk-fresh")
  assert.equal(calls.filter((c) => c.startsWith("POST ")).length, 1)
})

test("fetchOAuthCode/exchangeOAuthCode：外部取消信号合并进请求（第八轮 P1，取消即中断）", async () => {
  const seen = []
  configureFetch(async (url, init = {}) => {
    seen.push(init.signal?.aborted === true)
    throw new DOMException("aborted", "AbortError")
  })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(fetchOAuthCode({ challenge: "c", sessionCookie: "s", signal: ac.signal }))
  await assert.rejects(exchangeOAuthCode({ code: "x", verifier: "v", redirectUri: "aipy-pro://oauth", signal: ac.signal }))
  assert.deepEqual(seen, [true, true], "两步的实际请求信号都必须已取消")
})

test("浏览器登录：getCookies 后取消 → 零后续网络、不写备份、返回 failed（第八轮 P1）", async () => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  const calls = []
  configureFetch(async (url) => { calls.push(String(url)); return jsonRes(200, { success: true, data: {} }) })
  try {
    const ac = new AbortController()
    let closed = 0
    const win = {
      async waitForLogin() {},
      async getCookies() { ac.abort(); return [{ name: "session", value: "s1" }] },
      async close() { closed++ },
    }
    const methods = makeMethods(ctx, { launchWindow: async () => win })
    const auth = await methods[2].authorize()
    const out = await auth.callback({ signal: ac.signal })
    assert.equal(out.type, "failed")
    assert.match(out.error, /登录已取消/)
    assert.equal(calls.length, 0, "取消后不能再发任何请求（兑换 token/建 key 都不行）")
    assert.ok(closed >= 1, "窗口要关")
    let backups = []
    try { backups = readdirSync(join(home, ".cache", "magpie")).filter((f) => /^aipy-auth-/.test(f)) } catch {}
    assert.equal(backups.length, 0, "取消后不能写账号备份")
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

// ── 第九轮（1.1.8）──────────────────────────────────────────────────────

test("settleDailyTasks：进度满但未结算（in_progress 5/5）→ 不判 done，继续轮询（第九轮 P2）", async () => {
  let statusCalls = 0
  const r = await settleDailyTasks({
    status: async () => { statusCalls++; return [{ task_type: "t1", title: "T", status: "in_progress", progress: 5, target: 5 }] },
    claim: async () => ({ success: true, data: { reward: 10000 } }),
    maxWaitMs: 60, intervalMs: 5, sleepFn: async () => {},
  })
  assert.equal(r.done, false, "结算中判 done 会让奖励孤儿化（claimable 后无人领，零点重置丢失）")
  assert.ok(statusCalls >= 2, "应继续轮询而不是立即返回")
  assert.equal(r.claimed.length, 0)
})

test("loadPricing：成功空数组写空缓存并返回空，不复旧价格表（第九轮 P2）", async () => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const f = fileOf("pricing", { siteId: "aipy" })
    mkdirSync(dirname(f), { recursive: true })
    writeJson(f, { at: "2000-01-01T00:00:00.000Z", list: [{ model_name: "m", model_ratio: 0, model_price: 0 }] })
    const idx = await loadPricing({ force: true, loader: async () => [] })
    assert.equal(idx.size, 0, "成功的空价格表就是真相")
    const saved = readJson(f, null)
    assert.deepEqual(saved.list, [])
    assert.ok(Date.parse(saved.at) > Date.parse("2020-01-01"), "缓存时间要更新，否则 TTL 永远过期")
    let hits = 0
    const idx2 = await loadPricing({ loader: async () => { hits++; return [] } })
    assert.equal(hits, 0, "TTL 内不重拉")
    assert.equal(idx2.size, 0)
    const idx3 = await loadPricing({ force: true, loader: async () => { throw new Error("down") } })
    assert.equal(idx3.size, 0, "异常回退缓存（此时是空表）")
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

test("loadLevels：成功空表不缓存、回退实测默认；上游恢复即取新表（第九轮 P2）", async () => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const out = await loadLevels({ loader: async () => ({}) })
    assert.equal(out.length, 3, "空表回退 DEFAULT_LEVELS（0/50/300）")
    assert.equal(readJson(fileOf("levels", { siteId: "aipy" }), null), null, "空表不能写缓存锁死 6h")
    const out2 = await loadLevels({ loader: async () => ({ 0: { threshold: 0 }, 1: { threshold: 50 }, 2: { threshold: 300 }, 3: { threshold: 600 } }) })
    assert.equal(out2.length, 4, "上游恢复后立即取真实表")
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

test("levelText：空门槛表不谎报「已满级」（第九轮 P2）", () => {
  assert.equal(levelText(63, []), "凡人（已签 63 天）")
  assert.equal(levelText(63, undefined), "凡人（已签 63 天）")
  assert.match(levelText(63, [{ level: 0, threshold: 0 }, { level: 1, threshold: 50 }, { level: 2, threshold: 300 }]), /还差 237 天/)
})

test("浏览器登录：rollInvite 期间取消 → 不写分组台账、不写备份、返回 failed（第九轮 P2）", async () => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  const ac = new AbortController()
  let selfCalls = 0
  configureFetch(async (url) => {
    const u = String(url)
    if (u.includes("/api/oauth/token")) return jsonRes(200, { access_token: "at", refresh_token: "rt", expires_in: 2592000 })
    if (u.includes("authorize")) return new Response(null, { status: 302, headers: { location: "aipy-pro://oauth?code=abc" } })
    if (u.includes("/api/user/self")) {
      selfCalls++
      if (selfCalls >= 2) ac.abort() // 第二次 self 是 rollInvite：期间宿主取消
      return jsonRes(200, { success: true, data: { id: 777, username: "13800001111", quota: 100 } })
    }
    if (u.includes("/api/token/")) return jsonRes(200, { success: true, data: [{ status: 1, key: "sk-clean", unlimited_quota: true, model_limits_enabled: false, allow_ips: "", expired_time: -1 }] })
    return jsonRes(200, { success: true, data: {} })
  })
  try {
    const win = { async waitForLogin() {}, async getCookies() { return [{ name: "session", value: "s1", domain: ".trustoken.cn" }] }, async close() {} }
    const methods = makeMethods(ctx, { launchWindow: async () => win })
    const auth = await methods[2].authorize()
    const out = await auth.callback({ signal: ac.signal })
    assert.equal(out.type, "failed")
    assert.match(out.error, /登录已取消/)
    const dir = join(home, ".cache", "magpie")
    let leaked = []
    try { leaked = readdirSync(dir).filter((f) => readFileSync(join(dir, f), "utf8").includes('"777"')) } catch {}
    assert.deepEqual(leaked, [], "取消后分组台账/备份都不能写被取消账号的身份")
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

// ── 第十轮（1.1.9）──────────────────────────────────────────────────────

test("hasSettling：满进度未结算判据（第十轮 P1 入口接线）", () => {
  assert.equal(hasSettling([{ status: "in_progress", progress: 1, target: 1 }]), true)
  assert.equal(hasSettling([{ status: "locked", progress: 5, target: 5 }]), true)
  assert.equal(hasSettling([{ status: "claimed", progress: 1, target: 1 }]), false)
  assert.equal(hasSettling([{ status: "claimable", progress: 1, target: 1 }]), false)
  assert.equal(hasSettling([{ status: "in_progress", progress: 0, target: 1 }]), false)
  assert.equal(hasSettling([{ status: "in_progress", progress: 0, target: 0 }]), false, "target=0 不算结算中")
  assert.equal(hasSettling([]), false)
})

test("makeCheckin：满进度未结算（无缺口无 claimable）→ 进 settle 等满报 failed，不孤儿化（第十轮 P1）", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  configureFetch(async (url) => {
    const u = String(url)
    if (u.includes("/api/user/checkin/status")) return jsonRes(200, { success: true, data: { checked_in_today: true, cycle_day: 5, user_level: 0 } })
    if (u.includes("/api/user/daily_tasks/status")) return jsonRes(200, { success: true, data: { tasks: [{ task_type: "daily_ai_1", title: "T", status: "in_progress", progress: 1, target: 1 }] } })
    if (u.includes("/api/user/self")) return jsonRes(200, { success: true, data: { id: 1, quota: 100 } })
    return jsonRes(200, { success: true, data: {} })
  })
  const hook = makeCheckin({ PROVIDER: "aipy" }, { backup: () => {} })
  const p = hook(async () => ({ type: "oauth", accountToken: "tok", uid: "u1", key: "sk-x" }), {}, {})
  // 推进 mocked 时钟越过 settle 的 120s 上限；每步用真实 setImmediate 冲刷微任务（fetch 桩）
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setImmediate(r))
    t.mock.timers.tick(12_000)
  }
  await new Promise((r) => setImmediate(r))
  const r = await p
  assert.equal(r.outcome, "failed", "结算中未领到必须 failed 让宿主当天重试，不能 done 让晚到奖励孤儿化")
})

test("settleDailyTasks：领奖后轮询 status 抛错 → 带着已领奖励返回，不丢上报（第十轮 P2）", async () => {
  let calls = 0
  const r = await settleDailyTasks({
    status: async () => {
      calls++
      if (calls === 1) return [
        { task_type: "t1", title: "T1", status: "claimable", progress: 1, target: 1 },
        { task_type: "t2", title: "T2", status: "in_progress", progress: 0, target: 5 },
      ]
      throw new Error("net down")
    },
    claim: async () => ({ success: true, data: { reward: 500000 } }),
    maxWaitMs: 5000, intervalMs: 1, sleepFn: async () => {},
  })
  assert.equal(r.done, false)
  assert.equal(r.claimed.length, 1, "已领奖励不能随 status 异常丢失")
  assert.equal(r.claimed[0].reward, 500000)
})

test("loadLevels：读侧空缓存（fresh/过期+异常）回退默认，不返回 []（第十轮 P2）", async () => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const f = fileOf("levels", { siteId: "aipy" })
    mkdirSync(dirname(f), { recursive: true })
    writeJson(f, { at: new Date().toISOString(), list: [] })
    const out = await loadLevels({ loader: async () => { throw new Error("down") } })
    assert.equal(out.length, 3, "fresh 空缓存不返回 []，回退默认 0/50/300")
    writeJson(f, { at: "2000-01-01T00:00:00.000Z", list: [] })
    const out2 = await loadLevels({ loader: async () => { throw new Error("down") } })
    assert.equal(out2.length, 3, "过期空缓存 + 异常也回退默认")
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

test("usage：used_quota 坏值（null）→ 累计消耗显示未知，不谎报 0（第十轮 P2）", async () => {
  const u = makeUsage(ctx, {
    fetchSelf: async () => ({ quota: 1_000_000, used_quota: null }),
    fetchCheckin: async () => null,
    loadLevels: async () => [],
  })
  const r = await u(async () => ({ type: "oauth", accountToken: "tok", uid: "1", apiKey: "k" }))
  assert.match(r.windows[0].display, /累计消耗 未知/)
  const u2 = makeUsage(ctx, {
    fetchSelf: async () => ({ quota: 1_000_000, used_quota: 0 }),
    fetchCheckin: async () => null,
    loadLevels: async () => [],
  })
  const r2 = await u2(async () => ({ type: "oauth", accountToken: "tok", uid: "1", apiKey: "k" }))
  assert.match(r2.windows[0].display, /累计消耗 0\.00/, "真 0 仍显示 0.00")
})

test("makeLoader：TTFB 超时后晚到的 Response body 被 cancel（第十轮 P2，防流/连接泄漏）", async () => {
  let cancelled = 0
  let resolveLate
  const late = new Promise((r) => { resolveLate = r })
  const loader = makeLoader(ctx, { ttfbMs: 20, fetchImpl: () => late })
  const l = await loader(async () => ({ key: "k" }))
  const res = await l.fetch("http://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 504)
  const stream = new ReadableStream({ cancel() { cancelled++ } })
  resolveLate(new Response(stream, { status: 200 })) // 注入 fetch 吞 signal，超时后才 resolve
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(cancelled >= 1, "晚到 body 必须被 cancel，否则流/连接泄漏")
})

test("makeCheckin：stalledToday + 满进度纯结算（need=0）→ 照常轮询等待，不被压成 0 等待（第十一轮 P2）", async (t) => {
  const home = mkTmp()
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  try {
    const uid = "u-stalled"
    const stateFile = fileOf("aipy-daily", { siteId: "aipy", account: uid })
    mkdirSync(dirname(stateFile), { recursive: true })
    writeJson(stateFile, { day: beijingDay(), stalled: true, at: Date.now() })
    let statusCalls = 0
    configureFetch(async (url) => {
      const u = String(url)
      if (u.includes("/api/user/checkin/status")) return jsonRes(200, { success: true, data: { checked_in_today: true, cycle_day: 5, user_level: 0 } })
      if (u.includes("/api/user/daily_tasks/status")) {
        statusCalls++
        return jsonRes(200, { success: true, data: { tasks: [{ task_type: "daily_ai_5", title: "T", status: "in_progress", progress: 5, target: 5 }] } })
      }
      if (u.includes("/api/user/self")) return jsonRes(200, { success: true, data: { id: 1, quota: 100 } })
      return jsonRes(200, { success: true, data: {} })
    })
    const hook = makeCheckin({ PROVIDER: "aipy" }, { backup: () => {} })
    const p = hook(async () => ({ type: "oauth", accountToken: "tok", uid, key: "sk-x" }), {}, {})
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setImmediate(r))
      t.mock.timers.tick(12_000)
    }
    await new Promise((r) => setImmediate(r))
    const r = await p
    assert.ok(statusCalls > 3, `stalled+need=0 必须轮询等待（statusCalls=${statusCalls}），maxWait=0 只拉 1 次`)
    assert.equal(r.outcome, "failed", "等满仍未结算 → failed 让宿主重试（不丢奖励）")
    assert.match(r.message, /本轮只等待并领取/)
  } finally {
    process.env.USERPROFILE = oldProfile
  }
})

// ── 第十二轮（1.1.11）─────────────────────────────────────────────────────

test("makeLoader：吞 signal 的注入 fetch 下，用户取消立即结算（不等满 TTFB）（第十二轮 P2）", async () => {
  const ctl = new AbortController()
  const loader = makeLoader(ctx, { ttfbMs: 5000, fetchImpl: () => new Promise(() => {}) })
  const l = await loader(async () => ({ key: "k" }))
  const t0 = Date.now()
  const p = l.fetch("http://x/v1/chat/completions", { method: "POST", body: "{}", signal: ctl.signal })
  setTimeout(() => ctl.abort(new Error("user_cancel")), 20)
  await assert.rejects(p, /user_cancel/)
  assert.ok(Date.now() - t0 < 1000, "取消必须立即结算，不能挂满 TTFB")
})

test("makeLoader：用户取消后晚到的 Response body 也被 cancel（第十二轮 P2）", async () => {
  const ctl = new AbortController()
  let resolveLate
  let cancelled = 0
  const late = new Promise((r) => { resolveLate = r })
  const loader = makeLoader(ctx, { ttfbMs: 5000, fetchImpl: () => late })
  const l = await loader(async () => ({ key: "k" }))
  const p = l.fetch("http://x/v1/chat/completions", { method: "POST", body: "{}", signal: ctl.signal })
  setTimeout(() => ctl.abort(new Error("user_cancel")), 20)
  await assert.rejects(p, /user_cancel/)
  resolveLate(new Response(new ReadableStream({ cancel() { cancelled++ } }), { status: 200 }))
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(cancelled >= 1, "取消后晚到 body 也必须 cancel")
})

test("isKnownUid：legacy trustoken 键也算本插件账号（第十二轮 P2）", () => {
  const dir = mkTmp()
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ trustoken: { uid: "42" }, "trustoken#s2": { uid: "7" } }))
  assert.equal(isKnownUid("42", "aipy", { dir }), true)
  assert.equal(isKnownUid("7", "aipy", { dir }), true)
  assert.equal(isKnownUid("99", "aipy", { dir }), false)
  assert.equal(isKnownUid("42", "other", { dir }), false, "别家 provider 不认 legacy 键")
})

test("backupAuth：原子写，撕裂的旧备份被完整覆盖、可恢复（第十二轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const dir = join(home, ".cache", "magpie")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "aipy-auth-42.json"), '{"apiKey":"sk-old","backedUpAt":1') // 半截 JSON
    assert.equal(readNewestBackup(dir), null, "撕裂备份不可用")
    backupAuth("42", { apiKey: "sk-new", uid: "42", access: "at" })
    const r = readNewestBackup(dir)
    assert.equal(r.apiKey, "sk-new")
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0, "无 tmp 残留")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("makeModels：缓存命中不再 await pricing（价格表挂死不拖慢命中）（第十二轮 P2）", async () => {
  let pricingCalls = 0
  const m = makeModels(ctx, {
    readModels: async () => [{ id: "aipy-fast", name: "AiPy Fast" }],
    loadPricing: async () => {
      pricingCalls++
      if (pricingCalls > 1) return new Promise(() => {}) // 第二次起挂死
      return new Map()
    },
  })
  const auth = { key: "k-cache-hit" }
  await m("aipy", { auth })
  const t0 = Date.now()
  const r = await m("aipy", { auth })
  assert.ok(Date.now() - t0 < 200, "命中必须立即返回，不能等挂死的 pricing")
  assert.ok(r["aipy-fast"])
  assert.equal(pricingCalls, 1, "命中路径不该再调 pricing")
})

test("loadPricing：并发非强制拉取单飞，只打一次上游（第十二轮 P2）", async () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const f = fileOf("pricing", { siteId: "aipy" })
    mkdirSync(dirname(f), { recursive: true })
    writeJson(f, { at: "2000-01-01T00:00:00.000Z", list: [] }) // 过期缓存
    let hits = 0
    configureFetch(async () => {
      hits++
      await new Promise((r) => setTimeout(r, 30))
      return jsonRes(200, { success: true, data: [{ model_name: "m", free: true }] })
    })
    const [a, b] = await Promise.all([loadPricing(), loadPricing()])
    assert.equal(hits, 1, "并发共享同一次拉取，不踩踏")
    assert.equal(a.size, 1)
    assert.equal(b.size, 1)
  } finally {
    process.env.USERPROFILE = old
  }
})

// ── 第十三轮（1.1.12）─────────────────────────────────────────────────────

test("normalizeUpstream：200 上下文过长信封 → 400（不当 502 换号、不当成功透传）（第十三轮 P1）", async () => {
  const en = await normalizeUpstream(jsonRes(200, { error: { message: "maximum context length exceeded", code: "context_length_exceeded" } }))
  assert.equal(en.status, 400, "EN 上下文过长须 400 留给宿主压缩，不能 502 换号")
  const cn = await normalizeUpstream(jsonRes(200, { error: { message: "上下文长度超限", code: "context_length_exceeded" } }))
  assert.equal(cn.status, 400, "CN 上下文过长须 400")
  const zero = await normalizeUpstream(jsonRes(200, { error: { code: "0", message: "maximum context length exceeded" } }))
  assert.equal(zero.status, 400, "code:0 + TOO_LONG 文案不能当成功信封 200 透传")
  const money = await normalizeUpstream(jsonRes(200, { error: { message: "余额不足，请充值" } }))
  assert.equal(money.status, 402, "对照：余额不足仍 402")
})

test("runRemoteTask：SSE 帧内 error 信封判失败（纯 error / 中途 error），正常 SSE 仍成功（第十三轮 P1）", async () => {
  const sse = (body) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const pure = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => sse('data: {"error":{"code":500,"message":"上游错误"}}\n\n') })
  assert.equal(pure.ok, false, "SSE 纯 error 帧须判失败")
  const mid = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => sse('data: {"choices":[{"delta":{"content":"h"}}]}\n\ndata: {"error":"余额不足，请充值"}\n\n') })
  assert.equal(mid.ok, false, "SSE 中途 error 帧须判失败")
  const okSse = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => sse('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n') })
  assert.equal(okSse.ok, true, "正常 SSE 仍成功")
})

test("wrapSseWatchdog：注释行内嵌 data: 跨块不伪续期（第十三轮 P2）", async () => {
  const enc = new TextEncoder()
  let ctrl
  const body = new ReadableStream({ start(c) { ctrl = c } })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const wrapped = wrapSseWatchdog(res, 80)
  const reader = wrapped.body.getReader()
  const t0 = Date.now()
  ctrl.enqueue(enc.encode(": keepalive data: ")) // 注释行尾恰为 data:（旧 carry+^ 会伪续期）
  setTimeout(() => ctrl.enqueue(enc.encode("more\n\n")), 50) // 纯注释续段
  let errored = null
  try {
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  } catch (e) {
    errored = e
  }
  const elapsed = Date.now() - t0
  assert.ok(errored && /空闲超时/.test(errored.message), "无真实 data: 帧须空闲超时")
  assert.ok(elapsed < 120, `注释不得伪续期，应 ~80ms 超时，实际 ${elapsed}ms`)
})

test("makeCheckin：②领奖中途抛错不阻断剩余 claimable（第十三轮 P1）", async () => {
  const j = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) })
  const claimCalls = []
  configureFetch(async (url, init) => {
    const u = String(url)
    if (u.includes("/api/user/checkin/status")) return j({ success: true, data: { checked_in_today: true, cycle_day: 5, user_level: 0 } })
    if (u.includes("/api/user/daily_tasks/status")) return j({ success: true, data: { tasks: [
      { task_type: "daily_ai_1", title: "任务1", status: "claimable", progress: 1, target: 1 },
      { task_type: "daily_ai_5", title: "任务5", status: "claimable", progress: 5, target: 5 },
      { task_type: "daily_ai_9", title: "任务9", status: "claimable", progress: 9, target: 9 },
    ] } })
    if (u.includes("/api/user/daily_tasks/claim")) {
      const tt = JSON.parse(init.body).task_type
      claimCalls.push(tt)
      if (tt === "daily_ai_5") throw new Error("502 瞬时故障")
      return j({ success: true, data: { reward: 500000 } }) // 100 灵石
    }
    return j({ success: true, data: {} })
  })
  const hook = makeCheckin({ PROVIDER: "aipy" }, { backup: () => {} })
  const r = await hook(async () => ({ type: "oauth", accountToken: "tok", uid: "u1", key: "sk-x" }), {}, {})
  assert.ok(claimCalls.includes("daily_ai_9"), "ai_5 抛错后 ai_9 仍须尝试（旧代码整块穿出）")
  assert.equal(r.credit, 200, "ai_1+ai_9 各 100 灵石都到账")
  assert.equal(r.outcome, "claimed")
  assert.match(r.message, /领取异常/, "ai_5 抛错须记原因")
})

// ── 第十四轮（1.1.13）─────────────────────────────────────────────────────

test("usageWindow：balance/used 坏值（null/空串/布尔/数组）构造即抛，不被 Number 骗成 0（第十四轮 P2）", () => {
  for (const v of [null, "", false, " ", []]) {
    assert.throws(() => usageWindow({ name: "w", balance: v }), QuotaShapeError, `balance=${JSON.stringify(v)} 应抛`)
    assert.throws(() => usageWindow({ name: "u", used: v }), QuotaShapeError, `used=${JSON.stringify(v)} 应抛`)
  }
  assert.equal(usageWindow({ name: "w", balance: 100 }).balance, 100)
  assert.equal(usageWindow({ name: "u", used: 0 }).used, 0, "真 0 仍合法")
})

test("runRemoteTask：SSE 顶层 code 信封 / 空 choices 也判败（与非 SSE 同口径）（第十四轮 P2）", async () => {
  const sse = (b) => new Response(b, { status: 200, headers: { "content-type": "text/event-stream" } })
  const code = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => sse('data: {"code":500,"message":"insufficient quota"}\n\n') })
  assert.equal(code.ok, false, "SSE 顶层 code:500 须判败")
  const empty = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => sse('data: {"choices":[]}\n\n') })
  assert.equal(empty.ok, false, "SSE 空 choices 无 usage 须判败")
  const okSse = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => sse('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n') })
  assert.equal(okSse.ok, true, "正常 SSE 仍成功")
})

test("makeModels：并发冷启动单飞，pricing 与 /v1/models 各只拉一次（第十四轮 P2）", async () => {
  let pricingCalls = 0
  let modelCalls = 0
  const m = makeModels(ctx, {
    loadPricing: async () => { pricingCalls++; await new Promise((r) => setTimeout(r, 20)); return new Map() },
    readModels: async () => { modelCalls++; return [{ id: "aipy-fast", name: "AiPy Fast" }] },
  })
  const auth = { key: "k-concurrent-cold" }
  const [a, b] = await Promise.all([m("aipy", { auth }), m("aipy", { auth })])
  assert.equal(pricingCalls, 1, "并发共享同一次 pricing")
  assert.equal(modelCalls, 1, "并发共享同一次 /v1/models（旧代码各拉一次）")
  assert.ok(a["aipy-fast"])
  assert.ok(b["aipy-fast"])
})

test("readNewestBackup：缺 backedUpAt 回退 mtime，取最新而非字典序首个（第十四轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const dir = join(home, ".cache", "magpie")
    mkdirSync(dir, { recursive: true })
    const fA = join(dir, "aipy-auth-1.json")
    const fZ = join(dir, "aipy-auth-9.json")
    writeFileSync(fA, JSON.stringify({ apiKey: "OLD", uid: "1" }))
    writeFileSync(fZ, JSON.stringify({ apiKey: "NEW", uid: "9" }))
    utimesSync(fA, new Date(1000000), new Date(1000000)) // 字典序在前但 mtime 旧
    utimesSync(fZ, new Date(2000000), new Date(2000000)) // 字典序在后但 mtime 新
    assert.equal(readNewestBackup(dir).apiKey, "NEW", "应取 mtime 最新的 NEW，不是字典序首个 OLD")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("saveGroup 不把账号组写进 default，defaultGroup 只给客户端身份（第十四轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    saveGroup({ uid: "999", accountId: "acc9", affCode: "AFF" })
    const all = readGroups()
    assert.equal(all.accounts["999"].uid, "999")
    assert.ok(!all.default || (!all.default.uid && !all.default.accountId), "saveGroup 不得把账号身份写进 default（旧代码会）")
    const d = defaultGroup()
    assert.equal(d.uid, "", "defaultGroup 只给客户端身份")
    assert.equal(d.accountId, "")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("codeFromLocation：大写 AIPY-PRO://OAUTH 也取 code（与粘贴回退同口径）（第十四轮 P2）", () => {
  assert.equal(codeFromLocation("AIPY-PRO://OAUTH?code=abc123&site=cn"), "abc123")
  assert.equal(codeFromLocation("aipy-pro://oauth?code=xyz"), "xyz")
  assert.throws(() => codeFromLocation("https://evil.com?code=x"), /不是 aipy-pro/)
})

// ── 第十五轮（1.1.14）─────────────────────────────────────────────────────

test("fileOf：account 含 Windows 非法字符（掩码手机号 *）被 sanitize，PKCE 能落盘（第十五轮 P1）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const f = fileOf("oauth-pkce", { siteId: "aipy", account: "138****0000" })
    assert.ok(!/[<>:"/\\|?*]/.test(basename(f)), "文件名不得含 Windows 非法字符")
    assert.equal(writeJson(f, { verifier: "v", challenge: "c" }), true, "旧代码 * 非法 → writeJson 恒 false")
    assert.equal(readJson(f, null).verifier, "v", "verifier 必须能落盘读回")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("usageWindow：amount/limit/span 坏值构造即抛（hasNum 同族补齐）（第十五轮 P2）", () => {
  assert.throws(() => usageWindow({ name: "n", used: 0, amount: null, limit: 100 }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "n", used: 0, amount: 10, limit: true }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "n", used: 0, amount: false, limit: 100 }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "n", used: 0, span: [18000] }), QuotaShapeError)
  assert.equal(usageWindow({ name: "n", used: 0, amount: 10, limit: 100 }).limit, 100, "正常成对仍合法")
  assert.equal(usageWindow({ name: "n", used: 0, span: 18000 }).span, 18000)
})

test("usageWindow：钱包型给 limit / aside 也抛（注释明言不写却只拦了 used）（第十五轮 P2）", () => {
  assert.throws(() => usageWindow({ name: "w", balance: 5, limit: 100 }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "w", balance: 5, aside: true }), QuotaShapeError)
  assert.equal(usageWindow({ name: "w", balance: 5 }).balance, 5, "纯钱包仍合法")
})

test("readGroups / readAccountCodes：数组形坏文件被排除，不当对象收（第十五轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const dir = join(home, ".cache", "magpie")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "trustoken-header-groups.json"), "[]")
    writeFileSync(join(dir, "trustoken-invite-codes.json"), "[]")
    assert.deepEqual(readGroups(), { accounts: {} }, "数组坏文件 → 归一对象（accounts 形状守卫），saveGroup 才不会整组丢失")
    assert.deepEqual(readAccountCodes(), {}, "数组坏文件 → 空对象")
    saveGroup({ uid: "999", accountId: "a9" })
    assert.equal(readGroups().accounts["999"].uid, "999", "排除数组后 saveGroup 正常落盘")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("contextOf：features.limit.context:true 不被 Number 骗成 1 token（第十五轮 P2）", () => {
  assert.notEqual(contextOf({ id: "x", features: { limit: { context: true } } }), 1, "true → 1 是错的")
  assert.equal(contextOf({ id: "x", features: { limit: { context: true } } }), 1_000_000, "坏值退静态默认")
  assert.equal(contextOf({ id: "x", features: { limit: { context: 128_000 } } }), 128_000, "真数字仍取")
})

test("daysToNextLevel / levelText：非连续等级（跳级）不误报满级（第十五轮 P2）", () => {
  const rows = [{ level: 0, threshold: 0 }, { level: 2, threshold: 300 }]
  assert.equal(daysToNextLevel(10, rows), 290, "lv2 尚在，差 290 天，不是 null")
  const txt = levelText(10, rows)
  assert.ok(!/已满级/.test(txt), "跳级不能谎报满级")
  assert.match(txt, /还差 290 天/)
  assert.equal(daysToNextLevel(300, rows), null, "门槛都过了才满级")
})

test("freeLine：level:null 不谎报凡人（hasNum 守卫）（第十五轮 P2）", () => {
  const line = freeLine({ checkedIn: true, cycleDay: 5, level: null, tasks: [] })
  assert.ok(!/凡人/.test(line), "厂商没报等级（null）不能谎报凡人")
  assert.match(line, /今日已签/)
  assert.match(freeLine({ checkedIn: false, cycleDay: 5, level: 0, tasks: [] }), /凡人/, "真 0 级仍显示凡人")
})

test("makeLoader：晚到 errored body 的 cancel 拒绝被吞，不触发 unhandledRejection（第十五轮 P2）", async () => {
  const seen = []
  const onUnhandled = (e) => seen.push(String(e?.message ?? e))
  process.on("unhandledRejection", onUnhandled)
  try {
    let resolveLate
    const late = new Promise((r) => { resolveLate = r })
    const loader = makeLoader(ctx, { ttfbMs: 20, fetchImpl: () => late })
    const l = await loader(async () => ({ key: "k" }))
    const res = await l.fetch("http://x/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(res.status, 504)
    const stream = new ReadableStream({ start(c) { c.error(new Error("late-boom")) } })
    resolveLate(new Response(stream, { status: 200 }))
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(seen.filter((s) => s.includes("late-boom")).length, 0, "errored body cancel 的拒绝必须被吞")
  } finally {
    process.removeListener("unhandledRejection", onUnhandled)
  }
})

test("手机号登录粘贴回退：callback 接 {signal}，已取消零网络返回 failed（第十五轮 P2）", async () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  const calls = []
  configureFetch(async (url) => { calls.push(String(url)); return jsonRes(200, { success: true, data: {} }) })
  try {
    const methods = makeMethods(ctx, { launchWindow: async () => { throw new Error("no browser") } })
    const auth = await methods[1].authorize({ phone: "13800138000" })
    assert.equal(auth.opened, false, "浏览器起不来 → 粘贴回退")
    const out = await auth.callback("aipy-pro://oauth?code=abc", { signal: AbortSignal.abort() })
    assert.equal(out.type, "failed")
    assert.match(out.error, /登录已取消/)
    assert.equal(calls.length, 0, "取消后粘贴回退也不能发任何请求（旧代码发 4 个）")
  } finally {
    process.env.USERPROFILE = old
  }
})

// ── 第十六轮（1.1.15）─────────────────────────────────────────────────────

test("runRemoteTask：非 SSE 上下文过长 code:0 信封判败（TOO_LONG 排除，与 SSE/relay 对齐）（第十六轮 P2）", async () => {
  const r = await runRemoteTask({ apiKey: "k", model: "m", fetchImpl: async () => jsonRes(200, { error: { code: "0", message: "maximum context length exceeded" } }) })
  assert.equal(r.ok, false, "上下文过长不该当成功（attempted 虚增 → stalled 封死）")
})

test("makeLoader：fetchImpl 同步抛错也清 timer/listener，不触发 unhandledRejection（第十六轮 P2）", async () => {
  const seen = []
  const onUnhandled = (e) => seen.push(String(e?.message ?? e))
  process.on("unhandledRejection", onUnhandled)
  try {
    const loader = makeLoader(ctx, { ttfbMs: 80, fetchImpl: () => { throw new Error("sync boom") } })
    const l = await loader(async () => ({ key: "k" }))
    await assert.rejects(l.fetch("http://x/v1/chat/completions", { method: "POST", body: "{}" }), /sync boom/)
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(seen.filter((s) => s.includes("ttfb_timeout")).length, 0, "同步抛错后 ttfb 定时器必须被清，不能晚拒绝")
  } finally {
    process.removeListener("unhandledRejection", onUnhandled)
  }
})

test("makeCheckin：settle 等待中被取消 + 零领取 → outcome failed 不孤儿化（第十六轮 P1）", async (t) => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  configureFetch(async (url) => {
    const u = String(url)
    if (u.includes("/api/user/checkin/status")) return jsonRes(200, { success: true, data: { checked_in_today: true, cycle_day: 3, user_level: 0 } })
    if (u.includes("/api/user/daily_tasks/status")) return jsonRes(200, { success: true, data: { tasks: [{ task_type: "daily_ai_1", title: "T", status: "in_progress", progress: 1, target: 1 }] } })
    if (u.includes("/api/user/self")) return jsonRes(200, { success: true, data: { id: 1, quota: 100 } })
    return jsonRes(200, { success: true, data: {} })
  })
  try {
    const ac = new AbortController()
    const hook = makeCheckin({ PROVIDER: "aipy" }, { backup: () => {} })
    const p = hook(async () => ({ type: "oauth", accountToken: "tok", uid: "u-cancel", key: "sk-x" }), {}, { signal: ac.signal })
    for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1000) }
    ac.abort(new Error("user_cancel"))
    for (let i = 0; i < 4; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1000) }
    await new Promise((r) => setImmediate(r))
    const r = await p
    assert.equal(r.outcome, "failed", "取消+零领取必须 failed 让宿主当天重试，不能 done 孤儿化（旧代码落 done）")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("fetchOAuthCode：非302/302 都 cancel 响应体，不泄漏连接（第十六轮 P2）", async () => {
  let cancelled = 0
  const mkRes = (status, headers) => new Response(new ReadableStream({ cancel() { cancelled++ } }), { status, headers })
  configureFetch(async () => mkRes(200, {}))
  await assert.rejects(fetchOAuthCode({ challenge: "c", sessionCookie: "s" }), /期望 302/)
  assert.ok(cancelled >= 1, "非302 throw 前必须 cancel body")
  cancelled = 0
  configureFetch(async () => mkRes(302, { location: "aipy-pro://oauth?code=abc" }))
  const code = await fetchOAuthCode({ challenge: "c", sessionCookie: "s" })
  assert.equal(code, "abc")
  assert.ok(cancelled >= 1, "302 成功路径也必须 cancel body")
})

// ── 第十七轮（1.1.16）─────────────────────────────────────────────────────

test("usage：user_level 缺失/布尔不谎报等级（hasNum 守卫 extra 段）（第十七轮 P2）", async () => {
  const levels = [{ level: 0, threshold: 0 }, { level: 1, threshold: 30 }]
  const mk = (user_level) => makeUsage(ctx, {
    fetchSelf: async () => ({ quota: 5000000, used_quota: 100 }),
    fetchCheckin: async () => ({ checked_in_today: true, cycle_day: 3, user_level }),
    fetchTasks: async () => [],
    loadLevels: async () => levels,
  })
  const auth = (u) => async () => ({ type: "oauth", accountToken: "t-" + u, uid: "1" })
  const miss = await mk(undefined)(auth("miss"))
  assert.ok(!/等级/.test(miss.windows[0].display), "缺 user_level 不拼等级段（旧代码谎报凡人）")
  const bool = await mk(true)(auth("bool"))
  assert.ok(!/等级/.test(bool.windows[0].display), "user_level:true 不谎报筑基")
  const ok = await mk(1)(auth("ok"))
  assert.match(ok.windows[0].display, /等级/, "真数字仍显示等级")
})

test("daily.mjs：quota 缺字段显示未知、坏值不显示 NaN（第十七轮 P2）", () => {
  const home = mkTmp()
  const log = join(home, "req.log")
  writeFileSync(log, "")
  const daily = join(import.meta.dirname, "..", "scripts", "daily.mjs")
  const stub = pathToFileURL(join(import.meta.dirname, "fixtures", "daily-stub.mjs")).href
  const run = (self) => spawnSync(process.execPath, ["--import", stub, daily, "--dry-run", "--token", "tok"], {
    env: { ...process.env, USERPROFILE: home, AIPY_TEST_LOG: log, AIPY_TEST_SELF: JSON.stringify(self) },
    encoding: "utf8", timeout: 30_000,
  })
  const miss = run({ id: 1, username: "13800000000", used_quota: 100 })
  assert.match(miss.stdout, /灵石：未知/, "缺 quota 显示未知，不谎报 0.00")
  const bad = run({ id: 1, username: "13800000000", quota: "abc", used_quota: 100 })
  assert.ok(!/NaN/.test(bad.stdout), "坏 quota 不显示 NaN")
  assert.match(bad.stdout, /灵石：未知/)
  const ok = run({ id: 1, username: "13800000000", quota: 5000000, used_quota: 100 })
  assert.match(ok.stdout, /灵石：1000\.00/, "真 quota 正常换算")
})

test("backupAuth：uid 含 Windows 非法字符被 sanitize，备份能落盘可恢复（第十七轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    backupAuth("138****0000", { apiKey: "sk-x", uid: "138****0000", access: "at" })
    const r = readNewestBackup()
    assert.ok(r, "掩码手机号 uid 备份必须落盘（旧代码 * 非法 writeJson 恒 false）")
    assert.equal(r.apiKey, "sk-x")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("defaultGroup：坏文件 default:[] 不被当合法默认组，重建客户端身份（第十七轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const dir = join(home, ".cache", "magpie")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "trustoken-header-groups.json"), JSON.stringify({ default: [] }))
    const d = defaultGroup()
    assert.ok(!Array.isArray(d), "default:[] 不能被当合法组返回（旧代码 headers 静默丢失且永不重建）")
    assert.equal(d.uid, "", "重建客户端身份组")
    assert.ok(d.version, "带客户端身份字段")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("makeCheckin：user_level 缺失/布尔不谎报等级（hasNum 守卫消息段）（第十七轮 P2）", async (t) => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  configureFetch(async (url) => {
    const u = String(url)
    if (u.includes("/api/user/checkin/status")) return jsonRes(200, { success: true, data: { checked_in_today: true, cycle_day: 3 } })
    if (u.includes("/api/user/daily_tasks/status")) return jsonRes(200, { success: true, data: { tasks: [] } })
    if (u.includes("/api/user/self")) return jsonRes(200, { success: true, data: { id: 1, quota: 100 } })
    return jsonRes(200, { success: true, data: {} })
  })
  try {
    const hook = makeCheckin({ PROVIDER: "aipy" }, { backup: () => {} })
    const p = hook(async () => ({ type: "oauth", accountToken: "tok", uid: "u-lvl", key: "sk-x" }), {}, {})
    for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1000) }
    await new Promise((r) => setImmediate(r))
    const r = await p
    assert.ok(!/凡人/.test(r.message), "缺 user_level 不谎报凡人（旧代码 levelName(undefined)=凡人）")
    assert.match(r.message, /今天已签到（本轮第 3 天）/)
  } finally {
    process.env.USERPROFILE = old
  }
})

// ── 第十八轮（1.1.17）─────────────────────────────────────────────────────

test("freeLine：cycleDay 布尔/数组不谎报已签天数（hasNum 守卫 + Number 内插）（第十八轮 P2）", () => {
  assert.ok(!/已签/.test(freeLine({ checkedIn: false, cycleDay: true, level: 0, tasks: [] })), "true 不能显示已签 true 天")
  assert.ok(!/已签/.test(freeLine({ checkedIn: false, cycleDay: ["3"], level: 0, tasks: [] })), "数组不能穿透")
  assert.match(freeLine({ checkedIn: false, cycleDay: 5, level: 0, tasks: [] }), /已签 5 天/, "真数字仍显示")
})

test("makeModels：pricing 同步抛错不毒化 inflight，恢复后第二次调用成功（第十八轮 P2）", async () => {
  let throwSync = true
  let calls = 0
  const m = makeModels(ctx, {
    loadPricing: () => { if (throwSync) throw new Error("sync price boom"); return Promise.resolve(new Map()) },
    readModels: async () => { calls++; return [{ id: "qwen3.8-flash" }] },
  })
  const auth = { key: "sk-poison" }
  await assert.rejects(m({}, { auth }), /sync price boom/)
  throwSync = false
  const r = await m({}, { auth })
  assert.ok(r, "inflight 已清，pricing 恢复后第二次调用成功（旧代码永久拿拒绝 p）")
  assert.ok(calls >= 1, "readModels 被重新调用，不是只调 1 次")
})

test("pickGroup：accounts 含 null 条目不抛 TypeError，回退默认组（第十八轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const dir = join(home, ".cache", "magpie")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "trustoken-header-groups.json"), JSON.stringify({ accounts: { "123": null } }))
    writeFileSync(join(dir, "trustoken-invite.json"), JSON.stringify({ code: "ROLL" }))
    let g
    assert.doesNotThrow(() => { g = pickGroup() }, "null 条目不能炸掉手机号/浏览器登录")
    assert.ok(g && typeof g === "object" && !Array.isArray(g), "回退客户端身份默认组")
  } finally {
    process.env.USERPROFILE = old
  }
})

test("saveGroup：坏文件 accounts:[] 归一成对象，不撑稀疏数组、不丢组（第十八轮 P2）", () => {
  const home = mkTmp()
  const old = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const dir = join(home, ".cache", "magpie")
    mkdirSync(dir, { recursive: true })
    const f = join(dir, "trustoken-header-groups.json")
    writeFileSync(f, JSON.stringify({ accounts: [] }))
    saveGroup({ uid: "123", accountId: "a123" })
    const saved = JSON.parse(readFileSync(f, "utf8"))
    assert.ok(!Array.isArray(saved.accounts), "accounts 不能是稀疏数组（旧代码撑成 124 元素）")
    assert.equal(saved.accounts["123"].uid, "123", "数字 uid 组正常落盘")
    saveGroup({ uid: "wechat_abc", accountId: "aw" })
    const saved2 = JSON.parse(readFileSync(f, "utf8"))
    assert.equal(saved2.accounts["wechat_abc"].uid, "wechat_abc", "非数字 uid 组不被静默丢弃")
  } finally {
    process.env.USERPROFILE = old
  }
})

// ── 第十九轮（1.1.18）─────────────────────────────────────────────────────

test("winBrowserCandidatePaths：env 缺 ProgramFiles 回退路径带根反斜杠，非驱动器相对（第十九轮 P2）", () => {
  const paths = winBrowserCandidatePaths({})
  const chrome = paths.find((p) => p.name === "Chrome" && p.path.includes("Google"))
  assert.ok(chrome, "应有 Chrome 候选")
  assert.ok(/^C:\\/.test(chrome.path), `回退路径必须以 C:\\ 开头（旧代码 C:Program Files 是驱动器相对）：${chrome.path}`)
  const edge = paths.find((p) => p.name === "Edge")
  assert.ok(/^C:\\/.test(edge.path), "Edge 回退同样带根反斜杠")
})

test("ensureApiKey：>100 令牌时无限制令牌在第 2 页也能复用，不每次新建（第十九轮 P2）", async () => {
  const gets = []
  let posts = 0
  const restricted = Array.from({ length: 100 }, (_, i) => ({ status: 1, key: `sk-r${i}`, unlimited_quota: true, model_limits_enabled: true, allow_ips: "", expired_time: -1 }))
  configureFetch(async (url, init = {}) => {
    const u = String(url)
    if ((init.method || "GET") === "POST") { posts++; return jsonRes(200, { success: true, data: { key: "sk-new" } }) }
    gets.push(u)
    if (u.includes("p=0")) return jsonRes(200, { success: true, data: restricted })
    if (u.includes("p=1")) return jsonRes(200, { success: true, data: [{ status: 1, key: "sk-page2", unlimited_quota: true, model_limits_enabled: false, allow_ips: "", expired_time: -1 }] })
    return jsonRes(200, { success: true, data: [] })
  })
  const key = await ensureApiKey("tok", 1)
  assert.equal(key, "sk-page2", "第 2 页的无限制令牌必须被复用")
  assert.equal(posts, 0, "找到可复用令牌就不新建（旧代码只拉第一页 → 每次新建）")
  assert.ok(gets.some((u) => u.includes("p=1")), "必须翻到第 2 页")
})

// ── 第十九轮：全面自检修复 + 效率优化回归 ──────────────────────────────
test("outputOf：实查上游 features.limit.output；坏值返回 0 不猜", () => {
  assert.equal(outputOf({ features: { limit: { output: 131072 } } }), 131072)
  assert.equal(outputOf({ features: { limit: { output: 943718 } } }), 943718)
  assert.equal(outputOf({ features: { limit: { output: true } } }), 0, "布尔不被 Number 骗")
  assert.equal(outputOf({ features: { limit: { output: -1 } } }), 0)
  assert.equal(outputOf({ features: { limit: { output: " 65536 " } } }), 65536, "空白数字串合法")
})
test("modelEntry/entryFor：output 实查值进 limit.output，缺值退保守公式", () => {
  const m = entryFor("qwen3.8-flash", "Qwen 3.8 Flash", false, { context: 131072, output: 131072 })
  assert.equal(m.limit.context, 131072)
  assert.equal(m.limit.output, 131072, "不再写死 384000（旧代码超 2.9×）")
  const fallback = entryFor("x", "X", false, { context: 256000 })
  assert.equal(fallback.limit.output, 256000, "无实查值退 Math.min(384000,context)")
})
test("静态表不放已下架 id；保留价格表确实存在的 kimi-k3.1-pro/hy4-flash", () => {
  const ids = Object.keys(offlineCatalog(null))
  for (const dead of ["kimi/kimi-k3", "hy3", "hy4-preview"]) assert.ok(!ids.includes(dead), `${dead} 已不在价格表，必须移除`)
  for (const live of ["kimi-k3.1-pro", "hy4-flash"]) assert.ok(ids.includes(live), `${live} 必须保留`)
})
test("429 映射恒带 Retry-After，原生 429 头保留", async () => {
  const mapped = await normalizeUpstream(jsonRes(400, { error: { message: "请求频率限制 too many requests" } }))
  assert.equal(mapped.status, 429)
  assert.equal(mapped.headers.get("retry-after"), "1")
  const native = new Response("rate limit", { status: 429, headers: { "retry-after": "7" } })
  const out = await normalizeUpstream(native)
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "7", "原生头不被覆盖")
})
test("SSE 空闲看门狗默认 300s（长思考不被 120s 误杀）", () => {
  assert.equal(IDLE_MS, 300000)
})
test("config 默认路径同步读缓存，不发起联网（旧代码 await loadPricing 缓存过期吊 10s）", async () => {
  const cfg = {}
  // 用真默认路径（无 deps.loadPricing）：它只能同步读 readPricingCache，绝不 fetch。
  const started = Date.now()
  await makeConfig(ctx)(cfg)
  assert.ok(Date.now() - started < 200, "config 必须瞬时完成，不等待网络")
  assert.ok(Object.keys(cfg.provider.aipy.models).length > 0)
})

// ── 第二十轮：可完善功能（tools + actions + 文案 + same） ──────────────
test("usageErrorText：已知错误类转中文指引且保留原文", () => {
  assert.match(usageErrorText(new Error("ETIMEDOUT")), /超时.*ETIMEDOUT/)
  assert.match(usageErrorText(new Error("fetch failed")), /网络.*fetch failed/)
  assert.match(usageErrorText(new Error("429 too many requests")), /限流.*429/)
  assert.equal(usageErrorText(new Error("weird upstream text")), "weird upstream text")
})
test("usage actions：cardActions=true 才声明；声明只含 id/label/confirm，url 由 auth.action 返回（r22 死按钮修复）", async () => {
  const deps = { fetchSelf: async () => ({ quota: 10000 }), fetchCheckin: async () => ({}), fetchTasks: async () => [], loadLevels: async () => [] }
  const on = await makeUsage(ctx, { ...deps, cardActions: true })(async () => ({ type: "oauth", accountToken: "tok", uid: 1 }))
  assert.equal(on.actions.length, 1)
  assert.equal(on.actions[0].id, "open_checkin")
  assert.equal(on.actions[0].url, undefined, "url 写进声明会被宿主忽略成死按钮")
  assert.ok(on.actions[0].label && on.actions[0].confirm)
  const plugin = await indexInternal.buildPlugin(ctx)({}, {})
  const r = await plugin.auth.action(async () => ({}), "aipy", { id: "open_checkin" })
  assert.ok(r.url.startsWith("https://"))
  const unknown = await plugin.auth.action(async () => ({}), "aipy", { id: "nope" })
  assert.ok(unknown.message && !unknown.url)
  const off = await makeUsage(ctx, { ...deps })(async () => ({ type: "oauth", accountToken: "tok2", uid: 2 }))
  assert.equal(off.actions, undefined)
})
test("auth.same()：按 uid/accountId/key 去重，空值不算同号", async () => {
  const plugin = await indexInternal.buildPlugin(ctx)({}, {})
  assert.equal(plugin.auth.same({ uid: 1 }, { uid: "1" }), true)
  assert.equal(plugin.auth.same({ accountId: "wechat_x" }, { accountId: "wechat_x", uid: 9 }), true)
  assert.equal(plugin.auth.same({ key: "sk-a" }, { key: "sk-a" }), true)
  assert.equal(plugin.auth.same({ uid: 1 }, { uid: 2 }), false)
  assert.equal(plugin.auth.same({}, {}), false)
})
test("api 四个原死接口接受 opts.signal（tools 55s 限时透传）", async () => {
  const src = readFileSync(new URL("../src/api.mjs", import.meta.url), "utf8")
  for (const name of ["fetchSiteStatus", "fetchRegisterReward", "fetchInvitations", "submitActivityApplication"]) {
    const line = src.split("\n").find((l) => l.startsWith(`export async function ${name}(`))
    assert.ok(line && /opts = \{\}/.test(line), `${name} must accept opts`)
  }
})

// ── 第二十二轮：插件本体自检修复 ──────────────────────────────────────
test("toIso：数字字符串时间戳（秒/毫秒）不再抛掉整条窗口", async () => {
  const { toIso } = await import("../src/quota.mjs")
  assert.equal(toIso("1798732800"), new Date(1798732800 * 1000).toISOString())
  assert.equal(toIso("1798732800000"), new Date(1798732800000).toISOString())
  assert.equal(toIso(" 1798732800 "), new Date(1798732800 * 1000).toISOString())
})
test("codeFromLocation：裸 + 不被解码成空格（base64 code 防御）", async () => {
  const { codeFromLocation } = await import("../src/oauth.mjs")
  assert.equal(codeFromLocation("aipy-pro://oauth?code=ab+cd/ef==&site=cn"), "ab+cd/ef==")
  assert.equal(codeFromLocation("aipy-pro://oauth?code=ab%2Bcd"), "ab+cd")
  assert.equal(codeFromLocation("AIPY-PRO://OAUTH?code=x-y_z"), "x-y_z")
})
test("usageErrorText：Invalid model 不误判成令牌失效；真鉴权失败仍识别", () => {
  assert.equal(usageErrorText(new Error("Invalid model name")), "Invalid model name")
  assert.match(usageErrorText(new Error("HTTP 401")), /重新登录/)
  assert.match(usageErrorText(new Error("invalid token")), /重新登录/)
  assert.match(usageErrorText(new Error("access token 无效")), /重新登录/)
})
test("rollInvite：外部取消信号合并进 fetch（宿主取消不再多挂 6 秒）", async () => {
  const src = readFileSync(new URL("../src/invite.mjs", import.meta.url), "utf8")
  assert.match(src, /rollInvite\(auth, \{ roll = true, signal \}/)
  assert.match(src, /AbortSignal\.any\(\[timeout, signal\]\)/)
  const chk = readFileSync(new URL("../src/hooks/checkin.mjs", import.meta.url), "utf8")
  assert.match(chk, /rollInvite\(auth, \{ signal \}\)/)
})
test("inviteToUse：死参数 locked 已移除", async () => {
  const src = readFileSync(new URL("../src/invite.mjs", import.meta.url), "utf8")
  assert.match(src, /export function inviteToUse\(\)/)
})

// ── 第二十三轮：登录链取消迟滞（r22 同族漏网） ────────────────────────
test("登录链 rollInvite 两处均透传 signal（取消即中断，不再写邀请码缓存）", async () => {
  const src = readFileSync(new URL("../src/hooks/methods.mjs", import.meta.url), "utf8")
  const calls = src.split("\n").filter((l) => l.includes("await rollInvite("))
  assert.equal(calls.length, 2, "登录链恰两处 rollInvite（completeSignIn + localLogin）")
  for (const l of calls) assert.match(l, /signal/, `rollInvite 必须带 signal：${l.trim().slice(0, 80)}`)
})
test("rollInvite：已取消的 signal 进去即返回空串、不发请求不写缓存", async () => {
  const { rollInvite } = await import("../src/invite.mjs")
  const ctl = new AbortController()
  ctl.abort()
  const code = await rollInvite({ accountToken: "tok", uid: "1" }, { signal: ctl.signal })
  assert.equal(code, "")
})

// ── 第二十四轮：waitForLogin 轮询取消迟滞（r22/r23 同族最后一处） ─────
test("waitForLogin：轮询 sleep 响应取消信号（取消即醒，不再多挂 1.5s）", async () => {
  const src = readFileSync(new URL("../src/browser-login.mjs", import.meta.url), "utf8")
  assert.match(src, /const sleep = \(ms, signal\)/, "sleep 必须接受 signal")
  assert.match(src, /await sleep\(1500, signal\)/, "waitForLogin 轮询必须透传 signal")
  assert.match(src, /signal\?\.addEventListener\?\.\("abort", onAbort/, "abort 监听提前唤醒")
  // 其余 sleep 调用点（rmSync 重试）不传 signal，行为不变
  assert.ok(src.includes("await sleep(300)"), "重试 sleep 保持原样")
})

// ── 第二十五轮：ensureApiKey 只复用永久令牌 ───────────────────────────
test("isPermanentUnrestricted：带到期时间的未过期令牌不复用（apiKey 永久假设）", async () => {
  const { isPermanentUnrestricted } = await import("../src/api.mjs")
  const base = { unlimited_quota: true, model_limits_enabled: false, allow_ips: "" }
  const nowSec = Date.now() / 1000
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: -1 }), true, "永不过期 ✓")
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: null }), true, "缺字段按永久 ✓")
  assert.equal(isPermanentUnrestricted({ ...base }), true)
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: nowSec + 3600 }), false, "1 小时后到期的临时令牌必须拒收（旧代码会复用 → 1 小时后模型调用静默全死）")
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: nowSec - 10 }), false, "已过期 ✗")
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: -1, model_limits_enabled: true }), false, "限模型 ✗")
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: -1, allow_ips: "1.2.3.4" }), false, "限 IP ✗")
  assert.equal(isPermanentUnrestricted({ ...base, expired_time: -1, unlimited_quota: false }), false, "有限额度 ✗")
})
test("ensureApiKey：复用判据走 isPermanentUnrestricted（不再接受未过期临时令牌）", async () => {
  const src = readFileSync(new URL("../src/api.mjs", import.meta.url), "utf8")
  assert.match(src, /live\.find\(isPermanentUnrestricted\)/)
  assert.ok(!src.includes("Number(t.expired_time) > nowSec"), "旧的「未过期即可」分支必须移除")
})

// ── 第二十六轮：README 与实现的文档漂移 ───────────────────────────────
test("README：四种登录（含从备份恢复）且无 FFFD；邀请奖励与实测口径一致", async () => {
  const doc = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  assert.ok(doc.includes("四种登录"), "登录入口是四条（methods 恒定四条），README 不能写三种")
  assert.ok(doc.includes("从备份恢复账号"), "第四条入口必须在 README 有行")
  assert.ok(!doc.includes("三种登录") && !doc.includes("三个入口"), "旧口径必须清除")
  assert.ok(doc.includes("1,000 灵石 / 人"), "邀请人奖励实测 quota_for_inviter=5,000,000=1000 灵石，不是 500")
  assert.equal([...doc].filter((c) => c === "\uFFFD").length, 0, "README 不得含替换符")
})

// ── 第二十七轮：站点实名认证门槛（phone_bound）─────────────────────────
test("isPhoneBindGate：按被拒原话识别实名门槛，瞬时失败不误判", async () => {
  const { isPhoneBindGate } = await import("../src/hooks/checkin.mjs")
  assert.equal(isPhoneBindGate("根据相关实名认证规则，请先绑定手机号，绑定手机号后才可领取奖励"), true)
  assert.equal(isPhoneBindGate("请先绑定手机号"), true)
  assert.equal(isPhoneBindGate("实名认证未通过"), true)
  assert.equal(isPhoneBindGate("操作过于频繁，请稍后再试"), false)
  assert.equal(isPhoneBindGate("access token 无效"), false)
  assert.equal(isPhoneBindGate(""), false)
  assert.equal(isPhoneBindGate(null), false)
  assert.equal(isPhoneBindGate(undefined), false)
})
test("freeLine：phone_bound=false 时不再谎报「N 个任务奖励可领」，改说门槛", async () => {
  const { freeLine } = await import("../src/hooks/usage.mjs")
  const gated = freeLine({ checkedIn: false, cycleDay: 0, level: 0, tasks: [{ status: "claimable" }, { status: "claimable" }], phoneBound: false })
  assert.match(gated, /需绑定手机号才可领奖励/)
  assert.ok(!gated.includes("任务奖励可领"), "门槛下「可领」是误导")
  const normal = freeLine({ checkedIn: false, cycleDay: 0, level: 0, tasks: [{ status: "claimable" }], phoneBound: true })
  assert.match(normal, /1 个任务奖励可领/)
  const legacy = freeLine({ checkedIn: false, cycleDay: 0, level: 0, tasks: [{ status: "claimable" }] })
  assert.match(legacy, /1 个任务奖励可领/, "字段缺省（旧响应）行为不变")
})
test("checkin 钩子：实名门槛接线完整（状态预检 / POST 兜底 / 停领 / 跳过补任务 / ineligible+until）", async () => {
  const src = readFileSync(new URL("../src/hooks/checkin.mjs", import.meta.url), "utf8")
  assert.match(src, /st\?\.phone_bound === false/, "状态表预检，不发注定被拒的 POST")
  assert.ok((src.match(/isPhoneBindGate\(r\?\.message\)/g) || []).length >= 2, "签到与领奖两条 POST 失败都要兜底识别")
  assert.match(src, /if \(phoneBind\) break/, "门槛确认后停止剩余领取")
  assert.match(src, /\(gaps\.length \|\| hasSettling\(tasks\)\) && !phoneBind/, "门槛下跳过补任务与 settle")
  assert.match(src, /phoneBind \? "ineligible"/, "outcome 矩阵：账号状态门槛 → ineligible")
  assert.match(src, /captcha \|\| phoneBind \? nextBeijing8\(\) : !windowOpen \? \(gateUntil \|\| nextBeijing8\(\)\)/, "until 次日再试（保护期按剩余秒数）")
  const daily = readFileSync(new URL("../scripts/daily.mjs", import.meta.url), "utf8")
  assert.match(daily, /st\?\.phone_bound === false/, "daily 脚本同口径预检")
  assert.match(daily, /isPhoneBindGate\(r\?\.message\)/, "daily 领取失败同口径分类")
})
test("文档死链清除：仓库不再引用不存在的 docs/internals.md；NOTICE 四条入口", async () => {
  for (const f of ["src/ua.mjs", "src/oauth.mjs", "src/browser-login.mjs"]) {
    const t = readFileSync(new URL("../" + f, import.meta.url), "utf8")
    assert.ok(!t.includes("docs/internals.md"), f + " 不得引用仓库里不存在的文档")
  }
  const notice = readFileSync(new URL("../NOTICE.md", import.meta.url), "utf8")
  assert.ok(notice.includes("恒定四条入口集合"), "NOTICE 与四种登录同步")
})

// ── 第二十八轮：厂商状态表新字段采纳（window_open / blacklist / registration_gate） ──
test("windowOpenNow：厂商 window_open 权威，缺字段退回北京时间计算", async () => {
  const { windowOpenNow } = await import("../src/hooks/checkin.mjs")
  assert.equal(windowOpenNow({ window_open: true }, 3), true, "厂商说开就开（凌晨也算开）")
  assert.equal(windowOpenNow({ window_open: false }, 12), false, "厂商说关就关（正午也算关）")
  assert.equal(windowOpenNow({}, 12), true, "缺字段：窗口内")
  assert.equal(windowOpenNow({}, 3), false, "缺字段：窗口外")
  assert.equal(windowOpenNow(null, 21), true)
  assert.equal(windowOpenNow({ window_open: "yes" }, 3), false, "非布尔不采信，退回计算")
})
test("checkin/usage/daily：blacklist 与 registration_gate 接线完整", async () => {
  const src = readFileSync(new URL("../src/hooks/checkin.mjs", import.meta.url), "utf8")
  assert.match(src, /st\?\.registration_gate\?\.locked/, "保护期预检")
  assert.match(src, /gateUntil = secs > 0 \? Date\.now\(\) \+ secs \* 1000 : nextBeijing8\(\)/, "保护期按剩余秒数约重试")
  assert.match(src, /st\?\.blacklist\?\.frozen/, "黑名单如实报")
  assert.match(src, /windowOpenNow\(st\)/, "窗口判定走权威函数")
  const usage = readFileSync(new URL("../src/hooks/usage.mjs", import.meta.url), "utf8")
  assert.match(usage, /st\.blacklist\?\.frozen/, "卡片报黑名单")
  assert.match(usage, /st\.registration_gate\?\.locked/, "卡片报保护期")
  const daily = readFileSync(new URL("../scripts/daily.mjs", import.meta.url), "utf8")
  assert.match(daily, /windowOpenNow\(st\)/, "daily 窗口同口径")
  assert.match(daily, /st\?\.registration_gate\?\.locked/, "daily 保护期同口径")
})

// ── 第二十九轮：自愈备份（老导入号无备份，「从备份恢复」无物可找） ────────
test("backupAuth/readNewestBackup：临时目录回环——掩码 uid 落盘、最新备份胜出", async () => {
  const { backupAuth, readNewestBackup } = await import("../src/hooks/methods.mjs")
  const { mkdtempSync, rmSync, readdirSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "aipy-bk-"))
  try {
    backupAuth("138****0000", { apiKey: "k1", uid: "138****0000", username: "old" }, dir)
    await new Promise((r) => setTimeout(r, 20)) // 同毫秒 backedUpAt 打平时字典序首个胜出——真实备份相隔天级，测试需真实时差
    backupAuth("195965", { apiKey: "k2", uid: "195965", username: "new" }, dir)
    const files = readdirSync(dir)
    assert.ok(files.some((f) => f === "aipy-auth-138____0000.json"), "掩码 * 必须 sanitize 成 _（Windows 非法字符）")
    assert.ok(files.some((f) => f === "aipy-auth-195965.json"))
    const best = readNewestBackup(dir)
    assert.equal(best.uid, "195965", "backedUpAt 最新的胜出")
    assert.equal(best.apiKey, "k2")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test("checkin 钩子：每日自愈备份接线（老导入号不需重新登录即有备份）", async () => {
  const src = readFileSync(new URL("../src/hooks/checkin.mjs", import.meta.url), "utf8")
  assert.match(src, /import \{ backupAuth \} from "\.\/methods\.mjs"/)
  assert.match(src, /if \(uid && apiKey\) backup\(uid, auth\)/, "凭据齐全才补写")
  assert.match(src, /const backup = deps\.backup \?\? backupAuth/, "测试可注入 noop，夹具不落真实缓存目录")
})