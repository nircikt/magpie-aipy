// ① config(cfg) —— 声明 provider 与静态模型表
//
// 未登录时 magpie 也会渲染供应商卡片，所以 models 必须有内容。
// 这里用**价格表**（公开端点）把目录补成「带单价 + 免费标记」的版本，
// 拉不到就退回纯静态表 —— 两条路都不会返回空表。

import { offlineCatalog } from "../models.mjs"
import { loadPricing } from "../catalog.mjs"

export function makeConfig(c, deps = {}) {
  const pricing = deps.loadPricing ?? (() => loadPricing())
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
