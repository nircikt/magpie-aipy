// ① config(cfg) —— 声明 provider 与静态模型表
//
// 未登录时 magpie 也会渲染供应商卡片，所以 models 必须有内容。
// 这里用**价格表**（公开端点）把目录补成「带单价 + 免费标记」的版本，
// 拉不到就退回纯静态表 —— 两条路都不会返回空表。

import { offlineCatalog } from "../models.mjs"
import { readPricingCache } from "../catalog.mjs"
import { pricingIndex } from "../pricing.mjs"

export function makeConfig(c, deps = {}) {
  // config 在宿主 init 时跑，不能联网吊住初始化（旧代码 await loadPricing 缓存过期时最长 10s）。
  // 只同步读价格表缓存补单价/免费标记，拉取刷新交给 provider.models 钩子（第十九轮效率优化）。
  const pricing = deps.loadPricing ?? (() => pricingIndex(readPricingCache()?.list ?? []))
  return async (cfg) => {
    cfg.provider ??= {}
    if (cfg.provider[c.PROVIDER]) return
    let catalog = null
    try {
      catalog = offlineCatalog(await pricing())
    } catch {
      catalog = null
    }
    cfg.provider[c.PROVIDER] = {
      name: c.PROVIDER_NAME,
      npm: c.SDK,
      api: c.BASE,
      models: catalog ?? offlineCatalog(null),
    }
  }
}
