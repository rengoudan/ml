// 用户 / 订单 / 收藏（零依赖，数据存 JSON 文件）
// 数据目录：环境变量 DATA_DIR，默认 ./data（运行用户需要可写）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SESSION_DAYS = 30;

// ---------- 存储 ----------
let db = { users: [], sessions: {}, orders: [], favs: {}, settings: {}, seq: 1000 };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; }

// 数据文件里有密码哈希和后台填写的第三方密钥：只允许运行用户读写
const writeOpts = { mode: 0o600 };
let saveTimer = null;
function save() {
  // 合并 200ms 内的多次写入；先写临时文件再改名，避免写一半断电损坏
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db), writeOpts);
    fs.renameSync(tmp, DB_FILE);
  }, 200);
}
function flush() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(db), writeOpts); } }
process.on('SIGINT', () => { flush(); process.exit(0); });
process.on('SIGTERM', () => { flush(); process.exit(0); });

// ---------- 工具 ----------
class HttpError extends Error { constructor(code, error, message) { super(message); this.code = code; this.error = error; } }
const bad = (msg) => new HttpError(400, 'bad_request', msg);

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  if (!stored) return false;               // 第三方登录创建的账号没有密码
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex');
  const b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const publicUser = (u) => u && {
  id: u.id, username: u.username, nickname: u.nickname || u.username, avatar: u.avatar || '', phone: u.phone, email: u.email || '',
  address: u.address || null, created: u.created, providers: Object.keys(u.oauth || {}), hasPassword: !!u.password, isAdmin: isAdmin(u),
};

// ---------- 管理员 ----------
// 还没有任何管理员时，启动时生成一次性初始化令牌并打印到日志；
// 登录后在 /admin 输入该令牌即成为管理员（只有能看服务器日志的人才拿得到）
const isAdmin = (u) => !!u && u.role === 'admin';
let setupToken = null;
function initSetupToken() {
  if (db.users.some(isAdmin)) { setupToken = null; return; }
  setupToken = crypto.randomBytes(12).toString('hex');
  console.log(`[管理后台] 尚无管理员。登录后打开 /admin，输入初始化令牌：${setupToken}`);
}
const claimable = () => !!setupToken;
function claimAdmin(req, token) {
  const u = requireUser(req);
  const a = Buffer.from(String(token || '').trim()), b = Buffer.from(setupToken || '');
  if (!setupToken || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(403, 'bad_token', '令牌不正确或已失效');
  u.role = 'admin';
  setupToken = null;                       // 令牌只能用一次
  audit(u, 'claim_admin', '成为首位管理员');
  return { user: publicUser(u) };
}
function requireAdmin(req) {
  const u = requireUser(req);
  if (!isAdmin(u)) throw new HttpError(403, 'forbidden', '需要管理员权限');
  return u;
}

// ---------- 系统设置 & 操作记录 ----------
const getSetting = (k) => (db.settings || {})[k];
function setSetting(k, v) { db.settings = { ...db.settings, [k]: v }; save(); }
function audit(u, action, detail) {
  const list = (db.settings.audit || []).slice(-199);
  list.push({ t: Date.now(), uid: u.id, user: u.username, action, detail });
  setSetting('audit', list);
}
const auditLog = (n = 30) => (db.settings.audit || []).slice(-n).reverse();
const str = (v, max) => String(v ?? '').trim().slice(0, max);

// ---------- 会话（HttpOnly Cookie） ----------
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function currentUser(req) {
  const sid = parseCookies(req).sid;
  const s = sid && db.sessions[sid];
  if (!s) return null;
  if (s.exp < Date.now()) { delete db.sessions[sid]; save(); return null; }
  return db.users.find((u) => u.id === s.uid) || null;
}
function requireUser(req) {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, 'unauthorized', '请先登录');
  return u;
}
function cookie(req, value, maxAge, name = 'sid', p = '/') {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${name}=${value}; Path=${p}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
// 追加而不是覆盖 Set-Cookie（第三方登录回调里同时要清 state、写 sid）
function addCookie(res, c) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : c);
}
function startSession(req, res, user) {
  const sid = crypto.randomBytes(32).toString('hex');
  db.sessions[sid] = { uid: user.id, exp: Date.now() + SESSION_DAYS * 864e5 };
  // 顺手清理过期会话
  for (const [k, s] of Object.entries(db.sessions)) if (s.exp < Date.now()) delete db.sessions[k];
  save();
  addCookie(res, cookie(req, sid, SESSION_DAYS * 86400));
}
const nextUserId = () => (db.users.length ? Math.max(...db.users.map((u) => u.id)) + 1 : 1);
const nameTaken = (n) => db.users.some((u) => u.username.toLowerCase() === n.toLowerCase());

// ---------- 用户 ----------
function register(req, res, body) {
  const username = str(body.username, 32);
  const password = String(body.password || '');
  const phone = str(body.phone, 20);
  if (!/^[\w一-龥]{3,20}$/.test(username)) throw bad('用户名需 3-20 位，可用中文、字母、数字、下划线');
  if (password.length < 6 || password.length > 64) throw bad('密码需 6-64 位');
  if (phone && !/^1\d{10}$/.test(phone)) throw bad('手机号格式不正确');
  if (nameTaken(username)) throw new HttpError(409, 'exists', '用户名已被注册');
  const user = { id: nextUserId(), username, phone, password: hashPassword(password), created: Date.now() };
  db.users.push(user);
  startSession(req, res, user);
  return { user: publicUser(user) };
}
function login(req, res, body) {
  const username = str(body.username, 32).toLowerCase();
  const user = db.users.find((u) => u.username.toLowerCase() === username);
  if (!user || !checkPassword(String(body.password || ''), user.password)) throw new HttpError(401, 'bad_credentials', '用户名或密码错误');
  startSession(req, res, user);
  return { user: publicUser(user) };
}
function logout(req, res) {
  const sid = parseCookies(req).sid;
  if (sid && db.sessions[sid]) { delete db.sessions[sid]; save(); }
  res.setHeader('Set-Cookie', cookie(req, '', 0));
  return { ok: true };
}

// ---------- 第三方登录 ----------
const PROVIDER_NAME = { google: '谷歌', wechat: '微信' };
function uniqueUsername(name, provider) {
  let base = String(name || '').replace(/[^\w一-龥]/g, '').slice(0, 14);
  if (base.length < 3) base = PROVIDER_NAME[provider] + '用户';
  let n = base;
  while (nameTaken(n)) n = base + Math.floor(1000 + Math.random() * 9000);
  return n;
}
/**
 * 第三方身份登录 / 绑定。
 * p: { provider, pid（该平台下的唯一 ID）, name, avatar, email }
 * linkUid: 发起时已登录的用户 ID（绑定模式），否则为 null（登录模式）
 */
function oauthLogin(req, res, p, linkUid) {
  const owner = db.users.find((u) => u.oauth && u.oauth[p.provider] === p.pid);
  if (linkUid) {
    const me = currentUser(req);
    if (!me || me.id !== linkUid) throw new HttpError(401, 'session_changed', '登录状态已变化，请重新操作');
    if (owner && owner.id !== me.id) throw new HttpError(409, 'linked_other', `该${PROVIDER_NAME[p.provider]}账号已绑定其他用户`);
    if (me.oauth && me.oauth[p.provider] && me.oauth[p.provider] !== p.pid) throw new HttpError(409, 'already_linked', `你已绑定了另一个${PROVIDER_NAME[p.provider]}账号`);
    me.oauth = { ...me.oauth, [p.provider]: p.pid };
    if (!me.avatar && p.avatar) me.avatar = p.avatar;
    if (!me.email && p.email) me.email = p.email;
    save();
    return { user: me, mode: 'link' };
  }
  if (owner) {
    if (p.avatar) owner.avatar = p.avatar;  // 头像跟随第三方更新
    startSession(req, res, owner);
    return { user: owner, mode: 'login' };
  }
  const user = {
    id: nextUserId(), username: uniqueUsername(p.name, p.provider), nickname: str(p.name, 40) || undefined,
    avatar: p.avatar || '', email: p.email || '', phone: '', password: null, oauth: { [p.provider]: p.pid }, created: Date.now(),
  };
  db.users.push(user);
  startSession(req, res, user);
  return { user, mode: 'register' };
}
function me(req) { return { user: publicUser(currentUser(req)) }; }

function checkAddress(a = {}) {
  const addr = { name: str(a.name, 20), phone: str(a.phone, 20), region: str(a.region, 60), detail: str(a.detail, 120) };
  if (!addr.name) throw bad('请填写收货人');
  if (!/^1\d{10}$/.test(addr.phone)) throw bad('收货手机号格式不正确');
  if (!addr.region || !addr.detail) throw bad('请填写完整收货地址');
  return addr;
}

// ---------- 订单 ----------
// 用户侧：pending_pay 待支付 → paid 待采购（进入后台采购队列）
// 采购员：paid → purchasing 采购中（接单）→ purchased 已采购 → arrived 已到仓 → shipped 已发货 → done 已完成
//        paid / purchasing → failed 采购失败（商品已售出、涨价等，全额退款）
// 用户只能在采购员接单前取消
const CANCELABLE = new Set(['pending_pay', 'paid']);
const CLOSED = new Set(['done', 'failed', 'cancelled']);
const ORDER_STATUSES = ['pending_pay', 'paid', 'purchasing', 'purchased', 'arrived', 'shipped', 'done', 'failed', 'cancelled'];

/**
 * body: { itemId, address{}, remark, maxBid(拍卖，日元), saveAddress }
 * snapshot: 服务端核实过的商品信息 { id, title, jpy, rmb, thumb, url, mode, seller, status }
 */
function createOrder(user, body, snapshot, rate) {
  if (!snapshot) throw bad('商品信息获取失败');
  if (snapshot.status !== 'on_sale') throw new HttpError(409, 'sold_out', '该商品已售出');
  const address = checkAddress(body.address);
  let jpy = snapshot.jpy;
  let maxBid = 0;
  if (snapshot.mode === 'auction') {
    maxBid = Math.floor(+body.maxBid || 0);
    if (maxBid < snapshot.jpy) throw bad(`委托出价不能低于当前价 ${snapshot.jpy} 日元`);
    if (maxBid > 10_000_000) throw bad('委托出价过高');
    jpy = maxBid;
  }
  if (db.orders.some((o) => o.uid === user.id && o.item.id === snapshot.id && !CLOSED.has(o.status))) {
    throw new HttpError(409, 'duplicate', '该商品已有进行中的订单，请到「我的订单」查看');
  }
  const order = {
    id: 'D' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + ++db.seq,
    uid: user.id,
    item: { id: snapshot.id, title: snapshot.title, thumb: snapshot.thumb, url: snapshot.url, mode: snapshot.mode, seller: snapshot.seller, jpy: snapshot.jpy },
    maxBid,
    rate,
    jpy,
    rmb: +((jpy * rate) / 100).toFixed(2),
    address,
    remark: str(body.remark, 200),
    status: 'pending_pay',
    created: Date.now(),
    log: [{ t: Date.now(), s: 'pending_pay' }],
  };
  db.orders.push(order);
  if (body.saveAddress) user.address = address;
  save();
  return { order: customerOrder(order) };
}

// 给用户看的订单：去掉采购员内部备注、操作人等
function customerOrder(o) {
  const p = o.proc || {};
  return {
    id: o.id, item: o.item, maxBid: o.maxBid, rate: o.rate, jpy: o.jpy, rmb: o.rmb, address: o.address, remark: o.remark,
    status: o.status, created: o.created, paid: o.paid,
    log: o.log.map((l) => ({ t: l.t, s: l.s })),
    purchasedAt: p.purchasedAt, carrier: p.carrier, trackingNo: p.trackingNo,
    failReason: p.failReason, refund: p.refund,
  };
}
function listOrders(user, status) {
  const want = status ? new Set(String(status).split(',')) : null;
  const orders = db.orders.filter((o) => o.uid === user.id && (!want || want.has(o.status))).sort((a, b) => b.created - a.created);
  return { orders: orders.map(customerOrder) };
}
function findOrder(user, id) {
  const o = db.orders.find((x) => x.id === id && x.uid === user.id);
  if (!o) throw new HttpError(404, 'not_found', '订单不存在');
  return o;
}
function setStatus(o, s, by, note) {
  o.status = s;
  o.log.push({ t: Date.now(), s, ...(by ? { by } : {}), ...(note ? { note } : {}) });
  save();
}
function payOrder(user, id) {
  const o = findOrder(user, id);
  if (o.status !== 'pending_pay') throw new HttpError(409, 'bad_state', '订单当前状态不能支付');
  o.paid = Date.now();
  setStatus(o, 'paid');   // Demo：模拟支付成功，未对接真实支付。支付后进入后台待采购队列
  return { order: customerOrder(o) };
}
function cancelOrder(user, id) {
  const o = findOrder(user, id);
  if (!CANCELABLE.has(o.status)) throw new HttpError(409, 'bad_state', o.status === 'purchasing' ? '采购员正在为你下单，暂时不能取消，请联系客服' : '订单已采购，不能取消');
  if (o.status === 'paid') (o.proc ||= {}).refund = o.rmb;   // Demo：已支付的取消视为原路退款
  setStatus(o, 'cancelled', null, o.status === 'paid' ? '用户取消' : '');
  return { order: customerOrder(o) };
}
function receiveOrder(user, id) {
  const o = findOrder(user, id);
  if (o.status !== 'shipped') throw new HttpError(409, 'bad_state', '订单还未发货');
  setStatus(o, 'done', null, '用户确认收货');
  return { order: customerOrder(o) };
}

// ---------- 后台：代购订单 ----------
const FAIL_REASONS = { sold_out: '商品已被他人买走', price_up: '卖家涨价，超出订单金额', seller: '卖家取消或不回复', outbid: '拍卖出价被超过', banned: '违禁或无法国际运输的商品', other: '其他原因' };
const num = (v) => { const n = Math.round(+v); return Number.isFinite(n) && n >= 0 ? n : NaN; };

function staffOrder(o) {
  const u = db.users.find((x) => x.id === o.uid);
  return { ...o, proc: o.proc || {}, customer: u ? { id: u.id, username: u.username, nickname: u.nickname || u.username } : { id: o.uid, username: '已删除用户' } };
}
function adminOrderCounts() {
  const c = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0]));
  db.orders.forEach((o) => { c[o.status] = (c[o.status] || 0) + 1; });
  c.all = db.orders.length;
  return c;
}
/** 采购队列：待采购按付款先后（先付先买），其他按最近变动 */
function adminListOrders({ status = 'paid', q = '', mine = false, page = 1, admin } = {}) {
  q = str(q, 60).toLowerCase();
  let list = db.orders.filter((o) => (status === 'all' || o.status === status));
  if (mine && admin) list = list.filter((o) => o.proc && o.proc.assignee && o.proc.assignee.id === admin.id);
  if (q) list = list.filter((o) => {
    const u = db.users.find((x) => x.id === o.uid);
    return [o.id, o.item.id, o.item.title, o.address.name, o.address.phone, o.proc && o.proc.mercariNo, o.proc && o.proc.trackingNo, u && u.username, u && u.nickname]
      .some((v) => v && String(v).toLowerCase().includes(q));
  });
  const last = (o) => o.log[o.log.length - 1].t;
  list.sort(status === 'paid' ? (a, b) => (a.paid || a.created) - (b.paid || b.created) : (a, b) => last(b) - last(a));
  const size = 30, total = list.length;
  page = Math.max(1, Math.floor(+page) || 1);
  return { orders: list.slice((page - 1) * size, page * size).map(staffOrder), total, page, pages: Math.max(1, Math.ceil(total / size)), counts: adminOrderCounts() };
}
function adminFindOrder(id) {
  const o = db.orders.find((x) => x.id === id);
  if (!o) throw new HttpError(404, 'not_found', '订单不存在');
  return o;
}
function adminGetOrder(id) { return { order: staffOrder(adminFindOrder(id)), reasons: FAIL_REASONS }; }

/** 记录采购前的商品核验结果（由 admin.js 拉取煤炉实时数据后传入） */
function adminRecordCheck(id, snap) {
  const o = adminFindOrder(id);
  (o.proc ||= {}).check = snap ? { t: Date.now(), status: snap.status, jpy: snap.jpy } : { t: Date.now(), status: 'unknown' };
  save();
  return { order: staffOrder(o), reasons: FAIL_REASONS };
}

/**
 * 采购员操作。act:
 *  claim    接单开始采购         paid → purchasing
 *  release  放回待采购队列       purchasing → paid
 *  purchased 已在煤炉下单        purchasing → purchased  { mercariNo, actualJpy, shippingJpy }
 *  arrived  商品到达日本仓库     purchased → arrived     { weight }
 *  ship     国际发货             purchased/arrived → shipped { carrier, trackingNo }
 *  done     完成                 shipped → done
 *  fail     采购失败并退款       paid/purchasing → failed { reason, note }
 *  note     内部备注（不改变状态）
 */
function adminOrderAction(admin, id, b) {
  const o = adminFindOrder(id);
  const p = (o.proc ||= {});
  const by = admin.username;
  const need = (...from) => { if (!from.includes(o.status)) throw new HttpError(409, 'bad_state', '订单状态已变化，请刷新后再操作'); };
  const note = str(b.note, 300);
  switch (b.act) {
    case 'claim':
      need('paid');
      p.assignee = { id: admin.id, name: admin.nickname || admin.username };
      setStatus(o, 'purchasing', by, note);
      break;
    case 'release':
      need('purchasing');
      delete p.assignee;
      setStatus(o, 'paid', by, note || '放回待采购');
      break;
    case 'purchased': {
      need('purchasing');
      const actual = num(b.actualJpy), ship = b.shippingJpy === '' || b.shippingJpy == null ? 0 : num(b.shippingJpy);
      if (!(actual > 0)) throw bad('请填写实际支付的日元金额');
      if (Number.isNaN(ship)) throw bad('日本国内运费格式不正确');
      const mno = str(b.mercariNo, 40);
      if (mno && !/^[\w-]{4,40}$/.test(mno)) throw bad('煤炉订单号只含字母、数字、横线');
      Object.assign(p, { mercariNo: mno, actualJpy: actual, shippingJpy: ship, purchasedAt: Date.now() });
      setStatus(o, 'purchased', by, note || `实付 ${actual} 日元${ship ? `，运费 ${ship} 日元` : ''}${mno ? `，煤炉订单 ${mno}` : ''}`);
      break;
    }
    case 'arrived': {
      need('purchased');
      const w = b.weight === '' || b.weight == null ? 0 : num(b.weight);
      if (Number.isNaN(w) || w > 100000) throw bad('重量格式不正确（克）');
      if (w) p.weight = w;
      p.arrivedAt = Date.now();
      setStatus(o, 'arrived', by, note || (w ? `入库，${w} 克` : '入库'));
      break;
    }
    case 'ship': {
      need('purchased', 'arrived');
      const carrier = str(b.carrier, 30), no = str(b.trackingNo, 40);
      if (!carrier) throw bad('请选择或填写物流公司');
      if (!/^[\w-]{6,40}$/.test(no)) throw bad('请填写正确的运单号');
      Object.assign(p, { carrier, trackingNo: no, shippedAt: Date.now() });
      setStatus(o, 'shipped', by, note || `${carrier} ${no}`);
      break;
    }
    case 'done':
      need('shipped');
      setStatus(o, 'done', by, note);
      break;
    case 'fail': {
      need('paid', 'purchasing');
      const reason = FAIL_REASONS[b.reason];
      if (!reason) throw bad('请选择失败原因');
      if (b.reason === 'other' && !note) throw bad('请说明原因');
      Object.assign(p, { failReason: b.reason === 'other' ? note : reason, refund: o.rmb });   // Demo：全额原路退款
      setStatus(o, 'failed', by, note ? `${reason}：${note}` : reason);
      break;
    }
    case 'note':
      if (!note) throw bad('备注不能为空');
      (p.notes ||= []).push({ t: Date.now(), by, text: note });
      if (p.notes.length > 50) p.notes.shift();
      save();
      break;
    default:
      throw bad('未知操作');
  }
  return { order: staffOrder(o), counts: adminOrderCounts(), reasons: FAIL_REASONS };
}

// ---------- 收藏 ----------
function listFavs(user) { return { favs: db.favs[user.id] || [] }; }
function toggleFav(user, item) {
  const id = str(item && item.id, 40);
  if (!id) throw bad('缺少商品');
  const list = db.favs[user.id] || (db.favs[user.id] = []);
  const i = list.findIndex((f) => f.id === id);
  if (i >= 0) list.splice(i, 1);
  else {
    if (list.length >= 500) throw bad('收藏已满 500 件');
    list.unshift({ id, title: str(item.title, 200), thumb: str(item.thumb, 500), jpy: +item.jpy || 0, rmb: +item.rmb || 0, url: str(item.url, 200), t: Date.now() });
  }
  save();
  return { faved: i < 0, favs: list };
}

module.exports = { HttpError, currentUser, requireUser, cookie, addCookie, parseCookies, oauthLogin,
  requireAdmin, initSetupToken, claimable, claimAdmin, getSetting, setSetting, audit, auditLog, register, login, logout, me, createOrder, listOrders, payOrder, cancelOrder, receiveOrder,
  adminListOrders, adminGetOrder, adminRecordCheck, adminOrderAction, adminOrderCounts, listFavs, toggleFav };
