// src/pricing.mjs —— 厂商自己公开的价格表（`GET /api/pricing`，不用登录）
//
// 这张表是「免费模型」的唯一判据来源。三条规矩：
//   ① **免费只认厂商声明**：`model_ratio === 0 && model_price === 0`。
//      不从 `rate === 0` 反推 —— 没标价和标了 0 是两件事，反推会把收费模型说成免费。
//   ② 倍率 → 灵石 的换算按平台实测锚点：`model_ratio = 37.5` 的模型，
//      输入实测 0.75 quota/token（= 150 灵石 / 1M token = ¥1.5 / 1M）。
//      ⇒ 1 倍率 = 0.02 quota/token = 4 灵石 / 1M token。
//      这是**换算**不是**实测**：只有 src/rates.mjs 里量过的模型才给 `rate`（路由权重），
//      这张表给的是「每 1M token 要多少灵石」的展示值。
//   ③ 表里同时有文生图 / 视频 / 3D / 语音模型（quota_type=1 按次计价），
//      它们不进 chat 列表（选中必报错），过滤器在 src/models.mjs。
//
// 2026-12-07 实测：`/api/status` 的 `quota_per_unit = 500000`（500,000 quota = 1 元），
// 100 灵石 = 1 元 ⇒ 1 灵石 = 5,000 quota。

/** 1 倍率 = 多少 quota / token（见文件头 ②） */
export const QUOTA_PER_RATIO_TOKEN = 0.02

/** 1 元 = 多少 quota（/api/status 的 quota_per_unit） */
export const DEFAULT_QUOTA_PER_CNY = 500_000

/** 1 灵石 = 多少 quota */
export const DEFAULT_QUOTA_PER_STONE = 5_000

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * 把 `/api/pricing` 的 data 数组收成一张表。
 * 单条缺 `model_name` 直接跳过（不猜 id）；字段缺失按 0 处理。
 * @param {object[]} list
 * @returns {Map<string, {id:string, ratio:number, price:number, quotaType:number, completionRatio:number, groups:string[], free:boolean}>}
 */
export function pricingIndex(list) {
  const out = new Map()
  for (const raw of Array.isArray(list) ? list : []) {
    const id = String(raw?.model_name ?? "").trim()
    if (!id) continue
    const ratio = num(raw.model_ratio)
    const price = num(raw.model_price)
    // 「免费」必须厂商两项都明确报了有限数字且都为 0；缺字段/null/坏值 ≠ 声明 0，
    // 否则新上架未标价模型会被误标免费（skill §5：free 只认厂商声明）。
    // 空串/布尔/空白串会被 Number() 骗成 0（finite），必须显式排除（第六轮 P2，与 api hasNum 同款）。
    const hasNum = (v) =>
      v != null && v !== "" && typeof v !== "boolean" && String(v).trim() !== "" && Number.isFinite(Number(v))
    const explicitlyPriced = hasNum(raw.model_ratio) && hasNum(raw.model_price)
    out.set(id, {
      id,
      ratio,
      price,
      quotaType: num(raw.quota_type),
      completionRatio: num(raw.completion_ratio) || 1,
      groups: Array.isArray(raw.enable_groups) ? raw.enable_groups.map(String) : [],
      // ① 厂商自己的口径：两项都明确报 0 才是免费
      free: explicitlyPriced && ratio === 0 && price === 0,
    })
  }
  return out
}

/** 这张价格表里的免费模型 id（按字典序，便于 README / 卡片稳定输出） */
export function freeModelIds(index) {
  return [...index.values()].filter((e) => e.free).map((e) => e.id).sort()
}

/**
 * 每 1M token 的灵石消耗（展示用）。
 * 按次计价的（quota_type=1）没有 token 单价，返回 null。
 * @returns {{input:number, output:number}|null}
 */
export function stonesPerMillion(entry) {
  if (!entry || entry.quotaType === 1) return null
  if (!(entry.ratio > 0)) return null
  const perToken = entry.ratio * QUOTA_PER_RATIO_TOKEN
  const input = (perToken * 1_000_000) / DEFAULT_QUOTA_PER_STONE
  const output = (input * (entry.completionRatio || 1))
  return { input: round2(input), output: round2(output) }
}

/** 免费额度优先档：倍率低于 1（约为标准档 37.5 的 1/43）—— 每天送的灵石能跑很久 */
export const GIFT_FIRST_RATIO = 1

export function isGiftFirst(entry) {
  return !!entry && entry.quotaType !== 1 && entry.ratio > 0 && entry.ratio < GIFT_FIRST_RATIO
}

export function round2(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return 0
  return Math.round(v * 100) / 100
}

/** 灵石 → 元（100 灵石 = 1 元） */
export function stonesToCny(stones) {
  return round2(num(stones) / 100)
}

/** 价格表里的一行文字：`150 灵石/1M 输入 · 150 灵石/1M 输出` */
export function priceText(entry) {
  if (!entry) return ""
  if (entry.free) return "免费"
  const s = stonesPerMillion(entry)
  if (!s) return entry.price > 0 ? `¥${round2(entry.price)} / 次` : ""
  return `${s.input} 灵石/1M 输入 · ${s.output} 灵石/1M 输出`
}
