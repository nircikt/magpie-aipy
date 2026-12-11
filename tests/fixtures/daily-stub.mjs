// 测试专用预载（node --import）：在 daily.mjs 加载前桩掉全局 fetch，
// 把每个请求的 method+URL 记到 AIPY_TEST_LOG，返回公开表的最小合法信封。
import { appendFileSync } from "node:fs"

globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  try {
    appendFileSync(process.env.AIPY_TEST_LOG, `${init.method || "GET"} ${u}\n`)
  } catch {}
  const data = u.includes("level")
    ? { 0: { threshold: 0 }, 1: { threshold: 50 }, 2: { threshold: 300 } }
    : u.includes("/user/self")
      ? JSON.parse(process.env.AIPY_TEST_SELF || "{}")
      : []
  return new Response(JSON.stringify({ success: true, data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}