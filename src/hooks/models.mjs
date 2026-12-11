// ⑦ provider.models(provider, { auth }) —— 每账号的模型目录
//
// 三态降级（见 src/models.mjs 文件头）：
//   ① /v1/models 整个失败 / 空 → 退回静态表 + 价格表，并打 magpie.fellBack 标记
//      （宿主据此按失败 TTL 重试、不当权威实时目录，skill §P1.2 ⑦）
//   ② 单条缺字段 → 静态表补齐（补不了的不列）
//   ③ 登录失效 → 这里不抛：模型目录是尽力而为，真失效由 refresh 钩子判定
//
// 目录缓存：成功 10min / 失败 30s + inflight 去重，挂 globalThis 跨网关/GUI 多实例共享
// （陷阱 #90：两份模块各拉一次 /v1/models 是纯浪费）。

import { createHash } from "node:crypto"
import { fetchV1Models } from "../api.mjs"
import { mergeModels, offlineCatalog } from "../models.mjs"
import { loadPricing } from "../catalog.mjs"

const OK_TTL = 10 * 60_000
const FAIL_TTL = 30_000
const FB = Symbol.for("magpie.fellBack")
const modelsState = () => {
  const k = Symbol.for("magpie-aipy.models-cache.v1")
  return (globalThis[k] ??= { cache: new Map(), inflight: new Map() })
}
const markFellBack = (o) => {
  try {
    o[FB] = true
  } catch {}
  return o
}

export function makeModels(c, deps = {}) {
  const pricing = deps.loadPricing ?? (() => loadPricing())
  const readModels = deps.readModels ?? ((apiKey, o) => fetchV1Models(apiKey, o))
  // 注入依赖（离线测试）→ 实例本地缓存；生产无注入 → globalThis 共享
  const injected = !!(deps.loadPricing || deps.readModels)
  const localState = injected ? { cache: new Map(), inflight: new Map() } : null

  return async (_provider, { auth, signal } = {}) => {
    const apiKey = auth ? auth.key || auth.apiKey || auth.access : ""
    const fp = apiKey ? createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 24) : ""
    const st = localState ?? modelsState()
    // 缓存命中必须先于 pricing()：命中值早已内嵌价格，先 await pricing 会在价格表过期
    // 且上游慢时把 10min TTL 内的每次调用都拖最长 10s（第十二轮 P2）。
    if (fp) {
      const hit = st.cache.get(fp)
      if (hit && Date.now() - hit.at < (hit.ok ? OK_TTL : FAIL_TTL)) return hit.value
      if (st.inflight.has(fp)) return st.inflight.get(fp)
    }
    // 单飞占位必须在 await pricing 之前建立：否则两个同 key 并发调用都在 pricing 期间
    // 穿过 inflight 检查、各自建 p 重复拉 /v1/models（第十四轮 P2）。把 pricing 挪进 p 内，
    // inflight 同步 set，并发第二个调用直接共享同一个 p。
    const p = (async () => {
      // 整个 body 包 try/finally：pricing()/offlineCatalog() 同步抛错（deps 注入可达）也必须清
      // inflight，否则拒绝的 p 永久占位，同 fp 后续调用永远拿拒绝 Promise、loader 不再被调（第十八轮 P2）。
      try {
        // 先让出一个微任务：IIFE 之后的 inflight.set(fp,p) 必须先于 body 执行。否则 pricing 同步抛错时
        // finally 的 delete 跑在 set 之前（no-op），拒绝的 p 随后被 set 进 inflight 永久毒化，
        // 同 fp 后续调用永远拿拒绝 Promise、loader 不再被调（第十八轮 P2）。
        await Promise.resolve()
        // pricing 与 readModels 互不依赖且不同源（各自 TLS 握手），并行省一个串行 RTT
        // （热 ~64ms / 本机 pricing 冷 TLS 首拉最多 ~1.3s，第十九轮效率优化）。
        if (!apiKey) {
          const priceMap = await pricing().catch(() => new Map())
          return markFellBack(offlineCatalog(priceMap))
        }
        const [priceMap, live] = await Promise.all([
          pricing().catch(() => new Map()),
          readModels(apiKey, { signal }).catch(() => []),
        ])
        const fallback = markFellBack(offlineCatalog(priceMap))
        let value, ok
        if (live.length) {
          value = { ...mergeModels(live, priceMap) }
          ok = true
        } else {
          value = fallback
          ok = false
        }
        // 取消（signal abort）导致的 fallback 不落缓存：否则一次取消把跨网关/GUI
        // 所有实例的目录毒化成静态表 30s（与 usage.mjs 同一规矩，第四轮 P2）。
        if (!signal?.aborted) {
          st.cache.set(fp, { at: Date.now(), ok, value })
          if (st.cache.size > 64) st.cache.delete(st.cache.keys().next().value)
        }
        return value
      } finally {
        if (fp) st.inflight.delete(fp)
      }
    })()
    if (fp) st.inflight.set(fp, p)
    return p
  }
}