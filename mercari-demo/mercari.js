// Mercari JP 搜索 API 客户端（零依赖，Node 18+）
// 网页版 jp.mercari.com 调用 https://api.mercari.jp/v2/entities:search，
// 需要一个 DPoP 头：用浏览器端临时生成的 P-256 密钥签名的 JWT（无需登录）。
const crypto = require('crypto');

const SEARCH_URL = 'https://api.mercari.jp/v2/entities:search';
const ITEM_URL = 'https://api.mercari.jp/items/get';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function dpop(method, url) {
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } };
  const payload = { iat: Math.floor(Date.now() / 1000), jti: crypto.randomUUID(), htu: url, htm: method, uuid: crypto.randomUUID() };
  const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
  const sig = crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return input + '.' + b64u(sig);
}

const baseHeaders = (method, url) => ({
  DPoP: dpop(method, url),
  'X-Platform': 'web',
  Accept: 'application/json, text/plain, */*',
  'Content-Type': 'application/json; charset=utf-8',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  Origin: 'https://jp.mercari.com',
  Referer: 'https://jp.mercari.com/',
});

/**
 * cond: { keyword, sort, order, status[], itemConditionId[], colorId[], shippingPayerId[],
 *         priceMin, priceMax, categoryId[], itemTypes[] , pageToken, pageSize }
 */
async function search(cond = {}) {
  const body = {
    userId: '',
    pageSize: cond.pageSize || 120,
    pageToken: cond.pageToken || '',
    searchSessionId: crypto.randomBytes(16).toString('hex'),
    indexRouting: 'INDEX_ROUTING_UNSPECIFIED',
    thumbnailTypes: [],
    searchCondition: {
      keyword: cond.keyword || '',
      excludeKeyword: '',
      sort: cond.sort || 'SORT_SCORE',
      order: cond.order || 'ORDER_DESC',
      status: cond.status || [],
      sizeId: [],
      categoryId: cond.categoryId || [],
      brandId: [],
      sellerId: [],
      priceMin: cond.priceMin || 0,
      priceMax: cond.priceMax || 0,
      itemConditionId: cond.itemConditionId || [],
      shippingPayerId: cond.shippingPayerId || [],
      shippingFromArea: [],
      shippingMethod: [],
      colorId: cond.colorId || [],
      hasCoupon: false,
      attributes: [],
      itemTypes: cond.itemTypes || [],
      skuIds: [],
      shopIds: [],
      excludeShippingMethodIds: [],
    },
    defaultDatasets: ['DATASET_TYPE_MERCARI', 'DATASET_TYPE_BEYOND'],
    serviceFrom: 'suruga',
    withItemBrand: true,
    withItemSize: false,
    withItemPromotions: true,
    withItemSizes: true,
    withShopname: false,
    useDynamicAttribute: true,
    withSuggestedItems: true,
    withOfferPricePromotion: true,
    withProductSuggest: true,
    withParentProducts: false,
    withProductArticles: true,
    withSearchConditionId: false,
    withAuction: true,
  };
  const res = await fetch(SEARCH_URL, { method: 'POST', headers: baseHeaders('POST', SEARCH_URL), body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Mercari search ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function item(id) {
  const url = `${ITEM_URL}?id=${encodeURIComponent(id)}&include_item_attributes=true&include_product_page_component=true&include_non_ui_item_attributes=true&include_donation=true&include_offer_like_coupon_display=true&include_offer_coupon_display=true&include_item_attributes_sections=true&include_auction=true`;
  const res = await fetch(url, { headers: baseHeaders('GET', ITEM_URL) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Mercari item ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

module.exports = { search, item };

if (require.main === module) {
  (async () => {
    const r = await search({ keyword: process.argv[2] || '初音ミク', pageSize: 3 });
    console.log(JSON.stringify({ meta: r.meta, keys: Object.keys(r), first: r.items && r.items[0] }, null, 2).slice(0, 4000));
    if (r.items && r.items[0] && r.items[0].itemType !== 'ITEM_TYPE_BEYOND') {
      const d = await item(r.items[0].id);
      console.log('ITEM keys:', Object.keys(d.data || d));
      console.log(JSON.stringify(d.data, null, 1).slice(0, 2500));
    }
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
