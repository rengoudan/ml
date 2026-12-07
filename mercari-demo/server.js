// 煤炉市集 Demo 后端：静态页面 + Mercari 搜索代理 + 用户/订单/收藏（零依赖，Node 18+）
// 启动：node server.js   然后打开 http://localhost:3000
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mercari = require('./mercari');
const account = require('./account');
const oauth = require('./oauth');
const admin = require('./admin');
const reco = require('./recommend');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';   // 生产环境只监听本机，由 nginx 对外
const { getRate, rateInfo } = require('./rate');   // 100 日元 = ? 人民币，后台可改，立即生效
const PAGE_SIZE = 60;
const MAX_PAGES = 50;

// 前端分类 → Mercari 分类 ID（来自 api.mercari.jp/master/v2/datasets/item_categories）
const CATS = {
  anime: [81, 745, 82],          // フィギュア / キャラクターグッズ / トレカ
  game:  [76, 9879, 79],         // テレビゲーム / CD・DVD / 楽器
  women: [1],                    // レディース
  men:   [2],                    // メンズ
  beauty:[6],                    // コスメ・美容
  book:  [5],                    // 本・雑誌・漫画
  home:  [4, 113],               // 家具・インテリア / キッチン・日用品
  digi:  [7, 3888, 4136],        // スマホPC / テレビオーディオカメラ / 生活家電
  sport: [8, 2634],              // スポーツ / アウトドア・釣り
};
const ALL_ROOTS = [3088, 3, 1328, 6386, 1027, 5, 9879, 7, 3888, 4136, 8, 2634, 6, 3134, 1844, 113, 4, 69, 5597, 1206, 9, 1318];
const SORTS = {
  rec:       ['SORT_SCORE', 'ORDER_DESC'],
  new:       ['SORT_CREATED_TIME', 'ORDER_DESC'],
  priceAsc:  ['SORT_PRICE', 'ORDER_ASC'],
  priceDesc: ['SORT_PRICE', 'ORDER_DESC'],
  like:      ['SORT_NUM_LIKES', 'ORDER_DESC'],
};
const STATUS = { ITEM_STATUS_ON_SALE: 'on_sale', ITEM_STATUS_TRADING: 'trading', ITEM_STATUS_SOLD_OUT: 'sold_out' };

// 常用中文 → 日文关键词（Mercari 只认日文/英文，汉字部分能命中）
const ZH2JA = {
  '宝可梦': 'ポケモン', '皮卡丘': 'ピカチュウ', '初音未来': '初音ミク', '初音': '初音ミク', '鬼灭之刃': '鬼滅の刃',
  '咒术回战': '呪術廻戦', '吉伊卡哇': 'ちいかわ', '排球少年': 'ハイキュー', '蓝色监狱': 'ブルーロック', '名侦探柯南': '名探偵コナン',
  '间谍过家家': 'SPY×FAMILY', '我推的孩子': '推しの子', '东京喰种': '東京喰種', '哆啦A梦': 'ドラえもん', '游戏王': '遊戯王',
  '赛马娘': 'ウマ娘', '文豪野犬': '文豪ストレイドッグス', '葬送的芙莉莲': '葬送のフリーレン', '孤独摇滚': 'ぼっち・ざ・ろっく',
  '美少女战士': 'セーラームーン', '魔卡少女樱': 'カードキャプターさくら', '光之美少女': 'プリキュア', '迪士尼': 'ディズニー',
  '任天堂': '任天堂', '索尼': 'SONY', '富士': 'FUJIFILM', '佳能': 'Canon', '尼康': 'Nikon', '雅马哈': 'YAMAHA', '世嘉': 'SEGA',
  '路易威登': 'ルイヴィトン', '古驰': 'GUCCI', '普拉达': 'PRADA', '爱马仕': 'エルメス', '迪奥': 'Dior', '香奈儿': 'シャネル',
  '巴宝莉': 'バーバリー', '赛琳': 'CELINE', '鬼塚虎': 'オニツカタイガー', '达瓦': 'DAIWA', '禧玛诺': 'シマノ', '香兰社': '香蘭社',
  '手办': 'フィギュア', '毛绒': 'ぬいぐるみ', '吧唧': '缶バッジ', '立牌': 'アクスタ', '钥匙圈': 'キーホルダー', '卡牌': 'カード',
  '相机': 'カメラ', '镜头': 'レンズ', '耳机': 'イヤホン', '手表': '腕時計', '包包': 'バッグ', '钱包': '財布', '鱼竿': 'ロッド',
};
// 从商品标题里抽兴趣词用的词表
reco.setVocab(Object.values(ZH2JA));
function translate(q) {
  let out = q;
  const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const k of Object.keys(ZH2JA).sort((a, b) => b.length - a.length)) {
    const v = ZH2JA[k];
    // 译文以原词开头时（初音 → 初音ミク），已是译文的地方不再重复替换，避免变成「初音ミクミク」
    const tail = v.startsWith(k) && v !== k ? `(?!${re(v.slice(k.length))})` : '';
    out = out.replace(new RegExp(re(k) + tail, 'g'), v);
  }
  return out;
}

const list = (v) => (v ? String(v).split(',').filter(Boolean) : []);
const toJPY = (rmb) => Math.round((rmb * 100) / getRate());

function buildCondition(p) {
  const types = list(p.get('type'));
  const other = list(p.get('other'));
  const [sort, order] = SORTS[p.get('sort')] || SORTS.rec;
  const cond = {
    keyword: p.get('jp') === '1' ? p.get('query') || '' : translate(p.get('query') || ''),
    sort, order,
    categoryId: CATS[p.get('cat')] || [],
    itemConditionId: list(p.get('cond')).map(Number),
    colorId: list(p.get('color')).map(Number),
    status: [],
    shippingPayerId: [],
    itemTypes: [],
    pageSize: PAGE_SIZE,
  };
  // 关键词和分类都为空时 Mercari 返回 400，用全部一级分类代替“全部”
  if (!cond.keyword && !cond.categoryId.length) cond.categoryId = ALL_ROOTS;
  const page = Math.max(1, Math.min(MAX_PAGES, +p.get('page') || 1));
  if (page > 1) cond.pageToken = 'v1:' + (page - 1);
  // 卖家类型：店铺 = Mercari Shops (BEYOND)，个人 = 普通出品 (MERCARI)
  if (types.includes('shop') && !types.includes('personal')) cond.itemTypes = ['ITEM_TYPE_BEYOND'];
  if (types.includes('personal') && !types.includes('shop')) cond.itemTypes = ['ITEM_TYPE_MERCARI'];
  if (other.includes('onSale')) cond.status.push('STATUS_ON_SALE');
  if (other.includes('soldOut')) cond.status.push('STATUS_SOLD_OUT', 'STATUS_TRADING');
  if (other.includes('sellerShip')) cond.shippingPayerId.push(2);
  if (other.includes('buyerShip')) cond.shippingPayerId.push(1);
  // 价格：前端是人民币，转日元
  const [a, b] = (p.get('price') || '').split('-');
  if (a) cond.priceMin = toJPY(+a);
  if (b) cond.priceMax = toJPY(+b);
  return { cond, page, types };
}

function normalize(it) {
  const jpy = +it.price;
  const shop = it.itemType === 'ITEM_TYPE_BEYOND';
  return {
    id: it.id,
    title: it.name,
    jpy,
    rmb: +((jpy * getRate()) / 100).toFixed(2),
    thumb: img((it.thumbnails && it.thumbnails[0]) || (it.photos && it.photos[0] && it.photos[0].uri)),
    photo: img(it.photos && it.photos[0] && it.photos[0].uri),
    seller: shop ? 'shop' : 'personal',
    mode: it.auction ? 'auction' : 'direct',
    auction: it.auction ? { bids: +it.auction.totalBid || 0, highest: +it.auction.highestBid || 0, deadline: it.auction.bidDeadline } : null,
    cond: +it.itemConditionId || 0,
    ship: it.shippingPayerId === '1' ? 'buyerShip' : it.shippingPayerId === '2' ? 'sellerShip' : '',
    status: STATUS[it.status] || 'on_sale',
    brand: it.itemBrand ? it.itemBrand.name : '',
    created: +it.created * 1000,
    catId: +it.categoryId || 0,
    url: shop ? `https://jp.mercari.com/shops/product/${it.id}` : `https://jp.mercari.com/item/${it.id}`,
  };
}

// ---------- 图片代理：国内用户浏览器不直连 Mercari 图床 ----------
const IMG_HOSTS = new Set(['static.mercdn.net', 'assets.mercari-shops-static.com',
  // 第三方登录头像
  'lh3.googleusercontent.com', 'lh4.googleusercontent.com', 'lh5.googleusercontent.com', 'lh6.googleusercontent.com', 'thirdwx.qlogo.cn', 'wx.qlogo.cn']);
function img(url) {
  return url ? '/img?u=' + encodeURIComponent(url) : '';
}
const imgCache = new Map();               // url -> { type, buf }
let imgCacheBytes = 0;
const IMG_CACHE_MAX = 200 * 1024 * 1024;  // 内存里最多缓存 200MB 图片
async function handleImg(req, res, u) {
  let target;
  try { target = new URL(u.searchParams.get('u') || ''); } catch { return send(res, 400, { error: 'bad_url' }); }
  if (target.protocol !== 'https:' || !IMG_HOSTS.has(target.hostname)) return send(res, 403, { error: 'host_not_allowed' });
  const key = target.href;
  let hit = imgCache.get(key);
  if (!hit) {
    const r = await fetch(key, { headers: { Referer: 'https://jp.mercari.com/', 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return send(res, r.status, { error: 'upstream_img', status: r.status });
    hit = { type: r.headers.get('content-type') || 'image/jpeg', buf: Buffer.from(await r.arrayBuffer()) };
    imgCache.set(key, hit);
    imgCacheBytes += hit.buf.length;
    while (imgCacheBytes > IMG_CACHE_MAX && imgCache.size) {
      const [k, v] = imgCache.entries().next().value;
      imgCache.delete(k); imgCacheBytes -= v.buf.length;
    }
  } else { imgCache.delete(key); imgCache.set(key, hit); }  // LRU
  // 让 CDN / 浏览器长期缓存（Mercari 图片 URL 带版本号，内容不变）
  res.writeHead(200, { 'Content-Type': hit.type, 'Content-Length': hit.buf.length, 'Cache-Control': 'public, max-age=604800, immutable' });
  res.end(hit.buf);
}

// ---------- 按 IP 限流：保护服务器出口 IP 不被 Mercari 封 ----------
const RATE_LIMIT = +process.env.RATE_LIMIT || 30;   // 每 IP 每分钟 API 请求数
const hits = new Map();
function limited(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60e3);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 10000) hits.clear();
  return arr.length > RATE_LIMIT;
}

// 简单内存缓存，避免重复请求
const cache = new Map();
async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  const val = await fn();
  cache.set(key, { val, exp: Date.now() + ttl });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return val;
}

async function handleSearch(p, key) {
  const { cond, page, types } = buildCondition(p);
  // 用户主动输入的搜索词计入兴趣画像（翻页不重复记）
  if (page === 1 && p.get('query')) reco.track(key, 'search', { kw: cond.keyword });
  const r = await cached('s:' + JSON.stringify(cond), 60e3, () => mercari.search(cond));
  let items = (r.items || []).map(normalize);
  // 拍卖/直购：搜索接口无对应条件，只在当前页内过滤
  if (types.includes('auction') && !types.includes('direct')) items = items.filter((i) => i.mode === 'auction');
  if (types.includes('direct') && !types.includes('auction')) items = items.filter((i) => i.mode === 'direct');
  const total = +r.meta.numFound || 0;
  return {
    rate: getRate(),
    rateUpdated: rateInfo().updated || null,
    fees: account.feeConfig(),
    keyword: cond.keyword,
    total,
    page,
    pages: Math.min(MAX_PAGES, Math.max(1, Math.ceil(total / PAGE_SIZE))),
    hasNext: !!r.meta.nextPageToken,
    items,
  };
}

async function handleItem(p) {
  const id = p.get('id') || '';
  if (!/^m\d+$/.test(id)) return { error: 'only_mercari_item' }; // Shops 商品无详情接口，前端使用搜索数据
  const r = await cached('i:' + id, 120e3, () => mercari.item(id));
  const d = r.data;
  const ic = d.item_category_ntiers || d.item_category;
  if (ic) reco.catName(ic.id, ic.name);
  return {
    id: d.id,
    catId: ic ? ic.id : 0,
    title: d.name,
    jpy: d.price,
    rmb: +((d.price * getRate()) / 100).toFixed(2),
    description: d.description,
    photos: (d.photos || []).map(img),
    status: d.status,
    cond: d.item_condition && d.item_condition.name,
    colors: (d.colors || []).map((c) => c.name),
    category: [...(d.parent_categories_ntiers || []).map((c) => c.name), d.item_category_ntiers && d.item_category_ntiers.name].filter(Boolean).join(' > '),
    shipPayer: d.shipping_payer && d.shipping_payer.name,
    shipMethod: d.shipping_method && d.shipping_method.name,
    shipFrom: d.shipping_from_area && d.shipping_from_area.name,
    shipDuration: d.shipping_duration && d.shipping_duration.name,
    anonymous: !!d.is_anonymous_shipping,
    likes: d.num_likes,
    comments: d.num_comments,
    created: d.created * 1000,
    updated: d.updated * 1000,
    seller: d.seller && { name: d.seller.name, ratings: d.seller.num_ratings, star: d.seller.star_rating_score, items: d.seller.num_sell_items, avatar: img(d.seller.photo_thumbnail_url) },
    url: `https://jp.mercari.com/item/${d.id}`,
  };
}

// 下单时由服务端核实商品价格和状态，不信任前端传来的价格
async function itemSnapshot(c) {
  const id = String((c && c.id) || '');
  if (/^m\d+$/.test(id)) {
    const d = await handleItem(new URLSearchParams({ id }));
    return {
      id, title: d.title, jpy: +d.jpy, thumb: d.photos[0] || '', url: d.url,
      mode: c.mode === 'auction' ? 'auction' : 'direct', seller: 'personal',
      status: d.status === 'on_sale' || d.status === 'ITEM_STATUS_ON_SALE' ? 'on_sale' : 'sold_out',
    };
  }
  // Mercari Shops 商品没有公开详情接口：Demo 中使用搜索结果里的数据
  if (!/^[\w-]{6,40}$/.test(id) || !(+c.jpy > 0)) return null;
  return { id, title: String(c.title || '').slice(0, 200), jpy: Math.round(+c.jpy), thumb: String(c.thumb || '').slice(0, 500),
    url: `https://jp.mercari.com/shops/product/${id}`, mode: 'direct', seller: 'shop', status: c.status === 'on_sale' ? 'on_sale' : 'sold_out' };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // 只收 JSON：跨站表单无法发送 application/json，顺带挡住 CSRF
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return reject(new account.HttpError(415, 'json_only', '请求格式错误'));
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 64 * 1024) { reject(new account.HttpError(413, 'too_large', '请求过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new account.HttpError(400, 'bad_json', '请求格式错误')); } });
    req.on('error', reject);
  });
}

// 账户相关接口；返回 undefined 表示不是账户接口
async function handleAccount(req, res, u, key) {
  const p = u.pathname, post = req.method === 'POST';
  if (post && !/^application\/json/.test(req.headers['content-type'] || '')) throw new account.HttpError(415, 'json_only', '请求格式错误');
  if (p === '/api/me') return account.me(req);
  if (p.startsWith('/api/admin/')) return admin.handle(req, p, post, post ? await readBody(req) : null, { itemSnapshot, query: u.searchParams });
  if (p === '/api/register' && post) return account.register(req, res, await readBody(req));
  if (p === '/api/login' && post) return account.login(req, res, await readBody(req));
  if (p === '/api/logout' && post) return account.logout(req, res);
  if (p === '/api/orders' && !post) return account.listOrders(account.requireUser(req), u.searchParams.get('status'));
  if (p === '/api/orders' && post) {
    const user = account.requireUser(req);
    const body = await readBody(req);
    // 支持合并下单：items 为多件商品（兼容旧的单件 item）；每件都由服务端重新核实
    const list = Array.isArray(body.items) ? body.items : [body.item];
    if (!list.length || list.length > 10) throw new account.HttpError(400, 'bad_request', '一次最多合并下单 10 件商品');
    const snaps = [];
    for (const c of list) snaps.push(await itemSnapshot(c));
    const r = account.createOrder(user, body, snaps, getRate());
    list.forEach((c, i) => reco.track(key, 'order', { item: { ...snaps[i], catId: c && c.catId, brand: c && c.brand } }));
    return r;
  }
  let m;
  if ((m = p.match(/^\/api\/orders\/([\w-]+)\/(pay|cancel|receive)$/)) && post) {
    const user = account.requireUser(req);
    return m[2] === 'pay' ? account.payOrder(user, m[1]) : m[2] === 'receive' ? account.receiveOrder(user, m[1]) : account.cancelOrder(user, m[1]);
  }
  if (p === '/api/favs' && !post) return account.listFavs(account.requireUser(req));
  if (p === '/api/favs' && post) {
    const { item } = await readBody(req);
    const r = account.toggleFav(account.requireUser(req), item);
    if (r.faved) reco.track(key, 'fav', { item });
    return r;
  }
  // 浏览行为上报：view 打开详情（ctx 是用户从哪个搜索词点进来的），dwell 在详情页停留超过 10 秒
  if (p === '/api/track' && post) {
    const b = await readBody(req);
    if (b.type === 'view') reco.track(key, 'view', { item: b.item, ctx: b.ctx ? translate(String(b.ctx).slice(0, 40)) : '' });
    else if (b.type === 'dwell') reco.track(key, 'dwell', { id: String(b.id || '').slice(0, 40) });
    return { ok: true };
  }
}

// ---------- 首页推荐 ----------
// 画像主键：登录用户按账号，游客按 vid cookie（首次访问时发放，1 年有效）
function recoKey(req, res) {
  let vid = account.parseCookies(req).vid;
  if (!/^[0-9a-f-]{36}$/.test(vid || '')) {
    vid = crypto.randomUUID();
    account.addCookie(res, account.cookie(req, vid, 365 * 86400, 'vid'));
  }
  const user = account.currentUser(req);
  if (!user) return 'v' + vid;
  reco.merge('v' + vid, 'u' + user.id);   // 游客期间的浏览并入账号（没有游客画像时什么都不做）
  return 'u' + user.id;
}
const HOME_COND = buildCondition(new URLSearchParams()).cond;   // 普通首页：全站综合排序
async function handleFeed(p, key) {
  const page = Math.max(1, Math.min(10, +p.get('page') || 1));
  const r = await reco.feed(key, page, {
    home: HOME_COND,
    // 召回搜索结果缓存 5 分钟：兴趣相同的用户共用缓存，避免放大对 Mercari 的请求
    search: async (cond) => {
      const s = await cached('s:' + JSON.stringify(cond), 5 * 60e3, () => mercari.search(cond));
      return { items: (s.items || []).map(normalize), hasNext: !!(s.meta && s.meta.nextPageToken) };
    },
  });
  return { rate: getRate(), rateUpdated: rateInfo().updated || null, ...r };
}

// 只有会访问 Mercari 的接口和登录注册（防暴力破解）计入限流
const LIMITED = new Set(['/api/search', '/api/item', '/api/feed', '/api/login', '/api/register', '/api/admin/claim']);

const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/img') return await handleImg(req, res, u);
    if (u.pathname.startsWith('/api/auth/') && await oauth.handle(req, res, u)) return;
    if (u.pathname === '/api/rate') { const r = rateInfo(); return send(res, 200, { rate: r.value, updated: r.updated || null, fees: account.feeConfig() }); }
    // 公众号「网页授权域名」校验文件：MP_verify_xxx.txt，内容就是 xxx
    const mpv = oauth.conf().wechatMp.verify;
    if (mpv && u.pathname === `/MP_verify_${mpv}.txt`) return send(res, 200, mpv, 'text/plain; charset=utf-8');
    if (LIMITED.has(u.pathname) && limited(req)) return send(res, 429, { error: 'too_many_requests', message: '请求太频繁，请稍后再试' });
    const key = u.pathname.startsWith('/api/') || u.pathname === '/' ? recoKey(req, res) : null;
    if (u.pathname === '/api/search') return send(res, 200, await handleSearch(u.searchParams, key));
    if (u.pathname === '/api/feed') return send(res, 200, await handleFeed(u.searchParams, key));
    if (u.pathname === '/api/item') return send(res, 200, await handleItem(u.searchParams));
    if (u.pathname.startsWith('/api/')) { const r = await handleAccount(req, res, u, key); if (r !== undefined) return send(res, 200, r); }
    if (u.pathname === '/admin' || u.pathname === '/admin/') { res.setHeader('X-Frame-Options', 'DENY'); return send(res, 200, fs.readFileSync(path.join(__dirname, 'admin.html')), 'text/html; charset=utf-8'); }
    if (u.pathname === '/' || u.pathname === '/index.html') return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/icons/apple-touch-icon.png') return send(res, 200, fs.readFileSync(path.join(__dirname, 'icons', 'apple-touch-icon.png')), 'image/png');
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    if (e instanceof account.HttpError) return send(res, e.code, { error: e.error, message: e.message });
    console.error(new Date().toISOString(), u.pathname, e.message);
    send(res, 502, { error: 'upstream', message: e.message });
  }
}).listen(PORT, HOST, () => { console.log(`煤炉市集 Demo: http://${HOST}:${PORT}`); account.initSetupToken(); });
