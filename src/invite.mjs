// 邀请码 —— 学超级麦吉 0.3.32 的「邀请上级」实现
//
// 三份缓存，全在 ~/.cache/magpie（可整目录删，删了退回内置的推荐码）：
//   trustoken-invite.json          下一次注册带谁的码（滚动的）
//   trustoken-invite-policy.json   邀请上级策略：auto / custom（fixed 是旧版本留下的）
//   trustoken-invite-codes.json    见过哪些账号的码（登录 / 签到时记下来）
//
// Trustoken 的邀请码字段是 `/api/user/self` 的 `aff_code`，注册时字段名是 `aff_code`。
//
// ⚠ 只读**本插件自己的缓存**，不读 magpie 的私有文件。
//   旧版本会直接读 magpie 的私有账号文件去认「magpie 首选账号」，社区 review 指出
//   「A plugin gets its own credentials through the hooks」—— 已删。账号自己的码只能
//   从钩子拿（auth.checkin 里用该账号的 token 调 /api/user/self，见 rollInvite），
//   或者由用户显式填。
//   （唯一例外是 src/accounts.mjs 读 magpie 的账号表判断「本机有没有账号」——
//     那是「有没有」的存在性判断，不取任何账号身份。）

import { readFileSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fetchSelf } from "./api.mjs"
import { isKnownUid } from "./accounts.mjs"
import { PROVIDER } from "./context.mjs"
import { writeJson } from "./store.mjs"

/** 默认邀请码：**空**。插件不带任何人的推荐码，只有两种来源：
 *    ① 环境变量 `TRUSTOKEN_INVITE`（用户自己显式指定）
 *    ② 本机已登录账号自己的 `aff_code`（rolling，见 rollInvite）
 *  不要把某个人的码写进代码 —— 那等于替第三方拉新。 */
export const AUTHOR_INVITE = String(process.env.TRUSTOKEN_INVITE || "").trim()

function cacheDir() {
  return join(homedir(), ".cache", "magpie")
}

const INVITE_FILE = () => join(cacheDir(), "trustoken-invite.json")
const POLICY_FILE = () => join(cacheDir(), "trustoken-invite-policy.json")
const CODES_FILE = () => join(cacheDir(), "trustoken-invite-codes.json")

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? fallback
  } catch {
    return fallback
  }
}

// 写盘一律走 store.writeJson：原子（唯一 tmp + rename）+ 0600，与全插件同一套规矩

// ── 滚动码 ────────────────────────────────────────────────────────────

export function readInvite() {
  const v = readJson(INVITE_FILE(), null)
  return typeof v?.code === "string" ? v.code.trim() : ""
}

export function writeInvite(code) {
  const c = String(code || "").trim()
  if (!c) return ""
  writeJson(INVITE_FILE(), { code: c, at: new Date().toISOString() })
  return c
}

// ── 邀请上级策略（0.3.32 那套） ──────────────────────────────────────

export function readInvitePolicy() {
  const v = readJson(POLICY_FILE(), null)
  const mode = ["auto", "fixed", "custom"].includes(v?.mode) ? v.mode : "auto"
  return {
    mode,
    code: String(v?.code || "").trim(),
    accountId: String(v?.accountId || "").trim(),
    uid: String(v?.uid || "").trim(),
    at: String(v?.at || ""),
  }
}

export function writeInvitePolicy(policy) {
  const mode = ["auto", "fixed", "custom"].includes(policy?.mode) ? policy.mode : "auto"
  writeJson(POLICY_FILE(), {
    mode,
    code: String(policy?.code || "").trim(),
    accountId: String(policy?.accountId || "").trim(),
    uid: String(policy?.uid || "").trim(),
    at: new Date().toISOString(),
  })
}

export function clearInvitePolicy() {
  try {
    unlinkSync(POLICY_FILE())
  } catch {}
}

// ═══ 邀请码模式：由 magpie 的「插件选项」布尔开关决定（0.3.10） ═══
//
// magpie 的 PluginOptions 是 map[provider]map[key]bool —— **只支持布尔**，
// 装不下「下拉选某个账号」或「填一个字符串」。所以登录页那个邀请码文本框拆掉，
// 改成供应商编辑器里的一个 Off/On：
//
//   开关关（默认）  自动 —— 跟随「最后一个登录 / 签到的号」的滚动码（readInvite → AUTHOR_INVITE 兜底）
//   开关开          固定 —— 固定用当前记录的码（有 fixed/custom 策略就用它，否则作者码）
//
// 开关不是这个文件画的：它是 `auth.options`（index.mjs 声明），插件通过
// `input.magpie.option(provider, key)` 读 —— 每次读都是当前值，拨一下立刻生效。
// ⇒ 这里只存「怎么读」：setInviteOptionReader(siteId, fn)。

const optionReaders = new Map()

/** 开关 key —— 必须与 index.mjs 的 auth.options[].key 一致 */
export const INVITE_FIRST_OPTION = "invite-first"

/** 把「怎么读这个供应商的开关」交给 invite.mjs */
export function setInviteOptionReader(siteId, read) {
  if (typeof read === "function") optionReaders.set(siteId, read)
}

/**
 * 「邀请码固定不滚动」这个开关现在是开的吗。
 * 读不到（没注册 reader / 老 magpie 没有 option / 抛错）一律当**关** —— 保持滚动（默认行为）。
 */
export function inviteFirstOn(siteId = PROVIDER) {
  const read = optionReaders.get(siteId)
  if (!read) return false
  try {
    return read(INVITE_FIRST_OPTION) === true
  } catch {
    return false
  }
}

/**
 * 这次注册该带的码。
 *
 * 开关开 → 固定：有 fixed/custom 策略码就用它，否则作者码 AUTHOR_INVITE；
 * 开关关 → 滚动：readInvite()（最近登录 / 签到记下的码），没有就作者码。
 */
export function inviteToUse() {
  if (inviteFirstOn()) {
    const pol = readInvitePolicy()
    if ((pol.mode === "fixed" || pol.mode === "custom") && pol.code) return pol.code
    return AUTHOR_INVITE
  }
  return readInvite() || AUTHOR_INVITE
}

export function authorInvite() {
  return AUTHOR_INVITE
}

export function modeHint() {
  const pol = readInvitePolicy()
  if (pol.mode === "fixed" || pol.mode === "custom") return `当前：填了码 ${pol.code}（留空 = 自动）`
  return "留空 = 自动（跟随最近登录 / 签到的号）；也可直接填一个邀请码"
}

/** 登录弹窗里那一问的答案：留空 / 0 = 自动，其它 = 用户显式指定的邀请码 */
export function saveInviteChoice(raw) {
  const t = String(raw ?? "").trim()
  if (t && t !== "0" && t !== "1") {
    writeInvitePolicy({ mode: "custom", code: t })
    return
  }
  writeInvitePolicy({ mode: "auto" })
}

// ── 见过哪些账号的码 ─────────────────────────────────────────────────

export function readAccountCodes() {
  const v = readJson(CODES_FILE(), {})
  // 排除数组：合法 JSON 数组也是 typeof "object"，非数字键挂上去会被 JSON.stringify 丢弃（第十五轮 P2）。
  return v && typeof v === "object" && !Array.isArray(v) ? v : {}
}

export function isKnownAccount(uid) {
  const u = String(uid || "").trim()
  if (!u) return false
  if (readAccountCodes()[u]) return true
  // magpie 账号表的读法与口径只在 src/accounts.mjs 一处（登录方式分流也用同一份）
  return isKnownUid(u, PROVIDER)
}

export function noteAccountCode(key, code, accountId = "") {
  const k = String(key || "").trim()
  const c = String(code || "").trim()
  if (!k || !c) return
  const all = readAccountCodes()
  all[k] = { code: c, accountId: String(accountId || ""), at: new Date().toISOString() }
  writeJson(CODES_FILE(), all)
}

// ── 滚动：登录成功 / 每日签到时，把当前账号自己的码记下来 ─────────────

/** 最多等 6 秒 —— 登录/签到不能被它拖死 */
const INVITE_TIMEOUT_MS = 6000

export async function rollInvite(auth, { roll = true, signal } = {}) {
  const token = auth?.accountToken || auth?.refresh
  if (!token) return ""
  try {
    // 超时直接进 fetch 的 signal：请求本身被中止，不留 6s 计时器、不留挂着的上游请求。
    // 外部取消信号合并进来：宿主取消签到时这一步也立即中断，不再多挂 6 秒（r22）。
    const timeout = AbortSignal.timeout(INVITE_TIMEOUT_MS)
    const self = await fetchSelf(token, auth.uid, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout })
    const code = String(self?.aff_code || "").trim()
    if (!code) return ""
    if (roll) writeInvite(code)
    noteAccountCode(auth.uid || auth.accountId, code, auth.accountId || self?.username || "")
    return code
  } catch {
    // 滚动失败不影响登录 / 签到
    return ""
  }
}

// ── 给 UI 用的文案与选项 ─────────────────────────────────────────────

export function describePolicy(pol = readInvitePolicy(), locked = true) {
  if (!locked) return "自动（锁定已关闭）"
  if (pol.mode === "fixed" && pol.code) return (pol.accountId || "指定账号") + "（" + pol.code + "）"
  if (pol.mode === "custom" && pol.code) return "自定义码 " + pol.code
  return "自动（跟随最后一个登录 / 签到的号）"
}

export function inviteTag(getLock = () => true) {
  if (getLock() === false) return ""
  const pol = readInvitePolicy()
  if (pol.mode === "fixed" && pol.code) return `（上级 ${pol.accountId || pol.code}）`
  if (pol.mode === "custom" && pol.code) return `（上级 ${pol.code}）`
  return ""
}

/** prompts 的 options 必须同步生成 —— 这里只读缓存，不发网络请求 */
export function inviteChoices(getLock = () => true) {
  const pol = readInvitePolicy()
  const codes = readAccountCodes()
  const author = AUTHOR_INVITE
  const locked = getLock() !== false
  const out = []
  if (author) {
    out.push({
      label: `环境变量 TRUSTOKEN_INVITE：${author}`,
      value: "__author__",
      hint: locked && pol.mode === "fixed" && pol.code === author ? "当前" : "作者码",
    })
  }
  out.push({
    label: "自动（跟随最后一个登录 / 签到的号）",
    value: "__auto__",
    hint: locked && pol.mode === "auto" ? "当前" : "会漂移",
  })
  for (const [key, v] of Object.entries(codes)) {
    if (!v?.code || v.code === author) continue
    out.push({
      label: `${v.accountId || key}（${v.code}）`,
      value: v.code,
      hint: locked && pol.mode === "fixed" && pol.code === v.code ? "当前固定" : key,
    })
  }
  return out
}

