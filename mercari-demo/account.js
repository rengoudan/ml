// 用户 / 订单 / 收藏 / 后台设置与操作记录（业务逻辑；数据存取在 store.js，SQLite）
const crypto = require('crypto');
const fees = require('./fees');
const store = require('./store');
require('./migrate').run();   // 首次启动时把旧版 data/db.json 导入 SQLite（只执行一次）

const SESSION_DAYS = 30;

process.on('SIGINT', () => { store.db.close(); process.exit(0); });
process.on('SIGTERM', () => { store.db.close(); process.exit(0); });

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
  if (store.users.admins().length) { setupToken = null; return; }
  setupToken = crypto.randomBytes(12).toString('hex');
  console.log(`[管理后台] 尚无管理员。登录后打开 /admin，输入初始化令牌：${setupToken}`);
}
const claimable = () => !!setupToken;
function claimAdmin(req, token) {
  const u = requireUser(req);
  const a = Buffer.from(String(token || '').trim()), b = Buffer.from(setupToken || '');
  if (!setupToken || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(403, 'bad_token', '令牌不正确或已失效');
  store.users.update(u.id, { role: 'admin' });
  setupToken = null;                       // 令牌只能用一次
  audit(u, 'claim_admin', '成为首位管理员');
  return { user: publicUser(store.users.byId(u.id)) };
}
function requireAdmin(req) {
  const u = requireUser(req);
  if (!isAdmin(u)) throw new HttpError(403, 'forbidden', '需要管理员权限');
  return u;
}

// ---------- 系统设置 & 操作记录 ----------
const getSetting = (k) => store.settings.get(k);
function setSetting(k, v) { store.settings.set(k, v); }
// 代购手续费与邮费配置（后台设置，未设置则用默认值）
const feeConfig = () => fees.normalizeFees(getSetting('fees'));
function audit(u, action, detail) {
  store.audit.add({ t: Date.now(), uid: u.id, username: u.username, action, detail });
}
const auditLog = (n = 30) => store.audit.recent(n);
const str = (v, max) => String(v ?? '').trim().slice(0, max);

// ---------- 会话（HttpOnly Cookie） ----------
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function currentUser(req) {
  const sid = parseCookies(req).sid;
  const s = sid && store.sessions.get(sid);
  if (!s) return null;
  if (s.exp < Date.now()) { store.sessions.remove(sid); return null; }
  const u = store.users.byId(s.uid);
  return u && !u.disabled ? u : null;   // 停用的账号立即失效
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
  store.sessions.add(sid, user.id, Date.now() + SESSION_DAYS * 864e5);
  store.sessions.purgeExpired(Date.now());   // 顺手清理过期会话
  addCookie(res, cookie(req, sid, SESSION_DAYS * 86400));
}
const nextUserId = () => store.users.nextId();
const nameTaken = (n) => !!store.users.byName(n);

// ---------- 用户 ----------
function register(req, res, body) {
  const username = str(body.username, 32);
  const password = String(body.password || '');
  const phone = str(body.phone, 20);
  if (!/^[\w一-龥]{3,20}$/.test(username)) throw bad('用户名需 3-20 位，可用中文、字母、数字、下划线');
  if (password.length < 6 || password.length > 64) throw bad('密码需 6-64 位');
  if (phone && !/^1\d{10}$/.test(phone)) throw bad('手机号格式不正确');
  if (nameTaken(username)) throw new HttpError(409, 'exists', '用户名已被注册');
  const id = nextUserId();
  store.users.insert({ id, username, phone, password: hashPassword(password), created: Date.now() });
  const user = store.users.byId(id);
  startSession(req, res, user);
  return { user: publicUser(user) };
}
function login(req, res, body) {
  const username = str(body.username, 32);
  const user = store.users.byName(username);
  if (!user || !checkPassword(String(body.password || ''), user.password)) throw new HttpError(401, 'bad_credentials', '用户名或密码错误');
  if (user.disabled) throw new HttpError(403, 'disabled', '账号已被停用，请联系管理员');
  startSession(req, res, user);
  return { user: publicUser(user) };
}
function logout(req, res) {
  const sid = parseCookies(req).sid;
  if (sid) store.sessions.remove(sid);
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
  const owner = store.users.byOAuth(p.provider, p.pid);
  if (linkUid) {
    const me = currentUser(req);
    if (!me || me.id !== linkUid) throw new HttpError(401, 'session_changed', '登录状态已变化，请重新操作');
    if (owner && owner.id !== me.id) throw new HttpError(409, 'linked_other', `该${PROVIDER_NAME[p.provider]}账号已绑定其他用户`);
    if (me.oauth && me.oauth[p.provider] && me.oauth[p.provider] !== p.pid) throw new HttpError(409, 'already_linked', `你已绑定了另一个${PROVIDER_NAME[p.provider]}账号`);
    const patch = { oauth: { ...me.oauth, [p.provider]: p.pid } };
    if (!me.avatar && p.avatar) patch.avatar = p.avatar;
    if (!me.email && p.email) patch.email = p.email;
    store.users.update(me.id, patch);
    return { user: store.users.byId(me.id), mode: 'link' };
  }
  if (owner) {
    if (p.avatar) store.users.update(owner.id, { avatar: p.avatar });  // 头像跟随第三方更新
    startSession(req, res, owner);
    return { user: store.users.byId(owner.id), mode: 'login' };
  }
  const id = nextUserId();
  store.users.insert({
    id, username: uniqueUsername(p.name, p.provider), nickname: str(p.name, 40) || undefined,
    avatar: p.avatar || '', email: p.email || '', phone: '', password: null, oauth: { [p.provider]: p.pid }, created: Date.now(),
  });
  const user = store.users.byId(id);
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

// ---------- 后台：用户管理 ----------
const USER_PAGE = 30;
const adminUserView = (u) => ({
  id: u.id, username: u.username, nickname: u.nickname || u.username, phone: u.phone || '', email: u.email || '',
  providers: Object.keys(u.oauth || {}), hasPassword: !!u.password, created: u.created,
  role: isAdmin(u) ? 'admin' : 'user', disabled: !!u.disabled,
  orders: store.orders.countByUser(u.id),
});
function adminListUsers({ q = '', role = '', status = '', page = 1 } = {}) {
  const kw = String(q || '').trim().toLowerCase();
  const r = store.users.page({ kw, role, status, page: +page || 1, size: USER_PAGE });
  return { users: r.rows.map(adminUserView), total: r.total, page: r.page, pages: r.pages, counts: store.users.counts() };
}
const enabledAdminCount = () => store.users.enabledAdminCount();
function findUserById(id) {
  const u = store.users.byId(+id);
  if (!u) throw new HttpError(404, 'not_found', '用户不存在');
  return u;
}
function adminSetRole(admin, id, role) {
  if (role !== 'admin' && role !== 'user') throw bad('角色无效');
  const u = findUserById(id);
  if (u.id === admin.id) throw bad('不能修改自己的管理员身份');
  if (isAdmin(u) === (role === 'admin')) return { user: adminUserView(u) };
  if (role === 'user' && !u.disabled && enabledAdminCount() <= 1) throw new HttpError(409, 'last_admin', '至少需要保留一位可用的管理员');
  store.users.update(u.id, { role });
  audit(admin, 'user_role', `${u.username}（#${u.id}）：${role === 'admin' ? '设为管理员' : '取消管理员'}`);
  return { user: adminUserView(store.users.byId(u.id)) };
}
function adminSetDisabled(admin, id, disabled) {
  const u = findUserById(id);
  if (u.id === admin.id) throw bad('不能停用自己');
  if (!!u.disabled === !!disabled) return { user: adminUserView(u) };
  if (disabled && isAdmin(u) && enabledAdminCount() <= 1) throw new HttpError(409, 'last_admin', '至少需要保留一位可用的管理员');
  store.users.update(u.id, { disabled: !!disabled });
  if (disabled) store.sessions.removeByUser(u.id);   // 立即下线
  audit(admin, 'user_status', `${u.username}（#${u.id}）：${disabled ? '停用账号' : '启用账号'}`);
  return { user: adminUserView(store.users.byId(u.id)) };
}

// ---------- 命令行：创建或提升管理员（manage.js 调用）----------
// 直接写 SQLite，服务运行中也可以执行（WAL 模式下读写互不阻塞）
function cliCreateAdmin(username, password) {
  const name = str(username, 32);
  if (!/^[\w一-龥]{3,20}$/.test(name)) throw bad('用户名需 3-20 位，可用中文、字母、数字、下划线');
  const cliUser = { id: 0, username: 'cli' };
  const user = store.users.byName(name);
  if (user) {
    if (isAdmin(user) && !user.disabled) return { status: 'already', user: adminUserView(user) };
    const wasDisabled = !!user.disabled;
    store.tx(() => {
      store.users.update(user.id, { role: 'admin', disabled: false });   // 救援用：把停用的账号恢复为可用管理员
      audit(cliUser, 'user_role', `命令行：${user.username}（#${user.id}）设为管理员${wasDisabled ? '，并解除停用' : ''}`);
    });
    return { status: 'promoted', user: adminUserView(store.users.byId(user.id)) };
  }
  if (!password || password.length < 6 || password.length > 64) throw bad('新建管理员需要 ADMIN_PASSWORD 环境变量，密码 6-64 位');
  const id = nextUserId();
  store.tx(() => {
    store.users.insert({ id, username: name, password: hashPassword(password), created: Date.now(), role: 'admin' });
    audit(cliUser, 'user_role', `命令行：新建管理员 ${name}（#${id}）`);
  });
  return { status: 'created', user: adminUserView(store.users.byId(id)) };
}
// 命令行：为已有账号设置新密码（用于忘记管理员密码时找回），并让它的旧会话全部失效
function cliSetPassword(username, password) {
  const user = store.users.byName(str(username, 32));
  if (!user) throw new HttpError(404, 'not_found', '用户不存在');
  if (!password || password.length < 6 || password.length > 64) throw bad('密码需 6-64 位（通过 ADMIN_PASSWORD 环境变量提供）');
  store.tx(() => {
    store.users.update(user.id, { password: hashPassword(password) });
    store.sessions.removeByUser(user.id);
    audit({ id: 0, username: 'cli' }, 'user_password', `命令行：重设 ${user.username}（#${user.id}）的密码`);
  });
  return { user: adminUserView(store.users.byId(user.id)) };
}
function cliListAdmins() {
  return store.users.admins().map(adminUserView);
}

// ---------- 订单 ----------
// 用户侧：pending_pay 待支付 → paid 待采购（进入后台采购队列）
// 采购员：paid → purchasing 采购中（接单）→ purchased 已采购 → arrived 已到仓 → shipped 已发货 → done 已完成
//        paid / purchasing → failed 采购失败（商品已售出、涨价等，全额退款）
// 用户只能在采购员接单前取消
const CANCELABLE = new Set(['pending_pay', 'paid']);
const CLOSED = new Set(['done', 'failed', 'cancelled']);
const ORDER_STATUSES = ['pending_pay', 'paid', 'purchasing', 'purchased', 'arrived', 'shipped', 'done', 'failed', 'cancelled'];

// 一个订单可包含多件商品（合并下单，邮费只收一次）；拍卖商品只能单独下单（需要委托出价）
const MAX_ITEMS_PER_ORDER = 10;
const orderItems = (o) => (o.items && o.items.length ? o.items : [o.item]);
const itemFields = (s) => ({ id: s.id, title: s.title, thumb: s.thumb, url: s.url, mode: s.mode, seller: s.seller, jpy: s.jpy });

/**
 * body: { items: [{ id, ... }] 或 item, address{}, remark, maxBid(拍卖，日元), saveAddress }
 * snapshots: 服务端逐个核实过的商品信息数组 { id, title, jpy, thumb, url, mode, seller, status }
 */
function createOrder(user, body, snapshots, rate) {
  const snaps = Array.isArray(snapshots) ? snapshots : [snapshots];
  if (!snaps.length || snaps.some((s) => !s)) throw bad('商品信息获取失败');
  if (snaps.length > MAX_ITEMS_PER_ORDER) throw bad(`一次最多合并下单 ${MAX_ITEMS_PER_ORDER} 件商品`);
  if (new Set(snaps.map((s) => s.id)).size !== snaps.length) throw bad('购物车中有重复的商品');
  const sold = snaps.find((s) => s.status !== 'on_sale');
  if (sold) throw new HttpError(409, 'sold_out', `「${sold.title}」已售出`);
  if (snaps.some((s) => s.mode === 'auction') && snaps.length > 1) throw bad('拍卖商品请单独委托出价，不能和其他商品合并下单');
  const address = checkAddress(body.address);
  const single = snaps[0];
  let jpy = snaps.reduce((sum, s) => sum + s.jpy, 0);
  let maxBid = 0;
  if (single.mode === 'auction' && snaps.length === 1) {
    maxBid = Math.floor(+body.maxBid || 0);
    if (maxBid < single.jpy) throw bad(`委托出价不能低于当前价 ${single.jpy} 日元`);
    if (maxBid > 10_000_000) throw bad('委托出价过高');
    jpy = maxBid;
  }
  // 应付 = 商品价(折合人民币) + 代购手续费 + 邮费（手续费按商品合计计算，邮费每单一次）
  const goodsRmb = +((jpy * rate) / 100).toFixed(2);
  const q = fees.quote(goodsRmb, feeConfig(), snaps.length);
  const openItems = store.orders.openItems(user.id);   // 该用户未关闭的订单里的商品
  for (const s of snaps) {
    if (openItems.some((items) => items.some((i) => i.id === s.id))) {
      throw new HttpError(409, 'duplicate', `「${s.title}」已有进行中的订单，请到「我的订单」查看`);
    }
  }
  const items = snaps.map((s) => itemFields(s));
  const now = Date.now();
  const order = {
    uid: user.id,
    items,
    maxBid,
    rate,
    jpy,
    rmb: q.totalRmb,                       // 用户应付总额（含手续费和邮费）
    breakdown: { goodsRmb: q.goodsRmb, feeRmb: q.feeRmb, shippingRmb: q.shippingRmb, feePercent: q.feePercent, feeMin: q.feeMin, feeNote: q.feeNote, feeRule: q.feeRule, count: snaps.length },
    address,
    remark: str(body.remark, 200),
    status: 'pending_pay',
    created: now,
    proc: {},
  };
  store.tx(() => {
    const seq = nextOrderSeq();
    order.id = 'D' + new Date(now).toISOString().slice(0, 10).replace(/-/g, '') + seq;
    store.orders.insert(order, [{ t: now, s: 'pending_pay' }]);
    if (body.saveAddress) store.users.update(user.id, { address });
  });
  return { order: customerOrder({ ...order, item: items[0], log: [{ t: now, s: 'pending_pay' }] }) };
}
// 订单号序列：存在 settings 里（原 JSON 版的 db.seq）
function nextOrderSeq() {
  const seq = (+store.settings.get('order_seq') || 1000) + 1;
  store.settings.set('order_seq', seq);
  return seq;
}

// 给用户看的订单：去掉采购员内部备注、操作人等
function customerOrder(o) {
  const p = o.proc || {};
  return {
    id: o.id, item: o.item || orderItems(o)[0], items: orderItems(o), maxBid: o.maxBid, rate: o.rate, jpy: o.jpy, rmb: o.rmb, breakdown: o.breakdown, address: o.address, remark: o.remark,
    status: o.status, created: o.created, paid: o.paid,
    log: o.log.map((l) => ({ t: l.t, s: l.s })),
    purchasedAt: p.purchasedAt, carrier: p.carrier, trackingNo: p.trackingNo,
    failReason: p.failReason, refund: p.refund,
  };
}
function listOrders(user, status) {
  const want = status ? String(status).split(',') : null;
  const orders = store.orders.listByUser(user.id, want);
  return { orders: orders.map(customerOrder) };
}
function findOrder(user, id) {
  const o = store.orders.getForUser(user.id, id);
  if (!o) throw new HttpError(404, 'not_found', '订单不存在');
  return o;
}
// 改变订单状态并记录日志（同一事务内写订单和日志）
function setStatus(o, s, by, note) {
  o.status = s;
  const entry = { t: Date.now(), s, ...(by ? { by } : {}), ...(note ? { note } : {}) };
  o.log.push(entry);
  store.tx(() => {
    store.orders.saveState(o);
    store.orders.addLog(o.id, entry);
  });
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
  const u = store.users.byId(o.uid);
  return { ...o, proc: o.proc || {}, customer: u ? { id: u.id, username: u.username, nickname: u.nickname || u.username } : { id: o.uid, username: '已删除用户' } };
}
function adminOrderCounts() {
  const c = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0]));
  return Object.assign(c, store.orders.countByStatus());
}
/** 采购队列：待采购按付款先后（先付先买），其他按最近变动 */
function adminListOrders({ status = 'paid', q = '', mine = false, page = 1, admin } = {}) {
  q = str(q, 60).toLowerCase();
  let rows = store.orders.candidates({ status, adminId: admin ? admin.id : null, mine: !!(mine && admin) });
  if (q) {
    rows = rows.filter((r) => {
      const items = JSON.parse(r.items || '[]'), addr = JSON.parse(r.address || '{}'), proc = JSON.parse(r.proc || '{}');
      return [r.id, ...items.flatMap((i) => [i.id, i.title]), addr.name, addr.phone, proc.mercariNo, proc.trackingNo, r.u_name, r.u_nick]
        .some((v) => v && String(v).toLowerCase().includes(q));
    });
  }
  if (status === 'paid') rows.sort((a, b) => (a.paid || a.created) - (b.paid || b.created));
  else rows.sort((a, b) => b.last_t - a.last_t);
  const size = 30, total = rows.length;
  page = Math.max(1, Math.floor(+page) || 1);
  const pageRows = rows.slice((page - 1) * size, page * size);
  return {
    orders: pageRows.map((r) => staffOrder(store.orders.get(r.id))),
    total, page, pages: Math.max(1, Math.ceil(total / size)), counts: adminOrderCounts(),
  };
}
function adminFindOrder(id) {
  const o = store.orders.get(id);
  if (!o) throw new HttpError(404, 'not_found', '订单不存在');
  return o;
}
function adminGetOrder(id) { return { order: staffOrder(adminFindOrder(id)), reasons: FAIL_REASONS }; }

/** 记录采购前的商品核验结果（由 admin.js 拉取煤炉实时数据后传入） */
// items: [{ id, status: 'on_sale' | 'sold_out' | 'unknown', jpy }]，逐件核验后汇总
function adminRecordCheck(id, items) {
  const o = adminFindOrder(id);
  const st = items.map((i) => i.status);
  const status = st.includes('sold_out') ? 'sold_out' : st.includes('unknown') ? 'unknown' : 'on_sale';
  const jpy = items.reduce((sum, i) => sum + (+i.jpy || 0), 0);
  (o.proc ||= {}).check = { t: Date.now(), status, jpy, items };
  store.orders.saveProc(o);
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
      store.orders.saveProc(o);
      break;
    default:
      throw bad('未知操作');
  }
  return { order: staffOrder(o), counts: adminOrderCounts(), reasons: FAIL_REASONS };
}

// ---------- 收藏 ----------
function listFavs(user) { return { favs: store.favs.list(user.id) }; }
function toggleFav(user, item) {
  const id = str(item && item.id, 40);
  if (!id) throw bad('缺少商品');
  if (store.favs.has(user.id, id)) {
    store.favs.remove(user.id, id);
    return { faved: false, favs: store.favs.list(user.id) };
  }
  if (store.favs.count(user.id) >= 500) throw bad('收藏已满 500 件');
  store.favs.insert(user.id, {
    id, title: str(item.title, 200), thumb: str(item.thumb, 500), jpy: +item.jpy || 0, rmb: +item.rmb || 0, url: str(item.url, 200), t: Date.now(),
  });
  return { faved: true, favs: store.favs.list(user.id) };
}

module.exports = { cliCreateAdmin, cliSetPassword, cliListAdmins, adminListUsers, adminSetRole, adminSetDisabled, HttpError, currentUser, requireUser, cookie, addCookie, parseCookies, oauthLogin,
  requireAdmin, initSetupToken, claimable, claimAdmin, getSetting, setSetting, feeConfig, audit, auditLog, register, login, logout, me, createOrder, listOrders, payOrder, cancelOrder, receiveOrder,
  adminListOrders, adminGetOrder, adminRecordCheck, adminOrderAction, adminOrderCounts, listFavs, toggleFav };
