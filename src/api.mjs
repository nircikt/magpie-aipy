// src/api.mjs —— Trustoken 的两层 API
//
//   模型网关   https://api.trustoken.cn/v1      OpenAI 兼容，Bearer <api_key>
//   账号 API   https://www.trustoken.cn/api     new-api，Bearer <access_token> + New-Api-User
//
// 三个约定（与脚手架一致）：
//   ① 统一出口 read()：非 2xx、success:false、坏 JSON 都在这里变成异常
//   ② 模型级错误用 404，不要 401 —— 401 会被 magpie 当成登录失效，整个账号被停
//   ③ 每个请求都带超时

import { BASE, WEB, QUOTA_PER_CNY, QUOTA_PER_STONE } from "./context.mjs"
import { AIPY_UA as UA } from "./ua.mjs"
import { hasNum } from "./num.mjs"

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", url = "" } = {}) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.url = url
  }
}

export const TIMEOUT = { short: 10_000, long: 120_000 }

// 宿主注入的 fetch（铁律 3）。只在真的给了函数时设置，绝不用 undefined 覆盖
// （todeskai 陷阱 #166：工厂({}) 把测试 stub 重置回全局）。生产网关/GUI 各加载一份
// 模块、各自设置同一个宿主 fetch，无跨实例串扰。
let injectedFetch = null
export function configureFetch(fn) {
  if (typeof fn === "function") injectedFetch = fn
}
export const fetchOf = () => injectedFetch ?? globalThis.fetch

/** 合并外部 signal 与超时 signal（任一触发即 abort） */
function withTimeoutSignal(timeout, signal) {
  const t = AbortSignal.timeout(timeout)
  return signal ? AbortSignal.any([t, signal]) : t
}

// 与 AiPy Pro 客户端同款 UA（2026-11-04 实测：签到 / 任务状态接口对 UA 不敏感，
// 三种 UA 返回一致；统一成客户端 UA 是为了将来风控收紧时仍有正确身份，别退回裸露的库名）
// 值只在 src/ua.mjs 里定义一份，loader / browser-login / oauth 取的是同一个常量。

export function headersFor(auth = {}) {
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": UA,
  }
  if (auth.token) h.authorization = `Bearer ${auth.token}`
  return h
}

function webHeaders(token, uid) {
  const h = headersFor({ token })
  if (uid !== undefined && uid !== null && String(uid) !== "") h["new-api-user"] = String(uid)
  return h
}

export async function read(res, url = "") {
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(`返回的不是 JSON：${text.slice(0, 200)}`, { status: res.status, url })
  }
  if (!res.ok) {
    throw new ApiError(body?.message || body?.error?.message || `HTTP ${res.status}`, {
      status: res.status,
      code: String(body?.code ?? body?.error?.code ?? ""),
      url,
    })
  }
  if (body && body.success === false) {
    throw new ApiError(body.message || "接口返回 success:false", {
      status: res.status,
      code: String(body?.code ?? ""),
      url,
    })
  }
  return body
}

async function request(url, { method = "GET", headers, body, timeout = TIMEOUT.short, signal } = {}) {
  const res = await fetchOf()(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: withTimeoutSignal(timeout, signal),
  })
  return read(res, url)
}

// ── 账号 API（www.trustoken.cn/api） ──────────────────────────────────

async function webGet(path, token, uid, signal) {
  return request(`${WEB}${path}`, { headers: webHeaders(token, uid), signal })
}

/**
 * POST 但**不因 success:false 抛异常** —— 签到/领奖的「今天已签」「未到时间」
 * 都是 HTTP 200 + success:false，属于正常业务结果，由调用方解释。
 */
async function webPostSoft(path, token, uid, body, signal) {
  const url = `${WEB}${path}`
  const res = await fetchOf()(url, {
    method: "POST",
    headers: webHeaders(token, uid),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: withTimeoutSignal(TIMEOUT.short, signal),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(`返回的不是 JSON：${text.slice(0, 200)}`, { status: res.status, url })
  }
  if (!res.ok) {
    throw new ApiError(json?.message || `HTTP ${res.status}`, {
      status: res.status,
      code: String(json?.code ?? ""),
      url,
    })
  }
  return json
}

export async function sendSmsCode(mobile) {
  const body = await webPostSoft("/api/sms/code", "", null, { mobile })
  if (body.success === false) {
    throw new ApiError(body.message || "短信发送失败：可能触发了风控，或号码格式不对", {
      url: `${WEB}/api/sms/code`,
    })
  }
  return body
}

export async function loginMobile(phone_number, code, aff = "") {
  const body = await webPostSoft("/api/user/login/mobile", "", null, { phone_number, code, aff })
  if (body.success === false) {
    throw new ApiError(body.message || "登录失败：验证码错误或已过期", {
      url: `${WEB}/api/user/login/mobile`,
    })
  }
  return body
}

export async function registerMobile(phone_number, code, aff_code = "") {
  const body = await webPostSoft("/api/user/register/mobile", "", null, {
    phone_number,
    code,
    aff_code,
  })
  if (body.success === false) {
    throw new ApiError(body.message || "注册失败：验证码错误或邀请码无效", {
      url: `${WEB}/api/user/register/mobile`,
    })
  }
  return body
}

export async function fetchSelf(token, uid, opts = {}) {
  const body = await webGet("/api/user/self", token, uid, opts.signal)
  return body.data
}

export async function fetchTokenList(token, uid, opts = {}) {
  const size = 100
  const out = []
  // 翻页：>100 令牌时唯一可复用的无限制令牌可能在第 2 页，只拉第一页会让 ensureApiKey 每次登录
  // 新建令牌、新令牌又进列表把无限制令牌越推越后，令牌数单调增长（第十九轮 P2）。兼容 data 数组
  // 与 data.items 两种形状；短页/空页即停，收满 total 即停，设 10 页上限防上游 total 异常死循环。
  for (let p = 0; p < 10; p++) {
    const body = await webGet(`/api/token/?p=${p}&size=${size}`, token, uid, opts.signal)
    const items = Array.isArray(body.data) ? body.data : (body.data?.items ?? [])
    out.push(...items)
    if (items.length < size) break
    const total = Number(body.data?.total)
    if (Number.isFinite(total) && total > 0 && out.length >= total) break
  }
  return out
}

export async function createApiToken(token, uid, name, opts = {}) {
  const body = await request(`${WEB}/api/token/`, {
    method: "POST",
    headers: webHeaders(token, uid),
    signal: opts.signal,
    body: {
      name,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: "",
      allow_ips: "",
      group: "",
    },
  })
  return body.data ?? body
}

export async function checkinStatus(token, uid, opts = {}) {
  const body = await webGet("/api/user/checkin/status", token, uid, opts.signal)
  return body.data
}

/** 签到：success:false + message 是「未到窗口」等正常结果，不抛 */
export async function doCheckin(token, uid, opts = {}) {
  return webPostSoft("/api/user/checkin", token, uid, undefined, opts.signal)
}

export async function dailyTaskStatus(token, uid, opts = {}) {
  const body = await webGet("/api/user/daily_tasks/status", token, uid, opts.signal)
  return body.data?.tasks ?? []
}

export async function claimDailyTask(token, uid, task_type, opts = {}) {
  return webPostSoft("/api/user/daily_tasks/claim", token, uid, { task_type }, opts.signal)
}

// ── 公开端点（不用登录，也不带任何账号身份） ─────────────────────────
//
// 四个端点 2026-12-07 实测都是 200：价格表、活动列表、等级门槛、新号奖励。
// 它们让插件在**未登录**时也能画出模型价格、免费标记和活动 —— 不需要先拿 token。

async function publicGet(path, timeout = TIMEOUT.short, signal) {
  const url = `${WEB}${path}`
  const res = await fetchOf()(url, {
    headers: { accept: "application/json", "user-agent": UA },
    signal: withTimeoutSignal(timeout, signal),
  })
  return read(res, url)
}

/** 站点配置：quota_per_unit、签到/任务开关、注册奖励、邀请奖励… */
export async function fetchSiteStatus(opts = {}) {
  const body = await publicGet("/api/status", TIMEOUT.short, opts.signal)
  return body?.data ?? {}
}

/** 价格表（含 model_ratio / model_price / completion_ratio / enable_groups） */
export async function fetchPricing() {
  const body = await publicGet("/api/pricing")
  return Array.isArray(body?.data) ? body.data : []
}

/** 活动中心列表（含 quota 与起止时间） */
export async function fetchActivities() {
  const body = await publicGet("/api/activity_list")
  return Array.isArray(body?.data) ? body.data : []
}

/** 等级门槛（凡人 / 筑基 / 金丹） */
export async function fetchLevelBenefits() {
  const body = await publicGet("/api/level_benefits")
  return body?.data ?? {}
}

/** 新号注册奖励（`{amount, amount_text, quota}`），展示用，不接受任何身份 */
export async function fetchRegisterReward(opts = {}) {
  const body = await publicGet("/api/user/register/reward", TIMEOUT.short, opts.signal)
  return body?.data ?? {}
}

/** 我的邀请统计（pending = 待结算人数）；需要登录 */
export async function fetchInvitations(token, uid, opts = {}) {
  const body = await webGet("/api/inviter/invitations/summary", token, uid, opts.signal)
  return body?.data ?? {}
}

/** 提交活动申请（`content` ≤ 3000 字，前端上限 3000，服务端再校验） */
export async function submitActivityApplication(token, uid, { activity_id, content }, opts = {}) {
  return webPostSoft("/api/activity/application", token, uid, { activity_id, content }, opts.signal)
}


/** 复用判据：只认「无限额度 + 无模型/IP 限制 + **永久**」的通用令牌。
 *  带到期时间的令牌（哪怕还没到期）也不复用（r25 自检）：插件的核心假设是 apiKey 永久
 *  （refresh.mjs 的 30 天自续、usage 的计费降级、备份恢复都建立在它上）。复用一把
 *  1 小时后到期的临时令牌 = 1 小时后模型调用静默全死、refresh 探活 401 冤报登录失效。
 *  expired_time<0＝永不过期（new-api 约定）；null/缺字段按永久处理（与原口径一致）。
 *  没有永久令牌就 createApiToken 建一把（它建的就是 unlimited/无限制/永不过期）。 */
export function isPermanentUnrestricted(t) {
  return (
    t?.unlimited_quota === true &&
    !t?.model_limits_enabled &&
    String(t?.allow_ips ?? "").trim() === "" &&
    (t?.expired_time == null || Number(t.expired_time) < 0)
  )
}

/** 拿一个可用的 API key：只复用永久且无限制的通用令牌，没有就创建一把 */
export async function ensureApiKey(token, uid, name = "magpie", opts = {}) {
  const tokens = await fetchTokenList(token, uid, opts)
  const live = tokens.filter((t) => Number(t?.status) === 1 && t?.key)
  // 用户自建的限模型/限 IP/已过期令牌即便 unlimited_quota=true，选中也会聊天 403「API令牌余额受限」
  // 或模型受限而账号其实有钱（第八轮 P1）。带到期时间的未过期令牌同样不凑数（r25，见上）。
  const unrestricted = live.find(isPermanentUnrestricted)
  if (unrestricted) return unrestricted.key
  // 没有完全无限制的通用令牌 → 创建插件专用令牌（createApiToken 建的是 unlimited/无模型/IP限制/永不过期），
  // 不拿受限令牌凑数。
  const created = await createApiToken(token, uid, `${name}-${Date.now().toString(36)}`, opts)
  const key = created?.key ?? created?.data?.key
  if (!key) throw new ApiError("令牌列表为空，创建新令牌也没有返回 key", { url: `${WEB}/api/token/` })
  return key
}

// ── 模型网关（api.trustoken.cn/v1） ──────────────────────────────────

export async function fetchV1Models(apiKey, opts = {}) {
  const body = await request(`${BASE}/models`, { headers: headersFor({ token: apiKey }), signal: opts.signal })
  return Array.isArray(body?.data) ? body.data : []
}

/**
 * 用**永久网关令牌**（auth.apiKey）读账户钱包 —— 账号登录令牌失效时唯一还能拿到余额的路。
 *
 * 为什么这条路存在：登录 access_token 30 天到期，且上游**没有** refresh_token 端点
 * （见 src/hooks/refresh.mjs 的实测记录）。令牌一旦被上游作废，`/api/user/self` 就只剩
 * `{"success":false,"message":"无权进行此操作，access token 无效"}`；但模型网关那把
 * apiKey 是永久的，OpenAI 兼容的计费端点照样认它 —— 于是「余额」不必跟着登录态一起失效。
 *
 * 两个端点的口径（2026-11-28 逐值对拍，两个 `/api/user/self` 还活着的账号）：
 *
 *   GET /v1/dashboard/billing/subscription → hard_limit_usd = (剩余 + 已用) quota ÷ 500000
 *   GET /v1/dashboard/billing/usage        → total_usage    = 已用 quota ÷ 5000（即已用灵石）
 *
 *   ⇒ 剩余灵石 = hard_limit_usd × 100 − total_usage
 *
 *   94   → 9400   − 7347.3022 = 2052.70（self.quota 10,263,489 ⇒ 2052.70，逐位相同）
 *   96.5 → 9650   − 7878.809  = 1771.19（self.quota  8,855,955 ⇒ 1771.19，逐位相同）
 *
 * ⚠ 两个端点的除数**不同**（subscription 是 500000/USD，usage 是 5000/USD），
 *   不能把两个数字直接相减 —— 必须先各自换算成 quota 再算余额。
 * ⚠ 只读，不写；余额取整误差来自上游自己的浮点，不做二次修约。
 */
export async function fetchBillingBalance(apiKey, opts = {}) {
  if (!apiKey) throw new ApiError("没有可用的网关令牌，读不到计费信息", { url: `${BASE}/dashboard/billing/subscription` })
  const headers = headersFor({ token: apiKey })
  const [sub, use] = await Promise.all([
    request(`${BASE}/dashboard/billing/subscription`, { headers, signal: opts.signal }),
    request(`${BASE}/dashboard/billing/usage`, { headers, signal: opts.signal }),
  ])
  // ⚠ Number(null/""/false/" "/[])===0 会骗过 isFinite：hard_limit_usd 坏值会算出
  //   grantedQuota=0 → stones=-used 负余额。hasNum 统一排除（第七轮 P1），缺字段抛错走 kept。
  if (!hasNum(sub?.hard_limit_usd) || !hasNum(use?.total_usage)) {
    throw new ApiError("网关计费接口没有返回 hard_limit_usd / total_usage，无法换算灵石", {
      url: `${BASE}/dashboard/billing/subscription`,
    })
  }
  const grantedQuota = Number(sub.hard_limit_usd) * QUOTA_PER_CNY
  const usedQuota = Number(use.total_usage) * QUOTA_PER_STONE
  return {
    stones: (grantedQuota - usedQuota) / QUOTA_PER_STONE,
    used: usedQuota / QUOTA_PER_STONE,
  }
}

/** 一次最小的 chat 调用（给每日任务用） */
export async function chatOnce(apiKey, { model, content, max_tokens = 16, headers = {}, signal } = {}) {
  const body = await request(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { ...headersFor({ token: apiKey }), ...headers },
    body: {
      model,
      messages: [{ role: "user", content }],
      max_tokens,
      stream: false,
    },
    timeout: TIMEOUT.long,
    signal,
  })
  return body
}

// ── 错误语义 ─────────────────────────────────────────────────────────

export function asModelError(e, modelId = "") {
  if (!(e instanceof ApiError)) return e
  const looksLikeModel = /model|模型|not found|不存在|no access|未开通/i.test(String(e.message))
  if (looksLikeModel || e.status === 400 || e.status === 422) {
    return Object.assign(new ApiError(e.message, { status: 404, code: e.code, url: e.url }), {
      modelId,
    })
  }
  return e
}

export function asSignInExpired(message = "登录已失效") {
  return Object.assign(new Error(message), { signIn: "expired" })
}

export function isAuthFailure(e) {
  return e instanceof ApiError && (e.status === 401 || e.status === 403)
}

/** new-api 账号接口在「登录令牌被作废」时的**精确原话**（2026-11-28 实测多个号同一句）。
 *  刻意不含裸 unauthorized / 请重新登录 / 未登录 等泛词 —— 那些会出现在 WAF/限流/代理
 *  错误里，泛匹配会把 429/5xx/网络抖动冤判成登录失效（skill A5/A6 / BUG #143 同族）。 */
const LOGIN_DEAD =
  /access\s*token\s*(?:无效|失效|过期|不存在|错误)|(?:无效|失效|过期)的?\s*access\s*token|invalid\s+access\s+token|access\s+token\s*(?:is\s+)?(?:invalid|expired|revoked)|无权进行此操作/i

/**
 * 这条错误是不是「账号登录令牌已经不能用了」（不是额度、不是网络、不是 WAF）。
 *
 * 判据收紧：① 真 401；② HTTP 200 + success:false 且命中 new-api 作废原话
 * （`/api/user/self` 对作废令牌回 200 + `无权进行此操作，access token 无效`）。
 * 429/5xx/其它状态码、非 JSON 的 HTML（WAF/代理拦截）一律不判死。
 */
export function isAccountLoginDead(e) {
  if (!(e instanceof ApiError)) return false
  if (e.status === 401) return true
  if (/返回的不是 JSON/.test(String(e.message ?? ""))) return false
  if (e.status && e.status !== 200 && e.status !== 0) return false
  return LOGIN_DEAD.test(String(e.message ?? ""))
}
