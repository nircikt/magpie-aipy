// ② auth.methods[] —— 登录 / 添加账号的入口，**恒定四条**（顺序永不变化）
//
//   ① 本机登录（读取 AiPy 会话）   —— 点一下把 AiPy Pro 客户端里已登录的号导入
//   ② 手机号登录（弹窗）           —— 受控浏览器完成手机号 / 微信 / 密码登录，插件回收 token
//   ③ 浏览器登录（微信扫码 / 密码） —— 不预设手机号，受控浏览器打开官方登录页，任意方式登录后自动导入
//   ④ 从备份恢复账号               —— 宿主抹库 / 换机后，从 ~/.cache/magpie 的自持备份一键找回
//
// 为什么入口集合必须恒定：magpie 的登录页按 methods 的**位置**（渲染时的 index）回调插件，
// 而插件每次 providers RPC 都现算列表。集合一旦按「有没有账号」收缩，点第 2 条会错配到
// 现算列表里的另一条（实测：点弹窗却执行了查重、报「这个号已经在 magpie 里了」）。
// 所以：**标签固定、顺序固定、条数固定**，动态信息全部放进 authorize() 的 instructions。
//
// 手机号弹窗这条链路的三道门（缺一条静默失败，2026-10-30 e2e 实测）：
//   ① 窗口 UA 必须含 `aipy-pro/*`（服务端靠它认客户端）—— 请求层覆盖，不只是启动参数
//   ② 必须从 /api/oauth/authorize 307 进 /oauth/login 的**同一个标签页**（该页把
//      sessionStorage.layout 置 false，新号才会走注册接口）
//   ③ 登录后 node 带 session cookie 重签 authorize（redirect:manual 读 302 的 Location），
//      再 POST /api/oauth/token 换 access_token
// 详见 src/browser-login.mjs 与 src/oauth.mjs。

import { fetchSelf, ensureApiKey } from "../api.mjs"
import { makePkce, authorizeUrlFor, codeFromLocation, fetchOAuthCode, exchangeOAuthCode, tokenExpiry, AIPY_REDIRECT_URI } from "../oauth.mjs"
import { launchLoginWindow, aipyUserAgent, pickSessionCookie } from "../browser-login.mjs"
import { fileOf, readJson, writeJson, removeJson } from "../store.mjs"
import { readTrustokenToken } from "../aipy-local.mjs"
import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { inviteToUse, rollInvite, isKnownAccount } from "../invite.mjs"
import { pickGroup, saveGroup } from "../header-groups.mjs"

const LOGIN_PAGE = "https://www.trustoken.cn/login"

// ── 自持凭据备份（skill B1）──────────────────────────────────────────
// 宿主重启抹库（BUG #5 / H2）后能一键恢复。只写 ~/.cache/magpie，0600。
// apiKey 永久，备份的主要价值是 accountToken/uid/username 这些宿主可能丢的字段。
function backupDir() {
  return join(homedir(), ".cache", "magpie")
}
export function backupAuth(uid, record, dir = backupDir()) {
  try {
    // uid 过与 store.fileOf 同款 sanitize：掩码手机号 138****0000 的 * 是 Windows 非法文件名字符，
    // 不滤则 writeJson 恒 false 被吞 → 该号备份永远落不了盘，「从备份恢复」找不到它（第十七轮 P2，
    // 第十五轮 fileOf sanitize 的同族漏网：备份走裸 join 不走 fileOf）。读侧正则 ^aipy-auth-.*\.json$ 天然兼容。
    const safeUid = String(uid || "unknown").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    const f = join(dir, `aipy-auth-${safeUid}.json`)
    // 必须走 store.writeJson（唯一 tmp + rename + 0600）：裸 writeFileSync 覆盖写最终文件，
    // 进程写一半被杀（正是备份要防的宿主抹库/崩溃场景）会把该 uid 唯一备份撕成半截 JSON，
    // readNewestBackup 逐文件跳过坏文件 → 恢复入口报「没有可用的备份」（第十二轮 P2）。
    writeJson(f, { ...record, type: "oauth", backedUpAt: Date.now() })
  } catch {
    // 备份写不进去不影响登录
  }
}
/** 读最新一份备份（按 backedUpAt / mtime）；没有返回 null */
export function readNewestBackup(dir = backupDir()) {
  try {
    const files = readdirSync(dir).filter((f) => /^aipy-auth-.*\.json$/.test(f))
    let best = null
    for (const f of files) {
      try {
        const v = JSON.parse(readFileSync(join(dir, f), "utf8"))
        if (!v?.apiKey && !v?.access) continue
        // backedUpAt 缺省时回退文件 mtime：否则旧备份全 at=0，readdir 字典序首个胜出
        // （按 uid 排序非时间），宿主抹库后「一键恢复」可能找回较旧账号（第十四轮 P2）。
        let at = Number(v.backedUpAt || 0)
        if (!at) {
          try { at = statSync(join(dir, f)).mtimeMs } catch {}
        }
        if (!best || at > best.at) best = { at, record: v }
      } catch {}
    }
    return best?.record ?? null
  } catch {
    return null
  }
}

/** 把文本写进系统剪贴板（尽力而为，失败一律吞掉）。三个平台各一条官方命令。 */
function copyText(text) {
  const value = String(text)
  const tryRun = (cmd, args, opts = {}) => {
    try {
      execFileSync(cmd, args, { timeout: 5000, windowsHide: true, ...opts })
      return true
    } catch {
      return false
    }
  }
  if (process.platform === "win32") {
    // PowerShell 的 Set-Clipboard 没有 stdin 形态，只能内联；单引号里 '' 转义已足够
    tryRun("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Set-Clipboard -Value '${value.replace(/'/g, "''")}'`])
    return
  }
  if (process.platform === "darwin") {
    tryRun("pbcopy", [], { input: value })
    return
  }
  if (tryRun("wl-copy", [], { input: value })) return
  if (tryRun("xclip", ["-selection", "clipboard"], { input: value })) return
  tryRun("xsel", ["--clipboard", "--input"], { input: value })
}

function maskPhone(p) {
  return String(p || "").replace(/^(\d{3})\d{4}(\d{4})$/, "$1****$2")
}

/** 取消检查点：登录链路每个阶段前后查一次，取消即抛（loginCallback 的 catch 据 signal.aborted 归一为 failed）。 */
function throwIfAborted(signal) {
  if (signal?.aborted) throw new Error("登录已取消")
}

/**
 * 受控浏览器登录的 auto callback 包装：接 {signal}（契约第二参），宿主取消即关窗，
 * 不让窗口/profile 在取消后再挂 5 分钟（A4）。run 负责真正登录链路。
 */
export function loginCallback(win, run) {
  return async ({ signal } = {}) => {
    if (signal?.aborted) {
      await win.close().catch(() => {})
      return { type: "failed", error: "登录已取消" }
    }
    const onAbort = () => {
      win.close().catch(() => {})
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    try {
      // 把 signal 交给 run：waitForLogin 据此提前退出，取消不再空挂 5 分钟
      return await run(signal)
    } catch (e) {
      if (signal?.aborted) return { type: "failed", error: "登录已取消" }
      return { type: "failed", error: String(e?.message ?? e).slice(0, 500) }
    } finally {
      signal?.removeEventListener?.("abort", onAbort)
      await win.close().catch(() => {})
    }
  }
}

/**
 * 把 access_token 变成 magpie 认的账号。
 * 这里多要一把**网关 apiKey**：登录令牌 30 天到期且没有 refresh，而 apiKey 是永久的
 * —— 模型调用靠它，登录令牌只用来读余额 / 签到 / 活动。
 */
async function completeSignIn(c, data, meta = {}) {
  const signal = meta.signal
  const access = data?.access_token ?? data?.accessToken ?? data?.token
  if (!access) {
    throw new Error(`登录响应里没有 access_token（字段：${Object.keys(data || {}).join(", ")}）`)
  }

  const self = await fetchSelf(access, data?.user?.id ?? data?.id, { signal })
  const uid = self?.id ?? data?.user?.id ?? data?.id
  const phone = self?.username ?? data?.user?.username ?? data?.username ?? ""
  const apiKey = await ensureApiKey(access, uid, "magpie", { signal })
  const expiresIn = Number(data?.expires_in ?? 2_592_000)
  // 取消后不写分组/备份、不返回成功（第八轮 P1：取消只传 waitForLogin，后半链曾仍建 key 写备份）。
  if (signal?.aborted) throw new Error("登录已取消")

  const known = isKnownAccount(uid)
  // signal 必须透传（r23）：宿主取消登录后这一步立即中断——否则不仅多挂 6s，
  // rollInvite 成功后还会把邀请码写进缓存（取消后的写副作用，第八/九轮取消链同族漏网）。
  const ownCode = await rollInvite({ accountToken: access, uid, accountId: maskPhone(phone) || String(uid ?? "") }, { roll: !known, signal })
  // rollInvite 是最长 6s 的网络窗口：期间取消也不能再写分组台账（第九轮 P2，第八轮取消链残留缺口）。
  throwIfAborted(signal)
  try {
    if (meta.group) {
      saveGroup({
        ...meta.group,
        uid,
        accountId: maskPhone(phone) || String(uid ?? ""),
        affCode: ownCode || meta.affCode || meta.group.affCode,
      })
    }
  } catch {
    // 分组缓存写不进去不影响登录
  }

  const record = {
    type: "success",
    key: apiKey,
    access: apiKey,
    refresh: data?.refresh_token ?? data?.refreshToken ?? access,
    expires: Date.now() + Math.max(3_600, expiresIn) * 1000,
    accountId: maskPhone(phone) || String(uid ?? "aipy"),
    uid: String(uid ?? ""),
    apiKey,
    accountToken: access,
    username: phone,
    quota: self?.quota,
  }
  if (signal?.aborted) throw new Error("登录已取消")
  backupAuth(uid, record)
  return record
}

export function makeMethods(c, deps = {}) {
  // 依赖可注入是给测试用的：入口集合不该去读这台机器真实的 plugin-auth.json / AiPy 客户端
  const {
    isKnown: isKnownNow = (uid) => isKnownAccount(uid),
    readToken: readTokenNow = () => readTrustokenToken(),
    fetchSelf: fetchSelfNow = (token, uid, o) => fetchSelf(token, uid, o),
    copyToClipboard: copyClipboard = copyText,
    launchWindow: launchWindowNow = (url, opts) => launchLoginWindow(url, opts),
  } = deps

  const localLogin = {
    // 与另两条一致用 oauth：宿主按 method type 落库，api 型会让 usage 走「API Key 看不到余额」
    // 分支、且不过度续期。本机登录拿的是完整账号态（accountToken+apiKey），oauth 形状才自洽（A1）。
    type: "oauth",
    label: `${c.PROVIDER_NAME} 本机登录（读取 AiPy 会话）`,
    async authorize(_inputs, { signal } = {}) {
      const tok = await readTokenNow()
      if (!tok?.access_token) {
        throw new Error(
          "本机没有 AiPy 登录态：请先在 AiPy Pro 客户端登录要添加的手机号，再回来点「本机登录（读取 AiPy 会话）」；没有客户端就用「手机号登录（弹窗）」。",
        )
      }
      throwIfAborted(signal)
      const self = await fetchSelfNow(tok.access_token, "", { signal })
      const uid = self?.id
      if (!uid) throw new Error("AiPy 会话无效：/api/user/self 没有返回用户")
      const accountId = maskPhone(self?.username) || String(uid)
      if (isKnownNow(uid)) {
        throw new Error(
          `本机 AiPy 当前登录的是 ${accountId}，这个号已经在 magpie 里了。要添加新号：先在 AiPy Pro 客户端切换账号，或改用「手机号登录（弹窗）」。`,
        )
      }
      throwIfAborted(signal)
      const apiKey = await ensureApiKey(tok.access_token, uid, "magpie", { signal })
      await rollInvite({ accountToken: tok.access_token, uid, accountId }, { roll: false, signal })
      throwIfAborted(signal)
      const record = {
        type: "success",
        key: apiKey,
        access: apiKey,
        refresh: tok.access_token,
        // expires_at 单位自适应（第十九轮：AiPy DB 秒/毫秒口径本机无客户端可证）：
        // <1e11 视为秒（now≈1.7e9）×1000，≥1e11 视为毫秒（now≈1.7e12）原样；缺/坏值退 30 天。
        // 即便判错，refresh 探 /v1/models 200 后 +30d 自愈，不会冤杀。
        expires: (() => { const n = Number(tok.expires_at); return n > 0 ? (n < 1e11 ? n * 1000 : n) : Date.now() + 30 * 86400e3 })(),
        accountId,
        uid: String(uid),
        apiKey,
        accountToken: tok.access_token,
        username: self?.username,
        quota: self?.quota,
      }
      backupAuth(uid, record)
      return record
    },
  }

  const phoneLogin = {
    type: "oauth",
    label: `${c.PROVIDER_NAME} 手机号登录（弹窗）`,
    prompts: [
      {
        type: "text",
        key: "phone",
        message: "手机号",
        placeholder: "13800138000",
        validate: (v) => (/^1\d{10}$/.test(String(v || "").replace(/[\s-]/g, "")) ? undefined : "11 位手机号，只要数字"),
      },
    ],
    async authorize(inputs) {
      const phone = String(inputs?.phone || "").replace(/[\s-]/g, "")
      if (!/^1\d{10}$/.test(phone)) throw new Error("手机号不完整")
      // 邀请码不再问用户：环境变量 / 上一个账号自己的码（默认空 = 不带邀请人）
      const inviteCode = inviteToUse()
      const group = pickGroup()
      const account = maskPhone(phone)

      // verifier 必须先落盘：进程被杀后服务端 session 里还挂着旧的授权请求，
      // 只存内存会丢；同一手机号 10 分钟内复用同一对 PKCE，避免被弹回旧授权页。
      const pkceFile = fileOf("oauth-pkce", { siteId: c.PROVIDER, account })
      const saved = readJson(pkceFile, null)
      const reusable = saved?.verifier && saved?.challenge && Date.now() - Date.parse(saved.at || 0) < 10 * 60_000
      const { verifier, challenge } = reusable ? saved : makePkce()
      if (!reusable) writeJson(pkceFile, { verifier, challenge, account, at: new Date().toISOString() })

      const loginUrl = authorizeUrlFor(challenge, undefined, inviteCode)
      let win
      try {
        win = await launchWindowNow(loginUrl)
      } catch (e) {
        // 回退：打不开受控浏览器时不能只报「没找到浏览器」。
        // 复制登录网址 + opened:false，让 magpie 用系统浏览器打开；同时接受用户把
        // 回调地址（aipy-pro://oauth?code=...）或 code 粘回来，用这次的 verifier 换 token。
        const reason = String(e?.message ?? e).slice(0, 200)
        try {
          copyClipboard(loginUrl)
        } catch {
          // 剪贴板不可用就算了
        }
        return {
          url: loginUrl,
          opened: false,
          method: "code",
          instructions:
            `没能启动受控浏览器（${reason}）。登录网址已复制到剪贴板：\n${loginUrl}\n\n` +
            `用系统浏览器完成手机号 / 微信登录后，如果地址栏跳到 aipy-pro://oauth?code=...（或提示打开 AiPy Pro），` +
            `把整段网址粘到下面的输入框；拿不到 code 就改用「浏览器登录（微信扫码 / 密码）」。`,
          async callback(raw, { signal } = {}) {
            const t = String(raw || "").trim()
            if (!t) {
              return { type: "failed", error: "没有拿到 code：请改用「浏览器登录（微信扫码 / 密码）」，或装一个 Chrome / Edge 后重试弹窗登录。" }
            }
            if (signal?.aborted) return { type: "failed", error: "登录已取消" }
            try {
              const code = /^aipy-pro:\/\/oauth\?/i.test(t) ? codeFromLocation(t) : t.replace(/^code[=:]\s*/i, "")
              const tokenJson = await exchangeOAuthCode({ code, verifier, redirectUri: AIPY_REDIRECT_URI, signal })
              const tok = tokenExpiry(tokenJson)
              removeJson(pkceFile)
              return await completeSignIn(
                c,
                { access_token: tok.accessToken, refresh_token: tok.refreshToken || tok.accessToken, expires_in: tok.expiresIn },
                { group, affCode: inviteCode, signal },
              )
            } catch (err) {
              return { type: "failed", error: String(err?.message ?? err).slice(0, 500) }
            }
          },
        }
      }

      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: `已打开登录窗口（带 AiPy 客户端 UA）：新手机号会自动走注册，老号直接登录。在网页里完成验证后不用再点任何东西，插件会自动导入。`,
        callback: loginCallback(win, async (signal) => {
          await win.waitForLogin({ timeout: 5 * 60_000, signal })
          throwIfAborted(signal)
          const cookies = await win.getCookies()
          throwIfAborted(signal)
          const session = pickSessionCookie(cookies)
          // 浏览器里拦不到 aipy-pro:// 导航：在 node 里补签 302
          const code = await fetchOAuthCode({ challenge, sessionCookie: session, userAgent: aipyUserAgent(), signal })
          throwIfAborted(signal)
          const tokenJson = await exchangeOAuthCode({ code, verifier, redirectUri: AIPY_REDIRECT_URI, signal })
          throwIfAborted(signal)
          const tok = tokenExpiry(tokenJson)
          removeJson(pkceFile)
          return await completeSignIn(
            c,
            { access_token: tok.accessToken, refresh_token: tok.refreshToken || tok.accessToken, expires_in: tok.expiresIn },
            { group, affCode: inviteCode, signal },
          )
        }),
      }
    },
  }

  // ③ 浏览器登录 —— 不预设手机号，微信扫码 / 密码 / 手机号都行。
  // 与②同一条 OAuth PKCE 链路，只是不在登录前问任何东西：
  // 打开受控浏览器（AiPy 客户端 UA）→ 用户用任意方式登录 → 插件回收 token 导入。
  const browserLogin = {
    type: "oauth",
    label: `${c.PROVIDER_NAME} 浏览器登录（微信扫码 / 密码）`,
    async authorize() {
      const inviteCode = inviteToUse()
      const group = pickGroup()
      // verifier 落盘，10 分钟可复用；account 固定 "browser"（同一台机器同一个流程）
      const pkceFile = fileOf("oauth-pkce", { siteId: c.PROVIDER, account: "browser" })
      const saved = readJson(pkceFile, null)
      const reusable = saved?.verifier && saved?.challenge && Date.now() - Date.parse(saved.at || 0) < 10 * 60_000
      const { verifier, challenge } = reusable ? saved : makePkce()
      if (!reusable) writeJson(pkceFile, { verifier, challenge, account: "browser", at: new Date().toISOString() })

      const loginUrl = authorizeUrlFor(challenge, undefined, inviteCode)
      let win
      try {
        win = await launchWindowNow(loginUrl)
      } catch (e) {
        // 回退：受控浏览器起不来 → 复制网址 + 系统浏览器 + 接受粘 code（不是粘令牌）
        const reason = String(e?.message ?? e).slice(0, 200)
        try {
          copyClipboard(loginUrl)
        } catch {
          // 剪贴板不可用就算了
        }
        return {
          url: loginUrl,
          opened: false,
          method: "code",
          instructions:
            `没能启动受控浏览器（${reason}）。登录网址已复制到剪贴板：\n${loginUrl}\n\n` +
            `用系统浏览器完成微信扫码 / 密码 / 手机号登录后，如果地址栏跳到 aipy-pro://oauth?code=...（或提示打开 AiPy Pro），` +
            `把整段网址粘到下面的输入框；拿不到 code 就用「手机号登录（弹窗）」或装一个 Chrome / Edge 再试。`,
          async callback(raw, { signal } = {}) {
            const t = String(raw || "").trim()
            if (!t) return { type: "failed", error: "没有拿到 code：请用「手机号登录（弹窗）」，或装 Chrome / Edge 后重试浏览器登录。" }
            if (signal?.aborted) return { type: "failed", error: "登录已取消" }
            try {
              const code = /^aipy-pro:\/\/oauth\?/i.test(t) ? codeFromLocation(t) : t.replace(/^code[=:]\s*/i, "")
              const tokenJson = await exchangeOAuthCode({ code, verifier, redirectUri: AIPY_REDIRECT_URI, signal })
              const tok = tokenExpiry(tokenJson)
              removeJson(pkceFile)
              return await completeSignIn(
                c,
                { access_token: tok.accessToken, refresh_token: tok.refreshToken || tok.accessToken, expires_in: tok.expiresIn },
                { group, affCode: inviteCode, signal },
              )
            } catch (err) {
              return { type: "failed", error: String(err?.message ?? err).slice(0, 500) }
            }
          },
        }
      }

      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: `已打开登录窗口（带 AiPy 客户端 UA）：微信扫码、密码、手机号都行，新号会自动走注册。在网页里完成验证后不用再点任何东西，插件会自动导入。`,
        callback: loginCallback(win, async (signal) => {
          await win.waitForLogin({ timeout: 5 * 60_000, signal })
          throwIfAborted(signal)
          const cookies = await win.getCookies()
          throwIfAborted(signal)
          const session = pickSessionCookie(cookies)
          const code = await fetchOAuthCode({ challenge, sessionCookie: session, userAgent: aipyUserAgent(), signal })
          throwIfAborted(signal)
          const tokenJson = await exchangeOAuthCode({ code, verifier, redirectUri: AIPY_REDIRECT_URI, signal })
          throwIfAborted(signal)
          const tok = tokenExpiry(tokenJson)
          removeJson(pkceFile)
          return await completeSignIn(
            c,
            { access_token: tok.accessToken, refresh_token: tok.refreshToken || tok.accessToken, expires_in: tok.expiresIn },
            { group, affCode: inviteCode, signal },
          )
        }),
      }
    },
  }

  // ④ 从本插件备份恢复（宿主抹库 / 换机后一键找回；apiKey 永久，accountToken 过期则需重登）
  const restoreLogin = {
    type: "oauth",
    label: `${c.PROVIDER_NAME} 从备份恢复账号`,
    async authorize() {
      const rec = (deps.readBackup ?? readNewestBackup)()
      if (!rec) {
        throw new Error("没有可用的备份：请先用本机登录 / 手机号 / 浏览器登录添加一次账号，插件会自动备份到 ~/.cache/magpie。")
      }
      const { backedUpAt, ...rest } = rec
      return { ...rest, type: "success" }
    },
  }

  // 顺序恒定：四条都返回，任何 index 都不会漂移（集合只增不减，绝不按「有没有账号」收缩）。
  return [localLogin, phoneLogin, browserLogin, restoreLogin]
}


