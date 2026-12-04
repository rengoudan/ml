// 汇率：100 日元 = ? 人民币
// 来源优先级：管理后台设置 → 环境变量 RATE → 默认值。每次请求现读，后台修改后立即生效。
const account = require('./account');

const DEFAULT_RATE = 4.3258;
const MIN = 0.5, MAX = 20;        // 合理范围（每 100 日元），防止误填成「1 元 = ? 日元」等

function rateInfo() {
  const s = account.getSetting('rate');
  if (s && s.value > 0) return { value: s.value, src: 'admin', updated: s.t, by: s.by };
  const e = +process.env.RATE;
  if (e > 0) return { value: e, src: 'env' };
  return { value: DEFAULT_RATE, src: 'default' };
}
const getRate = () => rateInfo().value;

module.exports = { rateInfo, getRate, DEFAULT_RATE, MIN, MAX };
