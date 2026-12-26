// Bybit v5 REST client for the Pay Zone auto-trader (spot only). Testnet or live; signs private calls with HMAC-SHA256.
// Docs: https://bybit-exchange.github.io/docs/v5/intro  (signature: timestamp + apiKey + recvWindow + queryString|body)
'use strict';
const crypto = require('crypto');
const HOSTS = { testnet: 'https://api-testnet.bybit.com', live: 'https://api.bybit.com' };

function client({ mode, key, secret, fetchFn = fetch, recvWindow = 10000, now = () => Date.now() }) {
  if (!HOSTS[mode]) throw new Error('mode must be testnet or live');
  const host = HOSTS[mode];
  const sign = payload => crypto.createHmac('sha256', secret).update(payload).digest('hex');
  async function call(method, path, params = {}, priv = true) {
    const ts = String(now());
    let url = host + path, body, signed = '';
    if (method === 'GET') { const q = new URLSearchParams(params).toString(); if (q) url += '?' + q; signed = q; }
    else { body = JSON.stringify(params); signed = body; }
    const headers = { 'content-type': 'application/json' };
    if (priv) {
      if (!key || !secret) throw new Error('Bybit key or secret missing');
      Object.assign(headers, { 'X-BAPI-API-KEY': key, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': String(recvWindow), 'X-BAPI-SIGN': sign(ts + key + recvWindow + signed) });
    }
    const r = await fetchFn(url, { method, headers, body });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.retCode !== 0) { const e = new Error(`Bybit ${path}: ${j.retMsg || r.status} (${j.retCode ?? r.status})`); e.code = j.retCode; throw e; }
    return j.result;
  }
  return {
    mode, sign,
    ticker: async symbol => { const r = await call('GET', '/v5/market/tickers', { category: 'spot', symbol }, false); const t = (r.list || [])[0]; return t ? +t.lastPrice : null; },
    instrument: async symbol => { const r = await call('GET', '/v5/market/instruments-info', { category: 'spot', symbol }, false); const i = (r.list || [])[0];
      if (!i) return null; const f = i.lotSizeFilter || {}; return { symbol, status: i.status, basePrecision: +f.basePrecision, minQty: +f.minOrderQty, minAmt: +f.minOrderAmt, tick: +(i.priceFilter || {}).tickSize }; },
    balances: async () => { const r = await call('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' });
      const out = {}; ((r.list || [])[0] || { coin: [] }).coin.forEach(c => { out[c.coin] = Math.max(0, (+c.walletBalance || 0) - (+c.locked || 0)); }); return out; }, // free to trade
    // market buy spending `usdt` (quote amount), or market sell `qty` of the coin
    buyUsdt: (symbol, usdt, linkId) => call('POST', '/v5/order/create', { category: 'spot', symbol, side: 'Buy', orderType: 'Market', marketUnit: 'quoteCoin', qty: String(usdt), orderLinkId: linkId }),
    sellQty: (symbol, qty, linkId) => call('POST', '/v5/order/create', { category: 'spot', symbol, side: 'Sell', orderType: 'Market', marketUnit: 'baseCoin', qty: String(qty), orderLinkId: linkId }),
    // stop-loss resting on Bybit (sells at market if the price trades down to triggerPrice)
    stopLoss: (symbol, qty, triggerPrice, linkId) => call('POST', '/v5/order/create', { category: 'spot', symbol, side: 'Sell', orderType: 'Market', qty: String(qty), triggerPrice: String(triggerPrice), orderFilter: 'tpslOrder', orderLinkId: linkId }),
    cancelStops: symbol => call('POST', '/v5/order/cancel-all', { category: 'spot', symbol, orderFilter: 'tpslOrder' }),
    openStops: async symbol => { const r = await call('GET', '/v5/order/realtime', { category: 'spot', symbol, orderFilter: 'tpslOrder' }); return r.list || []; },
    // Bybit Earn, Flexible Savings (needs the key's Earn permission; never withdrawal). Redeeming can take up to 48 hours.
    earnProduct: async coin => { const r = await call('GET', '/v5/earn/product', { category: 'FlexibleSaving', coin }, false); const p = (r.list || []).find(x => x.status === 'Available');
      return p ? { productId: p.productId, min: +p.minStakeAmount || 0, max: +p.maxStakeAmount || Infinity, precision: +p.precision || 4, apr: p.estimateApr } : null; },
    earnBalance: async coin => { const r = await call('GET', '/v5/earn/position', { category: 'FlexibleSaving', coin }); return (r.list || []).reduce((a, x) => a + (+x.amount || 0), 0); },
    earnOrder: (orderType, coin, amount, productId, linkId) => call('POST', '/v5/earn/place-order', { category: 'FlexibleSaving', orderType, accountType: 'UNIFIED', coin, amount: String(amount), productId, orderLinkId: linkId })
  };
}
module.exports = { client, HOSTS };
