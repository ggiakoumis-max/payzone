// Binance REST client for the Pay Zone auto-trader (spot only). Signs private calls with HMAC-SHA256.
// Docs: https://github.com/binance/binance-spot-api-docs  (signature: the whole query string)
'use strict';
const crypto = require('crypto');
const HOSTS = {
  testnet: 'https://testnet.binance.vision',
  live: 'https://api.binance.com',
  check: 'https://api.binance.com'
}; // check: the live exchange, reading only
const TEST = '/api/v3/order/test'; // Binance checks an order sent here and throws it away: it never reaches the market
// Error codes in the terms run.js understands: BUSY = definitely not placed, try again · no code at all = nobody knows, look it up
const BUSY = 10006,
  busyCodes = new Set([-1003, -1008, -1015]),
  unsureCodes = new Set([-1000, -1001, -1006, -1007]);
// plain decimals: Binance refuses 3.2e-7
const num = v => {
  const s = (+v).toFixed(10);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};
const isStop = o => /^STOP_LOSS/.test(o.type) && o.side === 'SELL';

// now: clock used to sign each request. Binance refuses a signature more than recvWindow old, or a second in the future.
function client({ mode, key, secret, fetchFn = fetch, recvWindow = 10000, now = () => Date.now() }) {
  if (!HOSTS[mode]) throw new Error('mode must be testnet, live or check');
  const host = HOSTS[mode],
    sign = payload => crypto.createHmac('sha256', secret).update(payload).digest('hex');
  async function call(method, path, params = {}, priv = true) {
    if (mode === 'check' && method !== 'GET' && !(method === 'POST' && path === TEST))
      throw new Error('check-only: nothing may be sent to Binance'); // the lock: no order, cancel or transfer can leave this server
    const headers = {};
    let q = new URLSearchParams(params).toString();
    if (priv) {
      if (!key || !secret) throw new Error('Binance key or secret missing');
      q += `${q ? '&' : ''}recvWindow=${recvWindow}&timestamp=${now()}`;
      q += '&signature=' + sign(q);
      headers['X-MBX-APIKEY'] = key;
    }
    let r;
    try {
      r = await fetchFn(host + path + (q ? '?' + q : ''), { method, headers, signal: AbortSignal.timeout(20000) }); // never hang
    } catch (e) {
      // No answer. A time-out carries a code number of its own (23), which would look like a refusal by Binance and make the bot send
      // the order again. An error without a code means "nobody knows": the order is looked up instead.
      throw new Error(`Binance ${path}: ${e.message}`);
    }
    const j = await r.json().catch(() => null);
    if (r.ok && j != null && !(j.code < 0)) return j;
    const e = new Error(`Binance ${path}: ${(j && j.msg) || r.status} (${(j && j.code) ?? r.status})`),
      c = j && j.code;
    e.code =
      busyCodes.has(c) || r.status === 429
        ? BUSY
        : r.status >= 500 || unsureCodes.has(c) || (c == null && r.ok)
          ? undefined
          : (c ?? r.status);
    throw e;
  }
  const missing = p =>
    p.catch(e => {
      if (e.code === -1121) return null;
      throw e;
    }); // -1121: no such pair
  const openOrders = async symbol =>
    (await call('GET', '/api/v3/openOrders', symbol ? { symbol } : {})).map(o => ({
      symbol: o.symbol,
      orderId: o.orderId,
      orderFilter: isStop(o) ? 'tpslOrder' : 'Order',
      triggerPrice: isStop(o) ? o.stopPrice : '0',
      qty: String(+(o.origQty - o.executedQty).toFixed(10))
    }));
  let groups = null; // the coin groups this account may trade: Binance closes some coins to some countries
  const wallet = async () => {
    const total = {},
      free = {},
      a = await call('GET', '/api/v3/account', { omitZeroBalances: 'true' });
    groups = a.permissions || [];
    a.balances.forEach(b => {
      free[b.asset] = +b.free || 0;
      total[b.asset] = +((+b.free || 0) + (+b.locked || 0)).toFixed(10);
    });
    return { total, free };
  };
  const send = (symbol, side, type, linkId, more, path = '/api/v3/order') =>
    call('POST', path, Object.assign({ symbol, side, type, newClientOrderId: linkId, newOrderRespType: 'ACK' }, more));
  const STATUS = {
    FILLED: 'Filled',
    CANCELED: 'Cancelled',
    REJECTED: 'Rejected',
    EXPIRED: 'Cancelled',
    EXPIRED_IN_MATCH: 'Cancelled'
  };
  return {
    mode,
    sign,
    time: async () => (await call('GET', '/api/v3/time', {}, false)).serverTime,
    // completed daily closes, oldest first
    dailyCloses: async (symbol, limit = 200) =>
      (await call('GET', '/api/v3/klines', { symbol, interval: '1d', limit }, false))
        .filter(k => +k[6] < Date.now())
        .map(k => +k[4]),
    // the key's own permissions and IP lock, checked by autotrade/guard.js before every run (the practice exchange has no such page)
    apiKeyInfo: async () => (mode === 'testnet' ? { testnet: true } : call('GET', '/sapi/v1/account/apiRestrictions')),
    ticker: async symbol => {
      const t = await missing(call('GET', '/api/v3/ticker/price', { symbol }, false));
      return t ? +t.price : null;
    },
    avgPrice: async symbol => {
      const t = await missing(call('GET', '/api/v3/avgPrice', { symbol }, false));
      return t ? +t.price : null;
    }, // the average Binance measures its stop-loss limit from
    turnover: async symbol => {
      const t = await missing(call('GET', '/api/v3/ticker/24hr', { symbol }, false));
      return t ? +t.quoteVolume || 0 : 0;
    },
    instrument: async symbol => {
      const r = await missing(call('GET', '/api/v3/exchangeInfo', { symbol }, false)),
        i = r && r.symbols[0];
      if (!i) return null;
      const f = t => i.filters.find(x => x.filterType === t) || {},
        sets = (i.permissionSets || []).filter(s => s.length),
        lot = f('LOT_SIZE'),
        most = f('MARKET_LOT_SIZE'),
        least = f('NOTIONAL').minNotional ? f('NOTIONAL') : f('MIN_NOTIONAL');
      if (sets.length && key && groups == null) await wallet();
      const open = i.status === 'TRADING' && i.isSpotTradingAllowed !== false && i.orderTypes.includes('STOP_LOSS'),
        mine = !groups || !groups.length || sets.every(s => s.some(g => groups.includes(g))); // one group from every set
      return {
        symbol,
        status:
          open && mine
            ? 'Trading'
            : open
              ? 'not open to this account'
              : i.status + ' (no spot trading or no stop-loss)',
        basePrecision: +lot.stepSize,
        minQty: +lot.minQty,
        minAmt: +least.minNotional,
        maxQty: Math.min(+most.maxQty || Infinity, +lot.maxQty || Infinity),
        tick: +f('PRICE_FILTER').tickSize,
        stopLow: +(f('PERCENT_PRICE_BY_SIDE').askMultiplierDown || f('PERCENT_PRICE').multiplierDown) || 0
      };
    }, // a stop-loss below this share of the price is refused
    // holdings: everything, including coins locked by our own stop-losses · free: what can be spent or sold right now
    balances: async () => (await wallet()).total,
    freeBalances: async () => (await wallet()).free,
    // market buy spending `usdt`, or market sell `qty` of the coin
    buyUsdt: (symbol, usdt, linkId) => send(symbol, 'BUY', 'MARKET', linkId, { quoteOrderQty: num(usdt) }),
    sellQty: (symbol, qty, linkId) => send(symbol, 'SELL', 'MARKET', linkId, { quantity: num(qty) }),
    // what really happened to one order: status, coins and USDT filled
    order: async (symbol, linkId) => {
      let o;
      try {
        o = await call('GET', '/api/v3/order', { symbol, origClientOrderId: linkId });
      } catch (e) {
        if (e.code === -2013) return null;
        throw e;
      }
      const qty = +o.executedQty || 0,
        s = STATUS[o.status] || o.status;
      return {
        status: s === 'Cancelled' && qty > 0 ? 'PartiallyFilledCanceled' : s,
        qty,
        usd: Math.max(0, +o.cummulativeQuoteQty || 0)
      };
    },
    // stop-loss resting on Binance (sells at market if the price trades down to triggerPrice)
    stopLoss: (symbol, qty, triggerPrice, linkId) =>
      send(symbol, 'SELL', 'STOP_LOSS', linkId, { quantity: num(qty), stopPrice: num(triggerPrice) }),
    // only stop-losses are cancelled, one by one: anything else open on the coin isn't ours
    cancelStops: async symbol => {
      for (const o of (await openOrders(symbol)).filter(x => x.orderFilter === 'tpslOrder'))
        await call('DELETE', '/api/v3/order', { symbol, orderId: o.orderId }).catch(e => {
          if (e.code !== -2011) throw e;
        });
    }, // -2011: already gone
    openStops: async symbol => (await openOrders(symbol)).filter(x => x.orderFilter === 'tpslOrder'),
    openOrders: () => openOrders(),
    // Binance's own dry run, for the check-only run: would it accept these orders? Nothing is created.
    testBuy: (symbol, usdt) => send(symbol, 'BUY', 'MARKET', 'pztest1', { quoteOrderQty: num(usdt) }, TEST),
    testStop: (symbol, qty, triggerPrice) =>
      send(symbol, 'SELL', 'STOP_LOSS', 'pztest2', { quantity: num(qty), stopPrice: num(triggerPrice) }, TEST)
  };
}
module.exports = { client };
