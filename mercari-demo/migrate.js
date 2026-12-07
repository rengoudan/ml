// 一次性迁移：把旧版 data/db.json 导入 SQLite（只在首次启动时执行一次）
// 原 db.json 不会被修改或删除，确认无误后可自行备份或删除。
const fs = require('fs');
const path = require('path');
const store = require('./store');

const LEGACY = path.join(store.DATA_DIR, 'db.json');
const FLAG = 'json_imported';

function run() {
  if (store.meta.get(FLAG)) return;
  if (!fs.existsSync(LEGACY)) return;   // 全新安装，没有旧数据

  const hasData = store.users.counts().all > 0 || store.orders.countByStatus().all > 0;
  if (hasData) {
    console.warn(`[数据库] 检测到 ${LEGACY}，但 SQLite 中已有数据，跳过导入。如需导入请先备份并清空 mercari.db。`);
    store.meta.set(FLAG, new Date().toISOString());
    return;
  }

  const raw = JSON.parse(fs.readFileSync(LEGACY, 'utf8'));
  const counts = { users: 0, sessions: 0, orders: 0, favs: 0, audit: 0 };
  const now = Date.now();

  store.tx(() => {
    for (const u of raw.users || []) {
      store.users.insert({
        ...u, role: u.role || 'user', oauth: u.oauth || {}, password: u.password || null, phone: u.phone || '',
        email: u.email || '', avatar: u.avatar || '', address: u.address || null, disabled: !!u.disabled,
      });
      counts.users++;
    }
    for (const [sid, s] of Object.entries(raw.sessions || {})) {
      if (s.exp > now) { store.sessions.add(sid, s.uid, s.exp); counts.sessions++; }
    }
    for (const o of raw.orders || []) {
      const items = o.items && o.items.length ? o.items : [o.item];   // 兼容旧订单（只有 item）
      store.orders.insert({
        id: o.id, uid: o.uid, items, maxBid: o.maxBid || 0, rate: o.rate, jpy: o.jpy, rmb: o.rmb,
        breakdown: o.breakdown || null, address: o.address, remark: o.remark || '', status: o.status,
        created: o.created, paid: o.paid ?? null, proc: o.proc || {},
      }, o.log || []);
      counts.orders++;
    }
    for (const [uid, list] of Object.entries(raw.favs || {})) {
      // 原列表是最新的在前；按时间戳写入，查询时按 t 倒序即可
      for (const f of list) { store.favs.insert(+uid, f); counts.favs++; }
    }
    const { audit = [], ...rest } = raw.settings || {};
    for (const [name, value] of Object.entries(rest)) store.settings.set(name, value);
    for (const a of audit) { store.audit.add({ t: a.t, uid: a.uid, username: a.user, action: a.action, detail: a.detail }); counts.audit++; }
    store.settings.set('order_seq', raw.seq || 1000);
    store.meta.set(FLAG, new Date().toISOString());
  });

  console.log(`[数据库] 已从 db.json 导入：用户 ${counts.users}、会话 ${counts.sessions}、订单 ${counts.orders}、收藏 ${counts.favs}、操作记录 ${counts.audit}。原文件保留。`);
}

module.exports = { run };
