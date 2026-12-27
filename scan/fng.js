// Crypto Fear & Greed Index for the stress test (scan/experiments.js, "pizzino"): alternative.me's daily market-mood
// reading, 0 = extreme fear, 100 = extreme greed, since February 2018. Test only: no rule uses it.
'use strict';
const src = require('./sources');
const DAY = 864e5;

// { dayNumber: value }
async function fngData() {
  const j = await src.getJSON('https://api.alternative.me/fng/?limit=0&format=json', { tries: 3 });
  const out = new Map();
  (j.data || []).forEach(x => { const v = +x.value; if (isFinite(v)) out.set(Math.round(+x.timestamp * 1000 / DAY), v); });
  return out;
}

// made-up mood for BT_FAKE runs: Bitcoin's 30-day change mapped onto 0-100 (falls = fear, rallies = greed)
function fakeFng(btc) {
  const out = new Map(), C = btc.d.c;
  btc.d.t.forEach((g, i) => { if (i >= 30) out.set(g, Math.max(0, Math.min(100, Math.round(50 + 150 * (C[i] / C[i - 30] - 1))))); });
  return out;
}

// per calendar day of the stress test: YESTERDAY's reading (published once a day; nothing known before it happened)
function fngSeries(M, data, G0) {
  const out = new Array(M.W).fill(null);
  for (let g = 0; g < M.W; g++) { const v = data.get(G0 + g - 1); if (v != null) out[g] = v; }
  return out;
}

module.exports = { fngData, fakeFng, fngSeries };
