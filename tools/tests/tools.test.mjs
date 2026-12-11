import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const toolsMod = await import(pathToFileURL(join(import.meta.dirname, "..", "index.mjs")).href)

test("tools entry exports one factory and no providers/auth in package", async () => {
  const exp = Object.keys(toolsMod).filter((k) => typeof toolsMod[k] === "function")
  assert.deepEqual(exp, ["AiPyToolsPlugin"])
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"))
  assert.ok(!pkg.magpie?.providers)
  assert.ok(!("auth" in pkg))
})

test("tools shape: 5 tools, JSON Schema args, execute functions", async () => {
  const p = await toolsMod.AiPyToolsPlugin({}, {})
  assert.deepEqual(Object.keys(p.tool).sort(), ["activities", "invitations", "quota", "register_reward", "site_status"])
  for (const [name, t] of Object.entries(p.tool)) {
    assert.equal(t.args.type, "object", name)
    assert.equal(t.args.additionalProperties, false)
    assert.equal(typeof t.execute, "function")
    assert.ok(t.description.length > 10)
  }
})

function json(data) { return new Response(JSON.stringify({ success: true, data }), { status: 200 }) }

test("quota reads auth, stones=quota/5000, no token leak", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aipy-tools-test-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ aipy: { type: "oauth", accountToken: "tok-secret", uid: 1, accountId: "acc", apiKey: "sk-secret" } }))
  const seen = []
  const p = await toolsMod.AiPyToolsPlugin({ magpie: { configDir: dir }, fetch: async (url, init) => {
    seen.push({ url, init })
    return json({ quota: 10000, level: 2 })
  } }, {})
  const r = await p.tool.quota.execute({})
  assert.equal(r.stones, 2)
  assert.equal(r.accountId, "acc")
  assert.ok(!JSON.stringify(r).includes("secret"))
  assert.equal(seen[0].url, "https://www.trustoken.cn/api/user/self")
})

test("register_reward, site_status, activities with stub fetch", async () => {
  const p = await toolsMod.AiPyToolsPlugin({}, { fetch: async (url) => {
    if (url.includes("register/reward")) return json({ amount: 25, quota: 12500000 })
    if (url.includes("/api/status")) return json({ checkin_enabled: true })
    if (url.includes("activity_list")) return json([{ id: 1, name: "Act A", status: true, quota: 5000, start_date: 1, end_date: 4102444800 }])
    throw new Error("unexpected url " + url)
  } })
  assert.equal((await p.tool.register_reward.execute({})).reward.amount, 25)
  assert.equal((await p.tool.site_status.execute({})).site.checkin_enabled, true)
  const acts = await p.tool.activities.execute({ limit: 5 })
  assert.equal(acts.activeCount, 1)
  assert.equal(acts.active[0].name, "Act A")
  assert.match(acts.note, /not|不|no /)
})

test("ctx.abort is forwarded to fetch signal", async () => {
  let got
  const p = await toolsMod.AiPyToolsPlugin({}, { fetch: async (_u, init) => { got = init.signal; return json({}) } })
  const ctrl = new AbortController()
  await p.tool.site_status.execute({}, { abort: ctrl.signal })
  assert.ok(got instanceof AbortSignal)
})
