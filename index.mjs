// 爱派 AiPy · magpie 供应商插件（整合版）
//
// 一个站点、一个供应商、八个钩子。index 只做装配，实现全在 src/。
//
//   src/hooks/config.mjs    ① config(cfg)
//   src/hooks/methods.mjs   ② auth.methods[]   （四种登录：本机会话 / 手机号弹窗 / 浏览器登录 / 从备份恢复）
//   src/hooks/refresh.mjs   ③ auth.refresh
//   src/hooks/loader.mjs    ④ auth.loader
//   src/hooks/usage.mjs     ⑤ auth.usage       （灵石余额 + 会员等级 + 今日签到状态）
//   src/hooks/checkin.mjs   ⑥ auth.checkin     （签到 + 每日任务 + 活动提醒）
//   src/hooks/models.mjs    ⑦ provider.models  （目录 + 单价 + 免费标记）
//   src/hooks/headers.mjs   ⑧ chat.headers
//
// 数据来源（全部是厂商自己的公开端点，除账户接口外都不需要登录）：
//   /api/pricing          价格与倍率 → 免费标记、每 1M token 的灵石
//   /api/activity_list    活动中心 → 进行中 / 快截止提醒
//   /api/level_benefits   会员等级门槛（凡人 / 筑基 / 金丹）

import { ctx, REFRESH_LEAD_MS } from "./src/context.mjs"
import { configureFetch } from "./src/api.mjs"
import { setInviteOptionReader, INVITE_FIRST_OPTION } from "./src/invite.mjs"
import { setOptionReader, MARK_RELOGIN_OPTION } from "./src/flags.mjs"
import { makeConfig } from "./src/hooks/config.mjs"
import { makeMethods } from "./src/hooks/methods.mjs"
import { makeRefresh } from "./src/hooks/refresh.mjs"
import { makeLoader } from "./src/hooks/loader.mjs"
import { makeUsage } from "./src/hooks/usage.mjs"
import { makeCheckin } from "./src/hooks/checkin.mjs"
import { makeModels } from "./src/hooks/models.mjs"
import { makeHeaders } from "./src/hooks/headers.mjs"

function buildPlugin(c) {
  // magpie 把插件工厂当 `(input, options) => plugin` 调用；input 带宿主能力，
  // options.fetch 是宿主注入的网络层（铁律 3）。老 magpie / 测试可能只给 input，一律可选链。
  return async (input, options) => {
    const fetchImpl =
      typeof options?.fetch === "function" ? options.fetch
      : typeof input?.fetch === "function" ? input.fetch
      : globalThis.fetch
    // 账号接口 / OAuth / 计费全部走注入 fetch（api.mjs / oauth.mjs 经 fetchOf()）。
    configureFetch(fetchImpl)

    // 把「怎么读这个供应商的开关」交给各模块 —— 必须传**读取函数**而不是读一次存下来：
    // magpie 的 option 拨一下立刻生效，每次读才是当前值。
    setInviteOptionReader(c.PROVIDER, (key) => input?.magpie?.option?.(c.PROVIDER, key) === true)
    setOptionReader(c.PROVIDER, (key) => input?.magpie?.option?.(c.PROVIDER, key) === true)

    return {
      config: makeConfig(c),

      auth: {
        provider: c.PROVIDER,
        icon: c.ICON,
        maxConcurrency: 4,
        refreshLead: REFRESH_LEAD_MS,
        // 同账号判重（契约 §P4 私有字段）：按 uid / accountId / key 三者任一相同即视为同号，
        // 让宿主静默合并而不是弹「已在 magpie 里」的错误。只读、不改任何凭据。
        same(a, b) {
          const ids = (x) => [x?.uid, x?.accountId, x?.key, x?.access]
            .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
            .map((v) => String(v).trim())
          const aa = ids(a), bb = ids(b)
          return aa.some((v) => bb.includes(v))
        },

        // 供应商编辑器里的「插件选项」：magpie 的 PluginOptions 只支持布尔开关。
        options: [
          {
            key: INVITE_FIRST_OPTION,
            label: "注册时固定用当前邀请码",
            description:
              "关（默认）：注册新号不带邀请人，除非设了环境变量 TRUSTOKEN_INVITE 或本机已有账号（用自己的 aff_code）。开：固定使用环境变量 / 已有账号记下的码。",
            default: false,
          },
          {
            key: MARK_RELOGIN_OPTION,
            label: "登录令牌失效时标记为需重新登录",
            description:
              "开：登录令牌失效的账号会被标成「登录已失效，点此重新登录」，且在重新登录前不再往它发请求。关（默认）：卡片上标注「无法签到」，但模型调用（走永久网关令牌）继续可用。",
            default: false,
          },
        ],

        // getter：每次 magpie 问 providers 都现算登录入口（入口集合恒定四条，不随账号漂移）
        get methods() {
          return makeMethods(c)
        },
        refresh: makeRefresh(c),
        loader: makeLoader(c, { fetchImpl }),
        usage: makeUsage(c, { cardActions: input?.magpie?.cardActions === true }),
        // usage.actions 声明的按钮的执行体（契约 ⑨b）：url 只能从这里返回（https）。
        // 宿主只执行本次声明过的 id；未声明的 id 一律回失败文案，不做任何写操作。
        action: async (_getAuth, _provider, { id } = {}) => {
          if (id === "open_checkin") return { url: `${c.WEB}/activity-center` }
          return { message: `未知动作 ${String(id).slice(0, 40)}` }
        },
        checkin: makeCheckin(c),
      },

      provider: {
        id: c.PROVIDER,
        models: makeModels(c),
      },

      "chat.headers": makeHeaders(c),
    }
  }
}

export const AiPyAuthPlugin = buildPlugin(ctx)

// 供测试引用（⚠ 入口不要导出其它「像插件的对象」，否则会被 magpie 当插件加载）
export const _internal = { buildPlugin, ctx }

