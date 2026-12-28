// Pay Zone daily scan. Runs on GitHub Actions (or any computer with Node 20+).
// Writes site/data/scan.json and site/data/history.json, then sends the daily alert.
// Settings come from environment variables (GitHub repository secrets, or variables for SITE_URL and PLAN):
//   CG_KEY      CoinGecko demo API key (free)            - coin list by market cap (optional)
//   TG_TOKEN    Telegram bot token                       - alert (optional)
//   TG_CHAT     Telegram chat id                         - alert (optional)
//   RESEND_KEY  Resend API key                           - email alert (optional)
//   EMAIL_TO    address for the email alert              - email alert (optional)
//   SITE_URL    address of the Pay Zone page             - link in the alert (optional)
//   MY_TRADES   your open trades, copied from the page   - trade alerts (optional)
//   ACCOUNT     your account size, e.g. 2000             - pick sizes in the alert (optional, default 1000)
//   PLAN        'core' (default): Bitcoin core is the plan, picks optional · 'picks': original v1.1 plan
//   FORCE=1     scan even if today's scan is already done (and send the full summary)
'use strict';
const fs = require('fs'), path = require('path');
const { scan } = require('../engine/scan');
const src = require('./sources');
const { buildAlert, sendTelegram, sendEmail } = require('./alert');

const ROOT = path.join(__dirname, '..');
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Bybit list, cached in the repository because Bybit blocks some cloud regions
async function bybitList(sources, BYBIT) {
  try {
    const a = await sources.bybitCoins();
    if (a.length > 100) { fs.writeFileSync(BYBIT, JSON.stringify({ updated: new Date().toISOString(), coins: a })); return a; }
  } catch (e) { log('Bybit list not reachable, using the saved copy:', e.message); }
  const c = readJSON(BYBIT, null); return c ? c.coins : null;
}

// deps let the tests run this end to end on a made-up market, without internet or Telegram
async function main({ env = process.env, sources = src, send = { sendTelegram, sendEmail }, dataDir = path.join(ROOT, 'site', 'data'), pause } = {}) {
  const DATA = dataDir, SCAN = path.join(DATA, 'scan.json'), HIST = path.join(DATA, 'history.json'), BYBIT = path.join(DATA, 'bybit.json');
  const UNIVERSE = +(env.UNIVERSE || 100);
  fs.mkdirSync(DATA, { recursive: true });
  const prev = readJSON(SCAN, null);
  const now = new Date(), close = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 5);
  if (!env.FORCE && prev && Date.parse(prev.ranAt) >= close && prev.engine >= 18) { log('Already scanned today.'); return; }

  const t0 = Date.now();
  const bybit = await bybitList(sources, BYBIT);
  log('Scanning', UNIVERSE, 'coins…');
  const result = await scan(UNIVERSE, { list: top => sources.coinList(top, env.CG_KEY), bybit, klines: sources.klines, pause, prev });
  if (result.followed.length) log('Also following (open positions outside the list):', result.followed.length);
  result.plan = env.PLAN === 'picks' ? 'picks' : 'core';
  if (sources.funding) { try { result.heat = await sources.funding(); log(`Market heat: Bitcoin funding ${(result.heat.fund7 * 100).toFixed(1)}% a year (${result.heat.src})`); } catch (e) { log('Funding rate not reachable:', e.message); } }
  result.source = { candles: sources.state.binanceOK ? 'Binance' : 'OKX', list: env.CG_KEY ? 'CoinGecko' : 'CoinMarketCap', seconds: Math.round((Date.now() - t0) / 1000) };
  log(`Done in ${result.source.seconds}s: ${result.coins.length} coins, ${result.picks.length} picks, candles from ${result.source.candles}`);

  const btc = result.coins.find(c => c.sym === 'BTC');
  if (!btc || result.coins.length < UNIVERSE / 2) {
    const msg = `Pay Zone scan FAILED: only ${result.coins.length} coins${btc ? '' : ', no Bitcoin'}. The page still shows the previous scan.`;
    log(msg); await send.sendTelegram(msg).catch(() => {}); process.exitCode = 1; return;
  }
  fs.writeFileSync(SCAN, JSON.stringify(result));
  const hist = readJSON(HIST, []).filter(h => h.date !== btc.asOf);
  hist.push({ date: btc.asOf, buys: result.coins.filter(c => c.status === 'buy').map(c => c.sym), sells: result.coins.filter(c => c.status === 'sell').map(c => c.sym),
    up: result.coins.filter(c => c.trend).length, n: result.coins.length, holding: result.coins.filter(c => c.status === 'in' || c.status === 'buy').length,
    picks: result.picks.map(k => k.sym), btcUp: result.market.btcUp, coreUp: result.market.coreUp, live: result.live && result.live.eq ? result.live.eq[result.live.eq.length - 1] : null });
  fs.writeFileSync(HIST, JSON.stringify(hist.slice(-400)));

  let mine = null;
  if (env.MY_TRADES) { try { mine = JSON.parse(env.MY_TRADES); log('Your trades:', Array.isArray(mine) ? mine.length : 0); } catch { log('MY_TRADES is not valid, so your trades were skipped. Copy it again from the page.'); } }
  const account = +String(env.ACCOUNT || '').replace(/[^0-9.]/g, '') || 0;
  const brisbaneDay = new Date(Date.now() + 10 * 3600e3).getUTCDay(); // 1 = Monday
  const { text, html, subject, quiet } = buildAlert(result, prev, env.SITE_URL, mine, { account, plan: result.plan, full: !!env.FORCE || brisbaneDay === 1 });
  // this log is public: never print your trades or account size
  if (mine || account) log(`Alert built (${quiet ? 'quiet day' : 'full summary'}, ${text.split('\n').length} lines). Not printed here because it includes your trades or account size.`);
  else console.log('\n' + text + '\n');
  const sent = await Promise.allSettled([send.sendTelegram(text), send.sendEmail(subject, text, html)]);
  sent.forEach((r, i) => log(['Telegram', 'Email'][i] + ':', r.status === 'fulfilled' ? r.value : 'FAILED ' + r.reason));
}

module.exports = { main };
if (require.main === module)
  main().catch(async e => { console.error(e); await sendTelegram('Pay Zone scan FAILED: ' + String(e).slice(0, 200) + '. The page still shows the previous scan.').catch(() => {}); process.exitCode = 1; });
