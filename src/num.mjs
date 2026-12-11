// 厂商「明确报了一个有限数字」的统一判据（第七轮抽共享，修第六轮 pricing 守卫的同族漏网）。
//
// 只认 number / 非空数字串；排除 null/undefined/布尔/空串/空白串/数组/对象/NaN/Infinity。
// 关键：Number(null)===0、Number("")===0、Number(false)===0、Number(" ")===0、Number([])===0
// 都会骗过 Number.isFinite，把「厂商没报/坏值」当成「明确报 0」——
//   · 额度守卫误判 → 构造 balance:0 钱包窗，把有钱账号当空号排尾（skill §4 铁律②）；
//   · 价格守卫误判 → 新上架未标价模型误标免费进路由（skill §5 free 只认厂商声明）；
//   · 成功码守卫误判 → {code:""} 被当成功 0，错误信封 200 透传被宿主当 completion（A1 灾难）。
// typeof 前置把布尔/数组/对象/null/undefined 全挡掉，trim 挡空串/空白，isFinite 挡 NaN/Infinity。
export const hasNum = (v) =>
  (typeof v === "number" || typeof v === "string") &&
  String(v).trim() !== "" &&
  Number.isFinite(Number(v))