// Where Pay Zone gets its data. Shared by the daily scan (run.js) and the stress test (backtest.js).
'use strict';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BINANCE = 'https://data-api.binance.vision'; // Binance's public market-data host

// GET JSON with retries. Waits a minute on rate limits; gives up at once on "blocked" or "not found".
async function getJSON(url, { headers = {}, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: Object.assign({ 'user-agent': 'payzone/2.0', accept: 'application/json' }, headers) });
      if (r.ok) return await r.json();
      last = new Error(`${r.status} ${url.split('?')[0]}`); last.status = r.status;
      if (r.status === 429 || r.status === 418) { await sleep(65000); continue; }
      if (r.status >= 400 && r.status < 500) throw last;
    } catch (e) { last = e; if (e.status && e.status !== 429 && e.status !== 418) throw e; }
    await sleep(3000 * (i + 1));
  }
  throw last;
}

// ---- coin list by market cap: CoinGecko (with CG_KEY), else CoinMarketCap's public listing ----
async function coinList(top, cgKey) {
  const out = [];
  if (cgKey) try { // CoinGecko first; if it fails, CoinMarketCap below
    for (let page = 1; page <= 2 && out.length < top + 60; page++) {
      const a = await getJSON(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}&price_change_percentage=7d`, { headers: { 'x-cg-demo-api-key': cgKey } });
      a.forEach(x => out.push({ id: x.id, symbol: x.symbol, name: x.name, tags: [], market_cap_rank: x.market_cap_rank, market_cap: x.market_cap, current_price: x.current_price,
        price_change_percentage_24h: x.price_change_percentage_24h, price_change_percentage_7d_in_currency: x.price_change_percentage_7d_in_currency }));
      await sleep(2500);
    }
    if (out.length) return out;
  } catch { out.length = 0; }
  const j = await getJSON('https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing?start=1&limit=400&sortBy=market_cap&sortType=desc&convert=USD');
  return ((j.data || {}).cryptoCurrencyList || []).map(x => { const q = (x.quotes || [])[0] || {};
    return { id: x.id, symbol: x.symbol, name: x.name, tags: x.tags || [], market_cap_rank: x.cmcRank, market_cap: q.marketCap, current_price: q.price,
      price_change_percentage_24h: q.percentChange24h, price_change_percentage_7d_in_currency: q.percentChange7d }; });
}

// ---- daily candles in Binance format [openTime, open, high, low, close, vol, closeTime, quoteVol] ----
const state = { binanceOK: true };
async function binanceKlines(pair, { pages = 5, tries = 2 } = {}) {
  let st = Date.UTC(2017, 0, 1), k = [];
  for (let n = 0; n < pages; n++) {
    let a;
    try { a = await getJSON(`${BINANCE}/api/v3/klines?symbol=${pair}&interval=1d&limit=1000&startTime=${st}`, { tries }); }
    catch (e) { if (e.status === 451 || e.status === 403) state.binanceOK = false; if (!k.length) throw e; break; }
    if (!a.length) break; k = k.concat(a); if (a.length < 1000) break; st = a[a.length - 1][0] + 864e5;
  }
  const seen = new Set();
  return k.filter(x => !seen.has(x[0]) && seen.add(x[0])).sort((x, y) => x[0] - y[0]);
}
async function okxKlines(sym) { // fallback where Binance is blocked: about 4 years of UTC daily candles
  let k = [], after = '';
  for (let n = 0; n < 15; n++) {
    const j = await getJSON(`https://www.okx.com/api/v5/market/history-candles?instId=${sym}-USDT&bar=1Dutc&limit=100${after ? '&after=' + after : ''}`, { tries: 2 });
    const a = j.data || []; if (!a.length) break;
    a.forEach(x => k.push([+x[0], x[1], x[2], x[3], x[4], x[5], +x[0] + 864e5 - 1, x[7]]));
    after = a[a.length - 1][0]; if (a.length < 100) break; await sleep(150);
  }
  return k.sort((a, b) => a[0] - b[0]);
}
async function klines(sym) {
  if (!/^[A-Z0-9]{1,15}$/.test(sym)) return null;
  if (state.binanceOK) { try { const k = await binanceKlines(sym + 'USDT'); if (k.length) return k; } catch { /* fall through */ } }
  try { return await okxKlines(sym); } catch { return null; }
}

// ---- every Binance USDT pair ever listed, delisted ones included (for the stress test) ----
async function binancePairs() {
  const j = await getJSON(BINANCE + '/api/v3/exchangeInfo', { tries: 5 });
  return j.symbols.filter(s => s.quoteAsset === 'USDT').map(s => ({ base: s.baseAsset, pair: s.symbol, live: s.status === 'TRADING' }));
}

// ---- Bybit spot USDT pairs. Bybit blocks US servers (GitHub's), so CoinGecko's list of Bybit's pairs is the backup ----
async function bybitCoins() {
  try {
    const j = await getJSON('https://api.bybit.com/v5/market/instruments-info?category=spot&limit=1000', { tries: 1 });
    return j.result.list.filter(x => x.quoteCoin === 'USDT' && x.status === 'Trading').map(x => x.baseCoin);
  } catch { /* blocked: use CoinGecko below */ }
  const out = new Set();
  for (let page = 1; page <= 15; page++) { // 100 pairs a page; CoinGecko's free API allows a few requests a minute
    const j = await getJSON(`https://api.coingecko.com/api/v3/exchanges/bybit_spot/tickers?page=${page}&depth=false`, { tries: 3 });
    const t = j.tickers || [];
    t.filter(x => x.target === 'USDT' && !x.is_stale && !x.is_anomaly && /^[A-Z0-9]{1,15}$/.test(x.base)).forEach(x => out.add(x.base));
    if (t.length < 100) break;
    await sleep(6500);
  }
  return [...out];
}

// Bitcoin funding rate, 7-day average as a yearly rate (market heat). OKX first (reachable from GitHub), Bybit as backup.
async function funding() {
  try {
    const j = await getJSON('https://www.okx.com/api/v5/public/funding-rate-history?instId=BTC-USDT-SWAP&limit=21', { tries: 2 });
    const r = (j.data || []).map(x => +x.fundingRate).filter(isFinite);
    if (r.length >= 15) return { fund7: r.reduce((a, x) => a + x, 0) / r.length * 3 * 365, src: 'OKX', asOf: new Date(+j.data[0].fundingTime).toISOString() };
  } catch { /* try Bybit */ }
  const j = await getJSON('https://api.bybit.com/v5/market/funding/history?category=linear&symbol=BTCUSDT&limit=21', { tries: 2 });
  const L = (j.result && j.result.list) || [], r = L.map(x => +x.fundingRate).filter(isFinite);
  if (r.length < 15) throw new Error('not enough funding data');
  return { fund7: r.reduce((a, x) => a + x, 0) / r.length * 3 * 365, src: 'Bybit', asOf: new Date(+L[0].fundingRateTimestamp).toISOString() };
}

module.exports = { getJSON, coinList, klines, binanceKlines, binancePairs, bybitCoins, funding, state, sleep };
