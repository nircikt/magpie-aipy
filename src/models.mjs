// src/models.mjs —— `/v1/models` + 价格表 → magpie 的模型条目
//
// 三态降级（和宿主的契约，写错会静默坏）：
//   ① 整个接口失败 → 退回上次快照 / 静态表（**不要返回空表**，空表会让卡片整条消失）
//   ② 接口成功但单条缺字段 → 用静态表补齐；补不了的**不列**（不猜）
//   ③ 登录失效 → 由调用方决定抛 `signIn: "expired"`，这里只负责形状
//
// 「免费」只从厂商的价格表来（`model_ratio = 0 且 model_price = 0`），见 src/pricing.mjs。
// 「免费额度优先」= 倍率 < 1 的自营模型：每天签到/任务送的灵石能跑很久，标在名字后面，
// 让用户在模型选择器里一眼看到该先跑哪个。

import { MODELS, modelEntry, BASE } from "./context.mjs"
import { hasNum } from "./num.mjs"
import { rateOf } from "./rates.mjs"
import { isFree, stonesOf, isGiftFirst, GIFT_FIRST_TAG } from "./catalog.mjs"

const STATIC_CONTEXT = new Map(MODELS.map(([id, , ctx]) => [id, ctx]))
const STATIC_VISION = new Map(MODELS.map(([id, , , vision]) => [id, !!vision]))
const STATIC_NAME = new Map(MODELS.map(([id, name]) => [id, name]))

/**
 * 不像 chat 模型的 id：embedding / rerank / 语音 / 生图 / 生视频 / 3D / 音乐 / 角色扮演。
 * 列进 chat 列表里选中必报错，所以一律过滤。
 */
const NOT_CHAT =
  /embed|rerank|tts|whisper|asr|(^|[-_/])(image|imagen|dall-?e|flux|seedream|cogview|sdxl|stable-diffusion|wanx|kolors|hidream|banana|seedance|mureka|tripo)([-_/]|$)|-3d-|roleplay|decision-model/i

export function isUsable(m) {
  const id = String(m?.id ?? "")
  if (!id) return false
  if (NOT_CHAT.test(id)) return false
  const tags = Array.isArray(m?.tags) ? m.tags : []
  if (tags.some((t) => /vip|lock|pay|premium/i.test(String(t?.value ?? t)))) return false
  return true
}

/**
 * 把上游的 features 翻成「能收图吗」。
 * trustoken 的 modalities.input 里有 image 才算；没写 / 没有 features 一律 false ——
 * 这条是硬约定：write false 才不会把图片发出去被静默路由到别的模型。
 */
export function visionOf(m) {
  const mods = m?.features?.modalities?.input
  if (Array.isArray(mods)) return mods.includes("image")
  return STATIC_VISION.get(String(m?.id ?? "")) === true
}

/** 上下文：超过 10M 视为占位值（上游确实返回过 1e11），退回静态表 */
export function contextOf(m) {
  // 先过 hasNum：features.limit.context:true 被 Number 骗成 1（>0 且 ≤10M）→ 上下文 1 token（第十五轮 P2）。
  const raw = m?.features?.limit?.context
  if (hasNum(raw)) {
    const n = Number(raw)
    if (n > 0 && n <= 10_000_000) return n
  }
  return STATIC_CONTEXT.get(String(m?.id ?? "")) ?? 1_000_000
}

/** 输出上限：实查上游 features.limit.output（第十九轮：旧代码编造 Math.min(384000,context)）。
 *  坏值/缺字段返回 0，由 modelEntry 退保守公式——绝不拿猜的数当权威上限。 */
export function outputOf(m) {
  const raw = m?.features?.limit?.output
  if (hasNum(raw)) {
    const n = Number(raw)
    if (n > 0 && n <= 10_000_000) return n
  }
  return 0
}

export function nameOf(m) {
  const id = String(m?.id ?? "")
  return String(m?.name ?? STATIC_NAME.get(id) ?? id)
}

/**
 * 组装单个条目：静态表给上下文/图片能力，价格表给免费与单价，实测表给 rate。
 * rate 只写实测过的（src/rates.mjs）—— 没量过的模型写 `stones` 展示价，
 * 不让 magpie 的路由权重吃一个猜出来的数。
 */
export function entryFor(id, name, vision, { context, output, pricing } = {}) {
  const p = pricing?.get?.(id) ?? null
  return modelEntry(id, name, vision, {
    context: context || STATIC_CONTEXT.get(id) || 1_000_000,
    output: output || 0,
    rate: rateOf(id)?.input,
    free: isFree(p),
    tag: !isFree(p) && isGiftFirst(p) ? GIFT_FIRST_TAG : "",
    stones: stonesOf(p),
  })
}

/** `/v1/models` → magpie 模型表（保留静态表里没出现过的模型） */
export function buildModels(live, pricing) {
  const out = {}
  for (const m of live || []) {
    if (!isUsable(m)) continue
    const id = String(m.id)
    out[id] = entryFor(id, nameOf(m), visionOf(m), { context: contextOf(m), output: outputOf(m), pricing })
  }
  return out
}

/** 静态表 + 动态表合并：动态优先，静态只补「上游未出现」项（接口抖动不会把列表清空） */
export function mergeModels(live, pricing) {
  const out = offlineCatalog(pricing)
  // live 里明确出现、但被 isUsable 判为不适用的（lock/vip/非 chat），静态补位不能复活它，
  // 否则上游已锁死的模型仍留在目录里选中必报错（第八轮 P2）。整体接口失败 live=[] 时不删，按原降级。
  for (const m of live || []) {
    const id = String(m?.id ?? "")
    if (id && !isUsable(m)) delete out[id]
  }
  for (const [id, model] of Object.entries(buildModels(live, pricing))) out[id] = model
  return out
}

/** 未登录 / 上游拿不到时的目录：静态表 + 价格表的免费标记与单价 */
export function offlineCatalog(pricing) {
  const out = {}
  for (const [id, name, context, vision] of MODELS) {
    out[id] = entryFor(id, name, vision, { context, pricing })
  }
  return out
}

/** 目录里被标成免费的模型 id（README / 卡片用） */
export function freeIdsIn(models) {
  return Object.values(models || {})
    .filter((m) => m?.free === true)
    .map((m) => m.id)
}

export { modelEntry, BASE }
