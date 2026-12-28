// Bybit v5 REST client for the Pay Zone auto-trader (spot only). Testnet or live; signs private calls with HMAC-SHA256.
// Docs: https://bybit-exchange.github.io/docs/v5/intro  (signature: timestamp + apiKey + recvWindow + queryString|body)
'use strict';
const crypto = require('crypto');
const HOSTS = { testnet: 'https://api-testnet.bybit.com', live: 'https://api.bybit.com', check: 'https://api.bybit.com' }; // check: the live exchange, reading only

// now: clock used to sign each request. Leave it as Date.now: Bybit refuses a signature more than recvWindow old.
function client({ mode, key, secret, fetchFn = fetch, recvWindow = 10000, now = () => Date.now() }) {
  if (!HOSTS[mode]) throw new Error('mode must be testnet, live or check');
  const host = HOSTS[mode];
  const sign = payload => crypto.createHmac('sha256', secret).update(payload).digest('hex');
  async function call(method, path, params = {}, priv = true) {
    if (mode === 'check' && method !== 'GET') throw new Error('check-only: nothing may be sent to Bybit'); // the lock: no order, cancel or transfer can leave this server
    const ts = String(now());
    let url = host + path, body, signed = '';
    if (method === 'GET') { const q = new URLSearchParams(params).toString(); if (q) url += '?' + q; signed = q; }
    else { body = JSON.stringify(params); signed = body; }
    const headers = { 'content-type': 'application/json' };
    if (priv) {
      if (!key || !secret) throw new Error('Bybit key or secret missing');
      Object.assign(headers, { 'X-BAPI-API-KEY': key, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': String(recvWindow), 'X-BAPI-SIGN': sign(ts + key + recvWindow + signed) });
    }
    const r = await fetchFn(url, { method, headers, body, signal: AbortSignal.timeout(20000) }); // never hang
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.retCode !== 0) { const e = new Error(`Bybit ${path}: ${j.retMsg || r.status} (${j.retCode ?? r.status})`); e.code = j.retCode; throw e; }
    return j.result;
  }
  return {
    mode, sign,
    // completed daily closes, oldest first (Bybit returns newest first, including today's unfinished candle)
    dailyCloses: async (symbol, limit = 200) => { const r = await call('GET', '/v5/market/kline', { category: 'spot', symbol, interval: 'D', limit }, false);
      const now = Date.now(); return (r.list || []).filter(k => +k[0] + 864e5 <= now).map(k => +k[4]).reverse(); },
    time: async () => { const r = await call('GET', '/v5/market/time', {}, false); return +r.timeSecond * 1000 + (+String(r.timeNano || '').slice(-9) || 0) / 1e6; },
    // the key's own permissions and IP lock, checked by autotrade/guard.js before every run
    apiKeyInfo: () => call('GET', '/v5/user/query-api'),
    ticker: async symbol => { const r = await call('GET', '/v5/market/tickers', { category: 'spot', symbol }, false); const t = (r.list || [])[0]; return t ? +t.lastPrice : null; },
    // 24-hour traded value in USDT, straight from Bybit (the scan can't fake it)
    turnover: async symbol => { const r = await call('GET', '/v5/market/tickers', { category: 'spot', symbol }, false); const t = (r.list || [])[0]; return t ? +t.turnover24h || 0 : 0; },
    instrument: async symbol => { const r = await call('GET', '/v5/market/instruments-info', { category: 'spot', symbol }, false); const i = (r.list || [])[0];
      if (!i) return null; const f = i.lotSizeFilter || {}; return { symbol, status: i.status, basePrecision: +f.basePrecision, minQty: +f.minOrderQty, minAmt: +f.minOrderAmt, maxQty: +f.maxMarketOrderQty || +f.maxOrderQty || 0, tick: +(i.priceFilter || {}).tickSize }; },
    // holdings: everything in the account, including coins locked by our own stop-losses (a spot TP/SL order locks the
    // coins as soon as it is placed, before it triggers) · free: what can be spent or sold right now
    balances: async () => (await wallet(call)).total,
    freeBalances: async () => (await wallet(call)).free,
    // market buy spending `usdt` (quote amount), or market sell `qty` of the coin
    buyUsdt: (symbol, usdt, linkId) => call('POST', '/v5/order/create', { category: 'spot', symbol, side: 'Buy', orderType: 'Market', marketUnit: 'quoteCoin', qty: String(usdt), orderLinkId: linkId }),
    sellQty: (symbol, qty, linkId) => call('POST', '/v5/order/create', { category: 'spot', symbol, side: 'Sell', orderType: 'Market', marketUnit: 'baseCoin', qty: String(qty), orderLinkId: linkId }),
    // what really happened to one order (Bybit's reply to a new order only says it was received): status, coins and USDT filled
    order: async (symbol, linkId) => { const r = await call('GET', '/v5/order/realtime', { category: 'spot', symbol, orderLinkId: linkId }); const o = (r.list || [])[0];
      return o ? { status: o.orderStatus, qty: +o.cumExecQty || 0, usd: +o.cumExecValue || 0 } : null; },
    // stop-loss resting on Bybit (sells at market if the price trades down to triggerPrice)
    stopLoss: (symbol, qty, triggerPrice, linkId) => call('POST', '/v5/order/create', { category: 'spot', symbol, side: 'Sell', orderType: 'Market', qty: String(qty), triggerPrice: String(triggerPrice), orderFilter: 'tpslOrder', orderLinkId: linkId }),
    cancelStops: symbol => call('POST', '/v5/order/cancel-all', { category: 'spot', symbol, orderFilter: 'tpslOrder' }),
    openStops: async symbol => { const r = await call('GET', '/v5/order/realtime', { category: 'spot', symbol, orderFilter: 'tpslOrder' }); return r.list || []; },
    // every order still resting on Bybit, any coin (for the check after trading)
    openOrders: async () => { const r = await call('GET', '/v5/order/realtime', { category: 'spot', limit: 50 }); return r.list || []; },
    // Bybit Earn, Flexible Savings (needs the key's Earn permission; never withdrawal). Redeeming can take up to 48 hours.
    earnProduct: async coin => { const r = await call('GET', '/v5/earn/product', { category: 'FlexibleSaving', coin }, false); const p = (r.list || []).find(x => x.status === 'Available');
      return p ? { productId: p.productId, min: +p.minStakeAmount || 0, max: +p.maxStakeAmount || Infinity, precision: +p.precision || 4, apr: p.estimateApr } : null; },
    earnBalance: async coin => { const r = await call('GET', '/v5/earn/position', { category: 'FlexibleSaving', coin }); return (r.list || []).reduce((a, x) => a + (+x.amount || 0), 0); },
    // has an Earn order finished? 'Pending' = the money is still on its way back
    earnStatus: async linkId => { const r = await call('GET', '/v5/earn/order', { category: 'FlexibleSaving', orderLinkId: linkId }); const o = (r.list || [])[0]; return o ? o.status : null; },
    earnOrder: (orderType, coin, amount, productId, linkId) => call('POST', '/v5/earn/place-order', { category: 'FlexibleSaving', orderType, accountType: 'UNIFIED', coin, amount: String(amount), productId, orderLinkId: linkId })
  };
}
async function wallet(call) {
  const r = await call('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' }), total = {}, free = {};
  ((r.list || [])[0] || { coin: [] }).coin.forEach(c => { const w = +c.walletBalance || 0; total[c.coin] = w; free[c.coin] = Math.max(0, w - (+c.locked || 0)); });
  return { total, free };
}
module.exports = { client };
