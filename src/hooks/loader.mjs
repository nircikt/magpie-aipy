// ④ auth.loader(getAuth) —— 请求接管
//
// 返回 baseURL + apiKey，magpie 的 SDK 会自动加 Authorization: Bearer。
// 凭据读序全链一致：key || apiKey || access（B3：key 优先，兼容老记录）。
//
// 自定义 fetch 的职责（宿主一旦拿到 loader.fetch 就用它替换默认网络层）：
//   ① 走宿主注入的 options.fetch（铁律 3），不裸用 globalThis.fetch 绕开代理/CA/隔离层
//   ② 首字节 Promise.race 超时（宿主可能给 signal，C3/C5）；用户取消透传给宿主按 499
//   ③ 响应归一交 relay.mjs：400/422/403 语义翻译 + 200 业务信封/空正文归一 + SSE 空闲看门狗
//
// ⚠ 不改请求 body、不改 Authorization；渠道拒了这条请求时原样重问一次（issue #35，
//   仅可重放 body、仅 400/422 渠道包装 4xx，见 status.mjs 顶部论证）。

import { BASE } from "../context.mjs"
import { replayableBody } from "../status.mjs"
import { normalizeUpstream, TTFB_MS } from "../relay.mjs"
import { AIPY_UA, withAiPyUA } from "../ua.mjs"

export function makeLoader(c, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const ttfbMs = deps.ttfbMs ?? TTFB_MS

  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth) return {}
    const apiKey = auth.key || auth.apiKey || auth.access
    if (!apiKey) return {}
    return {
      baseURL: BASE,
      apiKey,
      headers: {
        // 官方 AiPy Pro 客户端 UA（唯一常量在 src/ua.mjs）。第三方客户端 UA 会被上游
        // 网关按 `<product>/<version>` 认出并 403 TM.00000001。
        "user-agent": AIPY_UA,
      },
      async fetch(input, init) {
        // 宿主会用 `magpie/<版本>` 覆盖 headers 里的 UA，上游 WAF 对这个 UA 回 521；
        // 必须在真正发请求前改回 AiPy 客户端 UA（见 src/ua.mjs 的 withAiPyUA）。
        init = withAiPyUA(input, init)
        // 首发与重问共用：TTFB 用 Promise.race（不依赖 fetch 配合 abort）——
        // 宿主注入 fetch 可能吞 AbortSignal（C3/C5），只靠 ctl.abort 会永久挂死。
        // 超时分支主动 abort 底层并返回 504+kept；用户取消透传 499。
        const fetchWithTtfb = async () => {
          const ctl = new AbortController()
          const signals = [init?.signal, ctl.signal].filter(Boolean)
          const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
          let timer
          const timeout = ttfbMs > 0
            ? new Promise((_r, rej) => {
                timer = setTimeout(() => {
                  ctl.abort(new Error("ttfb"))
                  rej(new Error("ttfb_timeout"))
                }, ttfbMs)
              })
            : null
          // 用户取消独立结算分支：注入 fetch 可能吞 AbortSignal（C3/C5），只靠它自己
          // reject AbortError 会让取消被无视、或挂满整个 TTFB（生产 180s）才以超时错误
          // 而非 499 结算（第十二轮 P2）。abort 一到立即以 signal.reason 结算。
          let onAbort
          const aborted = init?.signal
            ? new Promise((_r, rej) => {
                if (init.signal.aborted) { rej(init.signal.reason ?? new Error("aborted")); return }
                onAbort = () => rej(init.signal.reason ?? new Error("aborted"))
                init.signal.addEventListener("abort", onAbort, { once: true })
              })
            : null
          try {
            // fetchImpl 同步抛错（或 AbortSignal.any 对非法 signal 抛 TypeError）也必须走 finally
            // 清 timer/listener：否则 ttfb 定时器挂着、timeout promise 无 handler 拒绝 →
            // unhandledRejection（Node 默认崩进程；生产 ttfbMs=180s）。故 fetchImpl 调用挪进 try（第十六轮 P2）。
            const p = fetchImpl(input, { ...init, signal })
            // 超时/取消先结算后，底层 fetch 可能晚 reject（吞掉防 unhandledRejection）或晚 resolve：
            // 晚到的 Response body 既不消费也不取消会泄漏流/连接，已 abort 时主动 cancel（第十轮 P2）。
            p.then((r) => { if (ctl.signal.aborted || init?.signal?.aborted) { try { r?.body?.cancel?.().catch(() => {}) } catch {} } }, () => {})
            const racers = [p, timeout, aborted].filter(Boolean)
            return await (racers.length > 1 ? Promise.race(racers) : p)
          } catch (e) {
            if (init?.signal?.aborted) {
              ctl.abort(init.signal.reason) // 取消也中止底层；吞 signal 的 fetch 晚到 body 由上面 cancel
              throw e // 用户取消：透传，宿主按 499 处理
            }
            if (ctl.signal.aborted || String(e?.message ?? "").includes("ttfb_timeout")) {
              return new Response(
                JSON.stringify({ error: { message: `上游首字节超时（${ttfbMs}ms）`, type: "upstream_timeout", code: "upstream_timeout" } }),
                { status: 504, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } },
              )
            }
            throw e // 网络层错误：交宿主分类（502/503），不在此标登录失效
          } finally {
            if (timer) clearTimeout(timer)
            if (onAbort) init.signal.removeEventListener("abort", onAbort)
          }
        }
        const res = await fetchWithTtfb()
        return normalizeUpstream(res, {
          signal: init?.signal,
          // 重问也必须过同款 TTFB + 归一（不带 resend 防递归）：否则 resend 的
          // 200 错误信封被当成功、403 额度被丢回原始 400、挂死无超时（第三轮 P1）。
          resend: replayableBody(init)
            ? async () => normalizeUpstream(await fetchWithTtfb(), {})
            : undefined,
        })
      },
    }
  }
}