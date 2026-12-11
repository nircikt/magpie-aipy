# 第三方代码与出处

本插件以 MIT 许可发布（见 LICENSE）。以下先前工作构成本插件的一部分基础，
其许可为 MIT，原始版权归各自作者：

| 来源 | 被用到的部分 |
|---|---|
| `magpie-trustoken-auth`（MIT，作者 MYCF711） | magpie 插件骨架与九个钩子的装配方式；`src/quota.mjs`、`src/store.mjs`、`src/chat.mjs` 的形状；鉴权链路（OAuth PKCE / 受控浏览器 / 本机 AiPy 会话读取）；签到与每日任务的补发逻辑；上游错误码翻译表 |
| magpie 官方插件契约文档（HOOKS 系列，MIT） | 钩子字段语义与「写错不报错」的坑位清单 |

本插件在其上新增/改写：

- `src/pricing.mjs`、`src/catalog.mjs` —— 公开价格表的取用、缓存、免费判据与倍率换算
- `src/activities.mjs` —— 活动中心与会员等级的纯函数层
- `src/hooks/usage.mjs` —— 等级 / 今日签到 / 可领任务进卡片
- `src/hooks/checkin.mjs` —— 验证码、奖励冻结、任务门槛、活动提醒
- `src/hooks/methods.mjs` —— 浏览器登录与从备份恢复入口、恒定四条入口集合
- `src/models.mjs`、`src/context.mjs` —— 免费标记、免费额度优先标记、单价、扩充的静态模型表
- 全部测试与文档

厂商的模型名、接口路径与价格数据归 Trustoken / 爱派 AiPy 所有，本仓库只做只读调用。

