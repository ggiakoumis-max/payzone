// Pay Zone stress test: the checks behind the rules in use. Each is run from 2019 and from 2022 against the current
// rules (engine/rules.js), so a rule only stays if it still wins in both periods. Called by scan/backtest.js, which owns
// the market data and the account (engine/account.js); results go into site/data/robust.json.
//   exec     harsh execution: bot fills at the next open, a day late, slippage, missed buys (the bot's own numbers)
//   tilt     sizing picks by signal strength (momentum tier), at the bot's settings: adopted in v1.2
//   breadth  new picks only while enough of the 50 most-traded coins are above their 200-day average: adopted in v1.3
//   catchup  missed mornings: drop that day's buys, or buy the next morning if still within 5% of the signal (Dec 2026 test)
//   usdtDom  USDT dominance (USDT's share of the crypto market) as a liquidity signal for the core and the picks (Dec 2026 test)
//   pizzino  Jason & Michael Pizzino (TIA): 50-week average, weekly Gann swing, Fear & Greed for the core and the picks
//   daxx     Kyle Stagoll ("Daxx", Market Mastery): anchored VWAP for the core, weekly-style order-block retest entries for picks
//   earn     the Earn recall rule: interest given up vs cash ready for the 150-day buy (an Earn product can take 48 hours to redeem)
// Ideas tested and rejected (Krown, Weinstein, funding, take-profit, early entries, pyramiding, ETH/BTC, reclaim,
// liquidity, volatility core, DCA) are recorded with their results in the rulebook; their code was removed in Dec 2026.
'use strict';
const DAY = 864e5;
const gOf = iso => Date.parse(iso + 'T00:00:00Z') / DAY, G0 = Date.UTC(2017, 0, 1) / DAY;

function runExperiments({ M, run, tradesFor, BASE, S19, S22, end }) {
  const BOT = { risk: 0.01, exec: 'nextOpen' }; // the bot's settings: 1% risk a pick, filled at the next day's open
  const row = (label, o, extra) => { const P = Object.assign({}, BASE, o), a = run(P, S19), b = run(P, S22);
    return Object.assign({ label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, trades: a.trades, win: a.win }, extra); };

  // harsh execution: would a bot that trades for real keep the results? (picks at 1% risk; the core with higher costs)
  const EX = [['Backtest as now (fills at the signal close, 0.2% a trade)', {}], ['Bot fills at the next day\'s open', { exec: 'nextOpen' }],
    ['Bot a whole day late (next day\'s close)', { exec: 'nextClose' }], ['Next open + 0.3% a trade (slippage)', { exec: 'nextOpen', cost: 0.003 }],
    ['Next open + 0.3% + 1 in 10 buys missed', { exec: 'nextOpen', cost: 0.003, miss: true }], ['Everything harsh: a day late + 0.3% + 1 in 10 missed', { exec: 'nextClose', cost: 0.003, miss: true }]];
  const coreRow = (label, cost) => { const P = Object.assign({}, BASE, { cost }), a = run(P, S19, end, false), b = run(P, S22, end, false);
    return { label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd }; };
  const exec = { picks: EX.map(([label, o]) => row(label, Object.assign({ risk: 0.01 }, o))),
    core: [coreRow('Bitcoin core as now', undefined), coreRow('Bitcoin core, 0.3% a trade', 0.003), coreRow('Bitcoin core, 0.5% a trade', 0.005)] };

  // sizing by strength: risk multiplier by momentum tier (top = strongest 20% of coins that day, upper = next 30%, lower = the rest)
  const TILTS = [['Same size for every pick (v1.1)', { top: 1, upper: 1, lower: 1 }], ['Strong 1.25×, weak 0.75×', { top: 1.25, upper: 1.25, lower: 0.75 }],
    ['Top 1.25×, weak 0.75×', { top: 1.25, upper: 1, lower: 0.75 }], ['Top 1.5×, weak 0.5× (now)', { top: 1.5, upper: 1, lower: 0.5 }],
    ['Skip the weakest tier', { top: 1, upper: 1, lower: 0 }], ['Top 1.5× only', { top: 1.5, upper: 1, lower: 1 }]];
  const tilt = TILTS.map(([label, t]) => row(label, Object.assign({}, BOT, { tilt: t }), { tilt: t }));

  // breadth filter: share of the 50 most-traded coins above their own 200-day average needed for new picks
  const breadth = [['v1.3 as now (breadth ≥ 40%)', {}], ['No breadth filter (v1.2)', { breadth: 0 }], ['Breadth ≥ 50%', { breadth: 0.5 }],
    ['Breadth ≥ 60%', { breadth: 0.6 }]].map(([label, o]) => row(label, Object.assign({}, BOT, o)));

  // Earn recall: how much interest it gives up, and whether the cash was out of Earn in time for every core buy
  const st = M.btcEarn, B = M.btc, buys = [];
  for (let i = 1; i < st.length; i++) if (st[i] && st[i - 1] && st[i].stage === 'up' && st[i - 1].stage !== 'up' && B.d.t[i] >= gOf(S19))
    buys.push({ date: new Date(B.d.t[i] * DAY).toISOString().slice(0, 10), out1: !(st[i - 1].share > 0), out2: !(st[Math.max(0, i - 2)].share > 0) });
  const runs = [['All waiting cash at 4% (old assumption)', {}], ['Earn recall rule', { earn: 'recall' }], ['No Earn at all', { earn: 'none' }]].map(([label, o]) => {
    const P = Object.assign({}, BASE, BOT, o);
    return { label, s2019: run(P, S19).final, s2022: run(P, S22).final, core2019: run(P, S19, end, false).final, core22: run(P, S22, end, false).final }; });
  const earn = { runs, buys: buys.length, ready2days: buys.filter(x => x.out2).length, ready1day: buys.filter(x => x.out1).length, late: buys.filter(x => !x.out2) };

  // catch-up buys: the bot misses about 1 morning in 10 or in 20 (late or failed runs); compare dropping those buys with
  // buying the next morning while the price is within 5% of the signal. Every row at the bot's settings.
  const catchup = [['Bot never misses a morning (as now)', {}], ['Misses 1 morning in 20, buys dropped', { skip: 20 }], ['Misses 1 morning in 20, catch-up buys', { skip: 20, catchup: true }],
    ['Misses 1 morning in 10, buys dropped', { skip: 10 }], ['Misses 1 morning in 10, catch-up buys', { skip: 10, catchup: true }]].map(([label, o]) => row(label, Object.assign({}, BOT, o)));

  // USDT dominance: does its turn down (money moving from USDT back into crypto) beat the 150-day rule? Bot settings.
  // lead = for each Bitcoin 150-day buy signal since 2019, how many days earlier dominance had last turned down
  let usdtDom = { days: M.domDays || 0, note: 'no USDT dominance data this run' };
  if (M.dom50) {
    const NOW = 'v1.3 as now', coreToo = o => o.domCore;
    const rows = [[NOW, {}], ['Picks only while USDT dominance is falling (below its 50-day average)', { domGate: true }],
      ['Core buys early while dominance falls (50-day) and Bitcoin is above its 50-day', { domCore: 'early' }],
      ['Core buys early, dominance on its 100-day average', { domCore: 'early', domN: 100 }],
      ['Core leaves early while dominance rises (50-day)', { domCore: 'exit' }],
      ['Core: early buy and early exit (50-day)', { domCore: 'both' }],
      ['Early core buy + picks only while dominance falls', { domCore: 'early', domGate: true }]].map(([label, o]) => {
      const r = row(label, Object.assign({}, BOT, o));
      if (coreToo(o) || label === NOW) { const P = Object.assign({}, BASE, BOT, o); Object.assign(r, { core2019: run(P, S19, end, false).final, core2022: run(P, S22, end, false).final }); }
      return r; });
    const B = M.btc, D = M.dom50, leads = []; let falling = 0;
    for (let i = 1; i < B.d.c.length; i++) {
      const up = c => isFinite(B.sma150[c]) && B.d.c[c] > B.sma150[c];
      if (!(up(i) && !up(i - 1)) || B.d.t[i] < gOf(S19)) continue;
      const g = B.d.t[i] - G0; if (g < 0 || g >= M.W) continue;
      if (D.below[g] === true) falling++;
      let k = g; while (k > 0 && D.below[k] !== false) k--; // back to the last day dominance was still rising
      if (D.below[k] === false && k < g) leads.push(g - k);
    }
    leads.sort((a, b) => a - b);
    usdtDom = { days: M.domDays, rows, lead: { n: leads.length, median: leads.length ? leads[leads.length >> 1] : null, all: leads, fallingAtBuy: falling } };
  }

  // Daxx (Kyle Stagoll): anchored VWAP as the core's switch, and buying the order-block retest instead of the breakout
  const base = tradesFor(Object.assign({}, BASE, BOT)).reduce((a, l) => a + l.length, 0);
  const daxx = { rows: [['v1.3 as now', {}],
    ['Core: Bitcoin above its VWAP from the 365-day low (instead of the 150-day)', { vwCore: 'low' }],
    ['Core: above the 150-day AND the VWAP from the 365-day low', { vwCore: 'low&150' }],
    ['Core: above the 150-day OR the VWAP from the 365-day low', { vwCore: 'low|150' }],
    ['Core: Bitcoin above its VWAP from the last halving', { vwCore: 'halv' }],
    ['Core: above the 150-day AND the halving VWAP', { vwCore: 'halv&150' }],
    ['Picks: buy the order-block retest (top of block), within 10 days', { ob: { level: 'top', wait: 10 } }],
    ['Picks: buy the order-block retest (top of block), within 30 days', { ob: { level: 'top', wait: 30 } }],
    ['Picks: buy the order-block midpoint, within 30 days', { ob: { level: 'mid', wait: 30 } }]].map(([label, o]) => {
      const r = row(label, Object.assign({}, BOT, o)), P = Object.assign({}, BASE, BOT, o);
      if (o.vwCore || label === 'v1.3 as now') Object.assign(r, { core2019: run(P, S19, end, false).final, core2022: run(P, S22, end, false).final });
      if (o.ob) r.filled = Math.round(tradesFor(P).reduce((a, l) => a + l.length, 0) / base * 1000) / 1000;
      return r; }) };

  // Pizzino brothers: the 50-week average and the weekly Gann swing for the core; the Fear & Greed Index for both
  const pizzino = { fngDays: M.fngDays, rows: [['v1.3 as now', {}],
    ['Core: 50-week average instead of the 150-day (daily closes)', { pzCore: 'w50' }],
    ['Core: 50-week average, weekly closes only', { pzCore: 'w50wk' }],
    ['Core: weekly Gann swing up', { pzCore: 'gann' }],
    ['Core: 150-day AND weekly Gann swing up', { pzCore: 'gann&150' }],
    ['Picks: none while Fear & Greed is 80 or more (extreme greed)', { fngGate: 80 }],
    ['Core: early buy in extreme fear (15 or under) until neutral or the 150-day, 20% stop', { fngEarly: true }],
    ['Both Fear & Greed rules', { fngGate: 80, fngEarly: true }]].map(([label, o]) => {
      const r = row(label, Object.assign({}, BOT, o));
      if (o.pzCore || o.fngEarly || label === 'v1.3 as now') { const P = Object.assign({}, BASE, BOT, o); Object.assign(r, { core2019: run(P, S19, end, false).final, core2022: run(P, S22, end, false).final }); }
      return r; }) };

  return { exec, tilt, breadth, earn, catchup, usdtDom, daxx, pizzino };
}

module.exports = { runExperiments };
