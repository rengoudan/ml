// 代购手续费与邮费（人民币，纯函数，无依赖）
// 用户应付 = 煤炉商品价(折合人民币) + 代购手续费 + 邮费
//   代购手续费：先看「手续费规则」（按顺序匹配，第一条命中的生效）；都不命中时用默认比例
//     默认：商品价 × percent%，不低于 min 元
//   规则条件：单次购买件数 ≥ minItems、和/或 商品金额(元) ≥ minRmb（两个都填时需同时满足）
//   规则动作：zero 免手续费 / fixed 固定 value 元 / percent 按 value% 收取（仍不低于 min 元）
//   邮费：每单固定 shipping 元，与规则无关
// 配置存于后台设置 fees，未设置的项使用 DEFAULT_FEES。前端 index.html 使用同样的算法做预览，最终金额以服务端为准。

const DEFAULT_FEES = { percent: 8, min: 10, shipping: 60, rules: [] };
// 后台可填的范围：percent 单位为 %，min / shipping / 规则金额 单位为元
const LIMITS = {
  percent: { min: 0, max: 50, label: '手续费比例(%)' },
  min: { min: 0, max: 1000, label: '最低手续费(元)' },
  shipping: { min: 0, max: 1000, label: '邮费(元/单)' },
};
const RULE_LIMITS = { minItems: { min: 1, max: 100 }, minRmb: { min: 0, max: 100000 }, value: { min: 0, max: 1000 }, percent: { min: 0, max: 50 } };
const MAX_RULES = 10;
const RULE_TYPES = ['zero', 'fixed', 'percent'];

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (v == null || v === '' ? NaN : +v);

// 规则：清洗并校验，不合法的返回 null
function normalizeRule(r) {
  if (!r || typeof r !== 'object') return null;
  const type = RULE_TYPES.includes(r.type) ? r.type : null;
  if (!type) return null;
  const minItems = num(r.minItems), minRmb = num(r.minRmb);
  const rule = { type, minItems: null, minRmb: null, value: 0 };
  if (Number.isFinite(minItems) && minItems >= 1) rule.minItems = Math.floor(minItems);
  if (Number.isFinite(minRmb) && minRmb > 0) rule.minRmb = round2(minRmb);
  if (rule.minItems == null && rule.minRmb == null) return null;   // 没有任何条件的规则无意义
  if (type !== 'zero') {
    const v = num(r.value);
    if (!Number.isFinite(v) || v < 0) return null;
    rule.value = round2(v);
  }
  return rule;
}

// 合并默认值，非法值回退到默认
function normalizeFees(s) {
  const src = s || {};
  const out = {};
  for (const k of ['percent', 'min', 'shipping']) {
    const v = num(src[k]);
    out[k] = Number.isFinite(v) ? v : DEFAULT_FEES[k];
  }
  out.rules = Array.isArray(src.rules) ? src.rules.map(normalizeRule).filter(Boolean).slice(0, MAX_RULES) : [];
  return out;
}

// 规则是否命中：goods 为商品合计人民币，count 为件数
function matchRule(rule, goods, count) {
  if (rule.minItems != null && count < rule.minItems) return false;
  if (rule.minRmb != null && goods < rule.minRmb) return false;
  return true;
}

// 给用户和采购员看的规则说明
function describeRule(rule, min) {
  const conds = [];
  if (rule.minItems != null) conds.push(`满 ${rule.minItems} 件`);
  if (rule.minRmb != null) conds.push(`商品满 ¥${rule.minRmb}`);
  const act = rule.type === 'zero' ? '免手续费' : rule.type === 'fixed' ? `手续费固定 ¥${rule.value}` : `手续费 ${rule.value}%（最低 ¥${min}）`;
  return `${conds.join('且')}：${act}`;
}

// 计算报价：goodsRmb 为商品折合人民币金额（已四舍五入到分），count 为件数
function quote(goodsRmb, cfg, count = 1) {
  const c = normalizeFees(cfg);
  const goods = round2(goodsRmb);
  const rule = c.rules.find((r) => matchRule(r, goods, count));
  let feeRmb, feeNote;
  if (!rule) {
    feeRmb = round2(Math.max((goods * c.percent) / 100, c.min));
    feeNote = `${c.percent}%，最低 ${c.min} 元`;
  } else if (rule.type === 'zero') {
    feeRmb = 0;
    feeNote = '免手续费';
  } else if (rule.type === 'fixed') {
    feeRmb = round2(rule.value);
    feeNote = `固定 ${rule.value} 元`;
  } else {
    feeRmb = round2(Math.max((goods * rule.value) / 100, c.min));
    feeNote = `${rule.value}%，最低 ${c.min} 元`;
  }
  const shippingRmb = round2(c.shipping);
  return {
    goodsRmb: goods,
    feeRmb,
    shippingRmb,
    totalRmb: round2(goods + feeRmb + shippingRmb),
    feePercent: c.percent,
    feeMin: c.min,
    feeNote,
    feeRule: rule ? describeRule(rule, c.min) : '',
  };
}

module.exports = { DEFAULT_FEES, LIMITS, RULE_LIMITS, RULE_TYPES, MAX_RULES, normalizeFees, normalizeRule, quote, round2, describeRule };
