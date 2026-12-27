// USDT dominance for the stress test (scan/experiments.js, "usdtDom"): USDT's market value as a share of the whole crypto
// market, each day, from CoinMarketCap (the same source the daily scan uses for its coin list). Test only: no rule uses it.
// The idea being tested: when USDT's share stops rising and turns down, money is moving from cash back into crypto.
// Note: the share rises by itself when prices fall (the market shrinks, USDT doesn't), so part of the pattern is automatic.
'use strict';
const src = require('./sources');
const DAY = 864e5;
const CMC = 'https://api.coinmarketcap.com/data-api/v3';

// { dayNumber: share } from 2017 on. USDT in one-year requests, the whole market in three-year requests (the API's limits).
async function usdtDomData() {
  const usdt = {}, tot = {}, now = Math.floor(Date.now() / 1000), out = new Map();
  for (let y = 2017; y <= new Date().getUTCFullYear(); y++) {
    const s = Date.UTC(y, 0, 1) / 1000, e = Math.min(Date.UTC(y, 11, 31, 23, 59) / 1000, now);
    const j = await src.getJSON(`${CMC}/cryptocurrency/historical?id=825&convertId=2781&interval=1d&timeStart=${s}&timeEnd=${e}`, { tries: 3 });
    ((j.data || {}).quotes || []).forEach(q => { usdt[q.timeOpen.slice(0, 10)] = q.quote.marketCap; });
    await src.sleep(1500);
  }
  for (let y = 2017; y <= new Date().getUTCFullYear(); y += 3) {
    const s = Date.UTC(y, 0, 1) / 1000, e = Math.min(Date.UTC(y + 2, 11, 31, 23, 59) / 1000, now);
    const j = await src.getJSON(`${CMC}/global-metrics/quotes/historical?format=chart&interval=1d&timeStart=${s}&timeEnd=${e}`, { tries: 3 });
    ((j.data || {}).quotes || []).forEach(q => { tot[q.timestamp.slice(0, 10)] = q.quote[0].totalMarketCap; });
    await src.sleep(1500);
  }
  Object.keys(tot).forEach(d => { if (usdt[d] > 0 && tot[d] > 0) out.set(Math.round(Date.parse(d + 'T00:00:00Z') / DAY), usdt[d] / tot[d]); });
  return out;
}

// made-up dominance for BT_FAKE runs: falls when Bitcoin rises (as the real one does), plus a slow climb in USDT's supply
function fakeUsdtDom(btc) {
  const out = new Map(), c0 = btc.d.c[0];
  btc.d.t.forEach((g, i) => out.set(g, 0.02 * (1 + i / 2000) * Math.pow(c0 / btc.d.c[i], 0.8)));
  return out;
}

// per calendar day of the stress test (day numbers from G0): the share, whether it is below its own n-day average
// (falling: money moving back into crypto), each using the PREVIOUS day's figure, so nothing is known before it happened
function domSeries(M, data, G0, n = 50) {
  const dom = new Array(M.W).fill(null), below = new Array(M.W).fill(null), q = [];
  let sum = 0;
  for (let g = 0; g < M.W; g++) {
    const v = data.get(G0 + g - 1); // yesterday's figure
    if (!(v > 0)) continue;
    dom[g] = v; q.push(v); sum += v; if (q.length > n) sum -= q.shift();
    if (q.length === n) below[g] = v < sum / n;
  }
  return { dom, below };
}

module.exports = { usdtDomData, fakeUsdtDom, domSeries };
