// 首页个性化推荐（第一期）：行为采集 → 兴趣画像 → 多路召回 → 合并打散 → 分页
// 零依赖：画像存 data/reco.json，原始事件按月追加到 data/events-YYYYMM.jsonl（仅供离线分析，在线不读）
// 画像主键：登录用户 'u<id>'，游客 'v<vid cookie>'；游客登录后画像并入账号。
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'reco.json');
const HALF_LIFE = 7 * 864e5;        // 兴趣半衰期 7 天
const TOP_N = 30;                   // 每个维度保留的条目数
const PROFILE_TTL = 90 * 864e5;     // 90 天没活动的画像清掉
const MAX_PROFILES = 50000;

// 行为权重：基础信号 × 行为倍数
const MULT = { view: 1, dwell: 0.5, fav: 2.5, order: 4 };
const W = { search: 3, kwCtx: 1, kwTitle: 1, cat: 2, brand: 2 };

// ---------- 存储 ----------
let store = { profiles: {}, catNames: {} };
try { store = { ...store, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
prune();

let timer = null;
function writeNow() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function save() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; writeNow(); }, 1000);
}
// account.js 收到 SIGINT/SIGTERM 时调用 process.exit，这里在 exit 时同步落盘
process.on('exit', () => { if (timer) { clearTimeout(timer); writeNow(); } });

function prune() {
  const now = Date.now();
  const entries = Object.entries(store.profiles).filter(([, p]) => now - p.t < PROFILE_TTL);
  entries.sort((a, b) => b[1].t - a[1].t);
  store.profiles = Object.fromEntries(entries.slice(0, MAX_PROFILES));
}

function logEvent(key, type, data) {
  const d = new Date();
  const f = path.join(DATA_DIR, `events-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`);
  fs.mkdir(DATA_DIR, { recursive: true }, () => fs.appendFile(f, JSON.stringify({ t: d.getTime(), k: key, type, ...data }) + '\n', { mode: 0o600 }, () => {}));
}

// ---------- 画像 ----------
const blank = () => ({ kw: {}, cat: {}, brand: {}, prices: [], recent: [], seen: [], bought: [], t: Date.now() });
const get = (key) => store.profiles[key];
function profileOf(key) { return store.profiles[key] || (store.profiles[key] = blank()); }

function decay(p) {
  const now = Date.now();
  const f = Math.pow(0.5, (now - p.t) / HALF_LIFE);
  if (f < 0.9999) for (const dim of ['kw', 'cat', 'brand']) for (const k in p[dim]) p[dim][k] *= f;
  p.t = now;
}
function trim(obj) {
  const top = Object.entries(obj).filter(([, v]) => v >= 0.05).sort((a, b) => b[1] - a[1]).slice(0, TOP_N);
  return Object.fromEntries(top);
}
function add(p, dim, k, v) { if (k) p[dim][k] = (p[dim][k] || 0) + v; }
function pushUniq(arr, v, max) { const i = arr.indexOf(v); if (i >= 0) arr.splice(i, 1); arr.unshift(v); arr.length = Math.min(arr.length, max); }

// 关键词词表（中文常用词对应的日文，以及品牌名），用来从商品标题里抽兴趣词
let vocab = [];
function setVocab(words) { vocab = [...new Set(words.filter((w) => w && w.length >= 2))].sort((a, b) => b.length - a.length); }
function titleWords(title) {
  const t = String(title || '');
  const hit = [];
  for (const w of vocab) if (t.includes(w) && !hit.some((h) => h.includes(w))) hit.push(w);
  return hit.slice(0, 3);
}

// 编码损坏的字符串（含 U+FFFD）直接丢弃，免得乱码进画像、再被当成搜索词
const clip = (v, n) => { const s = String(v ?? '').trim().slice(0, n); return s.includes('�') ? '' : s; };
function cleanItem(it = {}) {
  return { id: clip(it.id, 40), title: clip(it.title, 200), brand: clip(it.brand, 60), jpy: Math.max(0, Math.round(+it.jpy || 0)), catId: String(Math.max(0, Math.floor(+it.catId || 0)) || '') };
}

// 每个画像每分钟最多记 60 条，防止刷接口撑大日志
const quota = new Map();
function allow(key) {
  const now = Date.now(), m = Math.floor(now / 60e3);
  const q = quota.get(key);
  if (!q || q.m !== m) { quota.set(key, { m, n: 1 }); if (quota.size > 20000) quota.clear(); return true; }
  return ++q.n <= 60;
}

/**
 * 记录一条行为。
 * type: 'search' { kw } | 'view' { item, ctx } | 'dwell' { id } | 'fav' { item } | 'order' { item }
 *   item: { id, title, brand, jpy, catId }，ctx: 用户是从哪个（已转日文的）搜索词点进来的
 */
function track(key, type, data = {}) {
  if (!key || !allow(key)) return;
  const p = profileOf(key);
  decay(p);
  if (type === 'search') {
    const kw = clip(data.kw, 40);
    if (!kw) return;
    add(p, 'kw', kw, W.search);
    logEvent(key, type, { kw });
  } else if (type === 'dwell') {
    const r = p.recent.find((x) => x.id === data.id);
    if (!r) return;
    applyItem(p, r, MULT.dwell);
    logEvent(key, type, { id: r.id });
  } else if (MULT[type]) {
    const it = cleanItem(data.item);
    if (!it.id) return;
    const prev = p.recent.find((x) => x.id === it.id);
    const sig = { id: it.id, catId: it.catId || (prev && prev.catId) || '', brand: it.brand || (prev && prev.brand) || '',
      kws: [...new Set([...titleWords(it.title), ...(prev ? prev.kws : [])])].slice(0, 3) };
    const ctx = clip(data.ctx, 40);
    if (type === 'view') {
      // 同一件商品重复打开只记一次浏览，避免反复点同一件把画像带偏
      if (!prev) applyItem(p, sig, MULT.view);
      if (ctx) add(p, 'kw', ctx, W.kwCtx);
      p.recent = [sig, ...p.recent.filter((x) => x.id !== it.id)].slice(0, 50);
      pushUniq(p.seen, it.id, 200);
      if (it.jpy) { p.prices.unshift(it.jpy); p.prices.length = Math.min(p.prices.length, 30); }
    } else {
      applyItem(p, sig, MULT[type]);
      if (type === 'order') pushUniq(p.bought, it.id, 100);
    }
    logEvent(key, type, { ...it, ctx: ctx || undefined });
  } else return;
  p.kw = trim(p.kw); p.cat = trim(p.cat); p.brand = trim(p.brand);
  save();
}
function applyItem(p, sig, mult) {
  add(p, 'cat', sig.catId, W.cat * mult);
  add(p, 'brand', sig.brand, W.brand * mult);
  for (const k of sig.kws || []) add(p, 'kw', k, W.kwTitle * mult);
}

// 游客登录后，把游客画像并入账号画像
function merge(fromKey, toKey) {
  const src = store.profiles[fromKey];
  if (!src || fromKey === toKey) return;
  const dst = profileOf(toKey);
  decay(dst);
  const f = Math.pow(0.5, (Date.now() - src.t) / HALF_LIFE);
  for (const dim of ['kw', 'cat', 'brand']) { for (const k in src[dim]) add(dst, dim, k, src[dim][k] * f); dst[dim] = trim(dst[dim]); }
  dst.recent = [...src.recent, ...dst.recent.filter((r) => !src.recent.some((s) => s.id === r.id))].slice(0, 50);
  dst.seen = [...new Set([...src.seen, ...dst.seen])].slice(0, 200);
  dst.bought = [...new Set([...src.bought, ...dst.bought])].slice(0, 100);
  dst.prices = [...src.prices, ...dst.prices].slice(0, 30);
  delete store.profiles[fromKey];
  feeds.delete(fromKey); feeds.delete(toKey);
  save();
}

function reset(key) { delete store.profiles[key]; feeds.delete(key); save(); }

// 分类 ID → 名称（详情接口里拿到的，所有用户共用），用于推荐理由
function catName(id, name) {
  if (!id || !name || store.catNames[id] === name) return;
  store.catNames[id] = String(name).slice(0, 40);
  save();
}

// ---------- 召回 & 排序 ----------
const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
// 按分数加权、不放回地随机抽 n 个：刷新首页时推荐有变化，但高分兴趣出现得更多
function pick(entries, n) {
  const pool = entries.slice(), out = [];
  while (out.length < n && pool.length) {
    const sum = pool.reduce((s, [, v]) => s + v, 0);
    let r = Math.random() * sum, i = 0;
    while (i < pool.length - 1 && (r -= pool[i][1]) > 0) i++;
    out.push(pool.splice(i, 1)[0]);
  }
  return out;
}
function priceBand(prices) {
  if (prices.length < 3) return {};
  const s = prices.slice().sort((a, b) => a - b);
  const q = (x) => s[Math.min(s.length - 1, Math.floor(x * s.length))];
  // 放宽到四分位区间的 0.5 ~ 2 倍，免得把用户框死
  return { priceMin: Math.max(300, Math.floor(q(0.25) * 0.5)), priceMax: Math.ceil(q(0.75) * 2) };
}
const MIN_SCORE = 1;    // 兴趣得分低于这个值不单独成一路召回
const personalized = (p) => !!p && [p.kw, p.cat].some((d) => Object.values(d).some((v) => v >= MIN_SCORE));

/**
 * 召回路：{ reason, weight, cond }；cond 是 mercari.search 的搜索条件
 * home: 普通首页（全站综合排序）的搜索条件，用作「热门 / 探索」路和冷启动
 */
function channels(p, home) {
  const base = { status: ['STATUS_ON_SALE'], pageSize: 30 };
  if (!personalized(p)) return [{ reason: '', weight: 1, cond: { ...home, ...base, pageSize: 60 } }];
  const out = [];
  const band = priceBand(p.prices);
  const kws = pick(top(p.kw, 6).filter(([, v]) => v >= MIN_SCORE), 2);
  kws.forEach(([kw]) => out.push({ reason: `与「${kw}」相关`, weight: 4 / kws.length, cond: { ...base, keyword: kw } }));
  const cats = top(p.cat, 2).filter(([, v]) => v >= MIN_SCORE);
  cats.forEach(([id]) => out.push({ reason: store.catNames[id] ? `你常逛的「${store.catNames[id]}」` : '你常逛的分类', weight: 2.5 / cats.length,
    cond: { ...base, categoryId: [+id], sort: 'SORT_CREATED_TIME', order: 'ORDER_DESC', ...band } }));
  const [brand] = top(p.brand, 1);
  if (brand && brand[1] >= 2) out.push({ reason: `你关注的「${brand[0]}」`, weight: 1, cond: { ...base, keyword: brand[0] } });
  out.push({ reason: '热门推荐', weight: 1.5, cond: { ...home, ...base } });
  return out;
}

const PAGE = 60;
const MAX_FEED_PAGES = 10;
const MAX_CH_PAGES = 5;
const feeds = new Map();            // key -> 推荐会话（候选队列 + 已出过的页），10 分钟有效
const FEED_TTL = 10 * 60e3;

async function fetchNext(ch, sess, search) {
  ch.page++;
  try {
    const r = await search({ ...ch.cond, pageToken: ch.page > 1 ? 'v1:' + (ch.page - 1) : '' });
    ch.done = !r.hasNext || ch.page >= MAX_CH_PAGES;
    for (const it of r.items) {
      if (it.status !== 'on_sale' || sess.used.has(it.id) || sess.skip.has(it.id)) continue;
      sess.used.add(it.id);
      ch.queue.push(ch.reason ? { ...it, reason: ch.reason } : it);
    }
  } catch (e) {
    ch.done = true;                 // 某一路失败就跳过，不影响其他路
    console.error(new Date().toISOString(), 'reco channel', e.message);
  }
}

// 平滑加权轮询（同 nginx）：按权重交替从各路取商品，天然把不同兴趣打散
function interleave(sess, n) {
  const out = [];
  const live = () => sess.ch.filter((c) => c.queue.length);
  while (out.length < n) {
    const cs = live();
    if (!cs.length) break;
    const total = cs.reduce((s, c) => s + c.weight, 0);
    cs.forEach((c) => { c.cur += c.weight; });
    const best = cs.reduce((a, b) => (b.cur > a.cur ? b : a));
    best.cur -= total;
    out.push(best.queue.shift());
  }
  return out;
}

/**
 * 首页推荐流。page=1 时按当前画像重新召回；之后的页从同一个推荐会话里继续取。
 * deps.search(cond) → { items: normalize 后的商品, hasNext }
 */
async function feed(key, page, { search, home }) {
  const p = key ? get(key) : null;
  let sess = key && feeds.get(key);
  if (page === 1 || !sess || sess.exp < Date.now()) {
    sess = {
      personalized: personalized(p),
      ch: channels(p, home).map((c) => ({ ...c, page: 0, done: false, queue: [], cur: 0 })),
      used: new Set(), skip: new Set(p ? [...p.seen, ...p.bought] : []), pages: [], exp: 0,
    };
    if (key) { feeds.set(key, sess); if (feeds.size > 2000) feeds.delete(feeds.keys().next().value); }
  }
  sess.exp = Date.now() + FEED_TTL;
  page = Math.min(page, sess.pages.length + 1, MAX_FEED_PAGES);
  while (sess.pages.length < page) {
    const out = [];
    for (let round = 0; round < 2 && out.length < PAGE; round++) {
      // 每路的队列不够它这一页的份额时，再拉下一页
      const total = sess.ch.reduce((s, c) => s + c.weight, 0);
      await Promise.all(sess.ch.filter((c) => !c.done && c.queue.length < (PAGE * c.weight) / total).map((c) => fetchNext(c, sess, search)));
      out.push(...interleave(sess, PAGE - out.length));
      if (sess.ch.every((c) => c.done)) { out.push(...interleave(sess, PAGE - out.length)); break; }
    }
    sess.pages.push(out);
    if (!out.length) break;
  }
  const items = sess.pages[page - 1] || [];
  const more = sess.ch.some((c) => !c.done || c.queue.length);
  return { personalized: sess.personalized, page, hasNext: more && page < MAX_FEED_PAGES && items.length > 0, items };
}

module.exports = { track, merge, reset, catName, setVocab, feed, get };
