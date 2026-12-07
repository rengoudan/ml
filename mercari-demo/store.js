// SQLite 数据层：每张表一组函数，业务逻辑在 account.js
// 数据库文件：DATA_DIR/mercari.db（默认 ./data/mercari.db），运行用户需要可写
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');   // Node 内置 SQLite（Node 22+）

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'mercari.db');

// 数据里有密码哈希和后台保存的第三方密钥：只允许运行用户读写
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DB_FILE)) fs.closeSync(fs.openSync(DB_FILE, 'a', 0o600));

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');   // 写入先进日志，崩溃后可恢复，读写互不阻塞
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id       INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  nickname TEXT,
  phone    TEXT NOT NULL DEFAULT '',
  email    TEXT NOT NULL DEFAULT '',
  avatar   TEXT NOT NULL DEFAULT '',
  password TEXT,                              -- scrypt 的 salt:hash；第三方登录创建的账号为 NULL
  oauth    TEXT NOT NULL DEFAULT '{}',        -- JSON：{ provider: 平台用户ID }
  address  TEXT,                              -- JSON：默认收货地址
  role     TEXT NOT NULL DEFAULT 'user',      -- user | admin
  disabled INTEGER NOT NULL DEFAULT 0,
  created  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS users_role ON users(role);
CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  uid INTEGER NOT NULL,
  exp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_uid ON sessions(uid);
CREATE TABLE IF NOT EXISTS orders (
  id        TEXT PRIMARY KEY,
  uid       INTEGER NOT NULL,
  items     TEXT NOT NULL,                    -- JSON 数组：商品快照
  max_bid   INTEGER NOT NULL DEFAULT 0,
  rate      REAL NOT NULL,
  jpy       INTEGER NOT NULL,
  rmb       REAL NOT NULL,
  breakdown TEXT,                             -- JSON：费用明细
  address   TEXT NOT NULL,                    -- JSON：收货地址
  remark    TEXT NOT NULL DEFAULT '',
  status    TEXT NOT NULL,
  created   INTEGER NOT NULL,
  paid      INTEGER,
  proc      TEXT NOT NULL DEFAULT '{}'        -- JSON：采购信息（采购员、运单号、内部备注等）
);
CREATE INDEX IF NOT EXISTS orders_uid ON orders(uid, created);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE TABLE IF NOT EXISTS order_logs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  t        INTEGER NOT NULL,
  s        TEXT NOT NULL,
  actor    TEXT,
  note     TEXT
);
CREATE INDEX IF NOT EXISTS order_logs_order ON order_logs(order_id, id);
CREATE TABLE IF NOT EXISTS favs (
  uid   INTEGER NOT NULL,
  id    TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  thumb TEXT NOT NULL DEFAULT '',
  jpy   REAL NOT NULL DEFAULT 0,
  rmb   REAL NOT NULL DEFAULT 0,
  url   TEXT NOT NULL DEFAULT '',
  t     INTEGER NOT NULL,
  PRIMARY KEY (uid, id)
);
CREATE INDEX IF NOT EXISTS favs_uid_t ON favs(uid, t);
CREATE TABLE IF NOT EXISTS audit_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  t        INTEGER NOT NULL,
  uid      INTEGER,
  username TEXT,
  action   TEXT NOT NULL,
  detail   TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL                         -- JSON
);
`);

// 预编译语句按 SQL 文本缓存
const cache = new Map();
const q = (sql) => {
  let s = cache.get(sql);
  if (!s) { s = db.prepare(sql); cache.set(sql, s); }
  return s;
};
const J = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const P = (s) => (s === undefined || s === null ? null : JSON.parse(s));
// 事务：嵌套调用时直接执行（外层事务统一提交或回滚）
let txDepth = 0;
function tx(fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    txDepth--;
  }
}

// ---------- meta：迁移标记等 ----------
const meta = {
  get: (name) => (q('SELECT value FROM meta WHERE name = ?').get(name) || {}).value,
  set: (name, value) => q('INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(name, String(value)),
};

// ---------- settings：后台设置（键值，值为 JSON） ----------
const settings = {
  get(name) {
    const r = q('SELECT value FROM settings WHERE name = ?').get(name);
    return r ? JSON.parse(r.value) : undefined;
  },
  set(name, value) {
    if (value === undefined) q('DELETE FROM settings WHERE name = ?').run(name);
    else q('INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(name, JSON.stringify(value));
  },
};

// ---------- audit_log：操作记录 ----------
const audit = {
  add: (e) => q('INSERT INTO audit_log (t, uid, username, action, detail) VALUES (?, ?, ?, ?, ?)').run(e.t, e.uid ?? null, e.username ?? null, e.action, e.detail ?? null),
  recent: (n) => q('SELECT t, uid, username, action, detail FROM audit_log ORDER BY id DESC LIMIT ?').all(n)
    .map((r) => ({ t: r.t, uid: r.uid, user: r.username, action: r.action, detail: r.detail })),
  count: () => q('SELECT COUNT(*) AS n FROM audit_log').get().n,
};

// ---------- users ----------
const userOf = (r) => r && {
  id: r.id, username: r.username, nickname: r.nickname || undefined, phone: r.phone, email: r.email, avatar: r.avatar,
  password: r.password, oauth: P(r.oauth) || {}, address: P(r.address), role: r.role, disabled: !!r.disabled, created: r.created,
};
// 允许更新的列及其写入时的转换；其他字段不能通过 update 修改
const USER_COL = {
  nickname: (v) => v || null,
  phone: (v) => v || '',
  email: (v) => v || '',
  avatar: (v) => v || '',
  password: (v) => v || null,
  oauth: (v) => J(v || {}),
  address: (v) => J(v || null),
  role: (v) => v,
  disabled: (v) => (v ? 1 : 0),
};
const users = {
  byId: (id) => userOf(q('SELECT * FROM users WHERE id = ?').get(+id)),
  byName: (name) => userOf(q('SELECT * FROM users WHERE username = ?').get(name)),           // username 列为 NOCASE
  byOAuth: (provider, pid) => userOf(q('SELECT * FROM users WHERE json_extract(oauth, ?) = ?').get(`$.${provider}`, pid)),
  nextId: () => q('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM users').get().id,
  insert(u) {
    q('INSERT INTO users (id, username, nickname, phone, email, avatar, password, oauth, address, role, disabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(u.id, u.username, u.nickname || null, u.phone || '', u.email || '', u.avatar || '', u.password || null,
        J(u.oauth || {}), J(u.address || null), u.role || 'user', u.disabled ? 1 : 0, u.created);
    return u.id;
  },
  update(id, patch) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    keys.forEach((k) => { if (!USER_COL[k]) throw new Error(`users.update: 不允许修改 ${k}`); });
    q(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => USER_COL[k](patch[k])), id);
  },
  // 后台用户列表：筛选 + 分页（SQL 完成）
  page({ kw = '', role = '', status = '', page = 1, size = 30 }) {
    const where = [], params = [];
    if (role === 'admin') where.push(`role = 'admin'`);
    if (role === 'user') where.push(`role <> 'admin'`);
    if (status === 'disabled') where.push('disabled = 1');
    if (status === 'active') where.push('disabled = 0');
    if (kw) {
      where.push(`(instr(lower(username), ?) > 0 OR instr(lower(COALESCE(nickname, '')), ?) > 0 OR instr(COALESCE(phone, ''), ?) > 0 OR instr(lower(COALESCE(email, '')), ?) > 0 OR instr(CAST(id AS TEXT), ?) > 0)`);
      params.push(kw, kw, kw, kw, kw);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = q(`SELECT COUNT(*) AS n FROM users ${w}`).get(...params).n;
    const pages = Math.max(1, Math.ceil(total / size));
    const p = Math.min(pages, Math.max(1, page));
    const rows = q(`SELECT * FROM users ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, size, (p - 1) * size).map(userOf);
    return { rows, total, page: p, pages };
  },
  counts() {
    const r = q(`SELECT COUNT(*) AS all_, COALESCE(SUM(role = 'admin'), 0) AS admin, COALESCE(SUM(disabled), 0) AS disabled FROM users`).get();
    return { all: r.all_, admin: r.admin, disabled: r.disabled };
  },
  enabledAdminCount: () => q(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0`).get().n,
  admins: () => q(`SELECT * FROM users WHERE role = 'admin' ORDER BY id`).all().map(userOf),
};

// ---------- sessions ----------
const sessions = {
  get: (sid) => q('SELECT sid, uid, exp FROM sessions WHERE sid = ?').get(sid),
  add: (sid, uid, exp) => q('INSERT INTO sessions (sid, uid, exp) VALUES (?, ?, ?)').run(sid, uid, exp),
  remove: (sid) => q('DELETE FROM sessions WHERE sid = ?').run(sid),
  removeByUser: (uid) => q('DELETE FROM sessions WHERE uid = ?').run(uid),
  purgeExpired: (now) => q('DELETE FROM sessions WHERE exp < ?').run(now),
};

// ---------- orders & order_logs ----------
const logOf = (r) => ({ t: r.t, s: r.s, ...(r.actor ? { by: r.actor } : {}), ...(r.note ? { note: r.note } : {}) });
// 完整订单对象（含日志）；withLog=false 时只取订单行，用于列表筛选
function orderOf(r, withLog = true) {
  if (!r) return null;
  const items = P(r.items) || [];
  return {
    id: r.id, uid: r.uid, items, item: items[0], maxBid: r.max_bid, rate: r.rate, jpy: r.jpy, rmb: r.rmb,
    breakdown: P(r.breakdown) || undefined, address: P(r.address), remark: r.remark, status: r.status, created: r.created,
    paid: r.paid ?? undefined, proc: P(r.proc) || {},
    log: withLog ? q('SELECT t, s, actor, note FROM order_logs WHERE order_id = ? ORDER BY id').all(r.id).map(logOf) : [],
  };
}
const orders = {
  get: (id) => orderOf(q('SELECT * FROM orders WHERE id = ?').get(id)),
  // 用户的订单（可按多个状态过滤）
  listByUser(uid, statuses) {
    const st = statuses && statuses.length ? ` AND status IN (${statuses.map(() => '?').join(',')})` : '';
    return q(`SELECT * FROM orders WHERE uid = ?${st} ORDER BY created DESC`).all(uid, ...(statuses || [])).map((r) => orderOf(r));
  },
  // 该用户未关闭（未完成/未取消/未失败）订单里的商品列表，用于防止重复下单
  openItems: (uid) => q(`SELECT items FROM orders WHERE uid = ? AND status NOT IN ('done', 'failed', 'cancelled')`).all(uid).map((r) => P(r.items) || []),
  // 找到属于该用户的订单（用于用户侧操作，不属于则返回 null）
  getForUser: (uid, id) => orderOf(q('SELECT * FROM orders WHERE id = ? AND uid = ?').get(id, uid)),
  insert(o, logs) {
    q(`INSERT INTO orders (id, uid, items, max_bid, rate, jpy, rmb, breakdown, address, remark, status, created, paid, proc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(o.id, o.uid, J(o.items), o.maxBid || 0, o.rate, o.jpy, o.rmb, J(o.breakdown || null), J(o.address), o.remark || '',
        o.status, o.created, o.paid ?? null, J(o.proc || {}));
    logs.forEach((l) => orders.addLog(o.id, l));
  },
  // 保存订单的可变部分：状态、付款时间、采购信息
  saveState: (o) => q('UPDATE orders SET status = ?, paid = ?, proc = ? WHERE id = ?').run(o.status, o.paid ?? null, J(o.proc || {}), o.id),
  saveProc: (o) => q('UPDATE orders SET proc = ? WHERE id = ?').run(J(o.proc || {}), o.id),
  addLog: (orderId, l) => q('INSERT INTO order_logs (order_id, t, s, actor, note) VALUES (?, ?, ?, ?, ?)').run(orderId, l.t, l.s, l.by || null, l.note || null),
  countByUser: (uid) => q('SELECT COUNT(*) AS n FROM orders WHERE uid = ?').get(uid).n,
  countByStatus() {
    const c = {};
    q('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all().forEach((r) => { c[r.status] = r.n; });
    c.all = Object.values(c).reduce((a, b) => a + b, 0);
    return c;
  },
  // 后台候选列表：只取订单行 + 下单用户名（筛选、排序、分页在 account.js）
  candidates({ status = 'paid', adminId = null, mine = false }) {
    const where = [], params = [];
    if (status !== 'all') { where.push('o.status = ?'); params.push(status); }
    if (mine && adminId) { where.push(`json_extract(o.proc, '$.assignee.id') = ?`); params.push(adminId); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return q(`SELECT o.*, u.username AS u_name, u.nickname AS u_nick,
                     (SELECT MAX(l.t) FROM order_logs l WHERE l.order_id = o.id) AS last_t
              FROM orders o LEFT JOIN users u ON u.id = o.uid ${w}`).all(...params);
  },
};

// ---------- favs ----------
const favs = {
  list: (uid) => q('SELECT id, title, thumb, jpy, rmb, url, t FROM favs WHERE uid = ? ORDER BY t DESC').all(uid),
  has: (uid, id) => !!q('SELECT 1 FROM favs WHERE uid = ? AND id = ?').get(uid, id),
  count: (uid) => q('SELECT COUNT(*) AS n FROM favs WHERE uid = ?').get(uid).n,
  insert: (uid, f) => q('INSERT INTO favs (uid, id, title, thumb, jpy, rmb, url, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uid, f.id, f.title || '', f.thumb || '', f.jpy || 0, f.rmb || 0, f.url || '', f.t),
  remove: (uid, id) => q('DELETE FROM favs WHERE uid = ? AND id = ?').run(uid, id),
};

module.exports = { DATA_DIR, DB_FILE, db, tx, meta, settings, audit, users, sessions, orders, favs };
