// ⑦ provider.models(provider, { auth }) —— 每账号的模型目录
//
// 三态降级（见 src/models.mjs 文件头）：
//   ① /v1/models 整个失败 → 退回静态表 + 价格表（不返回空表）
//   ② 单条缺字段 → 静态表补齐（补不了的不列）
//   ③ 登录失效 → 这里不抛：模型目录是尽力而为，401 也可能只是网关抖动，
//      真失效由 refresh 钩子（探 /v1/models）判定，别让 chat 跟着停

import { fetchV1Models } from "../api.mjs"
import { mergeModels, offlineCatalog } from "../models.mjs"
import { loadPricing } from "../catalog.mjs"

export function makeModels(c, deps = {}) {
  const pricing = deps.loadPricing ?? (() => loadPricing())
  const readModels = deps.readModels ?? ((apiKey) => fetchV1Models(apiKey))

  return async (_provider, { auth } = {}) => {
    const priceMap = await pricing().catch(() => new Map())
    const fallback = offlineCatalog(priceMap)
    if (!auth) return fallback

    const apiKey = auth.type === "api" ? auth.key : auth.apiKey || auth.access
    if (!apiKey) return fallback

    try {
      const live = await readModels(apiKey)
      if (!live.length) return fallback
      return { ...mergeModels(live, priceMap) }
    } catch {
      return fallback
    }
  }
}
