// 第三方登录：谷歌（OpenID Connect）与微信（开放平台扫码 / 微信内网页授权），零依赖
//
// 配置来源：管理后台（/admin →「第三方登录」，存在 SQLite 数据库的 settings 表）优先，未填的项再取环境变量。
// 不配置则不显示对应登录按钮。
//   PUBLIC_URL               站点对外地址，如 https://example.com（回调地址由它拼出，需与平台后台填写的一致）
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET     Google Cloud「OAuth 客户端 ID（Web 应用）」
//   WECHAT_APPID / WECHAT_SECRET                微信开放平台「网站应用」，电脑浏览器扫码登录
//   WECHAT_MP_APPID / WECHAT_MP_SECRET          微信公众号（服务号），在微信内打开网页时免扫码授权（可选）
//   WECHAT_MP_VERIFY                            服务号网页授权域名校验文件 MP_verify_xxx.txt 中的 xxx
const crypto = require('crypto');
const account = require('./account');

const env = process.env;
const ENV_KEYS = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  wechat: ['WECHAT_APPID', 'WECHAT_SECRET'],
  wechatMp: ['WECHAT_MP_APPID', 'WECHAT_MP_SECRET'],
};
// 每次请求现读，后台保存后立即生效，无需重启
function conf() {
  const s = account.getSetting('oauth') || {};
  const out = { publicUrl: s.publicUrl || env.PUBLIC_URL || '' };
  for (const [k, [ek, es]] of Object.entries(ENV_KEYS)) {
    const o = s[k] || {};
    out[k] = {
      id: o.id || env[ek] || '', secret: o.secret || env[es] || '', enabled: o.enabled !== false,
      src: { id: o.id ? 'admin' : env[ek] ? 'env' : '', secret: o.secret ? 'admin' : env[es] ? 'env' : '' },
    };
  }
  out.wechatMp.verify = (s.wechatMp || {}).verify || env.WECHAT_MP_VERIFY || '';
  return out;
}
const on = (c) => !!(c.enabled && c.id && c.secret);

// 平台接口地址（导出仅为了测试时指向本地模拟服务）
const URLS = {
  googleAuth: 'https://accounts.google.com/o/oauth2/v2/auth',
  googleToken: 'https://oauth2.googleapis.com/token',
  wxQr: 'https://open.weixin.qq.com/connect/qrconnect',
  wxMp: 'https://open.weixin.qq.com/connect/oauth2/authorize',
  wxToken: 'https://api.weixin.qq.com/sns/oauth2/access_token',
  wxUser: 'https://api.weixin.qq.com/sns/userinfo',
};

const STATE_TTL = 10 * 60e3;
const pending = new Map();   // state -> { provider, verifier, nonce, app, next, linkUid, exp }
const b64u = (b) => Buffer.from(b).toString('base64url');
const rand = (n = 32) => b64u(crypto.randomBytes(n));
const isWeChatUA = (req) => /MicroMessenger/i.test(req.headers['user-agent'] || '');

function providers(req) {
  return { google: on(conf().google), wechat: isWeChatUA(req) ? on(conf().wechatMp) || on(conf().wechat) : on(conf().wechat) };
}

function baseUrl(req) {
  const pub = conf().publicUrl;
  if (pub) return pub.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${proto}://${req.headers.host}`;
}
const callbackUrl = (req, p) => `${baseUrl(req)}/api/auth/${p}/callback`;
// 只允许站内相对路径，防止被用作开放跳转
const safeNext = (n) => (typeof n === 'string' && /^\/(?![\/\\])/.test(n) ? n.slice(0, 500) : '/');

function redirect(res, url) { res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' }); res.end(); }
function back(res, next, params) {
  const u = new URL(next, 'http://x');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  redirect(res, u.pathname + u.search);
}

// 小头像经本站 /img 代理（国内访问不到 Google 图床；微信头像统一走 https）
function proxiedAvatar(url) {
  if (!url) return '';
  const u = url.replace(/^http:\/\//, 'https://');
  return '/img?u=' + encodeURIComponent(u);
}

async function getJSON(url, init) {
  const r = await fetch(url, init);
  const text = await r.text();
  let d; try { d = JSON.parse(text); } catch { throw new Error(`平台返回格式错误（${r.status}）`); }
  if (!r.ok) throw new Error(d.error_description || d.error || `平台请求失败（${r.status}）`);
  return d;
}

// ---------- 发起 ----------
function start(req, res, u, provider) {
  const me = account.currentUser(req);
  const st = { provider, next: safeNext(u.searchParams.get('next')), linkUid: u.searchParams.get('link') === '1' && me ? me.id : null, exp: Date.now() + STATE_TTL };
  const state = rand(24);
  let url;
  if (provider === 'google') {
    if (!on(conf().google)) return back(res, st.next, { auth: 'error', msg: '未配置谷歌登录' });
    st.verifier = rand(48); st.nonce = rand(16);
    url = URLS.googleAuth + '?' + new URLSearchParams({
      client_id: conf().google.id, redirect_uri: callbackUrl(req, 'google'), response_type: 'code', scope: 'openid email profile',
      state, nonce: st.nonce, code_challenge: b64u(crypto.createHash('sha256').update(st.verifier).digest()), code_challenge_method: 'S256',
      prompt: 'select_account',
    });
  } else {
    // 微信内打开且配置了公众号：网页授权（免扫码）；否则开放平台扫码
    const inApp = isWeChatUA(req) && on(conf().wechatMp);
    const app = inApp ? conf().wechatMp : conf().wechat;
    if (!on(app)) return back(res, st.next, { auth: 'error', msg: '未配置微信登录' });
    st.app = inApp ? 'wechatMp' : 'wechat';
    // 微信要求参数按此顺序，并以 #wechat_redirect 结尾
    url = `${inApp ? URLS.wxMp : URLS.wxQr}?appid=${app.id}&redirect_uri=${encodeURIComponent(callbackUrl(req, 'wechat'))}`
      + `&response_type=code&scope=${inApp ? 'snsapi_userinfo' : 'snsapi_login'}&state=${state}#wechat_redirect`;
  }
  pending.set(state, st);
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  if (pending.size > 5000) pending.delete(pending.keys().next().value);
  // state 同时写进本浏览器的 Cookie，回调时比对，防止登录 CSRF（把别人的账号登进你的浏览器）
  account.addCookie(res, account.cookie(req, state, STATE_TTL / 1000, 'oauth_state', '/api/auth'));
  redirect(res, url);
}

// ---------- 回调 ----------
async function googleProfile(req, code, st) {
  const tok = await getJSON(URLS.googleToken, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: conf().google.id, client_secret: conf().google.secret, redirect_uri: callbackUrl(req, 'google'), grant_type: 'authorization_code', code_verifier: st.verifier }),
  });
  // id_token 是服务端通过 HTTPS 直接从 Google 换来的，按 Google 文档可不验签，但仍校验各字段
  const claims = JSON.parse(Buffer.from(String(tok.id_token || '').split('.')[1] || '', 'base64url').toString() || '{}');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss)) throw new Error('id_token 签发方不正确');
  if (claims.aud !== conf().google.id) throw new Error('id_token 受众不正确');
  if (!(claims.exp * 1000 > Date.now())) throw new Error('id_token 已过期');
  if (claims.nonce !== st.nonce) throw new Error('id_token nonce 不匹配');
  if (!claims.sub) throw new Error('未取得谷歌用户 ID');
  return { provider: 'google', pid: claims.sub, name: claims.name || (claims.email || '').split('@')[0], avatar: proxiedAvatar(claims.picture), email: claims.email_verified ? claims.email : '' };
}

async function wechatProfile(req, code, st) {
  const app = conf()[st.app];
  const tok = await getJSON(`${URLS.wxToken}?` + new URLSearchParams({ appid: app.id, secret: app.secret, code, grant_type: 'authorization_code' }));
  if (tok.errcode) throw new Error(`微信授权失败（${tok.errcode} ${tok.errmsg || ''}）`);
  const info = await getJSON(`${URLS.wxUser}?` + new URLSearchParams({ access_token: tok.access_token, openid: tok.openid, lang: 'zh_CN' }));
  if (info.errcode) throw new Error(`获取微信资料失败（${info.errcode} ${info.errmsg || ''}）`);
  // 网站应用和公众号的 openid 不同；两者绑定在同一开放平台账号下时用 unionid 识别同一个人
  const unionid = info.unionid || tok.unionid;
  return { provider: 'wechat', pid: unionid ? 'u:' + unionid : `${app.id}:${tok.openid}`, name: info.nickname, avatar: proxiedAvatar(info.headimgurl), email: '' };
}

async function callback(req, res, u, provider) {
  const state = u.searchParams.get('state') || '';
  const st = pending.get(state);
  const cookieState = account.parseCookies(req).oauth_state;
  account.addCookie(res, account.cookie(req, '', 0, 'oauth_state', '/api/auth'));
  const next = st ? st.next : '/';
  if (!st || st.provider !== provider || st.exp < Date.now() || cookieState !== state) {
    return back(res, next, { auth: 'error', msg: '登录已过期或来源无效，请重新登录' });
  }
  pending.delete(state);   // state 只能用一次
  const code = u.searchParams.get('code');
  if (!code) return back(res, next, { auth: 'error', msg: '你取消了授权' });   // 用户拒绝授权时平台不带 code
  try {
    const profile = provider === 'google' ? await googleProfile(req, code, st) : await wechatProfile(req, code, st);
    const { mode } = account.oauthLogin(req, res, profile, st.linkUid);
    back(res, next, { auth: 'ok', p: provider, mode });
  } catch (e) {
    console.error(new Date().toISOString(), 'oauth', provider, e.message);
    back(res, next, { auth: 'error', msg: e instanceof account.HttpError ? e.message : '第三方登录失败，请稍后重试' });
  }
}

// 返回 true 表示已处理
async function handle(req, res, u) {
  const m = u.pathname.match(/^\/api\/auth\/(google|wechat)(\/callback)?$/);
  if (u.pathname === '/api/auth/providers') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(providers(req)));
    return true;
  }
  if (!m || req.method !== 'GET') return false;
  if (m[2]) await callback(req, res, u, m[1]); else start(req, res, u, m[1]);
  return true;
}

module.exports = { handle, URLS, conf, on, baseUrl, callbackUrl, ENV_KEYS };
