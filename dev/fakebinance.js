// A pretend Binance, for the auto-trader's tests. It speaks Binance's language on the outside and keeps its books in fakeaccount.js.
//   asBinance(fx) -> a fetch function to hand to the bot. fx: what fakeAccount() returned
'use strict';
const assert = require('assert');
const DAY = 864e5;

function asBinance(fx) {
  const seen = (fx.binance = fx.binance || []);
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body }),
    fail = (code, msg, status = 400) => reply({ code, msg }, status);
  const V5 = (method, path, params, opt) => {
    const q = method === 'GET' ? '?' + new URLSearchParams(params) : '';
    return fx
      .fetch('https://account.test' + path + q, {
        method,
        headers: {},
        signal: opt.signal,
        body: method === 'GET' ? undefined : JSON.stringify(params)
      })
      .then(r => r.json());
  };
  const tooFar = (stop, price) => stop < (fx.stopLow || 0.8) * price * (fx.avg || 1) * (fx.avgOff || 1); // Binance refuses a sell stop too far below its 5-minute average price
  return async (url, opt) => {
    const u = new URL(url),
      p = u.pathname,
      g = k => u.searchParams.get(k),
      S = g('symbol'),
      m = opt.method;
    seen.push({ m, p, q: Object.fromEntries(u.searchParams), headers: opt.headers, signal: opt.signal });
    if (g('timestamp')) {
      assert(opt.headers['X-MBX-APIKEY'] && /&signature=[0-9a-f]{64}$/.test(u.search), 'unsigned private call');
      if (Math.abs(+g('timestamp') - Date.now()) > 10000)
        return fail(-1021, 'Timestamp for this request is outside of the recvWindow.');
    }
    for (const k of ['quantity', 'quoteOrderQty', 'stopPrice'])
      if (g(k) != null) assert(/^\d+(\.\d+)?$/.test(g(k)) && +g(k) > 0, `${k} is not a plain number: ${g(k)}`);
    const info = async () => {
      const r = await V5('GET', '/v5/market/instruments-info', { category: 'spot', symbol: S }, opt);
      return (r.result.list || [])[0];
    };
    if (p === '/api/v3/time') {
      const r = (await V5('GET', '/v5/market/time', {}, opt)).result;
      return reply({ serverTime: +r.timeSecond * 1000 + 500 });
    }
    if (p === '/api/v3/ticker/price' || p === '/api/v3/ticker/24hr') {
      const t = (await V5('GET', '/v5/market/tickers', { category: 'spot', symbol: S }, opt)).result.list[0];
      return t ? reply({ symbol: S, price: t.lastPrice, quoteVolume: t.turnover24h }) : fail(-1121, 'Invalid symbol.');
    }
    if (p === '/api/v3/avgPrice') {
      const t = (await V5('GET', '/v5/market/tickers', { category: 'spot', symbol: S }, opt)).result.list[0];
      return t ? reply({ mins: 5, price: String(t.lastPrice * (fx.avg || 1)) }) : fail(-1121, 'Invalid symbol.');
    }
    if (p === '/api/v3/klines')
      return reply(
        (await V5('GET', '/v5/market/kline', { category: 'spot', symbol: S, interval: 'D' }, opt)).result.list
          .slice()
          .reverse()
          .map(k => [+k[0], '0', '0', '0', k[4], '1', +k[0] + DAY - 1, '1'])
      );
    if (p === '/api/v3/exchangeInfo') {
      const i = await info();
      if (!i) return fail(-1121, 'Invalid symbol.');
      const L = i.lotSizeFilter;
      return reply({
        symbols: [
          {
            symbol: S,
            status: i.status === 'Trading' ? 'TRADING' : 'BREAK',
            isSpotTradingAllowed: true,
            permissionSets: (fx.closed || []).includes(S) ? [['TRD_GRP_999']] : [['SPOT', 'MARGIN', 'TRD_GRP_004']],
            orderTypes: ['LIMIT', 'MARKET', 'STOP_LOSS', 'STOP_LOSS_LIMIT'],
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: i.priceFilter.tickSize },
              {
                filterType: 'LOT_SIZE',
                stepSize: L.basePrecision,
                minQty: L.minOrderQty,
                maxQty: L.maxMarketOrderQty || '9000000000'
              },
              { filterType: 'MARKET_LOT_SIZE', maxQty: L.maxMarketOrderQty || '9000000000' },
              { filterType: 'NOTIONAL', minNotional: L.minOrderAmt },
              {
                filterType: 'PERCENT_PRICE_BY_SIDE',
                bidMultiplierUp: '1.2',
                bidMultiplierDown: '0.5',
                askMultiplierUp: '2',
                askMultiplierDown: String(fx.stopLow || 0.8),
                avgPriceMins: 5
              }
            ]
          }
        ]
      });
    }
    if (p === '/sapi/v1/account/apiRestrictions') {
      const k = (await V5('GET', '/v5/user/query-api', {}, opt)).result,
        P = k.permissions,
        on = x => [].concat(P[x] || []).filter(Boolean);
      return reply({
        ipRestrict: k.ips.length > 0 && !k.ips.includes('*'),
        createTime: 1,
        enableReading: true,
        enableSpotAndMarginTrading: +k.readOnly !== 1 && on('Spot').includes('SpotTrade'),
        enableWithdrawals: on('Wallet').includes('Withdraw'),
        enableInternalTransfer: on('Wallet').some(x => /Transfer/.test(x)),
        permitsUniversalTransfer: false,
        enableMargin: false,
        enableVanillaOptions: on('Options').length > 0,
        enableFutures: on('ContractTrade').length + on('Derivatives').length > 0,
        enablePortfolioMarginTrading: false,
        enableBlockTrade: on('BlockTrade').length > 0
      });
    }
    if (p === '/api/v3/account') {
      const c = (await V5('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' }, opt)).result.list[0].coin;
      return reply({
        canTrade: true,
        permissions: ['SPOT'],
        balances: c.map(x => ({ asset: x.coin, free: String(x.walletBalance - x.locked), locked: x.locked }))
      });
    }
    if (p === '/api/v3/openOrders') {
      const l = (
        await V5(
          'GET',
          '/v5/order/realtime',
          S ? { category: 'spot', symbol: S, orderFilter: 'tpslOrder' } : { category: 'spot' },
          opt
        )
      ).result.list;
      return reply(
        l.map((o, i) => ({
          symbol: S || o.symbol,
          orderId: i + 1,
          side: 'SELL',
          type: +o.triggerPrice > 0 ? 'STOP_LOSS' : 'LIMIT',
          stopPrice: o.triggerPrice || '0',
          origQty: o.qty || '1',
          executedQty: '0'
        }))
      );
    }
    if (p === '/api/v3/order' && m === 'GET') {
      const o = (
        await V5('GET', '/v5/order/realtime', { category: 'spot', symbol: S, orderLinkId: g('origClientOrderId') }, opt)
      ).result.list[0];
      return o
        ? reply({
            status: { Filled: 'FILLED', Cancelled: 'EXPIRED', PartiallyFilledCanceled: 'EXPIRED' }[o.orderStatus],
            executedQty: o.cumExecQty,
            cummulativeQuoteQty: o.cumExecValue
          })
        : fail(-2013, 'Order does not exist.');
    }
    if (p === '/api/v3/order' && m === 'DELETE') {
      await V5('POST', '/v5/order/cancel-all', { category: 'spot', symbol: S, orderFilter: 'tpslOrder' }, opt);
      return reply({});
    } // the pretend books hold one coin's stops together
    if (p === '/api/v3/order/test') {
      const t = await V5('GET', '/v5/market/tickers', { category: 'spot', symbol: S }, opt);
      if (g('stopPrice') && tooFar(+g('stopPrice'), +t.result.list[0].lastPrice))
        return fail(-1013, 'Filter failure: PERCENT_PRICE_BY_SIDE');
      return +fx.key.readOnly === 1 ? fail(-2015, 'Invalid API-key, IP, or permissions for action.', 401) : reply({});
    }
    if (p === '/api/v3/order' && m === 'POST') {
      assert(/^[a-zA-Z0-9-_]{1,36}$/.test(g('newClientOrderId')), 'order id not allowed: ' + g('newClientOrderId'));
      const buy = g('side') === 'BUY',
        stop = g('type') === 'STOP_LOSS';
      assert(
        stop ? g('stopPrice') && g('quantity') : g('type') === 'MARKET' && (buy ? g('quoteOrderQty') : g('quantity')),
        'order is missing a field'
      );
      if (stop) {
        const t = await V5('GET', '/v5/market/tickers', { category: 'spot', symbol: S }, opt);
        if (tooFar(+g('stopPrice'), +t.result.list[0].lastPrice))
          return fail(-1013, 'Filter failure: PERCENT_PRICE_BY_SIDE');
        if (+g('stopPrice') >= +t.result.list[0].lastPrice) return fail(-2010, 'Stop price would trigger immediately.');
      }
      const r = await V5(
        'POST',
        '/v5/order/create',
        Object.assign(
          {
            category: 'spot',
            symbol: S,
            side: buy ? 'Buy' : 'Sell',
            orderType: 'Market',
            qty: buy ? g('quoteOrderQty') : g('quantity'),
            orderLinkId: g('newClientOrderId')
          },
          stop ? { triggerPrice: g('stopPrice'), orderFilter: 'tpslOrder' } : {}
        ),
        opt
      );
      return r.retCode === 0 ? reply({ orderId: 1 }) : fail(-2010, r.retMsg);
    }
    return fail(-1, 'unknown endpoint ' + m + ' ' + p, 404);
  };
}
module.exports = { asBinance };
