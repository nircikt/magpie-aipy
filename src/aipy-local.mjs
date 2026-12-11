// AiPy Pro 本机任务接口 —— 每日「AI 任务」只有走这里才算数
//
// 2026-10-29 实测：
//   · `POST http://127.0.0.1:<AiPy 端口>/api/aipy/createTask`（body 是参数数组）
//   · `{force:true, title, instruction, model}` → 新建一个任务（会话）并执行
//   · 每执行一个任务，trustoken 的 daily_ai_5 progress +1（3 → 4 → 5 实测）
//   · 用 aipyapp 的 Python API 直接跑任务不算 —— 必须是 AiPy Pro 客户端创建的任务
//
// 这里只做三件事：找端口、读 key、创建任务。找不到就安静地返回 null，让调用方降级。
//
// 平台（issue #37，2026-12-04 实测 macOS 补上）：
//   · Windows：SQLite 在 `%APPDATA%\aipy-pro\aipy`，进程名 `AiPyPro.exe`，端口用 tasklist + netstat 找
//   · macOS：SQLite 在 `~/Library/Application Support/aipy-pro/aipy`，进程是
//     `AiPy Pro.app/Contents/MacOS/AiPy Pro`，端口用 pgrep + lsof 找
//   · Linux：官方没有 Linux 客户端 ⇒ 明确返回 null / 跳过，不假装试过

import { execFileSync, execSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** macOS 上 AiPy Pro 的可执行文件相对路径（pgrep -f 与报错文案共用） */
export const AIPY_MAC_BINARY = "AiPy Pro.app/Contents/MacOS/AiPy Pro"

/** 有本机客户端可用的平台 */
export function aipyLocalSupported(platform = process.platform) {
  return platform === "win32" || platform === "darwin"
}

/**
 * AiPy Pro 的 SQLite 路径；该平台没有客户端时返回空串。
 *
 * Windows：`%APPDATA%\aipy-pro\aipy`（`%APPDATA%` 缺省退到 `%USERPROFILE%\AppData\Roaming`）
 * macOS：  `~/Library/Application Support/aipy-pro/aipy`
 */
export function aipyDbPath(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "aipy-pro", "aipy")
  }
  if (platform !== "win32") return ""
  const base = env.APPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Roaming") : "")
  return base ? path.join(base, "aipy-pro", "aipy") : ""
}

async function openDb(file) {
  try {
    const { Database } = await import("bun:sqlite")
    return new Database(file, { readonly: true })
  } catch {}
  try {
    const { DatabaseSync } = await import("node:sqlite")
    // ⚠ node:sqlite 的选项名是 readOnly（大写 O）；写成 bun 风格的 readonly 会被
    //   静默忽略 → 活体客户端 DB 被读写打开（可能建 -wal/-shm、加锁）。实测 Node v24。
    return new DatabaseSync(file, { readOnly: true })
  } catch {}
  return null
}

function queryOne(db, sql) {
  try {
    const stmt = db.query ? db.query(sql) : db.prepare(sql)
    return stmt.get ? stmt.get() : stmt.all()[0]
  } catch {
    return null
  }
}

/** 读 setting(category='api', field='key') —— 这是 AiPy 本地 HTTP API 的 Bearer key */
export async function readAipyApiKey() {
  const file = aipyDbPath()
  if (!file || !existsSync(file)) return null
  const db = await openDb(file)
  if (!db) return null
  try {
    const row = queryOne(db, "select value from setting where category = 'api' and field = 'key'")
    return row?.value || null
  } finally {
    try { db.close?.() } catch {}
  }
}

/** 读 meta 表的 trustoken-token（AI 任务状态查询用，可选） */
export async function readTrustokenToken() {
  const file = aipyDbPath()
  if (!file || !existsSync(file)) return null
  const db = await openDb(file)
  if (!db) return null
  try {
    const row = queryOne(db, "select value from meta where field = 'trustoken-token'")
    if (!row?.value) return null
    const parsed = JSON.parse(row.value)
    return parsed?.access_token ? parsed : null
  } catch {
    return null
  } finally {
    try { db.close?.() } catch {}
  }
}

/**
 * 读 meta 表的 trustoken-profile —— AiPy 客户端**当前登录的是哪个账号**。
 * 返回 { id, phone }；读不到返回 null。
 *
 * 为什么必须有（2026-11-04 事故）：本机 createTask 建的任务只记在 AiPy 当前登录
 * 账号名下。签到钩子对每个 trustoken 账号都会跑，若不给调用方这个判据，
 * 其它账号的「补 5 个任务」会全部建进这一个号的客户端 —— 别的号进度永远 0/5，
 * 每次签到再建 5 个，纯白烧。
 */
export async function readAipyProfile() {
  const file = aipyDbPath()
  if (!file || !existsSync(file)) return null
  const db = await openDb(file)
  if (!db) return null
  try {
    const row = queryOne(db, "select value from meta where field = 'trustoken-profile'")
    if (!row?.value) return null
    const parsed = JSON.parse(row.value)
    if (!parsed?.id) return null
    return { id: parsed.id, phone: String(parsed.phone_number || parsed.username || "") }
  } catch {
    return null
  } finally {
    try { db.close?.() } catch {}
  }
}

/** AiPy 本机登录账号与签到账号是否同一个。profile 为 null（读不到）时返回 null —— 调用方自行决定放行还是拦截 */
export function sameAipyAccount(profile, uid) {
  if (!profile) return null
  return String(profile.id) === String(uid)
}

/** 找 AiPy Pro 在 127.0.0.1 上监听的 API 端口（Windows / macOS）。signal：宿主取消即停 */
export async function findAipyPort(apiKey, signal) {
  if (!aipyLocalSupported()) return null
  try {
    const ports = process.platform === "darwin" ? macLocalPorts() : winLocalPorts()
    if (!ports.length) return null

    // AiPy 同时开多个本地服务（character / sandbox / …）。
    // 真正的任务 API 是 qN server：带正确 key 访问 / 会回 "Greetings from AiPy Pro x.y.z!"。
    // 认不出"谁在说话"就宁可不返回 —— 靠猜端口往别人服务上 POST 是更坏的结果。
    for (const port of ports) {
      if (signal?.aborted) return null
      try {
        const timeout = AbortSignal.timeout(1500)
        const res = await fetch(`http://127.0.0.1:${port}/`, {
          headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        })
        const text = await res.text()
        if (/Greetings from AiPy/i.test(text)) return port
      } catch {}
    }
    return null
  } catch {
    return null
  }
}

/** Windows：tasklist 认进程名，netstat 拿它监听的 127.0.0.1 端口 */
export function winLocalPorts(run = execSync) {
  const tasks = run('tasklist /FI "IMAGENAME eq AiPyPro.exe" /FO CSV /NH', {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  })
  const pids = new Set()
  for (const line of tasks.split(/\r?\n/)) {
    const m = line.match(/"AiPyPro\.exe","(\d+)"/i)
    if (m) pids.add(m[1])
  }
  if (!pids.size) return []

  const net = run("netstat -ano -p tcp", { encoding: "utf8", windowsHide: true, timeout: 5000 })
  const ports = []
  for (const line of net.split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i)
    if (m && pids.has(m[2])) ports.push(Number(m[1]))
  }
  return ports
}

/**
 * macOS：pgrep -f 认 app bundle 里的可执行文件，lsof 拿它监听的 127.0.0.1 端口。
 *
 * 两个都走 argv 数组，不拼 shell 字符串 —— 进程路径里带空格（`AiPy Pro.app`），
 * 拼字符串就会在空格处被切断，pgrep 一个都匹配不到。
 * pgrep / lsof 没命中时退出码是 1，execFileSync 会抛，这里按"没找到"处理。
 */
export function macLocalPorts(run = execFileSync) {
  const opts = { encoding: "utf8", timeout: 5000 }
  let out = ""
  try {
    out = run("pgrep", ["-f", AIPY_MAC_BINARY], opts)
  } catch {
    return []
  }
  const pids = out
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
  if (!pids.length) return []

  let net = ""
  try {
    net = run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", ...pids.flatMap((p) => ["-p", p])], opts)
  } catch {
    return [] // lsof 对没有监听 socket 的进程返回 1 —— 那就是没有
  }
  const ports = new Set()
  for (const m of net.matchAll(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/g)) ports.add(Number(m[1]))
  return [...ports]
}

/** 调 AiPy 本地 API：POST /api/aipy/createTask，body 是参数数组。signal：宿主取消即停 */
export async function createAipyTask({ port, apiKey, title, instruction, model, signal }) {
  const timeout = AbortSignal.timeout(30_000)
  const res = await fetch(`http://127.0.0.1:${port}/api/aipy/createTask`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify([{ force: true, title, instruction, model }]),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  })
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`AiPy 本地接口返回的不是 JSON：${text.slice(0, 200)}`)
  }
  if (!res.ok || body?.error) throw new Error(body?.error || `HTTP ${res.status}`)
  return body?.data
}

/**
 * 创建 n 个 AiPy 任务（会话）。返回实际创建数与原因。
 * 任一环节缺失（没装 / 没运行 / 没 key）都返回 created: 0，不抛。
 */
export async function ensureAipyTasks({ n, model = "qwen3.8-flash", title = "每日任务", instruction = "只回复 OK 两个字，不要做别的事", signal }) {
  if (!n || n <= 0) return { created: 0, reason: "不需要创建" }
  if (signal?.aborted) return { created: 0, reason: "已取消" }
  if (!aipyLocalSupported()) return { created: 0, reason: "当前平台没有 AiPy Pro 客户端（只有 Windows / macOS 有）" }

  const apiKey = await readAipyApiKey()
  if (!apiKey) return { created: 0, reason: "没读到 AiPy 本地 API key（AiPy 未首次启动？）" }

  const port = await findAipyPort(apiKey, signal)
  if (!port) return { created: 0, reason: signal?.aborted ? "已取消" : "没找到 AiPy Pro 的任务 API 端口（客户端没在运行？）" }

  let created = 0
  const ids = []
  for (let i = 0; i < n; i++) {
    // 取消即停：每个任务都是真实计费任务，取消后不能再建（BUG #180 同类）
    if (signal?.aborted) return { created, ids, port, reason: "已取消" }
    try {
      const id = await createAipyTask({
        port,
        apiKey,
        title: `${title} ${i + 1}`,
        instruction,
        model,
        signal,
      })
      if (id) {
        created++
        ids.push(id)
      }
    } catch (e) {
      return { created, ids, port, reason: String(e?.message ?? e).slice(0, 200) }
    }
  }
  return { created, ids, port, reason: null }
}
