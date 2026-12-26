// Pay Zone stress test: the experiments. Each idea is run against the current rules (v1.1) every month, from 2019
// and from 2022, so a change is only adopted if it wins in both periods. Called by scan/backtest.js, which owns the
// market data and the account (engine/account.js); results go into site/data/robust.json. The baseline is the current rules (engine/rules.js).
//   gate       when new picks may start (Bitcoin above its 200-day / 150-day / half size / always)
//   stops      tighter exit stops, with and without the 200-day rule
//   tp         take-profit styles for picks
//   early      early-momentum entries instead of the 55-day breakout (walkEarly below)
//   funding    funding rates and liquidation risk
//   exec       harsh execution: bot fills at the next open, a day late, slippage, missed buys
//   coreTests  the Bitcoin core's own switch rule: other averages, waiting for closes, Ethereum, Weinstein versions
//   tilt       sizing picks by signal strength (momentum tier), at the bot's 1% risk and next-open fills
//   breadth    new picks only when most of the 50 most-traded coins are above their 200-day average
//   volCore    volatility-scaled Bitcoin core: less Bitcoin when its swings are extreme
//   pyramid    Turtle-style adds to winning picks every 1-2 ATR
//   ethbtc     the core holds ETH instead of BTC while ETH/BTC is above its average (James Fickel's view, systematic)
//   reclaim    Cred's deviation-and-reclaim entry for picks, alone and added to the breakout
//   liquidity  US net liquidity (Fed balance sheet − Treasury account − reverse repo) and stablecoin supply, as a gate for picks and the core
//   dca        buying Bitcoin in 12 monthly parts and holding (Saylor / CZ style), for comparison only
//   krown      Eric Krown's early Bitcoin buy (weekly stochastic RSI cross up) with the picks, at the bot's and the plan's settings
//   earn       the Earn recall rule: interest given up vs cash ready for the 150-day buy (Bybit can take 48 hours to redeem)
'use strict';
const { RULES } = require('../engine/rules');
const DAY = 864e5, G0 = Date.UTC(2017, 0, 1) / DAY;
const gOf = iso => Date.parse(iso + 'T00:00:00Z') / DAY;
const rd = (x, n = 4) => x == null || !isFinite(x) ? null : +(+x).toPrecision(n);

// Early-momentum entries (see the "early" test below). Same exit as v1.1 (3.5 x ATR trailing stop, parabolic lock); only the buy differs:
//   rsFirst: the coin's price in Bitcoin makes a 55-day high (it starts beating Bitcoin) while above its 200-day average, before any price breakout
//   volume:  a 20-day price breakout on a volume surge (3-day volume over 2x its 50-day average), above the 200-day, beating Bitcoin
//   ma50:    the price crosses above a rising 50-day average, above the 200-day, beating Bitcoin
//   b20:     a 20-day price breakout, above the 200-day, beating Bitcoin
//   b55:     the v1.1 55-day breakout, written the same way (the control for the reclaim test)
//   reclaim: Cred's deviation and reclaim: in the last 3 days the coin closed below its prior 20-day low, and today it closes back
//            above that level, above the 200-day, beating Bitcoin (a failed breakdown)
//   b55reclaim: either of the two
function walkEarly(c, P, mode) {
  const d = c.d, ind = c.ind, N = d.c.length, C = d.c, H = d.h, V = d.v, R = c.ratio, trades = [];
  const m50 = new Float64Array(N).fill(NaN); { let s = 0; for (let i = 0; i < N; i++) { s += C[i]; if (i >= 50) s -= C[i - 50]; if (i >= 49) m50[i] = s / 50; } }
  const avgV = (i, n) => { let s = 0; for (let k = i - n + 1; k <= i; k++) s += V[k]; return s / n; };
  const hi = (A, i, n) => { let m = -Infinity; for (let k = i - n; k < i; k++) m = Math.max(m, A[k]); return m; };
  const lo = (A, i, n) => { let m = Infinity; for (let k = i - n; k < i; k++) m = Math.min(m, A[k]); return m; };
  let pos = null;
  for (let i = RULES.trendN; i < N; i++) {
    if (pos) {
      pos.peak = Math.max(pos.peak, C[i]);
      if (RULES.paraX && i >= 15 && C[i] / C[i - 15] >= 1 + RULES.paraX) pos.m = RULES.paraM;
      pos.stop = Math.max(pos.stop, pos.peak - pos.m * ind.atr[i]);
      if (C[i] < pos.stop) { const t = trades[trades.length - 1]; t.xi = i; t.exit = C[i]; pos = null; }
      continue;
    }
    if (!(C[i] > ind.sma[i]) || !(ind.atr[i] > 0)) continue;
    let go = false;
    if (mode === 'rsFirst') go = isFinite(R[i]) && R[i] > hi(R, i, 55);
    else if (mode === 'volume') go = ind.rsOk[i] && C[i] > hi(H, i, 20) && avgV(i, 3) > 2 * avgV(i, 50);
    else if (mode === 'ma50') go = ind.rsOk[i] && C[i] > m50[i] && C[i - 1] <= m50[i - 1] && m50[i] > m50[i - 10];
    else if (mode === 'b20') go = ind.rsOk[i] && C[i] > hi(H, i, 20);
    else if (mode === 'b55' || mode === 'reclaim' || mode === 'b55reclaim') {
      const brk = ind.rsOk[i] && C[i] > hi(H, i, 55);
      let rec = false;
      if (ind.rsOk[i] && i >= 24) for (let k = i - 1; k >= i - 3 && !rec; k--) { const lvl = lo(d.l, k, 20); if (C[k] < lvl && C[i] > lvl) rec = true; }
      go = mode === 'b55' ? brk : mode === 'reclaim' ? rec : brk || rec;
    }
    if (go) { const stop = C[i] - P.atrM * ind.atr[i]; pos = { peak: C[i], stop, m: P.atrM };
      trades.push({ ei: i, xi: null, entry: C[i], risk: (C[i] - stop) / C[i], exit: null }); }
  }
  return trades;
}

function runExperiments({ M, run, tradesFor, coreOnly, V11, S19, S22, end, FUND }) {
  // when new picks are allowed: v1.1 (Bitcoin above its 200-day) vs earlier restarts, at the core plan's 1% and the picks plan's 1.5% risk
  const GATES = ['200', '150', 'half', 'none'], gate = [];
  [0.01, 0.015].forEach(risk => GATES.forEach(g => { const P = Object.assign({}, V11, { risk, gate: g }); const a = run(P, S19), b = run(P, S22);
    const pick = r => ({ final: r.final, dd: r.dd, trades: r.trades, win: r.win, under: r.under, years: Object.fromEntries(Object.entries(r.years).map(([y, v]) => [y, rd(v, 3)])) });
    gate.push({ gate: g, risk, s2019: pick(a), s2022: pick(b) }); }));
  // tighter stops: does a closer exit stop make buying below Bitcoin's 200-day safe? (1% risk; size grows as the stop tightens)
  const stops = [];
  [2, 2.5, 3, 3.5].forEach(atrM => ['200', 'none'].forEach(g => { const P = Object.assign({}, V11, { risk: 0.01, atrM, gate: g }); const a = run(P, S19), b = run(P, S22);
    stops.push({ atrM, gate: g, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win, y2022: rd(a.years[2022], 3), under: a.under }); }));

  // take profit on picks: none (v1.1) vs selling part or all at price milestones (R = entry to exit stop), at 1% and 1.5% risk
  const TP = [['None (v1.1: trailing stop only)', null], ['Sell 1/3 at +2R', [[2, 1 / 3]]], ['Sell 1/2 at +2R', [[2, 0.5]]],
    ['Sell 1/3 at +1R and 1/3 at +2R', [[1, 1 / 3], [2, 1 / 3]]], ['Sell 1/3 at +3R', [[3, 1 / 3]]], ['Sell all at +3R', [[3, 1]]], ['Sell all at +2R', [[2, 1]]]];
  const tp = [];
  [0.01, 0.015].forEach(risk => TP.forEach(([label, rule]) => { const P = Object.assign({}, V11, { risk, tp: rule }); const a = run(P, S19), b = run(P, S22);
    tp.push({ label, risk, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win, avgRet: a.avgRet, tpHits: a.tpHits,
      years: Object.fromEntries(Object.entries(a.years).map(([y, v]) => [y, rd(v, 3)])) }); }));

  // early momentum: buy earlier than the 55-day breakout? Same exits, same 1% risk. headStart = for early buys that v1.1 also
  // bought within the next 60 days, how much lower the early price was (average), and how many days sooner.
  const EARLY = [['v1.1: 55-day breakout (now)', null], ['Starts beating Bitcoin (55-day high in BTC terms)', 'rsFirst'],
    ['20-day breakout on a volume surge', 'volume'], ['Crosses a rising 50-day average', 'ma50'], ['20-day breakout', 'b20']];
  const base = tradesFor(V11);
  const early = EARLY.map(([label, mode]) => { const P = Object.assign({}, V11, { risk: 0.01, early: mode }); const a = run(P, S19), b = run(P, S22);
    let n = 0, m = 0, gain = 0, days = 0;
    if (mode) tradesFor(P).forEach((list, ci) => list.forEach(tr => { n++; const v = base[ci].find(x => x.et > tr.et && x.et - tr.et <= 60);
      if (v) { m++; gain += v.ep / tr.ep - 1; days += v.et - tr.et; } }));
    return { label, mode, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win, avgRet: a.avgRet,
      matched: n ? rd(m / n, 3) : null, headStart: m ? rd(gain / m, 3) : null, daysSooner: m ? Math.round(days / m) : null,
      years: Object.fromEntries(Object.entries(a.years).map(([y, v]) => [y, rd(v, 3)])) }; });

  // funding rates / liquidation risk. What followed each funding level (Bitcoin over the next 30 days), then rules that use it.
  const F0 = '2020-01-01', fb = M.btc, BK = [['Negative (shorts crowded)', -Infinity, 0], ['Normal (0-10% a year)', 0, 0.1], ['Warm (10-30%)', 0.1, 0.3], ['Hot (30-50%)', 0.3, 0.5], ['Very hot (over 50%)', 0.5, Infinity]];
  const after = BK.map(([label, lo, hi]) => { const r = [];
    for (let g = gOf(F0) - G0; g < M.W - 30; g++) { const f = M.f7[g], i = fb.ff[g], j = fb.ff[g + 30]; if (!isFinite(f) || i < 0 || j < 0 || f < lo || f >= hi) continue; r.push(fb.d.c[j] / fb.d.c[i] - 1); }
    r.sort((a, b) => a - b);
    return { label, days: r.length, avg30: r.length ? rd(r.reduce((a, x) => a + x, 0) / r.length, 3) : null, med30: r.length ? rd(r[r.length >> 1], 3) : null,
      fell10: r.length ? rd(r.filter(x => x < -0.1).length / r.length, 3) : null, rose20: r.length ? rd(r.filter(x => x > 0.2).length / r.length, 3) : null }; });
  const FR = [['150-day (now)', {}], ['No new buys while funding over 30%', { hot: 0.3 }], ['No new buys while funding over 50%', { hot: 0.5 }],
    ['Go to cash while funding over 50%', { hot: 0.5, mode: 'exit' }], ['Go to cash while funding over 30%', { hot: 0.3, mode: 'exit' }],
    ['Buy early on negative funding (above 50-day)', { neg: true }], ['No buys over 50% + buy early on negative', { hot: 0.5, neg: true }]];
  const S22b = '2022-01-01';
  const fundCore = FR.map(([label, o]) => { const a = coreOnly(M, F0, end, o), b = coreOnly(M, S22b, end, o);
    return { label, s2020: a.final, dd2020: a.dd, s2022: b.final, dd2022: b.dd, switches: a.switches, years: Object.fromEntries(Object.entries(a.years).map(([y, v]) => [y, rd(v, 3)])) }; });
  const fundPicks = [['Picks as now', 0], ['No new picks while funding over 30%', 0.3], ['No new picks while funding over 50%', 0.5]].map(([label, h]) => {
    const P = Object.assign({}, V11, { risk: 0.01, hot: h }); const a = run(P, F0), b = run(P, S22b);
    return { label, s2020: a.final, dd2020: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win }; });
  const fnow = [...M.f7].reverse().find(isFinite);
  const funding = { from: F0, days: FUND.size, now: fnow == null ? null : rd(fnow, 3), after, core: fundCore, picks: fundPicks };

  // harsh execution: would a bot that trades for real still keep the results? (core plan: picks at 1% risk)
  const EX = [['Backtest as now (fills at the signal close, 0.2% a trade)', {}], ['Bot fills at the next day\'s open', { exec: 'nextOpen' }],
    ['Bot a whole day late (next day\'s close)', { exec: 'nextClose' }], ['Next open + 0.3% a trade (slippage)', { exec: 'nextOpen', cost: 0.003 }],
    ['Next open + 0.3% + 1 in 10 buys missed', { exec: 'nextOpen', cost: 0.003, miss: true }], ['Everything harsh: a day late + 0.3% + 1 in 10 missed', { exec: 'nextClose', cost: 0.003, miss: true }]];
  const exec = { picks: EX.map(([label, o]) => { const P = Object.assign({}, V11, { risk: 0.01 }, o); const a = run(P, S19), b = run(P, S22);
      return { label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win, avgRet: a.avgRet }; }),
    core: [['Bitcoin core as now', {}], ['Bitcoin core, 0.3% a trade', { costX: 0.003 }], ['Bitcoin core, 0.5% a trade', { costX: 0.005 }]].map(([label, o]) => {
      const a = coreOnly(M, S19, end, o), b = coreOnly(M, S22, end, o); return { label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd }; }) };

  // the core's own switch rule: average length, waiting for 2 closes, Bitcoin + Ethereum
  const coreTests = [];
  const CT = [['150-day (now)', { n: 150 }], ['100-day', { n: 100 }], ['200-day', { n: 200 }],
    ['150-day, 2 closes', { n: 150, confirm: 2 }], ['150-day, 3 closes', { n: 150, confirm: 3 }],
    ['100-day, 2 closes', { n: 100, confirm: 2 }], ['200-day, 2 closes', { n: 200, confirm: 2 }],
    ['50/50 BTC+ETH, 150-day', { n: 150, mix: { BTC: 0.5, ETH: 0.5 } }], ['70/30 BTC+ETH, 150-day', { n: 150, mix: { BTC: 0.7, ETH: 0.3 } }],
    ['Weinstein: 150-day, weekly close', { n: 150, weekly: true }], ['Weinstein: 30-week average, weekly close', { wk30: true, weekly: true }],
    ['Weinstein: 150-day, rising average', { n: 150, rise: 20 }], ['Weinstein: 150-day, weekly close, rising average', { n: 150, weekly: true, rise: 20 }],
    ['Weinstein: 30-week average, weekly close, rising', { wk30: true, weekly: true, rise: 28 }],
    ['Krown: daily RSI above 50 and its 9-day EMA', { krown: 'rsiEma' }], ['Krown: 150-day + early buy on a weekly stochastic RSI cross up from below 20', { krown: 'stochW' }]];
  CT.filter(([, o]) => Object.keys(o.mix || { BTC: 1 }).every(sym => M.coins.some(c => c.sym === sym))).forEach(([label, o]) => { const a = coreOnly(M, S19, end, o), b = coreOnly(M, S22, end, o);
    coreTests.push({ label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, switches: a.switches, years: Object.fromEntries(Object.entries(a.years).map(([y, v]) => [y, rd(v, 3)])) }); });

  // sizing by strength: risk multiplier by momentum tier (top = strongest 20% of coins that day, upper = next 30%, lower = the rest)
  const TILTS = [['Same size for every pick (v1.1)', { top: 1, upper: 1, lower: 1 }], ['Strong 1.25×, weak 0.75×', { top: 1.25, upper: 1.25, lower: 0.75 }],
    ['Top 1.25×, weak 0.75×', { top: 1.25, upper: 1, lower: 0.75 }], ['Top 1.5×, weak 0.5× (now)', { top: 1.5, upper: 1, lower: 0.5 }],
    ['Skip the weakest tier', { top: 1, upper: 1, lower: 0 }], ['Top 1.5× only', { top: 1.5, upper: 1, lower: 1 }]];
  const tilt = TILTS.map(([label, t]) => { const P = Object.assign({}, V11, { risk: 0.01, exec: 'nextOpen', tilt: t }); const a = run(P, S19), b = run(P, S22);
    return { label, tilt: t, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win }; });

  // Earn recall: how much interest it gives up, and whether the cash was out of Earn in time for every core buy
  const st = M.btcEarn, B = M.btc, buys = [];
  for (let i = 1; i < st.length; i++) if (st[i] && st[i - 1] && st[i].stage === 'up' && st[i - 1].stage !== 'up' && B.d.t[i] >= gOf(S19))
    buys.push({ date: new Date(B.d.t[i] * DAY).toISOString().slice(0, 10), out1: !(st[i - 1].share > 0), out2: !(st[Math.max(0, i - 2)].share > 0), out3: !(st[Math.max(0, i - 3)].share > 0) });
  const earnRuns = [['All waiting cash at 4% (old assumption)', {}], ['Earn recall rule', { earn: 'recall' }], ['No Earn at all', { earn: 'none' }]].map(([label, o]) => {
    const P = Object.assign({}, V11, { risk: 0.01, exec: 'nextOpen' }, o); const a = run(P, S19), b = run(P, S22), c19 = run(P, S19, end, false), c22 = run(P, S22, end, false);
    return { label, s2019: a.final, s2022: b.final, core2019: c19.final, core22: c22.final }; });
  const earn = { runs: earnRuns, buys: buys.length, ready2days: buys.filter(x => x.out2).length, ready1day: buys.filter(x => x.out1).length, late: buys.filter(x => !x.out2) };

  // Krown's early Bitcoin buy, with the picks: the whole account, so the core and the picks share the money as they would live
  const krown = [];
  [['Bot settings (1% risk, next-open fills)', { risk: 0.01, exec: 'nextOpen' }], ['Plan settings (1.5% risk, signal close)', {}]].forEach(([set, o]) =>
    [['150-day core (now)', {}], ['Krown early buy + 150-day core', { coreRule: 'krownStochW' }]].forEach(([label, c]) => {
      const P = Object.assign({}, V11, o, c), a = run(P, S19), b = run(P, S22), y = Object.fromEntries(Object.entries(a.years).map(([k, v]) => [k, rd(v, 3)]));
      krown.push({ set, label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win, years: y, core2019: run(P, S19, end, false).final }); }));

  // three ideas from other traders, all at the bot's settings (1% risk, next-open fills, v1.2 sizing); the first row of each is v1.2 as it is now
  const BOT = { risk: 0.01, exec: 'nextOpen' }, row3 = (label, o) => { const P = Object.assign({}, V11, BOT, o), a = run(P, S19), b = run(P, S22);
    return { label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win, years: Object.fromEntries(Object.entries(a.years).map(([k, v]) => [k, rd(v, 3)])) }; };
  const NOW = 'v1.3 as now (breadth ≥ 40%)';
  const breadth = [[NOW, {}], ['No breadth filter (v1.2)', { breadth: 0 }], ['Breadth ≥ 50% (plus Bitcoin above its 200-day)', { breadth: 0.5 }],
    ['Breadth ≥ 60% (plus Bitcoin above its 200-day)', { breadth: 0.6 }], ['Breadth ≥ 50% instead of Bitcoin\'s 200-day', { breadth: 0.5, breadthOnly: true }]].map(([l, o]) => row3(l, o));
  const volCore = [[NOW, {}], ['Target 60% a year', { volTarget: 0.6 }], ['Target 80% a year', { volTarget: 0.8 }], ['Target 100% a year', { volTarget: 1.0 }]].map(([l, o]) => {
    const r = row3(l, o), P = Object.assign({}, V11, BOT, o), c19 = run(P, S19, end, false), c22 = run(P, S22, end, false);
    return Object.assign(r, { core2019: c19.final, coreDd2019: c19.dd, core2022: c22.final, coreDd2022: c22.dd }); });
  const pyramidT = [[NOW, {}], ['Add ½ every 1 ATR, up to 2 adds', { pyr: { step: 1, max: 2, size: 0.5 } }], ['Add 1× every 1 ATR, up to 2 adds', { pyr: { step: 1, max: 2, size: 1 } }],
    ['Add ½ every 2 ATR, up to 3 adds', { pyr: { step: 2, max: 3, size: 0.5 } }], ['Add 1× every 2 ATR, up to 3 adds', { pyr: { step: 2, max: 3, size: 1 } }]].map(([l, o]) => row3(l, o));

  const ethbtc = [[NOW, {}], ['Core in ETH while ETH/BTC is above its 150-day', { coreAsset: 150 }], ['Core in ETH while ETH/BTC is above its 100-day', { coreAsset: 100 }], ['Core in ETH while ETH/BTC is above its 50-day', { coreAsset: 50 }]].map(([l, o]) => {
    const r = row3(l, o), P = Object.assign({}, V11, BOT, o), c19 = run(P, S19, end, false), c22 = run(P, S22, end, false);
    return Object.assign(r, { core2019: c19.final, coreDd2019: c19.dd, core2022: c22.final, coreDd2022: c22.dd }); });
  const reclaim = [[NOW, {}], ['Breakout only, same code as the reclaim rows (control)', { early: 'b55' }], ['Breakout + deviation & reclaim', { early: 'b55reclaim' }], ['Deviation & reclaim only', { early: 'reclaim' }]].map(([l, o]) => row3(l, o));
  // dollar-cost averaging: $1,000 spread over 12 monthly Bitcoin buys from the start date, then held (no costs beyond 0.2% a buy)
  const dcaRun = from => { const B = M.btc, g0 = gOf(from) - G0, gEnd = gOf(end) - G0; let btc = 0, pk = 0, dd = 0;
    for (let m = 0; m < 12; m++) { const d = new Date((G0 + g0) * DAY); d.setUTCMonth(d.getUTCMonth() + m); const g = Math.round(d / DAY) - G0, bi = B.ff[g]; if (bi >= 0) btc += (1000 / 12) * (1 - RULES.cost) / B.d.c[bi]; }
    for (let g = g0; g <= gEnd; g++) { const bi = B.ff[g]; if (bi < 0) continue; const v = btc * B.d.c[bi]; pk = Math.max(pk, v); if (pk > 0) dd = Math.min(dd, v / pk - 1); }
    const bi = B.ff[gEnd]; return { final: Math.round(btc * B.d.c[bi]), dd: rd(dd, 3) }; };
  const d19 = dcaRun(S19), d22 = dcaRun(S22), dca = { s2019: d19.final, dd2019: d19.dd, s2022: d22.final, dd2022: d22.dd };

  // liquidity: picks or the core only while money is expanding (net liquidity over 13 weeks, stablecoins over 30 days)
  const LQ = [[NOW, {}], ['Picks only while net liquidity rises', { liqGate: 'net' }], ['Picks only while stablecoin supply rises', { liqGate: 'stable' }],
    ['Picks only while both rise', { liqGate: 'both' }], ['Core also needs net liquidity rising', { liqCore: 'net' }], ['Core also needs stablecoins rising', { liqCore: 'stable' }],
    ['Core may buy early (above 100-day) while both rise', { liqCore: 'loose' }]];
  const flips = a => { let n = 0, p = null; for (let g = gOf(S19) - G0; g < a.length; g++) { if (a[g] == null) continue; if (p != null && a[g] !== p) n++; p = a[g]; } return n; };
  const upShare = a => { let n = 0, u = 0; for (let g = gOf(S19) - G0; g < a.length; g++) if (a[g] != null) { n++; if (a[g]) u++; } return n ? rd(u / n, 3) : null; };
  const liquidity = { rows: LQ.map(([l, o]) => { const r = row3(l, o), P = Object.assign({}, V11, BOT, o); return o.liqCore ? Object.assign(r, { core2019: run(P, S19, end, false).final, core2022: run(P, S22, end, false).final }) : r; }),
    netFlips: flips(M.liq.netUp), stableFlips: flips(M.liq.stableUp), netUpShare: upShare(M.liq.netUp), stableUpShare: upShare(M.liq.stableUp) };

  return { gate, stops, coreTests, tp, early, funding, exec, tilt, earn, krown, breadth, volCore, pyramid: pyramidT, ethbtc, reclaim, dca, liquidity };
}

module.exports = { walkEarly, runExperiments };
