import test from "node:test"
import assert from "node:assert/strict"

import { pricingIndex, freeModelIds, stonesPerMillion, isGiftFirst, priceText, stonesToCny } from "../src/pricing.mjs"

// 厂商 /api/pricing 的真实片段（2026-12-07 抓取后裁短，字段一字未改）
const RAW = [
  { model_name: "qwen3.8-flash", quota_type: 0, model_ratio: 37.5, model_price: 0, completion_ratio: 1, enable_groups: ["default", "vip"] },
  { model_name: "aipy-fast", quota_type: 0, model_ratio: 0.876, model_price: 0, completion_ratio: 6.833333333333333, enable_groups: ["default"] },
  { model_name: "gpt-image-2", quota_type: 1, model_ratio: 0, model_price: 0.25, completion_ratio: 0, enable_groups: ["default"] },
  { model_name: "free-sample", quota_type: 0, model_ratio: 0, model_price: 0, completion_ratio: 1, enable_groups: ["default"] },
  { model_name: "", quota_type: 0, model_ratio: 1, model_price: 0 },
]

test("pricingIndex 跳过空 id，字段归一", () => {
  const idx = pricingIndex(RAW)
  assert.equal(idx.size, 4)
  assert.equal(idx.has(""), false)
  assert.equal(idx.get("qwen3.8-flash").ratio, 37.5)
  assert.deepEqual(idx.get("qwen3.8-flash").groups, ["default", "vip"])
})

test("free 只认厂商两项都为 0（不按 rate 反推）", () => {
  const idx = pricingIndex(RAW)
  assert.equal(idx.get("qwen3.8-flash").free, false)
  assert.equal(idx.get("gpt-image-2").free, false, "按次计价有价格，不是免费")
  assert.equal(idx.get("free-sample").free, true)
  assert.deepEqual(freeModelIds(idx), ["free-sample"])
})

test("倍率 → 灵石/1M 按 37.5 档实测锚点换算", () => {
  const idx = pricingIndex(RAW)
  const s = stonesPerMillion(idx.get("qwen3.8-flash"))
  // 37.5 × 0.02 quota/token × 1e6 ÷ 5000 = 150
  assert.equal(s.input, 150)
  assert.equal(s.output, 150)
  assert.equal(stonesToCny(150), 1.5, "150 灵石 = 1.5 元，与实测 ¥1.49/1M 对齐")
})

test("completion_ratio 参与输出价", () => {
  const idx = pricingIndex(RAW)
  const s = stonesPerMillion(idx.get("aipy-fast"))
  assert.equal(s.input, 3.5)
  assert.equal(s.output, 23.94) // 3.504 × 6.8333 先算后修约
})

test("按次计价没有 token 单价，返回 null", () => {
  const idx = pricingIndex(RAW)
  assert.equal(stonesPerMillion(idx.get("gpt-image-2")), null)
  assert.equal(priceText(idx.get("gpt-image-2")), "¥0.25 / 次")
})

test("免费额度优先档：倍率 < 1 的自营模型", () => {
  const idx = pricingIndex(RAW)
  assert.equal(isGiftFirst(idx.get("aipy-fast")), true)
  assert.equal(isGiftFirst(idx.get("qwen3.8-flash")), false, "标准档不算")
  assert.equal(isGiftFirst(idx.get("gpt-image-2")), false, "按次计价不算")
})

test("空表 / 坏输入不抛", () => {
  assert.equal(pricingIndex(null).size, 0)
  assert.equal(pricingIndex([{}]).size, 0)
  assert.equal(stonesPerMillion(null), null)
  assert.equal(priceText(null), "")
})

