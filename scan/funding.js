// Bitcoin funding-rate history for the stress test's liquidation-risk experiment (scan/experiments.js).
'use strict';
const fs = require('fs'), path = require('path');
const { DAY } = require('../engine/rules');
const G0 = Date.UTC(2017, 0, 1) / DAY;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- Bitcoin funding rates (the fee leveraged traders pay; very high = crowded longs and liquidation risk) ----------
// Monthly files from Binance's public data site (BTCUSDT perpetual, 8-hourly since Sep 2019). Returns Map(day number -> annualised rate).
async function binanceFunding() {
  const { execFileSync } = require('child_process'), os = require('os');
  const out = new Map(), start = Date.UTC(2019, 8, 1), now = new Date();
  for (let d = new Date(start); d < new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)); d.setUTCMonth(d.getUTCMonth() + 1)) {
    const ym = d.toISOString().slice(0, 7), url = `https://data.binance.vision/data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-${ym}.zip`;
    try {
      const r = await fetch(url); if (!r.ok) { log('funding', ym, 'HTTP', r.status); continue; }
      const f = path.join(os.tmpdir(), `fr-${ym}.zip`); fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
      execFileSync('unzip', ['-p', f], { encoding: 'utf8' }).split('\n').forEach(line => {
        const x = line.split(','); const t = +x[0], rate = +x[x.length - 1]; if (!(t > 0) || !isFinite(rate)) return;
        const g = Math.floor(t / DAY); out.set(g, (out.get(g) || 0) + rate * 365);
      });
    } catch (e) { log('funding', ym, 'failed:', e.message); }
  }
  log('Funding-rate days:', out.size);
  return out;
}
// made-up funding for BT_FAKE runs: follows the 30-day price change, like real funding roughly does
function fakeFunding(btc) { const m = new Map(); btc.d.t.forEach((g, i) => { if (i >= 30 && g >= Date.UTC(2019, 8, 1) / DAY) m.set(g, 0.1 + 0.6 * (btc.d.c[i] / btc.d.c[i - 30] - 1)); }); return m; }
// 7-day average of the daily annualised funding, on the shared calendar
function fundSeries(M, F) {
  const f7 = new Float64Array(M.W).fill(NaN), q = [];
  for (let g = 0; g < M.W; g++) { const v = F.get(g + G0); if (v == null) { q.length = 0; continue; } q.push(v); if (q.length > 7) q.shift(); if (q.length === 7) f7[g] = q.reduce((a, x) => a + x) / 7; }
  return f7;
}

module.exports = { binanceFunding, fakeFunding, fundSeries };
