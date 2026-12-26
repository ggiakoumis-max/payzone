// Liquidity history for the stress test's liquidity experiment (scan/experiments.js):
//   US net liquidity = Fed balance sheet (WALCL) − Treasury General Account (WTREGEN) − overnight reverse repo (RRPONTSYD),
//   weekly from the Fed's FRED database (no key needed for the CSV download);
//   stablecoin supply = total USD stablecoins in circulation, daily from DefiLlama.
// Only data already published is used on each day: net liquidity a week late (FRED posts Wednesday's figure on Thursday,
// so 8 days is safe), stablecoins a day late.
'use strict';
const { DAY } = require('../engine/rules');
const G0 = Date.UTC(2017, 0, 1) / DAY;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const dayOf = iso => Math.round(Date.parse(iso + 'T00:00:00Z') / DAY);

// FRED series as Map(day number -> value)
async function fred(id) {
  const r = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`); if (!r.ok) throw new Error(`FRED ${id} HTTP ${r.status}`);
  const m = new Map(); (await r.text()).split('\n').slice(1).forEach(l => { const [d, v] = l.split(','); if (d && v && isFinite(+v)) m.set(dayOf(d.trim()), +v); });
  return m;
}
async function liquidityData() {
  const out = { net: new Map(), stable: new Map() };
  try {
    const [bs, tga, rrp] = await Promise.all(['WALCL', 'WTREGEN', 'RRPONTSYD'].map(fred)); // millions, millions, billions
    const last = (m, g) => { for (let k = 0; k < 10; k++) if (m.has(g - k)) return m.get(g - k); return null; };
    bs.forEach((v, g) => { const t = last(tga, g), r = last(rrp, g); if (t != null && r != null) out.net.set(g, (v - t - r * 1000) / 1e6); }); // trillions
  } catch (e) { log('liquidity: FRED failed:', e.message); }
  try {
    const r = await fetch('https://stablecoins.llama.fi/stablecoincharts/all'); if (!r.ok) throw new Error('HTTP ' + r.status);
    (await r.json()).forEach(x => { const v = x.totalCirculatingUSD && x.totalCirculatingUSD.peggedUSD; if (v > 0) out.stable.set(Math.floor(+x.date / 86400), v / 1e9); }); // billions
  } catch (e) { log('liquidity: DefiLlama failed:', e.message); }
  log('Liquidity weeks:', out.net.size, '· stablecoin days:', out.stable.size);
  return out;
}
// made-up liquidity for BT_FAKE runs: follows Bitcoin's 90-day trend, with a lag
function fakeLiquidity(btc) {
  const out = { net: new Map(), stable: new Map() };
  btc.d.t.forEach((g, i) => { if (i < 120) return; const v = btc.d.c[i - 30] / btc.d.c[i - 120]; out.stable.set(g, 100 * v); if (g % 7 === 3) out.net.set(g, 6 * Math.sqrt(v)); });
  return out;
}
// Per calendar day of the stress test: is net liquidity rising over 13 weeks, and stablecoin supply over 30 days (published data only)
function liqSeries(M, L) {
  const ff = m => { const a = new Float64Array(M.W).fill(NaN); let v = NaN; for (let g = 0; g < M.W; g++) { if (m.has(g + G0)) v = m.get(g + G0); a[g] = v; } return a; };
  const net = ff(L.net), st = ff(L.stable), netUp = new Array(M.W).fill(null), stableUp = new Array(M.W).fill(null);
  for (let g = 0; g < M.W; g++) {
    const a = g - 8, b = a - 91; if (b >= 0 && isFinite(net[a]) && isFinite(net[b])) netUp[g] = net[a] > net[b];
    const c = g - 1, d = c - 30; if (d >= 0 && isFinite(st[c]) && isFinite(st[d])) stableUp[g] = st[c] > st[d];
  }
  return { netUp, stableUp };
}

module.exports = { liquidityData, fakeLiquidity, liqSeries };
