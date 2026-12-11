// src/catalog.mjs —— 价格表的取用与缓存（未登录也能用）
//
// `/api/pricing` 是公开端点，但没必要每次都拉：
//   ① 缓存在 `~/.cache/magpie/aipy-pricing.json`，默认 6 小时
//   ② 拉取失败一律退回上次缓存（甚至空表）—— 价格表坏了不能连累模型目录
//   ③ 缓存文件可整目录删，删了只是下次多拉一次
//
// 三个判据都在这里集中定义，别处不要自己写一份：
//   isFree()       厂商声明 0 消耗（ratio = 0 且 price = 0）
//   isGiftFirst()  倍率 < 1 的自营模型（免费额度优先跑）
//   stonesOf()     每 1M token 的灵石数（展示用，按次计价的返回 null）

import { fetchPricing, fetchActivities, fetchLevelBenefits } from "./api.mjs"
import { pricingIndex, stonesPerMillion, isGiftFirst as giftFirstOf } from "./pricing.mjs"
import { levelThresholds } from "./activities.mjs"
import { fileOf, readJson, writeJson } from "./store.mjs"

/** 价格表缓存时长：厂商调价不会分钟级，6 小时够 */
export const PRICING_TTL_MS = 6 * 60 * 60 * 1000

/** 名字后缀 —— 出现在模型选择器里 */
export const GIFT_FIRST_TAG = "免费额度优先"

const FILE = () => fileOf("pricing", { siteId: "aipy" })

/** 读缓存（不看 TTL）：`{at, list}` 或 null */
export function readPricingCache() {
  const v = readJson(FILE(), null)
  return v && Array.isArray(v.list) ? v : null
}

export function writePricingCache(list) {
  return writeJson(FILE(), { at: new Date().toISOString(), list })
}

/** 默认 loader 的在途拉取（单飞）：并发 models/usage 调用共享同一次 /api/pricing，不踩踏 */
let pricingInflight = null

/**
 * 拿一张价格表（Map）。
 * @param {{ force?: boolean, ttlMs?: number, loader?: () => Promise<object[]> }} [opts]
 * @returns {Promise<Map<string, object>>}
 */
export async function loadPricing(opts = {}) {
  const { force = false, ttlMs = PRICING_TTL_MS, loader = fetchPricing } = opts
  const cached = readPricingCache()
  const fresh = cached && Date.now() - Date.parse(cached.at || 0) < ttlMs
  if (!force && fresh) return pricingIndex(cached.list)
  // 单飞只用于默认 loader 的非强制拉取；注入 loader（测试）各自独立，互不串扰。
  const shared = !force && loader === fetchPricing
  if (shared && pricingInflight) return pricingInflight
  const run = (async () => {
    try {
      const list = await loader()
      // 成功的合法数组（含空数组＝厂商清空价格表）都写缓存并返回；仅异常/非法形状回退旧缓存。
      // 否则空成功不更新 at → TTL 永远过期 → 旧价格表无限期复活、免费标记/单价失真（第九轮 P2）。
      if (!Array.isArray(list)) return cached ? pricingIndex(cached.list) : new Map()
      writePricingCache(list)
      return pricingIndex(list)
    } catch {
      // 上游挂了 / 被墙 / 改路径：退回缓存，不抛
      return cached ? pricingIndex(cached.list) : new Map()
    }
  })()
  if (!shared) return run
  pricingInflight = run
  try {
    return await run
  } finally {
    pricingInflight = null
  }
}

export function isFree(entry) {
  return !!entry && entry.free === true
}

export function isGiftFirst(entry) {
  return giftFirstOf(entry)
}

/** `{input, output}` 灵石/1M token，或 null（按次计价 / 没有倍率） */
export function stonesOf(entry) {
  return stonesPerMillion(entry)
}

// ── 另外两张公开表：活动、等级 ────────────────────────────────────────

/** 活动列表变化慢：30 分钟一次就够 */
export const ACTIVITY_TTL_MS = 30 * 60 * 1000

const ACTIVITY_FILE = () => fileOf("activities", { siteId: "aipy" })

/**
 * 活动列表（原始 data 数组）。
 * 失败退回缓存；再没有就返回空数组 —— 活动读不到不能连累签到。
 * @param {{ force?: boolean, loader?: () => Promise<object[]> }} [opts]
 */
export async function loadActivities(opts = {}) {
  const { force = false, loader = fetchActivities } = opts
  const cached = readJson(ACTIVITY_FILE(), null)
  const fresh = cached && Date.now() - Date.parse(cached.at || 0) < ACTIVITY_TTL_MS
  if (!force && fresh) return Array.isArray(cached.list) ? cached.list : []
  try {
    const list = await loader()
    // 成功的合法数组（含空数组＝活动全下架）都写缓存并返回；只有异常/非法形状才回退旧缓存。
    // 否则上游撤下所有活动后，旧缓存里的活动会长期复活（第八轮 P2）。
    if (!Array.isArray(list)) return Array.isArray(cached?.list) ? cached.list : []
    writeJson(ACTIVITY_FILE(), { at: new Date().toISOString(), list })
    return list
  } catch {
    return Array.isArray(cached?.list) ? cached.list : []
  }
}

/** 等级门槛：变化慢，6h 落盘缓存（与 pricing 同款）；读不到按实测默认值（0 / 50 / 300） */
export const LEVEL_TTL_MS = 6 * 60 * 60 * 1000
const LEVEL_FILE = () => fileOf("levels", { siteId: "aipy" })
const DEFAULT_LEVELS = { 0: { threshold: 0 }, 1: { threshold: 50 }, 2: { threshold: 300 } }

export async function loadLevels(opts = {}) {
  const { loader = fetchLevelBenefits } = opts
  const cached = readJson(LEVEL_FILE(), null)
  const fresh = cached && Date.now() - Date.parse(cached.at || 0) < LEVEL_TTL_MS
  // 读侧也守空表：旧版本写入的空缓存不能直接返回 []（等级徽标消失），回退默认（第十轮 P2）。
  if (fresh && Array.isArray(cached.list) && cached.list.length) return cached.list
  try {
    const list = levelThresholds(await loader())
    // 成功空表（功能关闭/异常态）不写缓存：否则 6h TTL 内上游恢复也仍返空，
    // 且 levelText 对空门槛表谎报「已满级」（第九轮 P2）。回退旧非空缓存或实测默认值。
    if (!list.length) {
      return Array.isArray(cached?.list) && cached.list.length ? cached.list : levelThresholds(DEFAULT_LEVELS)
    }
    writeJson(LEVEL_FILE(), { at: new Date().toISOString(), list })
    return list
  } catch {
    return Array.isArray(cached?.list) && cached.list.length ? cached.list : levelThresholds(DEFAULT_LEVELS)
  }
}
