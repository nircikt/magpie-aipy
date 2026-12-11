// src/relay.mjs —— 转发响应的「不报错但结果错」归一 + 超时看门狗
//
// loader 把上游 Response 交给宿主 SDK 之前先过这里：
//   ① 400/422/403 → status.mjs 的语义翻译（钱→402、渠道→502、模型→404、限流→429）
//   ② 200 + JSON 业务错误信封 / 空正文 / 空 choices → 归一成真实错误码（A1/A9：
//      new-api 栈对 stream 请求回 200+JSON 错误信封是常态，原样透传会被宿主当流解析失败）
//   ③ 200 + SSE → 原样透传，但套一个 body 空闲看门狗（只认真实 data: 续期，
//      keepalive 不续期、CRLF/裸 CR 兼容、跨 chunk 拆行续期），上游挂死时注错并取消，
//      不让一个挂死请求占满 maxConcurrency 槽（C3/C4）。
//
// ⚠ 绝不把 SSE 干流读干再重包（假流式）：看门狗只旁路监测字节，原样 enqueue。

import { classifyMessage, rewriteRefusal, readBodyText, bodyTimeoutResponse, TOO_LONG } from "./status.mjs"
import { hasNum } from "./num.mjs"

const envNum = (k, d) => {
  const n = Number(process.env[k])
  return Number.isFinite(n) && n > 0 ? n : d
}

/** 首字节超时（响应头到达即解除）；默认 180s，慢模型不被误杀 */
export const TTFB_MS = envNum("AIPY_TTFB_MS", 180_000)
/** SSE body 空闲超时（只有真实 data: 帧续期）；默认 300s。
 *  120s 会误杀长思考/排队模型：上游推理期间只发 `: keepalive` 注释（不续期），思考超 120s
 *  就被判空闲 error+cancel，宿主整条重试＝双倍 token+双倍等待（第十九轮）。300s 容纳绝大多数
 *  推理思考，真挂死（连 keepalive 都没有）仍会超时。可用 AIPY_IDLE_MS 覆盖。 */
export const IDLE_MS = envNum("AIPY_IDLE_MS", 300_000)

function errorJson(status, code, message, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: { message, type: code, code } }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  })
}

/**
 * SSE body 空闲看门狗：字节原样转发，旁路监测「多久没有真实 data: 帧」。
 * 超时 → controller.error + 取消上游 reader（释放连接）。消费方背压不影响判定
 * （pump 独立于宿主读取节奏，测的是上游投递而非宿主消费）。
 */
export function wrapSseWatchdog(res, idleMs = IDLE_MS) {
  if (!(idleMs > 0) || !res.body) return res
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  // 跨块行首状态机：lineStart=当前是否行首，head=行首已累积字符（≤5）。只有「行首恰为
  // data:」才续期。不用 carry+^ 锚点测拼接 buf——carry 起点可能是行中，注释行含子串
  // data: 且块边界对齐时 ^ 会伪续期，挂死检测被连续注释无限推迟（第十三轮 P2）。
  let lineStart = true
  let head = ""
  let timer = null
  let settled = false
  const clear = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const stream = new ReadableStream({
    start(controller) {
      const arm = () => {
        clear()
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          try {
            reader.cancel().catch(() => {})
          } catch {}
          try {
            controller.error(new Error(`上游流空闲超时（${idleMs}ms 无 data: 帧）`))
          } catch {}
        }, idleMs)
      }
      arm()
      const pump = () => {
        if (settled) return
        reader.read().then(
          ({ value, done }) => {
            if (settled) return
            if (done) {
              settled = true
              clear()
              try {
                controller.close()
              } catch {}
              return
            }
            try {
              controller.enqueue(value)
            } catch {}
            // 只有真实 data: 帧才续期；keepalive 注释（`: ...`）不续期。
            // 行首状态机兼容 \n / \r（CRLF/裸 CR）与跨 chunk 拆行，注释行内嵌 data: 不误续期。
            const chunk = dec.decode(value, { stream: true })
            for (let i = 0; i < chunk.length; i++) {
              const ch = chunk[i]
              if (ch === "\n" || ch === "\r") { lineStart = true; head = ""; continue }
              if (!lineStart) continue
              head += ch
              if (head === "data:") { arm(); lineStart = false; head = "" }
              else if (!"data:".startsWith(head)) { lineStart = false; head = "" }
            }
            pump()
          },
          (e) => {
            if (settled) return
            settled = true
            clear()
            try {
              controller.error(e)
            } catch {}
          },
        )
      }
      pump()
    },
    cancel(reason) {
      settled = true
      clear()
      try {
        return reader.cancel(reason).catch(() => {})
      } catch {
        return undefined
      }
    },
  })
  // undici 已解压正文，content-encoding/content-length 不再成立：与 normalize200Json 同款删，
  // 否则上游一旦 gzip SSE，转发头与已解压正文不符，宿主二次解压炸（第五轮 P2 防御）。
  const sh = new Headers(res.headers)
  sh.delete("content-length")
  sh.delete("content-encoding")
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: sh })
}

/** 200 非 SSE：读全文判空 / 判错误信封；正常完成体原样交回。 */
async function normalize200Json(res) {
  let text
  try {
    // 总时长守卫：头已到但 body 挂死时不能无限等（TTFB 在头到达即解除）
    text = await readBodyText(res)
  } catch (e) {
    if (String(e?.message ?? "").includes("body_read_timeout")) return bodyTimeoutResponse()
    return errorJson(502, "upstream_read_error", "读取上游响应失败")
  }
  if (!text || !text.trim()) return errorJson(502, "empty_content", "上游返回空正文")
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    // 非 JSON 非 SSE 的 200：原样交回（宿主可能有自己的处理）。
    // undici 已解压正文，content-encoding/content-length 不再成立，必须删（否则宿主二次解压炸）。
    const hh = new Headers(res.headers)
    hh.delete("content-length")
    hh.delete("content-encoding")
    return new Response(text, { status: 200, headers: hh })
  }
  const errObj = parsed?.error
  // 成功码认 0 与 200（含字符串 "200"/"0"，skill F3）：{code:"200",message:"success"}
  // 这类成功信封不是错误，误判 502 会把正常响应当上游故障。
  const codeNum = parsed?.code != null ? Number(parsed.code) : null
  // codeOk 前先过 hasNum：code:""/false/[] 被 Number() 骗成 0 会当成功透传错误信封（第七轮 P2）。
  const codeOk = hasNum(parsed?.code) && (codeNum === 0 || codeNum === 200)
  // 嵌套 error.code 也可能是字符串成功码 "0"/"200"（{error:{code:"0",message:"success"}}）；
  // 仅当 code 是成功码且 message 不是已知错误文案时豁免，避免掩盖真错误（如 code:0 但「余额不足」）。
  const errCodeNum = errObj?.code != null ? Number(errObj.code) : null
  // 成功码豁免须排除「上下文过长」：TOO_LONG 文案 classifyMessage 也得 0，若不排除，
  // {error:{code:"0",message:"maximum context length…"}} 会被当成功信封 200 透传，
  // 宿主把错误当 completion 解析（第十三轮 P1 连带）。
  const errIsSuccess = hasNum(errObj?.code) && (errCodeNum === 0 || errCodeNum === 200) && classifyMessage(String(errObj?.message ?? "")) === 0 && !TOO_LONG.test(String(errObj?.message ?? ""))
  // 字符串 error 信封（OpenAI legacy / 部分代理：{"error":"余额不足，请充值"}）也是错误，
  // 漏判会 200 透传被宿主当 completion 解析（第六轮 P2）。
  const errIsStr = typeof errObj === "string" && errObj.trim() !== ""
  const isErr =
    errIsStr ||
    // error 为对象即视为错误（含 {} / 只有 type 的壳），成功码豁免仍保留（第七轮 P2）。
    (errObj && typeof errObj === "object" && !errIsSuccess) ||
    parsed?.success === false ||
    (codeNum != null && !codeOk && !Array.isArray(parsed?.choices))
  if (isErr) {
    const errMsg = errIsStr ? errObj : errObj?.message
    const msg = String(errMsg ?? parsed?.message ?? parsed?.msg ?? text).slice(0, 600)
    const code = String(errObj?.code ?? parsed?.code ?? "upstream_error")
    // 上下文过长：classifyMessage 按设计返回 0（留给宿主压缩），但 200 路径不能 `||502`——
    // 502=failOther 会 backoff+逐个换号重打同一条必败请求，把「该压缩」信号弄丢（文件头
    // 四条不能碰第 3 条）。400/422 路径守住了，200 路径漏了（第十三轮 P1）。回 400+原信封，
    // 宿主按「这条请求太长」处理，与 400 路径同语义。
    if (TOO_LONG.test(msg)) {
      return errorJson(400, code, msg, { "x-trustoken-vendor-status": "200" })
    }
    const mapped = classifyMessage(msg) || 502
    return errorJson(mapped, code, msg, {
      "x-trustoken-vendor-status": "200",
    })
  }
  if (Array.isArray(parsed?.choices) && parsed.choices.length === 0 && !parsed?.usage) {
    return errorJson(502, "empty_content", "上游返回空 choices")
  }
  const h = new Headers(res.headers)
  h.delete("content-length")
  h.delete("content-encoding")
  return new Response(text, { status: 200, headers: h })
}

/**
 * 上游 Response → 归一后的 Response。
 * @param {Response} res
 * @param {{ resend?: () => Promise<Response>, idleMs?: number }} [opts]
 */
export async function normalizeUpstream(res, opts = {}) {
  const status = res?.status
  if (status === 400 || status === 422 || status === 403) return rewriteRefusal(res, opts)
  if (status === 200) {
    const ct = String(res.headers.get("content-type") || "")
    if (ct.includes("text/event-stream")) return wrapSseWatchdog(res, opts.idleMs ?? IDLE_MS)
    return normalize200Json(res)
  }
  return res
}