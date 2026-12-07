// ⑧ "chat.headers"(input, output) —— 每个请求加头
//
// 只加一个会话 id，便于上游排障；不改 authorization（loader 已经给了 apiKey）。
// 头名用 `x-aipy-session`：与 provider id 一致，别让上游看到「magpie-*」形态的自造客户端名。

export function makeHeaders(c) {
  return async (input, output) => {
    const providerID = input?.model?.providerID ?? input?.provider?.info?.id
    if (providerID !== c.PROVIDER) return
    if (!input?.sessionID) return
    output.headers["x-aipy-session"] = String(input.sessionID).slice(0, 128)
  }
}


