// 管理后台接口（/api/admin/*）。目前包含：初始化管理员、代购订单、第三方登录配置、汇率设置
const account = require('./account');
const oauth = require('./oauth');
const rate = require('./rate');
const { HttpError } = account;
const bad = (m) => new HttpError(400, 'bad_request', m);

const NAMES = { google: '谷歌', wechat: '微信网站应用', wechatMp: '微信服务号' };
const ID_RULE = {
  google: [/^[\w-]+\.apps\.googleusercontent\.com$/, '客户端 ID 应形如 xxxx.apps.googleusercontent.com'],
  wechat: [/^wx[0-9a-zA-Z]{16}$/, 'AppID 应为 wx 开头的 18 位字符'],
  wechatMp: [/^wx[0-9a-zA-Z]{16}$/, 'AppID 应为 wx 开头的 18 位字符'],
};
const mask = (s) => (s ? '••••' + s.slice(-4) : '');
const hostOf = (base) => { try { return new URL(base).hostname; } catch { return ''; } };
const detected = (req) => `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;

// 返回给后台页面的配置：密钥只给是否已设置和末 4 位
function view(req) {
  const c = oauth.conf();
  const s = account.getSetting('oauth') || {};
  const base = oauth.baseUrl(req);
  const item = (k) => ({
    enabled: c[k].enabled, configured: !!(c[k].id && c[k].secret), active: oauth.on(c[k]),
    id: c[k].id, idSrc: c[k].src.id, secretSet: !!c[k].secret, secretHint: mask(c[k].secret), secretSrc: c[k].src.secret, envKeys: oauth.ENV_KEYS[k],
  });
  return {
    site: { publicUrl: s.publicUrl || '', envPublicUrl: process.env.PUBLIC_URL || '', effective: base, detected: detected(req) },
    google: { ...item('google'), redirectUri: base + '/api/auth/google/callback', origin: base },
    wechat: { ...item('wechat'), callbackDomain: hostOf(base) },
    wechatMp: { ...item('wechatMp'), callbackDomain: hostOf(base), verify: c.wechatMp.verify, verifySrc: (s.wechatMp || {}).verify ? 'admin' : process.env.WECHAT_MP_VERIFY ? 'env' : '' },
    audit: account.auditLog(30).filter((a) => a.action.startsWith('oauth') || a.action === 'claim_admin').slice(0, 15),
  };
}

function save(req, admin, b) {
  const s = JSON.parse(JSON.stringify(account.getSetting('oauth') || {}));
  const changes = [];
  let label;
  if (b.provider === 'site') {
    label = '站点地址';
    const url = String(b.publicUrl || '').trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^/\s?#]+$/.test(url)) throw bad('站点地址应形如 https://example.com（不带路径）');
    if (url !== (s.publicUrl || '')) { s.publicUrl = url || undefined; changes.push(url ? '改为 ' + url : '清空（改用环境变量或自动识别）'); }
  } else if (NAMES[b.provider]) {
    const k = b.provider;
    label = NAMES[k];
    const o = s[k] || {};
    if ('enabled' in b && !!b.enabled !== (o.enabled !== false)) { o.enabled = !!b.enabled; changes.push(b.enabled ? '启用' : '停用'); }
    if ('id' in b) {
      const id = String(b.id || '').trim();
      if (id && !ID_RULE[k][0].test(id)) throw bad(ID_RULE[k][1]);
      if (id !== (o.id || '')) { o.id = id || undefined; changes.push(id ? 'ID 改为 ' + id : '清空 ID'); }
    }
    if (b.clearSecret) { if (o.secret) { delete o.secret; changes.push('清除密钥'); } }
    else if (b.secret) {
      const sec = String(b.secret).trim();
      if (!/^\S{6,128}$/.test(sec)) throw bad('密钥格式不正确');
      if (k !== 'google' && !/^[0-9a-zA-Z]{32}$/.test(sec)) throw bad('AppSecret 应为 32 位字母数字');
      if (sec !== o.secret) { o.secret = sec; changes.push('更新密钥'); }
    }
    if (k === 'wechatMp' && 'verify' in b) {
      const v = String(b.verify || '').trim().replace(/^MP_verify_/, '').replace(/\.txt$/, '');
      if (v && !/^[0-9a-zA-Z]{4,64}$/.test(v)) throw bad('校验码只含字母数字（MP_verify_xxx.txt 中的 xxx）');
      if (v !== (o.verify || '')) { o.verify = v || undefined; changes.push(v ? '校验码改为 ' + v : '清空校验码'); }
    }
    s[k] = o;
  } else throw bad('未知的配置项');
  if (changes.length) {
    account.setSetting('oauth', s);
    account.audit(admin, 'oauth_save', `${label}：${changes.join('、')}`);
  }
  return { ...view(req), changed: changes.length > 0 };
}

// 用一个无效的授权码去换 token：平台会先校验 ID/密钥，再报授权码无效 —— 由此判断凭据是否正确，不会登录任何人
async function test(req, b) {
  const k = b.provider;
  if (!NAMES[k]) throw bad('未知的配置项');
  const c = oauth.conf()[k];
  const id = String(b.id || '').trim() || c.id, secret = String(b.secret || '').trim() || c.secret;
  if (!id || !secret) throw bad('请先填写 ID 和密钥');
  const signal = AbortSignal.timeout(8000);
  try {
    if (k === 'google') {
      const uri = oauth.callbackUrl(req, 'google');
      const r = await fetch(oauth.URLS.googleToken, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal,
        body: new URLSearchParams({ code: 'config-check', client_id: id, client_secret: secret, redirect_uri: uri, grant_type: 'authorization_code' }),
      });
      const d = await r.json().catch(() => ({}));
      if (d.error === 'invalid_grant') return { ok: true, msg: '客户端 ID 和密钥有效' };
      if (d.error === 'invalid_client' || d.error === 'unauthorized_client') return { ok: false, msg: '客户端 ID 或密钥不正确', raw: d.error_description || d.error };
      if (d.error === 'redirect_uri_mismatch') return { ok: false, msg: '重定向 URI 未在 Google 后台登记：' + uri, raw: d.error };
      return { ok: false, msg: '无法判断，请看平台返回', raw: d.error_description || d.error || 'HTTP ' + r.status };
    }
    const r = await fetch(`${oauth.URLS.wxToken}?` + new URLSearchParams({ appid: id, secret, code: 'config-check', grant_type: 'authorization_code' }), { signal });
    const d = JSON.parse(await r.text() || '{}');
    const raw = `${d.errcode} ${d.errmsg || ''}`.trim();
    if (d.errcode === 40029 || d.errcode === 40163) return { ok: true, msg: 'AppID 和 AppSecret 有效' };
    if (d.errcode === 40125 || d.errcode === 40001) return { ok: false, msg: 'AppSecret 不正确', raw };
    if (d.errcode === 40013) return { ok: false, msg: 'AppID 无效', raw };
    if (d.errcode === 40164 || d.errcode === 61004) return { ok: false, msg: '服务器 IP 不在平台的 IP 白名单中', raw };
    return { ok: false, msg: '无法判断，请看平台返回', raw };
  } catch (e) {
    return { ok: false, msg: '无法连接平台：' + (e.name === 'TimeoutError' ? '超时' : e.message) };
  }
}

// ---------- 汇率 ----------
const round4 = (n) => Math.round(n * 1e4) / 1e4;
function rateView() {
  const r = rate.rateInfo();
  return {
    ...r, envValue: +process.env.RATE > 0 ? +process.env.RATE : null, defaultValue: rate.DEFAULT_RATE, min: rate.MIN, max: rate.MAX,
    history: account.auditLog(200).filter((a) => a.action === 'rate_save').slice(0, 15),
  };
}
function saveRate(admin, b) {
  const before = rate.getRate();
  if (b.reset) {
    if (!account.getSetting('rate')) return { ...rateView(), changed: false };
    account.setSetting('rate', undefined);
    const after = rate.getRate();
    account.audit(admin, 'rate_save', `恢复为${process.env.RATE ? '环境变量' : '默认值'}：${before} → ${after}`);
    return { ...rateView(), changed: true };
  }
  const v = round4(+String(b.value ?? '').trim());
  if (!(v > 0)) throw bad('请输入汇率数值');
  if (v < rate.MIN || v > rate.MAX) throw bad(`汇率应在 ${rate.MIN} 到 ${rate.MAX} 之间（每 100 日元兑人民币）`);
  if (v === before && rate.rateInfo().src === 'admin') return { ...rateView(), changed: false };
  account.setSetting('rate', { value: v, t: Date.now(), uid: admin.id, by: admin.username });
  const pct = ((v - before) / before) * 100;
  account.audit(admin, 'rate_save', `汇率 ${before} → ${v}（${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%）`);
  return { ...rateView(), changed: true };
}

// ---------- 代购订单 ----------
// 采购前到煤炉核验商品是否还在售、价格是否变化；核验失败不影响订单，只记录结果
async function checkItem(id, ctx) {
  const o = account.adminGetOrder(id).order;
  let snap = null;
  try { snap = await ctx.itemSnapshot({ id: o.item.id, mode: o.item.mode, title: o.item.title, jpy: o.item.jpy, thumb: o.item.thumb, status: 'on_sale' }); } catch {}
  // Mercari Shops 商品没有公开详情接口，无法核验
  if (o.item.seller === 'shop') snap = null;
  return account.adminRecordCheck(id, snap);
}

// 返回 undefined 表示不是本模块的接口
async function handle(req, p, post, body, ctx = {}) {
  if (p === '/api/admin/bootstrap') return { claimable: account.claimable() };
  if (p === '/api/admin/claim' && post) return account.claimAdmin(req, body.token);
  if (!p.startsWith('/api/admin/')) return;
  const admin = account.requireAdmin(req);
  if (p === '/api/admin/oauth' && !post) return view(req);
  if (p === '/api/admin/oauth' && post) return save(req, admin, body);
  if (p === '/api/admin/oauth/test' && post) return test(req, body);
  if (p === '/api/admin/orders' && !post) {
    const q = ctx.query || new URLSearchParams();
    return account.adminListOrders({ status: q.get('status') || 'paid', q: q.get('q') || '', mine: q.get('mine') === '1', page: q.get('page'), admin });
  }
  if (p === '/api/admin/orders/counts' && !post) return { counts: account.adminOrderCounts() };
  let m;
  if ((m = p.match(/^\/api\/admin\/orders\/([\w-]+)\/check$/)) && post) return checkItem(m[1], ctx);
  if ((m = p.match(/^\/api\/admin\/orders\/([\w-]+)$/))) return post ? account.adminOrderAction(admin, m[1], body) : account.adminGetOrder(m[1]);
  if (p === '/api/admin/rate' && !post) return rateView();
  if (p === '/api/admin/rate' && post) return saveRate(admin, body);
}

module.exports = { handle };
