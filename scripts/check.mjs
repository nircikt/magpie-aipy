#!/usr/bin/env node
// scripts/check.mjs —— 交付前的形状自检（不联网，只看这棵树）
//
//   node scripts/check.mjs
//
// 退出码 0 = 全部通过；1 = 有 FAIL（下面会逐条列出原因与后果）。
// 它查的是「装到 magpie 里会不会当场坏」的那几件事，不查语义 —— 语义交给 node --test。

import { readFileSync, existsSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const fails = []
const ok = (m) => console.log(`  PASS  ${m}`)
const bad = (m, why) => {
  fails.push(`${m} —— ${why}`)
  console.log(`  FAIL  ${m}\n        ${why}`)
}

const read = (p) => readFileSync(join(root, p), "utf8")
const has = (p) => existsSync(join(root, p))

// context.mjs 是纯常量模块（无副作用），直接 import 拿权威 ICON / PROVIDER_NAME / REFRESH_LEAD_MS，
// 比正则抠字符串可靠（第十九轮契约自检增强）。
const ctxMod = await import("../src/context.mjs")

console.log("文件")
for (const f of ["index.mjs", "package.json", "README.md", "CHANGELOG.md", "LICENSE", "registry-entry.json", "src/context.mjs"]) {
  has(f) ? ok(f) : bad(f, "缺文件：magpie 装包时会缺内容 / 市场卡片缺字段")
}
if (!/^MIT License/m.test(read("LICENSE"))) bad("LICENSE", "不是逐字 MIT 正文 —— GitHub 会标成 NOASSERTION")

console.log("package.json")
const pkg = JSON.parse(read("package.json"))
if (!pkg.name) bad("name", "没有包名")
if (!String(pkg.main || "").endsWith("index.mjs")) bad("main", "magpie 从 main 找入口")
if (!pkg.magpie?.name) bad("magpie.name", "卡片标题会退回包名")
if (!pkg.magpie?.icon) bad("magpie.icon", "卡片没有图标")
if (pkg.magpie?.icon !== ctxMod.ICON) bad("magpie.icon===ctx.ICON", "package.json 图标与 context.mjs 的 ICON 不一致 —— auth.icon 与卡片图标会不同（context.mjs:51 注释明言必须一致）")
const kw = pkg.keywords || []
for (const k of ["magpie", "magpie-plugin", "opencode"]) if (!kw.includes(k)) bad(`keywords:${k}`, "market 搜索靠这几个词")
if (!pkg.magpie?.autoCheckin) bad("magpie.autoCheckin", "不开就不会自动签到")

console.log("provider 一致性")
const idx = read("index.mjs")
const reg = JSON.parse(read("registry-entry.json"))
const providerId = (read("src/context.mjs").match(/export const PROVIDER = "([^"]+)"/) || [])[1]
if (!providerId) bad("PROVIDER", "context.mjs 里没有 provider id")
if (reg.package !== pkg.name) bad("registry-entry.package", "与 package.json 的 name 不一致")
if (!reg.providers?.includes(providerId)) bad("registry-entry.providers", "与 context.mjs 的 PROVIDER 不一致")
if (pkg.magpie?.name !== reg.name || reg.name !== ctxMod.PROVIDER_NAME) {
  bad("name 三处一致", `magpie.name / registry-entry.name / PROVIDER_NAME 不一致（${pkg.magpie?.name} / ${reg.name} / ${ctxMod.PROVIDER_NAME}）—— 卡片标题与市场名会漂移`)
}
const mc = Number((idx.match(/maxConcurrency:\s*(\d+)/) || [])[1])
if (!(mc > 0)) bad("maxConcurrency", "index.mjs 的 maxConcurrency 必须 > 0，否则并发槽为 0 请求全堵")
if (!idx.includes("refreshLead:")) bad("refreshLead", "index.mjs 缺 refreshLead —— 登录态不会提前续期")
if (!(ctxMod.REFRESH_LEAD_MS > 0)) bad("REFRESH_LEAD_MS", "context.mjs 的 REFRESH_LEAD_MS 必须 > 0")
if (!idx.includes("makeCheckin") || !idx.includes("makeUsage") || !idx.includes("makeLoader")) {
  bad("index.mjs", "钩子没装配齐 —— 模型列表 / 额度 / 请求接管会缺")
}

console.log("模型目录")
const ctx = read("src/context.mjs")
const modelCount = (ctx.match(/^ {2}\["[^"]+",/gm) || []).length
if (modelCount < 5) bad("MODELS", `静态表只有 ${modelCount} 条 —— 未登录时卡片会是空模型列表`)
else ok(`静态模型 ${modelCount} 条`)
if (/capabilities[\s\S]{0,200}image: !!vision/.test(ctx) === false) {
  bad("capabilities.input.image", "不是布尔 —— magpie 会拿同名模型在别家的能力投票补（坑 25）")
}

console.log("泄露 / 占位")
const srcFiles = readdirSync(join(root, "src"), { recursive: true }).filter((f) => String(f).endsWith(".mjs"))
for (const f of srcFiles) {
  // aipy-task-template.mjs 是厂商任务 prompt 的逐字重放，正文里本来就有 TODO 字样
  if (String(f).includes("aipy-task-template")) continue
  const text = readFileSync(join(root, "src", String(f)), "utf8")
  if (/\/\/\s*(TODO|FIXME)\b/.test(text)) bad(`src/${f}`, "有 TODO / FIXME 未处理")
}
// 扫描扩到 index.mjs 与 scripts/（check.mjs 自身含 TODO/FIXME 正则字面量，排除避免自指误报）
const extraFiles = ["index.mjs", ...readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".mjs") && f !== "check.mjs").map((f) => `scripts/${f}`)]
for (const rel of extraFiles) {
  if (rel.includes("aipy-task-template")) continue
  if (/\/\/\s*(TODO|FIXME)\b/.test(read(rel))) bad(rel, "有 TODO / FIXME 未处理")
}

console.log("测试")
const tests = existsSync(join(root, "tests")) ? readdirSync(join(root, "tests")).filter((f) => f.endsWith(".test.mjs")) : []
if (!tests.length) bad("tests/", "没有任何语义测试 —— 回归只能靠肉眼")
else ok(`${tests.length} 个测试文件`)

console.log("")
if (fails.length) {
  console.log(`不通过：${fails.length} 项`)
  for (const f of fails) console.log(`  · ${f}`)
  process.exit(1)
}
console.log("全部通过")

