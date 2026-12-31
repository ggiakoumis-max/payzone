// The account behind the pretend Binance (fakebinance.js): balances, orders and stop-losses, for testing the auto-trader without internet,
// keys or money. Tests plant faults here. Its own little request format (/v5/...) is only spoken between these two files and the tests.
'use strict';
const assert = require('assert');

const KEY = {
  readOnly: 0,
  ips: ['203.0.113.7'],
  permissions: { ContractTrade: [], Spot: ['SpotTrade'], Wallet: [], Options: [], Derivatives: [], BlockTrade: [] }
};
const INST = {
  BTC: { basePrecision: 0.000001, minQty: 0.000048, minAmt: 1 },
  SOL: { basePrecision: 0.001, minQty: 0.01, minAmt: 1 },
  ETH: { basePrecision: 0.0001, minQty: 0.0001, minAmt: 1 },
  WLFI: { basePrecision: 0.1, minQty: 0.1, minAmt: 5, tick: 0.0001 }
}; // WLFI: a cheap coin whose price step is over 1%

// Keeps balances, fills market orders at the ticker price, refuses repeated order ids, and (like the real
// Binance) locks a coin as soon as a spot stop-loss is placed on it, so locked coins can't be sold or stopped twice.
function fakeAccount({ bal, px, fail = null, partial = null, lost = null, key = KEY, anyCoin = false }) {
  const state = {
    bal: Object.assign({}, bal),
    ids: new Set(),
    orders: {},
    stops: {},
    key,
    calls: [],
    stateFile: require('path').join(require('os').tmpdir(), 'pz-state-' + Math.random().toString(36).slice(2) + '.json')
  };
  const lockedOf = coin => (state.stops[coin + 'USDT'] || []).reduce((a, x) => a + +x.qty, 0);
  const ok = result => ({ ok: true, json: async () => ({ retCode: 0, retMsg: 'OK', result }) });
  const err = msg => ({ ok: true, json: async () => ({ retCode: 10001, retMsg: msg, result: {} }) });
  state.fetch = async (url, opt) => {
    const u = new URL(url),
      p = u.pathname,
      body = opt.body ? JSON.parse(opt.body) : null;
    state.calls.push({ p, body, headers: opt.headers, signal: opt.signal });
    if (p === '/v5/market/tickers') {
      const s = u.searchParams.get('symbol').replace('USDT', '');
      return px[s]
        ? ok({ list: [{ lastPrice: String(px[s]), turnover24h: String((state.turnover || {})[s] ?? 5e7) }] })
        : ok({ list: [] });
    }
    if (p === '/v5/market/instruments-info') {
      const s = u.searchParams.get('symbol').replace('USDT', '');
      const i = INST[s] || (anyCoin ? { basePrecision: 1e-6, minQty: 1e-6, minAmt: 1 } : null);
      return ok({
        list: i
          ? [
              {
                status: 'Trading',
                lotSizeFilter: {
                  basePrecision: String(i.basePrecision),
                  minOrderQty: String(i.minQty),
                  minOrderAmt: String(i.minAmt)
                },
                priceFilter: { tickSize: anyCoin ? '0' : String(i.tick || 0.01) }
              }
            ]
          : []
      });
    }
    if (p === '/v5/market/time')
      return ok({
        timeSecond: String(Math.floor((Date.now() + (state.skew || 0)) / 1000)),
        timeNano:
          String(Math.floor((Date.now() + (state.skew || 0)) / 1000)) +
          String(Date.now() % 1000).padStart(3, '0') +
          '000000'
      });
    if (p === '/v5/user/query-api') return ok(state.key);
    if (p === '/v5/market/kline') {
      const c = state.klines || Array.from({ length: 200 }, (_, i) => 40000 + i * 50),
        t0 = Date.now() - (c.length + 1) * 864e5;
      return ok({ list: c.map((x, i) => [String(t0 + i * 864e5), '0', '0', '0', String(x)]).reverse() });
    }
    if (p === '/v5/account/wallet-balance')
      return ok({
        list: [
          {
            coin: Object.entries(state.bal).map(([coin, v]) => ({
              coin,
              walletBalance: String(v),
              locked: String(lockedOf(coin))
            }))
          }
        ]
      });
    if (p === '/v5/order/realtime' && u.searchParams.get('orderLinkId')) {
      const o = state.orders[u.searchParams.get('orderLinkId')];
      return ok({ list: o && !o.hidden ? [o] : [] });
    }
    if (p === '/v5/order/realtime') return ok({ list: state.stops[u.searchParams.get('symbol')] || [] });
    if (p === '/v5/order/cancel-all') {
      state.stops[body.symbol] = [];
      return ok({});
    }
    if (p === '/v5/order/create') {
      if (fail && fail(body)) return err('Insufficient balance');
      if (state.ids.has(body.orderLinkId)) return err('Duplicate orderLinkId');
      state.ids.add(body.orderLinkId);
      const s = body.symbol.replace('USDT', '');
      if (body.orderFilter === 'tpslOrder') {
        if (+body.qty > (state.bal[s] || 0) - lockedOf(s) + 1e-9) return err('Insufficient balance (coins locked)');
        (state.stops[body.symbol] = state.stops[body.symbol] || []).push({
          triggerPrice: body.triggerPrice,
          qty: body.qty
        });
        return ok({ orderId: 'x' });
      }
      assert(body.orderLinkId.length <= 36, 'order id too long');
      const share = partial ? partial(body, Object.keys(state.orders).length) : 1;
      let qty, val; // partial: the exchange fills only this share and cancels the rest
      if (body.side === 'Buy') {
        val = +body.qty * share;
        if (+body.qty > state.bal.USDT + 1e-6) return err('Insufficient balance');
        qty = val / px[s];
        state.bal.USDT -= val;
        state.bal[s] = (state.bal[s] || 0) + qty * 0.999;
      } else {
        if (+body.qty > (state.bal[s] || 0) - lockedOf(s) + 1e-9) return err('Insufficient balance (coins locked)');
        qty = +body.qty * share;
        val = qty * px[s];
        state.bal[s] -= qty;
        state.bal.USDT = (state.bal.USDT || 0) + val * 0.999;
      }
      const gone = lost && lost(body, Object.keys(state.orders).length);
      state.orders[body.orderLinkId] = {
        side: body.side,
        symbol: s,
        orderStatus: share === 1 ? 'Filled' : share > 0 ? 'PartiallyFilledCanceled' : 'Cancelled',
        cumExecQty: String(qty),
        cumExecValue: String(val),
        hidden: gone === 'silent'
      };
      if (gone) throw new Error('network timeout'); // the order went through but the reply never arrived
      return ok({ orderId: 'x' });
    }
    return err('unknown endpoint ' + p);
  };
  return state;
}

module.exports = { fakeAccount, KEY, INST };
