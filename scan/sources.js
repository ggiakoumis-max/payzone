// Where Pay Zone gets its data. Shared by the daily scan (run.js) and the stress test (backtest.js).
'use strict';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BINANCE = 'https://data-api.binance.vision'; // Binance's public market-data host

// GET JSON with retries. Waits a minute on rate limits; gives up at once on "blocked" or "not found".
async function getJSON(url, { headers = {}, tries = 3, timeout = 30000 } = {}) {
  // timeout: a stalled download is given up and tried again
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: Object.assign({ 'user-agent': 'payzone/2.0', accept: 'application/json' }, headers),
        signal: AbortSignal.timeout(timeout)
      });
      if (r.ok) return await r.json();
      last = new Error(`${r.status} ${url.split('?')[0]}`);
      last.status = r.status;
      if (r.status === 429 || r.status === 418) {
        await sleep(65000);
        continue;
      }
      if (r.status >= 400 && r.status < 500) throw last;
    } catch (e) {
      last = e;
      if (e.status && e.status !== 429 && e.status !== 418) throw e;
    }
    await sleep(3000 * (i + 1));
  }
  throw last;
}

// ---- coin list by market cap: CoinGecko (with CG_KEY), else CoinMarketCap's public listing ----
async function coinList(top, cgKey) {
  const out = [];
  if (cgKey)
    try {
      // CoinGecko first; if it fails, CoinMarketCap below
      for (let page = 1; page <= 2 && out.length < top + 60; page++) {
        const a = await getJSON(
          `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}&price_change_percentage=7d`,
          { headers: { 'x-cg-demo-api-key': cgKey } }
        );
        a.forEach(x =>
          out.push({
            id: x.id,
            symbol: x.symbol,
            name: x.name,
            tags: [],
            market_cap_rank: x.market_cap_rank,
            market_cap: x.market_cap,
            current_price: x.current_price,
            price_change_percentage_24h: x.price_change_percentage_24h,
            price_change_percentage_7d_in_currency: x.price_change_percentage_7d_in_currency
          })
        );
        await sleep(2500);
      }
      if (out.length) return out;
    } catch {
      out.length = 0;
    }
  const j = await getJSON(
    'https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing?start=1&limit=400&sortBy=market_cap&sortType=desc&convert=USD'
  );
  return ((j.data || {}).cryptoCurrencyList || []).map(x => {
    const q = (x.quotes || [])[0] || {};
    return {
      id: x.id,
      symbol: x.symbol,
      name: x.name,
      tags: x.tags || [],
      market_cap_rank: x.cmcRank,
      market_cap: q.marketCap,
      current_price: q.price,
      price_change_percentage_24h: q.percentChange24h,
      price_change_percentage_7d_in_currency: q.percentChange7d
    };
  });
}

// ---- daily candles in Binance format [openTime, open, high, low, close, vol, closeTime, quoteVol] ----
const state = { binanceOK: true };
async function binanceKlines(pair, { pages = 5, tries = 2 } = {}) {
  let st = Date.UTC(2017, 0, 1),
    k = [];
  for (let n = 0; n < pages; n++) {
    let a;
    try {
      a = await getJSON(`${BINANCE}/api/v3/klines?symbol=${pair}&interval=1d&limit=1000&startTime=${st}`, { tries });
    } catch (e) {
      if (e.status === 451 || e.status === 403) state.binanceOK = false;
      if (!k.length) throw e;
      break;
    }
    if (!a.length) break;
    k = k.concat(a);
    if (a.length < 1000) break;
    st = a[a.length - 1][0] + 864e5;
  }
  const seen = new Set();
  return k.filter(x => !seen.has(x[0]) && seen.add(x[0])).sort((x, y) => x[0] - y[0]);
}
// one day of 5-minute candles as [open, low, close], for the days when the bot's stop keeper had to work (engine/botsim.js)
async function dayCandles(sym, t) {
  const a = await getJSON(
    `${BINANCE}/api/v3/klines?symbol=${encodeURIComponent(sym)}USDT&interval=5m&limit=1000&startTime=${t}&endTime=${t + 864e5 - 1}`,
    { tries: 3 }
  );
  return a.length ? a.map(x => [+x[1], +x[3], +x[4]]) : null;
}
async function okxKlines(sym) {
  // fallback where Binance is blocked: about 4 years of UTC daily candles
  let k = [],
    after = '';
  for (let n = 0; n < 15; n++) {
    const j = await getJSON(
      `https://www.okx.com/api/v5/market/history-candles?instId=${sym}-USDT&bar=1Dutc&limit=100${after ? '&after=' + after : ''}`,
      { tries: 2 }
    );
    const a = j.data || [];
    if (!a.length) break;
    a.forEach(x => k.push([+x[0], x[1], x[2], x[3], x[4], x[5], +x[0] + 864e5 - 1, x[7]]));
    after = a[a.length - 1][0];
    if (a.length < 100) break;
    await sleep(150);
  }
  return k.sort((a, b) => a[0] - b[0]);
}
async function klines(sym) {
  if (!/^[A-Z0-9]{1,15}$/.test(sym)) return null;
  if (state.binanceOK) {
    try {
      const k = await binanceKlines(sym + 'USDT');
      if (k.length) return k;
    } catch {
      /* fall through */
    }
  }
  try {
    return await okxKlines(sym);
  } catch {
    return null;
  }
}

// ---- every Binance USDT pair ever listed: live ones are what the bot can buy, delisted ones are for the stress test ----
// Tokenised shares (TSLAB, NVDAB) are left out: Binance names them with a B at the end and lets their price move only 10% at a time, while
// ordinary coins that end in B (BNB, ARB) get 20%.
const isShare = s => {
  const f = (s.filters || []).find(x => /^PERCENT_PRICE/.test(x.filterType)) || {};
  return s.baseAsset.length > 2 && s.baseAsset.endsWith('B') && +(f.askMultiplierDown || f.multiplierDown) >= 0.9;
};
async function binancePairs() {
  const j = await getJSON(BINANCE + '/api/v3/exchangeInfo', { tries: 5 });
  return j.symbols
    .filter(s => s.quoteAsset === 'USDT' && !isShare(s))
    .map(s => ({
      base: s.baseAsset,
      pair: s.symbol,
      live: s.status === 'TRADING' && s.isSpotTradingAllowed !== false
    }));
}

// The most-traded coins on Binance over the last 24 hours, biggest first. Wide enough to hold the 50 most-traded over 30 days, which the scan
// then works out from the candles. listed: coins that can be bought there now
async function binanceTraded(listed, count = 150) {
  const live = new Set(listed),
    all = await getJSON(BINANCE + '/api/v3/ticker/24hr', { tries: 3 });
  const coins = all
    .filter(x => x.symbol.endsWith('USDT'))
    .map(x => ({ symbol: x.symbol.slice(0, -4), price: +x.lastPrice, usd: +x.quoteVolume }))
    .filter(x => live.has(x.symbol) && x.price > 0 && x.usd > 0)
    .sort((a, b) => b.usd - a.usd)
    .slice(0, count);
  if (coins.length < 50) throw new Error(`only ${coins.length} traded coins found`);
  return coins;
}

// Bitcoin funding rate, 7-day average as a yearly rate (market heat). OKX first (reachable from GitHub), Bybit as backup.
async function funding() {
  try {
    const j = await getJSON('https://www.okx.com/api/v5/public/funding-rate-history?instId=BTC-USDT-SWAP&limit=21', {
      tries: 2
    });
    const r = (j.data || []).map(x => +x.fundingRate).filter(isFinite);
    if (r.length >= 15)
      return {
        fund7: (r.reduce((a, x) => a + x, 0) / r.length) * 3 * 365,
        src: 'OKX',
        asOf: new Date(+j.data[0].fundingTime).toISOString()
      };
  } catch {
    /* try Bybit */
  }
  const j = await getJSON('https://api.bybit.com/v5/market/funding/history?category=linear&symbol=BTCUSDT&limit=21', {
    tries: 2
  });
  const L = (j.result && j.result.list) || [],
    r = L.map(x => +x.fundingRate).filter(isFinite);
  if (r.length < 15) throw new Error('not enough funding data');
  return {
    fund7: (r.reduce((a, x) => a + x, 0) / r.length) * 3 * 365,
    src: 'Bybit',
    asOf: new Date(+L[0].fundingRateTimestamp).toISOString()
  };
}

module.exports = {
  getJSON,
  coinList,
  klines,
  binanceKlines,
  dayCandles,
  binancePairs,
  binanceTraded,
  funding,
  state,
  sleep
};
