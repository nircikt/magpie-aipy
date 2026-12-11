// Trustoken OAuth —— 用官方登录页登录，回调到本机
//
// Trustoken 的网页和 AiPy 客户端用的是同一套 OAuth：
//   client_id     = aipy-pro
//   redirect_uri  = http://127.0.0.1:<随机端口>/oauth/callback（AiPy 用 aipy-pro://oauth）
//   PKCE S256
//   token 端点    = /api/oauth/token（form-urlencoded）
//
// 这样登录页里手机号 / 微信 / 密码三种方式都能用，滑块验证也在网页里由用户过，
// 插件不需要自己实现滑块，也不需要短信接口。
//
// 2026-10-30 起另有一条「注册」链路（流程判据见 src/browser-login.mjs 头注
// 与 src/hooks/methods.mjs 的三道门注释）：
//   受控 Chromium（AiPy UA）→ 用户在原页面注册 → 拷 session cookie → node 补签 code → 换 token。
//   authorizeUrlFor / fetchOAuthCode / codeFromLocation / tokenExpiry 就是给那条链路用的纯函数。

import { createHash, randomBytes } from "node:crypto"
import { WEB } from "./context.mjs"
import { AIPY_UA } from "./ua.mjs"
import { fetchOf } from "./api.mjs"

const CLIENT_ID = "aipy-pro"
const SCOPE = "all"

/** AiPy 客户端用的 redirect_uri（注册流程固定用它；不是本机 http 回调） */
export const AIPY_REDIRECT_URI = "aipy-pro://oauth"

/** PKCE：verifier 32 字节 base64url（43 字符），challenge = SHA256(verifier) 的 base64url */
export function makePkce() {
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  return { verifier, challenge }
}

/** 拼 /api/oauth/authorize 的地址（注册流程用 aipy-pro://oauth 回调）。
 *
 * `aff` 是邀请码：新号注册时服务端会把它记成注册来源；不传就等于没有邀请人。
 * 旧的本机回调流程 `beginOAuth` 一直带这个参数，注册流程最初漏了——补上。
 */
export function authorizeUrlFor(challenge, redirectUri = AIPY_REDIRECT_URI, aff = "") {
  const u = new URL(`${WEB}/api/oauth/authorize`)
  const params = {
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPE,
    client_id: CLIENT_ID,
    lang: "zh",
  }
  if (aff) params.aff = aff
  u.search = new URLSearchParams(params).toString()
  return u.toString()
}

/** 从 302 的 Location 里取 code：`aipy-pro://oauth?code=xxx&site=cn` */
export function codeFromLocation(location) {
  const loc = String(location || "")
  // 大小写不敏感：与 methods 粘贴回退正则 /^aipy-pro:\/\/oauth\?/i 同口径，
  // 大写 AIPY-PRO://OAUTH?code= 也能取（第十四轮 P2）。URL 解析本身scheme 不敏感。
  if (!loc.toLowerCase().startsWith(`${AIPY_REDIRECT_URI}?`.toLowerCase())) {
    // 错误文案只留 origin+path，绝不带 query（code 会进日志/卡片，A14 卫生）
    throw new Error(`OAuth 302 的 Location 不是 aipy-pro://oauth（实际：${loc.split(/[?#]/)[0].slice(0, 120)}）`)
  }
  // 手工取 code：URLSearchParams 会把裸 `+` 解码成空格——code 若是标准 base64（含 +）
  // 会被腐蚀换 token 必败（r22 自检；当前厂商发 base64url 无 +，属防御性修复）。
  // decodeURIComponent 只解 %XX，不动 +。
  const q = loc.slice(loc.indexOf("?") + 1).split("#")[0]
  let code = ""
  for (const pair of q.split("&")) {
    const i = pair.indexOf("=")
    if (i > 0 && pair.slice(0, i) === "code") {
      try { code = decodeURIComponent(pair.slice(i + 1)) } catch { code = pair.slice(i + 1) }
      break
    }
  }
  if (!code) throw new Error("OAuth 302 的 Location 里没有 code")
  return code
}

/**
 * node 补签：带浏览器拷来的 session cookie + AiPy UA 重新 GET authorize，
 * redirect:"manual" 读 302 的 Location 拿 code（文档 5.1：浏览器里拦不到自定义协议）。
 */
export async function fetchOAuthCode({ challenge, sessionCookie, userAgent, redirectUri = AIPY_REDIRECT_URI, signal }) {
  if (!sessionCookie) throw new Error("缺少 session cookie，无法补签 OAuth code")
  const res = await fetchOf()(authorizeUrlFor(challenge, redirectUri), {
    redirect: "manual",
    headers: {
      cookie: `session=${sessionCookie}`,
      // 调用方一般传 aipyUserAgent()；没传也必须带官方 UA，不能落到 fetch 的默认值
      "user-agent": userAgent || AIPY_UA,
      accept: "text/html,application/xhtml+xml",
    },
    // 外部取消信号与 30s 超时合并：宿主取消登录时这一步也立即中断（第八轮 P1）。
    signal: signal ? AbortSignal.any([AbortSignal.timeout(30_000), signal]) : AbortSignal.timeout(30_000),
  })
  if (res.status !== 302) {
    // 不读不 cancel 的 body 会占住 socket 直到 GC（第十六轮 P2，exchangeOAuthCode 有读唯独这条漏）。
    try { res.body?.cancel().catch(() => {}) } catch {}
    throw new Error(`补签 authorize 期望 302，实际 ${res.status}（cookie 可能已失效）`)
  }
  const location = res.headers.get("location") || ""
  try { res.body?.cancel().catch(() => {}) } catch {}
  return codeFromLocation(location)
}

/** 只读一次响应体（文档坑 5.6：text() 之后再 json() 会炸） */
export async function readJsonBody(res) {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`OAuth 响应不是 JSON：${text.slice(0, 200)}`)
  }
}

/** token 响应的形状（文档第 4 节判据：access_token 存在且 expires_in ≈ 2592000） */
export const TOKEN_TTL_SECONDS = 2_592_000
export function tokenExpiry(json, now = Date.now()) {
  if (!json?.access_token) {
    throw new Error(`OAuth token 响应里没有 access_token（字段：${Object.keys(json || {}).join(", ")}）`)
  }
  const ttl = Number(json.expires_in ?? TOKEN_TTL_SECONDS)
  if (!Number.isFinite(ttl) || ttl <= 0) throw new Error("OAuth token 的 expires_in 不合法")
  return {
    accessToken: String(json.access_token),
    refreshToken: String(json.refresh_token || ""),
    expiresAt: now + ttl * 1000,
    expiresIn: ttl,
  }
}

/** 用授权码换 token（PKCE） */
export async function exchangeOAuthCode({ code, verifier, redirectUri, signal }) {
  const body = new URLSearchParams({
    code,
    redirect_uri: redirectUri,
    client_id: CLIENT_ID,
    code_verifier: verifier,
    grant_type: "authorization_code",
  })
  const res = await fetchOf()(`${WEB}/api/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      // 官方 AiPy Pro 客户端 UA（唯一常量在 src/ua.mjs）
      "user-agent": AIPY_UA,
    },
    body,
    // 外部取消信号与 30s 超时合并：宿主取消登录时兑换 token 也立即中断（第八轮 P1）。
    signal: signal ? AbortSignal.any([AbortSignal.timeout(30_000), signal]) : AbortSignal.timeout(30_000),
  })
  const json = await readJsonBody(res)
  if (!res.ok) {
    throw new Error(json?.error_description || json?.error || `HTTP ${res.status}`)
  }
  if (!json?.access_token) throw new Error("OAuth token 响应里没有 access_token")
  return json
}
