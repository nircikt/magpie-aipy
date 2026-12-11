import test from "node:test"
import assert from "node:assert/strict"

import { isUsable, visionOf, contextOf, buildModels, mergeModels, offlineCatalog, freeIdsIn, entryFor } from "../src/models.mjs"
import { pricingIndex } from "../src/pricing.mjs"

const PRICING = pricingIndex([
  { model_name: "qwen3.8-flash", quota_type: 0, model_ratio: 37.5, model_price: 0, completion_ratio: 1 },
  { model_name: "aipy-fast", quota_type: 0, model_ratio: 0.876, model_price: 0, completion_ratio: 6.8333 },
  { model_name: "gpt-image-2", quota_type: 1, model_ratio: 0, model_price: 0.25 },
])

test("chat 列表过滤：生图 / 生视频 / 语音 / embedding / 3D 都不列", () => {
  assert.equal(isUsable({ id: "qwen3.8-flash" }), true)
  for (const id of ["gpt-image-2", "doubao-seedance-2-0", "qwen3-tts-flash", "text-embedding-3", "hy-3d-uv", "mureka-music-v9", "tripo-3d-rigging", "aipy-roleplay"]) {
    assert.equal(isUsable({ id }), false, `${id} 不该出现在 chat 列表`)
  }
  assert.equal(isUsable({ id: "" }), false)
  assert.equal(isUsable({ id: "glm-5.3", tags: [{ value: "vip" }] }), false)
})

test("图片能力只认上游 modalities 声明，其余一律 false", () => {
  assert.equal(visionOf({ id: "x", features: { modalities: { input: ["text", "image"] } } }), true)
  assert.equal(visionOf({ id: "qwen3.8-flash" }), true, "静态表里声明过")
  assert.equal(visionOf({ id: "deepseek-flash" }), false, "官方支持图片但 trustoken 没开，必须 false")
  assert.equal(visionOf({ id: "unknown" }), false)
})

test("上下文：超过 10M 的占位值退回静态表", () => {
  assert.equal(contextOf({ id: "x", features: { limit: { context: 1e11 } } }), 1_000_000)
  assert.equal(contextOf({ id: "Doubao-Seed-2.1-Turbo" }), 256_000)
  assert.equal(contextOf({ id: "x", features: { limit: { context: 128_000 } } }), 128_000)
})

test("buildModels 把免费 / 免费额度优先 / 单价写进条目", () => {
  const models = buildModels([{ id: "qwen3.8-flash" }, { id: "aipy-fast" }, { id: "gpt-image-2" }], PRICING)
  assert.deepEqual(Object.keys(models).sort(), ["aipy-fast", "qwen3.8-flash"], "生图模型被过滤")
  assert.equal(models["qwen3.8-flash"].free, undefined)
  assert.match(models["aipy-fast"].name, /免费额度优先/)
  assert.deepEqual(models["aipy-fast"].stones, { input: 3.5, output: 23.94 })
})

test("厂商声明 0 消耗的模型带 free 标记与名字后缀", () => {
  const p = pricingIndex([{ model_name: "aipy-fast", quota_type: 0, model_ratio: 0, model_price: 0, completion_ratio: 1 }])
  const models = buildModels([{ id: "aipy-fast" }], p)
  assert.equal(models["aipy-fast"].free, true)
  assert.match(models["aipy-fast"].name, /（免费）$/)
  assert.deepEqual(freeIdsIn(models), ["aipy-fast"])
})

test("接口整体失败时退回静态目录，永不返回空表", () => {
  const offline = offlineCatalog(PRICING)
  assert.ok(Object.keys(offline).length >= 20)
  const merged = mergeModels([], PRICING)
  assert.deepEqual(Object.keys(merged).sort(), Object.keys(offline).sort())
})

test("静态目录里每个模型都有布尔 image 能力（坑 25）", () => {
  for (const m of Object.values(offlineCatalog(null))) {
    assert.equal(typeof m.capabilities.input.image, "boolean", `${m.id} 的 image 必须是布尔`)
    assert.equal(typeof m.capabilities.input.text, "boolean")
  }
})

test("entryFor 只给实测过 rate 的模型写 rate", () => {
  const measured = entryFor("qwen3.8-flash", "Qwen 3.8 Flash", true, { pricing: PRICING })
  assert.equal(measured.rate, 0.7471) // src/rates.mjs 实测
  const unknown = entryFor("glm-4.7", "GLM 4.7", false, { pricing: pricingIndex([{ model_name: "glm-4.7", model_ratio: 37.5, model_price: 0 }]) })
  assert.equal(unknown.rate, undefined, "没量过的不写 rate —— 不让路由权重吃一个猜出来的数（A6/A9）")
})

