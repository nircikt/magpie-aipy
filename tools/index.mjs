// tools/index.mjs —— 爱派 AiPy 工具插件（独立包，只导出一个工厂）
//
// 与 provider 插件分开：契约规定 tools 包 package.json 无 providers/auth 段，
// 入口只能有一个工厂，否则宿主会把第二个导出当另一个插件（skill §1 铁律 1 / §P5）。
// 凭据从 magpie 配置目录的 plugin-auth.json 读已登录的 aipy 账号，不另存副本、
// 不打印 token；所有网络请求透传 ctx.abort（宿主 55s 硬限）。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const PROVIDER = "aipy"

function configDir(input) {
  return input?.magpie?.configDir || process.env.MAGPIE_CONFIG || process.env.XDG_CONFIG_HOME || join(homedir(), ".config", "magpie")
}

/** 读取 aipy 凭据。数组或单对象都兼容；只取第一个有 token 的账号。 */
function aipyAuth(input = {}) {
  const file = join(configDir(input), "plugin-auth.json")
  let j
  try {
    j = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error(`读取 magpie 凭据失败：${file}（请先在 magpie 登录 aipy）`)
  }
  const v = j?.[PROVIDER]
  const rec = Array.isArray(v) ? v.find((x) => x?.accountToken || x?.refresh || x?.apiKey) : v
  if (!rec) throw new Error("magpie 里还没有 aipy 登录账号，请先在插件页登录")
  const token = rec.accountToken || rec.refresh || ""
  const apiKey = rec.apiKey || rec.key || rec.access || ""
  if (!token && !apiKey) throw new Error("aipy 账号缺少 token/apiKey，请重新登录")
  return { token, apiKey, uid: rec.uid, accountId: rec.accountId }
}

const SCHEMA_OBJ = (props, required = []) => ({ type: "object", properties: props, required, additionalProperties: false })

/**
 * @param {object} input 宿主注入 { directory, magpie, options }
 * @param {object} options 插件 options
 */
export async function AiPyToolsPlugin(input = {}, options = {}) {
  const merged = { ...options, ...(input?.options || {}), ...(input?.magpie?.options || {}) }
  // 上游模块从仓库父目录引入（tools/ 在本插件仓库内），宿主按 package 根加载时相对路径稳定。
  const api = await import("../src/api.mjs")
  const acts = await import("../src/activities.mjs")
  if (typeof input?.fetch === "function") api.configureFetch(input.fetch)
  if (typeof merged.fetch === "function") api.configureFetch(merged.fetch)

  return {
    tool: {
      quota: {
        name: "爱派余额",
        description: "查询当前已登录 aipy 账号的灵石余额与等级（只读 /api/user/self）。凭据取 magpie 已登录账号，不接收 token 参数。",
        args: SCHEMA_OBJ({}),
        async execute(_args, ctx = {}) {
          const a = aipyAuth(input)
          const self = await api.fetchSelf(a.token, a.uid, { signal: ctx.abort })
          const QUOTA_PER_STONE = 5000
          const stones = Number(self?.quota) / QUOTA_PER_STONE
          return {
            accountId: a.accountId,
            stones: Number.isFinite(stones) ? Math.round(stones * 100) / 100 : null,
            rawQuota: self?.quota ?? null,
            level: self?.level ?? null,
            note: "灵石余额来自账号接口权威口径；未返回时 stones=null（不填 0）",
          }
        },
      },
      site_status: {
        name: "爱派站点状态",
        description: "只读站点公开状态：签到/任务开关、注册奖励、邀请奖励规则、新用户额度等（/api/status，50+ 字段原样返回）。",
        args: SCHEMA_OBJ({}),
        async execute(_args, ctx = {}) {
          return { site: await api.fetchSiteStatus({ signal: ctx.abort }) }
        },
      },
      register_reward: {
        name: "爱派注册奖励",
        description: "查询新用户注册奖励（金额与 quota），公开端点无需登录，可用于文案展示。",
        args: SCHEMA_OBJ({}),
        async execute(_args, ctx = {}) {
          return { reward: await api.fetchRegisterReward({ signal: ctx.abort }) }
        },
      },
      invitations: {
        name: "我的邀请统计",
        description: "查询当前 aipy 账号的邀请人数统计（含待结算 pending），需要已登录。只读，不生成邀请链接、不写任何状态。",
        args: SCHEMA_OBJ({}),
        async execute(_args, ctx = {}) {
          const a = aipyAuth(input)
          return { accountId: a.accountId, invitations: await api.fetchInvitations(a.token, a.uid, { signal: ctx.abort }) }
        },
      },
      activities: {
        name: "爱派活动列表",
        description: "查询活动中心列表（只读 /api/activity_list），返回进行中与全部活动的名称/奖励/起止时间；不自动申请。",
        args: SCHEMA_OBJ({ limit: { type: "integer", minimum: 1, maximum: 50, description: "最多返回几条进行中活动，默认 10" } }),
        async execute(args = {}, ctx = {}) {
          const limit = Number.isInteger(args.limit) ? args.limit : 10
          const list = await api.fetchActivities()
          if (!Array.isArray(list)) throw new Error("活动列表返回非法形状")
          const now = Date.now()
          const active = acts.activeActivities(list, now)
          return {
            total: list.length,
            activeCount: active.length,
            active: active.slice(0, limit).map((a) => ({ id: a.id, name: a.name, quota: a.quota, stones: a.stones, daysLeft: a.daysLeft, startAt: a.startAt, endAt: a.endAt, application: a.application })),
            note: "仅列出活动，不代为提交申请；需要申请请用网页端",
          }
        },
      },
    },
  }
}
