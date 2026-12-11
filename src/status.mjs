// src/status.mjs —— 把上游的错误状态码翻译成 magpie 能听懂的状态码
//
// 为什么要有这一层（本机实测证据，2026-10-30）
//
// ① 上游确实回 400，而且这一轮就此结束（DSH 会话被打断）：
//    `~/.config/magpie/routing/2026-10-30.jsonl`：
//      {"id":"trustoken@138****8000","model":"deepseek-flash","effort":"max",
//       "done":true,"status":400,"ms":783,"fail":"other",
//       "error":"Trustoken（AiPy）: bad response status code 400 (request id:
//                20261030013142252178529samnEl6F). 出错了！若无法解决，可加入官方群寻求帮助（
//                https://www.aipyaipy.com/about.html ）或者新建全新任务重试。"}
//    DSH 侧看到的是 turn 直接以错误收尾：
//      D:\DeepSeek Harness\home\sessions\--D-~4E3B~5DE5~4F5C~533A--→
//      ffe0fdab-4099-49f9-8b1b-37e299f6486d\session.v4.jsonl.zstd：
//      {"type":"turn/end","data":{"turn":1,"reason":{"kind":"error","error":{
//        "message":"400: {\"code\":\"bad_response_status_code\",\"message\":\"Trustoken（AiPy）:
//        bad response status code 400 …\",\"code\":\"INVALID_REQUEST\"}}}}}
//    当天该账号这一路 **589 次 200、4 次 400**，4 次全在 01:31–01:41（高并发时段）。
//
// ② 插件这条路原本没有任何改写机会：`src/hooks/loader.mjs` 只给
//    `baseURL + apiKey + headers`，上游的 400 原样直传 magpie ⇒ 只能在 loader 里补一个 fetch。
//
// ③ magpie 为什么不换号（源码：本机 checkout `projects/magpie`，`v0.1.1775`；
//    本机装入版 `0.1.2145`）：
//      internal/gateway/fallback.go  retryable(status, body)：
//        case 401, 402, 403, 404, 408, 429, status >= 500 → true
//        case 400, 422 → 只有命中 quotaWords / unservedWords / refusedWords /
//                        shapeWords / unsaidWords / regionWords / wrongEndpoint 才算可重试
//      internal/gateway/gateway.go   只有 `!last && hw.failed()`（fail 即 retryable）才换下一个候选；
//                                    `holdWriter.failed()`（fallback.go）就是 `retryable(hw.code(), …)`
//      「bad response status code 400」一个词都不命中 ⇒ 既不换号也不 rest，直接把 400 抛给客户端。
//
// 所以这里只做**翻译**，不改语义：
//
//   钱不够（灵石 / 积分 / 点数 / 余额 / 额度 / 欠费 / 充值 / insufficient balance …）
//     → 402 Payment Required
//       magpie：retryable 无条件 true，`failure()` 落 failCredit ⇒ 把这个号按「没钱」休息 30 分钟，
//       去问同 provider 的下一个账号或组里的下一个成员。钱确实没了，换号才有意义。
//
//   上游渠道自己坏了（`无可用渠道` / `上游错误` / `bad response status code 5xx`）
//     → 502 Bad Gateway
//       magpie：retryable 无条件 true（status >= 500），`failure()` 落 failOther
//       ⇒ 换号重试，而这个号只进 1 分钟起步的 backoff，**不会**被冤枉成欠费或限流。
//
//   上游渠道把**这条请求**退了（`bad response status code 4xx`）
//     → 原样放行（**不再**改成 502）
//       `bad response status code N` 里的 N 是**渠道自己**回的状态码（new-api 转发非 200 时照抄的那个数）：
//         N ≥ 5xx            → 渠道挂了，上面那一档，502 换号；
//         N = 401/403        → 那一路渠道的凭据/授权坏了，也算渠道的错，502 换号（绝不发 401，见 AGENTS 坑 6）；
//         N = 429            → 那一路限流，翻译成 429；
//         N = 404            → 那一路没有这个模型，翻译成 404；
//         N = 400/422/其它 4xx → **渠道读懂了请求，但拒了它** —— 这是请求侧的事（issue #35：
//                               kimi 某一路把 max_tokens 卡在 65536，报错长得跟「渠道坏了」一模一样）。
//       译成 502 的后果（0.4.11 实测，issue #35）：`failure()` 落 failOther ⇒ 这个号和这个模型进
//       backoff，同一条请求被依次打到组里每个号、每个号都休息一遍，agent 还看不到真实错因。
//       所以这一档不 502：先把**同一条请求再问一次**（一次，仅一次 —— 渠道若只是抖了一下，
//       第二次大概率落到另一条路上就过了；这一发比 magpie 拿 N 个号挨个试更省），
//       第二次还是 4xx，就把上游原文原样交给 agent —— 不休息、不再无效换号、错因可见。
//
//   模型这一路不服务（模型不存在 / 未开通 / 无权使用）
//     → 404。**绝不写 401** —— 401 会被 magpie 当登录失效，整个账号被停（本仓库 AGENTS 坑 6）。
//
//   限流（400/422 里明说 per-minute / too many requests 的）
//     → 429。magpie：retryable true，`failure()` 落 failRate ⇒ 按限流休息、退到队尾，而不是休息 30 分钟。
//
//   其它 400/422 → 原样放行。真正的请求格式错误（`invalid_text_request`、schema 不合法、
//   上下文过长）换号也没用，让 magpie 到处换号只会浪费别的账号。
//
// ⚠ 四条不能碰的（都实测过）：
//   · 只读 400/422 的响应体。其它状态码一律不读 —— 200 是 SSE 干流，读一下就废了。
//   · 429 / 408 / 401 / 403 / 404 / 5xx 不动：它们本来就按各自语义可重试。
//   · 上下文过长（`context_length_exceeded` / 提示词太长 / 上下文超长）不动：
//     magpie 要把它当作「这个请求太长」告诉 agent 去压缩上下文；当成渠道错误去换号只会
//     在别的账号上同样失败，还把「该压缩」的信号弄丢。
//   · 「再问一次」只在 400/422 且判据是「渠道回了 4xx」时发生，一次，而且 body 必须是
//     可重放的类型（字符串 / Uint8Array）；ReadableStream 送出去的 body 重放不了就不重发。

/** 一行判据：这条文案是不是「账户没钱了」（而不是请求本身有问题） */
const MONEY =
  /(?:灵石|积分|点数|余额|额度|配额|钱包)[^。．!！\n]{0,10}(?:不足|用尽|耗尽|不够|已用完|为零|为 ?0)|(?:不足|用尽|耗尽|不够)[^。．!！\n]{0,6}(?:灵石|积分|点数|余额|额度)|欠费|请充值|需要充值|充值通道|充值后|insufficient\s+(?:credit|credits|balance|funds?|points?|quota)|(?:credit|credits|balance|funds?|points?|quota)\s+(?:is\s+|are\s+)?(?:insufficient|exhausted|empty|zero|too\s+low)|out\s+of\s+(?:credits?|funds?|points?|balance|quota)|no\s+(?:credits?|balance|quota)(?:\s+(?:left|remaining))?|insufficient_quota|exceeded\s+your\s+current\s+quota/i

/**
 * 令牌/余额「受限」—— Trustoken 网关对「可用额度不足以支付本次请求预扣费」的原话。
 * 2026-12-08/09 实测 39 次：`API令牌余额受限，请确认余额是否充足。`（HTTP 403）。
 * 账号其实还有灵石（实测 90+），只是大上下文请求的预扣费超出余额；小请求照常 200。
 * 这是额度问题（failCredit：休息账号 + 换号），不是登录失效、不是 WAF。
 */
const TOKEN_QUOTA =
  /API令牌余额受限|令牌余额受限|余额受限|请确认余额是否充足|令牌[^。．!！\n]{0,12}(?:额度|余额)[^。．!！\n]{0,12}(?:受限|不足|用尽|不够)|(?:额度|余额)[^。．!！\n]{0,8}受限/i

/**
 * 上游渠道自己坏了 —— new-api 读到渠道回非 200 时用它自己的话回一条，
 * 真正的错在渠道那边，换一个账号（另一个渠道）大概率就好了。
 */
const CHANNEL_DOWN =
  /bad[_ ]response[_ ]status[_ ]code|bad\s+response\s+status\s+code|no\s+available\s+channels?|无可用渠道|所有渠道|上游(?:服务)?(?:错误|异常|不可用|失败|超时)|网关(?:错误|异常)|upstream\s+(?:error|failure|unavailable|timeout)/i

/** 模型这一路不服务（不是登录失效） */
const MODEL_UNSERVED =
  /(?:模型|该模型|此模型)[^。．!！\n]{0,60}(?:不存在|不支持|不可用|无权|未开通|未授权|已下线|已停用)|(?:no such|unknown|invalid|unsupported)\s+model|model[^。\n]{0,80}(?:not\s+(?:supported|accessible|available|found|enabled|allowed|permitted|exist)|does\s?n[o']?t\s+exist)|model_not_found|not\s+(?:authorized|permitted)\s+to\s+(?:use|access)\s+(?:this\s+)?model/i

/** 限流：只有自己说了「每分钟/每秒」或英文 rate limit / too many requests 才认 */
const RATE_LIMIT = /每分钟|每秒|一分钟内|频率限制|请求(?:数|频率)限制|rate.?limit|too many requests|per\s+(?:second|sec|minute|min)\b|\b[rt]p[ms]\b|throttl/i

/** 上下文过长 —— 换号一样失败，必须留给 magpie 当「该压缩上下文」处理 */
export const TOO_LONG =
  /max_tokens|max_output_tokens|max_completion_tokens|context[_ ](?:length|window|limit)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|maximum\s+context|too\s+many\s+(?:input\s+|prompt\s+)?tokens|token\s+limit\s+exceeded|reduce\s+the\s+length\s+of\s+the\s+messages|上下文(?:长度)?(?:超|过长)|超(?:过|出)(?:了)?(?:模型)?(?:的)?(?:最大)?上下文/i

/** 这条错误文案是不是「账户没钱了」（而不是请求本身有问题） */
export function isMoneyRefusal(text) {
  return MONEY.test(String(text ?? ""))
}

/** 这条错误文案是不是「上游渠道自己坏了」 */
export function isChannelDown(text) {
  return CHANNEL_DOWN.test(String(text ?? ""))
}

/**
 * new-api 在 `bad response status code N` 里照抄的**渠道自己的状态码**（读不出来返回 0）。
 *
 * 这个数字是「渠道那一侧到底怎么了」唯一的线索：5xx 是渠道挂了，4xx 是渠道拒了这条请求。
 * 两者都长得像「渠道坏了」，而 magpie 只认状态码 —— 所以必须先把这个数抠出来再决定翻成几。
 */
const INNER_STATUS = /bad[_ ]response[_ ]status[_ ]code\s*[:=]?\s*(\d{3})\b/i

export function innerChannelStatus(text) {
  const m = INNER_STATUS.exec(String(text ?? ""))
  if (!m) return 0
  const n = Number(m[1])
  return n >= 400 && n <= 599 ? n : 0
}

/**
 * 这条错误是不是「渠道拒了**这条请求**」—— 也就是 new-api 包装了一次 4xx。
 *
 * 判成 true 时既不该休息账号，也不该把同一条请求打到组里每个号上：先重问一次，
 * 还不行就把上游原文交给 agent。401/403/404/429 各有各的语义（凭据坏 / 那一路没模型 / 限流），
 * 不归这一档，仍按原来的翻译走。
 */
export function relayRefusedRequest(text) {
  const t = String(text ?? "")
  if (!CHANNEL_DOWN.test(t)) return false
  if (TOO_LONG.test(t) || MONEY.test(t) || MODEL_UNSERVED.test(t) || RATE_LIMIT.test(t)) return false
  const inner = innerChannelStatus(t)
  if (!inner) return false
  if (inner === 401 || inner === 403 || inner === 404 || inner === 429) return false
  return inner >= 400 && inner < 500
}

/** 这条错误文案是不是「模型这一路不服务」 */
export function isModelUnserved(text) {
  return MODEL_UNSERVED.test(String(text ?? ""))
}

/**
 * 纯按错误文案分类（与状态码无关）：钱→402、渠道→502/429/404、模型→404、限流→429。
 * 0 = 认不出（原样放行）。classifyRefusal 与 200 业务信封归一都复用它，判据只此一份。
 */
export function classifyMessage(text) {
  const t = String(text ?? "")
  if (!t) return 0
  // 顺序即优先级：上下文过长先出局（它可能同时提到 max_tokens / 额度），
  // 然后是钱（渠道错误里若混着厂商的「余额不足」，那是真没钱），再是渠道、模型、限流。
  if (TOO_LONG.test(t)) return 0
  if (MONEY.test(t) || TOKEN_QUOTA.test(t)) return 402
  if (CHANNEL_DOWN.test(t)) {
    const inner = innerChannelStatus(t)
    // 认不出渠道自己的状态码（`无可用渠道` / `上游错误` 这类没带数字的）→ 仍按渠道故障算。
    if (!inner) return 502
    if (inner === 401 || inner === 403) return 502 // 那一路凭据坏了：换号有用，且绝不发 401
    if (inner === 429) return 429
    if (inner === 404) return 404
    if (inner >= 500) return 502
    // 400/422/其它 4xx：渠道拒的是**这条请求**，不是它自己挂了 —— 见顶部 issue #35 那段。
    if (MODEL_UNSERVED.test(t)) return 404
    if (RATE_LIMIT.test(t)) return 429
    return 0
  }
  if (MODEL_UNSERVED.test(t)) return 404
  if (RATE_LIMIT.test(t)) return 429
  return 0
}

/**
 * 上游状态码 + 响应体 → 该改成哪个状态码（0 = 原样放行）。
 *
 * 纯函数，测试直接钉它；`rewriteRefusal` 拿它做实际的 Response 改写。
 *
 * @param {number} status 上游状态码
 * @param {string} text   响应体原文（400/422/403 时才有）
 * @returns {0|402|404|429|502}
 */
export function classifyRefusal(status, text) {
  if (status === 403) {
    // 403 只在「令牌/余额受限」这类额度文案时翻 402（failCredit：休息账号 + 换号，
    // 0.1.5560 实测 402 无条件 failCredit、again=无）。其它 403（WAF/风控/权限）
    // 原样放行交宿主，绝不一律当额度或登录失效（skill §6 / A5）。
    const t = String(text ?? "")
    return MONEY.test(t) || TOKEN_QUOTA.test(t) ? 402 : 0
  }
  if (status !== 400 && status !== 422) return 0
  return classifyMessage(text)
}

const REASON = {
  402: "Payment Required",
  404: "Not Found",
  429: "Too Many Requests",
  502: "Bad Gateway",
}

/**
 * 这条请求能不能原样再发一次 —— 只有可重放的 body 才行。
 *
 * magpie 递进来的 body 正常是 SDK 序列化好的字符串（`JSON.stringify` 的结果）；
 * 万一哪天变成 ReadableStream，它读一次就空了，重发出去的是半个请求，所以宁可不重发。
 */
export function replayableBody(init) {
  const body = init?.body
  if (body == null) return true
  return typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer
}

/** 错误响应体读取的总时长上限：头已到但 body 永久挂死时不能无限等（TTFB 在头到达即解除）。 */
export const BODY_READ_MS = 30_000

/**
 * 带总时长守卫地读响应体。超时 → 取消 body 释放连接并抛 body_read_timeout；
 * 其它读取错误原样抛（不取消，调用方可能还要用原 Response）。
 * clone=true 时读副本，原 Response 仍可用（不改写就原样交回）。
 *
 * ⚠ 用 reader 手动读而非 text()：text() 锁流后无法再 cancel。clone 会把流 tee 成
 *   两分支，超时只 cancel 原分支时 tee 的 cancel promise 要等两分支都 cancel 才结算
 *   —— await 单个 cancel 会死锁（第四轮 P0）。故超时两分支都 cancel 且都不 await。
 */
export async function readBodyText(res, { clone = false, ms = BODY_READ_MS } = {}) {
  const target = clone ? res.clone() : res
  if (!target.body) return await target.text()
  const reader = target.body.getReader()
  const dec = new TextDecoder()
  let text = ""
  let timer
  let timedOut = false
  const readAll = (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      text += dec.decode(value, { stream: true })
    }
    return text + dec.decode()
  })()
  readAll.catch(() => {}) // 超时取消后 readAll 可能晚结算，吞掉避免 unhandledRejection
  try {
    return await Promise.race([
      readAll,
      new Promise((_res, rej) => {
        timer = setTimeout(() => {
          timedOut = true
          rej(new Error("body_read_timeout"))
        }, ms)
      }),
    ])
  } catch (e) {
    if (timedOut) {
      // 锁定流用 reader.cancel()；clone 时原分支也 cancel。都不 await（fire-and-forget），
      // 否则 tee 单分支 cancel 的 promise 永不结算 → 死锁。
      try { reader.cancel().catch(() => {}) } catch {}
      if (clone) { try { res.body?.cancel?.().catch(() => {}) } catch {} }
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** 响应体读取超时的 504（kept：不是登录失效，宿主按上游超时重试）。 */
export function bodyTimeoutResponse() {
  return new Response(
    JSON.stringify({ error: { message: `上游响应体读取超时（${BODY_READ_MS}ms）`, type: "upstream_timeout", code: "upstream_timeout" } }),
    { status: 504, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } },
  )
}

/**
 * 拦截上游响应：只把 400/422 里的「钱 / 渠道 / 模型 / 限流」翻译成 magpie 认的状态码，
 * 其余响应（含所有 2xx 流式响应）**原对象**返回 —— 绝不读干流。
 *
 * `opts.resend` 给了就在「渠道拒了这条请求」时先重问一次（只一次），见文件顶部。
 *
 * @param {Response} res
 * @param {{ resend?: () => Promise<Response> }} [opts]
 * @returns {Promise<Response>}
 */
export async function rewriteRefusal(res, opts = {}) {
  const status = res?.status
  if (status !== 400 && status !== 422 && status !== 403) return res
  let text
  try {
    // 只读 400/422/403 的错误响应体（很小）。clone 之后再读，原 Response 便仍可用，
    // 不改写时就把它原样交回去 —— 与 magicrew 的 rewriteCreditRefusal 同一手法。
    // 200 干流绝不在此读（由 relay.mjs 按 content-type 分路）。
    text = await readBodyText(res, { clone: true })
  } catch (e) {
    if (String(e?.message ?? "").includes("body_read_timeout")) return bodyTimeoutResponse()
    return res
  }
  if ((status === 400 || status === 422) && typeof opts.resend === "function" && relayRefusedRequest(text)) {
    // 渠道把这条请求退了：先按原样再问一次（落到另一条路上就过了）。只一发，不循环。
    let again = null
    try {
      again = await opts.resend()
    } catch (e) {
      // 用户取消（AbortError）上抛，让宿主按 499 感知取消，别吞回 4xx 当失败（第五轮 P2）；
      // 其余重问失败（网络）就当没问过，按下面的判据走。
      if (e?.name === "AbortError" || opts.signal?.aborted) throw e
      again = null
    }
    if (again) {
      // 重问结果为准（已在 loader 过同款 TTFB + normalizeUpstream）：成功就用；失败也用
      // 归一后的真实错误码（403 额度→402、200 错误信封→402/502），不再退回原始渠道 400
      // 把真因掩盖掉（第一轮头号修复曾在 resend 路径失效）。原 4xx 响应不再要，取消释放连接。
      try {
        await res.body?.cancel?.()
      } catch {
        /* 读完了就取消不了，忽略 */
      }
      return again
    }
  }
  const mapped = classifyRefusal(status, text)
  if (!mapped) return res
  const headers = new Headers(res.headers)
  // body 已由 undici 解压，原 content-encoding / content-length 不再成立
  headers.delete("content-length")
  headers.delete("content-encoding")
  // 排障用：上游原本是几，为什么会走到这一步（magpie 会把响应头透给客户端）
  headers.set("x-trustoken-vendor-status", String(status))
  // 429 恒带 Retry-After（skill O9）：上游原生 429 的头已随 headers 复制保留；由 403/400
  // 文案映射出的 429 原响应可能没有该头，补一个保守默认，避免网关 again 指数重试放大挂死。
  if (mapped === 429 && !headers.has("retry-after")) headers.set("retry-after", "1")
  if (mapped === 402 && status === 403) {
    // 说清真因：账号还有灵石，只是本次请求预扣费超出可用余额；不是登录失效。
    // ⚠ HTTP 头值只能是 ByteString（Latin-1）：中文会被 undici 直接 TypeError，
    //   整个 403→402 改写就炸了 —— 头用 ASCII，中文细节放 body / 文档。
    headers.set(
      "x-trustoken-hint",
      "pre-charge exceeds available balance (account still has stones); rested as credit and rerouted, no re-login needed",
    )
  }
  return new Response(text, {
    status: mapped,
    statusText: REASON[mapped] ?? "",
    headers,
  })
}
