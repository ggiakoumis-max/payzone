// Pay Zone standalone daily scan. Runs on GitHub Actions (or any computer with Node 20+).
// Writes site/data/scan.json and site/data/history.json, then sends the daily alert.
// Secrets come from environment variables (set them as GitHub repository secrets):
//   CG_KEY      CoinGecko demo API key (free)            - coin list by market cap
//   TG_TOKEN    Telegram bot token                       - alert (optional)
//   TG_CHAT     Telegram chat id                         - alert (optional)
//   RESEND_KEY  Resend API key                           - email alert (optional)
//   EMAIL_TO    address for the email alert              - email alert (optional)
//   SITE_URL    address of the Pay Zone page             - link in the alert (optional)
//   MY_TRADES   your open trades, copied from the page   - trade alerts (optional)
//   ACCOUNT     your account size in USD, e.g. 5000      - pick sizes in the alert (optional, default 1000)
//   PLAN        'core' (default): Bitcoin core is the plan, picks optional · 'picks': original v1.1 plan
//   FORCE=1     run even if today's scan is already done
'use strict';
const fs = require('fs'), path = require('path');
const { buildAlert, sendTelegram, sendEmail } = require('./alert');

const ROOT = path.join(__dirname, '..'), DATA = path.join(ROOT, 'site', 'data');
const SCAN = path.join(DATA, 'scan.json'), HIST = path.join(DATA, 'history.json'), BYBIT = path.join(DATA, 'bybit.json');
const UNIVERSE = +(process.env.UNIVERSE || 100);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function getJSON(url, headers = {}, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: Object.assign({ 'user-agent': 'payzone-scan/1.0', accept: 'application/json' }, headers) });
      if (r.ok) return await r.json();
      last = new Error(`${r.status} ${url.split('?')[0]}`); last.status = r.status;
      if (r.status === 451 || r.status === 403 || r.status === 400 || r.status === 404) throw last; // blocked or unknown: don't retry
    } catch (e) { last = e; if (e.status) throw e; }
    await sleep(3000 * (i + 1));
  }
  throw last;
}

// ---- coin list: CoinGecko (market-cap order), fallback CoinMarketCap public data-api ----
async function coinList(top) {
  const out = [], key = process.env.CG_KEY;
  if (key) {
    for (let page = 1; page <= 2 && out.length < top + 60; page++) {
      const a = await getJSON(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}&price_change_percentage=7d`, { 'x-cg-demo-api-key': key });
      a.forEach(x => out.push({ id: x.id, symbol: x.symbol, name: x.name, tags: [], market_cap_rank: x.market_cap_rank, market_cap: x.market_cap, current_price: x.current_price,
        price_change_percentage_24h: x.price_change_percentage_24h, price_change_percentage_7d_in_currency: x.price_change_percentage_7d_in_currency }));
      await sleep(2500);
    }
    if (out.length) return out;
  }
  const j = await getJSON('https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing?start=1&limit=400&sortBy=market_cap&sortType=desc&convert=USD');
  return ((j.data || {}).cryptoCurrencyList || []).map(x => { const q = (x.quotes || [])[0] || {};
    return { id: x.id, symbol: x.symbol, name: x.name, tags: x.tags || [], market_cap_rank: x.cmcRank, market_cap: q.marketCap, current_price: q.price,
      price_change_percentage_24h: q.percentChange24h, price_change_percentage_7d_in_currency: q.percentChange7d }; });
}

// ---- daily candles in Binance format [openTime, o, h, l, c, vol, closeTime, quoteVol] ----
let binanceOK = true;
async function binance(sym) {
  let st = Date.UTC(2017, 0, 1), k = [];
  for (let n = 0; n < 5; n++) {
    let a;
    try { a = await getJSON(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}USDT&interval=1d&limit=1000&startTime=${st}`, {}, 2); }
    catch (e) { if (e.status === 451 || e.status === 403) binanceOK = false; if (!k.length) throw e; break; }
    if (!a.length) break; k = k.concat(a); if (a.length < 1000) break; st = a[a.length - 1][0] + 864e5;
  }
  return k;
}
async function okx(sym) { // fallback where Binance is blocked; ~4 years of UTC daily candles
  let k = [], after = '';
  for (let n = 0; n < 15; n++) {
    const j = await getJSON(`https://www.okx.com/api/v5/market/history-candles?instId=${sym}-USDT&bar=1Dutc&limit=100${after ? '&after=' + after : ''}`, {}, 2);
    const a = j.data || []; if (!a.length) break;
    a.forEach(x => k.push([+x[0], x[1], x[2], x[3], x[4], x[5], +x[0] + 864e5 - 1, x[7]]));
    after = a[a.length - 1][0]; if (a.length < 100) break; await sleep(150);
  }
  return k.sort((a, b) => a[0] - b[0]);
}
async function klines(sym) {
  if (!/^[A-Z0-9]{1,15}$/.test(sym)) return null;
  if (binanceOK) { try { const k = await binance(sym); if (k.length) return k; } catch (e) { /* fall through */ } }
  try { return await okx(sym); } catch (e) { return null; }
}

// ---- Bybit spot USDT pairs (cached, because Bybit blocks some cloud regions) ----
async function bybitList() {
  try {
    const j = await getJSON('https://api.bybit.com/v5/market/instruments-info?category=spot&limit=1000', {}, 2);
    const a = j.result.list.filter(x => x.quoteCoin === 'USDT' && x.status === 'Trading').map(x => x.baseCoin);
    if (a.length > 100) { fs.writeFileSync(BYBIT, JSON.stringify({ updated: new Date().toISOString(), coins: a })); return a; }
  } catch (e) { log('Bybit list not reachable, using the saved copy:', e.message); }
  const c = readJSON(BYBIT, null); return c ? c.coins : null;
}

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const prev = readJSON(SCAN, null);
  const now = new Date(), close = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 5);
  if (!process.env.FORCE && prev && Date.parse(prev.ranAt) >= close && prev.engine >= 18) { log('Already scanned today.'); return; }

  global.window = globalThis;
  new Function(fs.readFileSync(path.join(ROOT, 'engine', 'engine.js'), 'utf8'))();
  const t0 = Date.now();
  const bybit = await bybitList();
  log('Scanning', UNIVERSE, 'coins…');
  const scan = await window.TR_SCAN(UNIVERSE, { list: coinList, bybit, klines, noCmc: true });
  scan.plan = process.env.PLAN === 'picks' ? 'picks' : 'core';
  scan.source = { candles: binanceOK ? 'Binance' : 'OKX', list: process.env.CG_KEY ? 'CoinGecko' : 'CoinMarketCap', seconds: Math.round((Date.now() - t0) / 1000) };
  log(`Done in ${scan.source.seconds}s: ${scan.coins.length} coins, ${scan.picks.length} picks, candles from ${scan.source.candles}`);

  const btc = scan.coins.find(c => c.sym === 'BTC');
  if (!btc || scan.coins.length < UNIVERSE / 2) {
    const msg = `Pay Zone scan FAILED: only ${scan.coins.length} coins${btc ? '' : ', no Bitcoin'}. The page still shows the previous scan.`;
    log(msg); await sendTelegram(msg).catch(() => {}); process.exitCode = 1; return;
  }
  fs.writeFileSync(SCAN, JSON.stringify(scan));
  const hist = readJSON(HIST, []).filter(h => h.date !== btc.asOf);
  hist.push({ date: btc.asOf, buys: scan.coins.filter(c => c.status === 'buy').map(c => c.sym), sells: scan.coins.filter(c => c.status === 'sell').map(c => c.sym),
    up: scan.coins.filter(c => c.trend).length, n: scan.coins.length, holding: scan.coins.filter(c => c.status === 'in' || c.status === 'buy').length,
    picks: scan.picks.map(k => k.sym), btcUp: scan.market.btcUp, coreUp: scan.market.coreUp, live: scan.live && scan.live.eq ? scan.live.eq[scan.live.eq.length - 1] : null });
  fs.writeFileSync(HIST, JSON.stringify(hist.slice(-400)));

  let mine = null;
  if (process.env.MY_TRADES) { try { mine = JSON.parse(process.env.MY_TRADES); log('Your trades:', Array.isArray(mine) ? mine.length : 0); } catch (e) { log('MY_TRADES is not valid, so your trades were skipped. Copy it again from the page.'); } }
  const account = +String(process.env.ACCOUNT || '').replace(/[^0-9.]/g, '') || 0;
  const brisbaneDay = new Date(Date.now() + 10 * 3600e3).getUTCDay(); // 1 = Monday
  const { text, html, subject, quiet } = buildAlert(scan, prev, process.env.SITE_URL, mine, { account, plan: scan.plan, full: !!process.env.FORCE || brisbaneDay === 1 });
  // this log is public: never print your trades or account size
  if (mine || account) log(`Alert built (${quiet ? 'quiet day' : 'full summary'}, ${text.split('\n').length} lines). Not printed here because it includes your trades or account size.`);
  else console.log('\n' + text + '\n');
  const sent = await Promise.allSettled([sendTelegram(text), sendEmail(subject, text, html)]);
  sent.forEach((r, i) => log(['Telegram', 'Email'][i] + ':', r.status === 'fulfilled' ? r.value : 'FAILED ' + r.reason));
})().catch(async e => { console.error(e); await sendTelegram('Pay Zone scan FAILED: ' + String(e).slice(0, 200) + '. The page still shows the previous scan.').catch(() => {}); process.exitCode = 1; });
