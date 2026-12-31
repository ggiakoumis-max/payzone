// Pay Zone Rules v1.5 (31 Dec 2026): the one copy of the trading rules.
// v1.2 = v1.1 plus sizing by strength: the strongest picks get 1.5x the risk, the weakest 0.5x (stress test, Dec 2026).
// v1.3 = v1.2 plus the breadth filter: no new picks unless 40% of the 50 most-traded coins are above their 200-day average.
// v1.4 = v1.3 with a calmer Bitcoin core: Bitcoin only while it closes above BOTH its 150-day and 50-day averages, and less of it the
// more its price swings (coreShare below).
// v1.5 = v1.4 with one light for everything: coin picks are bought and kept only while the core rule holds Bitcoin (light green). When it
// turns off they are all sold, and each needs a new breakout to be bought again. engine/account.js and engine/botsim.js apply it; walk() below
// still follows each coin on its own.
// Used by the daily scan (engine/scan.js) and the stress test (scan/backtest.js), so the two can never drift apart.
'use strict';

const RULES = Object.freeze({
  trendN: 200, // buy only above the 200-day average
  minDays: 201, // shortest price history: the 200-day average plus one day to act on. The same in the scan and the stress test
  entryN: 55, // ... on a close above the highest high of the previous 55 days
  atrN: 20, // average true range (Wilder) length
  atrM: 3.5, // trailing stop: best close since buying minus 3.5 x ATR
  paraX: 1, // parabolic lock: after +100% in 15 days ...
  paraM: 2, // ... the stop tightens to 2 x ATR
  rsN: 50, // beating Bitcoin: coin price in BTC above its own 50-day average
  coreN: 150, // Bitcoin core: hold Bitcoin only while it closes above its 150-day average ...
  coreFastN: 50, // ... and above its 50-day average
  coreVolN: 60, // how much: Bitcoin's yearly swing (volatility), measured over the last 60 days ...
  coreVol: 0.5, // ... full size up to a 50% swing, less above it (a 100% swing = half)
  safetyK: 2, // Binance safety stop-loss sits 2 x ATR below the exit stop
  cost: 0.002, // trading cost per side (fee + slippage)
  maxPicks: 8, // up to 8 picks ...
  risk: 0.015, // ... each sized so its stop loses 1.5% of the account (max 40% in one coin)
  maxWeight: 0.4,
  maxRisk: 0.35, // ignore setups whose stop is more than 35% away
  pickTop: 50, // picks only from the 50 most-traded coins (30-day volume)
  breadthMin: 0.4, // breadth filter: new picks only while at least 40% of those coins close above their 200-day average
  tilt: Object.freeze({ top: 1.5, upper: 1, lower: 0.5 }) // risk multiplier by momentum tier: strongest 20% of coins 1.5x, next 30% 1x, rest 0.5x ("tilt" test)
});

const VERSION = 'Pay Zone v1.5';
const SAME_SIGNALS = ['Pay Zone v1.4', VERSION]; // versions with the same buy and sell signals for each coin: a scan from any of them carries over its open positions and record
// Momentum tier of a pick: where its 90-day momentum ranks among the coins that day (0 = weakest, 1 = strongest)
const tierOf = p => (p >= 0.8 ? 'top' : p >= 0.5 ? 'upper' : 'lower');

const DAY = 864e5;

// The Bitcoin core after each close: the share (0 to 1) of the money not in picks to hold in Bitcoin.
// C: Bitcoin's daily closes, oldest first. Returns { sma50, vol, share }, one value per day (share 0 until there is enough history).
function coreShare(C, P = RULES) {
  const N = C.length,
    sma50 = Array(N).fill(null),
    vol = Array(N).fill(null),
    share = Array(N).fill(0),
    lr = C.map((x, i) => (i ? Math.log(x / C[i - 1]) : 0));
  let f = 0,
    s = 0;
  for (let i = 0; i < N; i++) {
    f += C[i];
    if (i >= P.coreFastN) f -= C[i - P.coreFastN];
    if (i >= P.coreFastN - 1) sma50[i] = f / P.coreFastN;
    s += C[i];
    if (i >= P.coreN) s -= C[i - P.coreN];
    if (i >= P.coreVolN) {
      const w = lr.slice(i - P.coreVolN + 1, i + 1),
        m = w.reduce((a, x) => a + x, 0) / P.coreVolN;
      vol[i] = Math.sqrt((w.reduce((a, x) => a + (x - m) ** 2, 0) / P.coreVolN) * 365);
    }
    if (i >= P.coreN - 1 && C[i] > s / P.coreN && C[i] > sma50[i])
      share[i] = vol[i] > 0 ? Math.min(1, P.coreVol / vol[i]) : 1;
  }
  return { sma50, vol, share };
}
// The market light: 'up' = above both averages (Bitcoin held) · 'choppy' = above only one · 'down' = below both (USDT)
const lightOf = (px, sma50, sma150) =>
  !(px > 0 && sma50 > 0 && sma150 > 0)
    ? null
    : px > sma50 && px > sma150
      ? 'up'
      : px > sma50 || px > sma150
        ? 'choppy'
        : 'down';

// Indicators for one coin. d = { t: [ms open times], h, l, c } (completed daily candles, oldest first).
// btcClose(t) returns Bitcoin's close for the same day, or undefined.
function indicators(d, btcClose, isBtc, P = RULES) {
  const N = d.c.length,
    C = d.c,
    H = d.h,
    L = d.l;
  const sma = Array(N).fill(null),
    sma150 = Array(N).fill(null),
    atr = Array(N).fill(null);
  let s = 0,
    s2 = 0;
  for (let i = 0; i < N; i++) {
    s += C[i];
    if (i >= P.trendN) s -= C[i - P.trendN];
    if (i >= P.trendN - 1) sma[i] = s / P.trendN;
    s2 += C[i];
    if (i >= P.coreN) s2 -= C[i - P.coreN];
    if (i >= P.coreN - 1) sma150[i] = s2 / P.coreN;
  }
  const tr = C.map((x, i) =>
    i ? Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1])) : H[i] - L[i]
  );
  let a = null;
  for (let i = 0; i < N; i++) {
    if (i === P.atrN - 1) a = tr.slice(0, P.atrN).reduce((x, y) => x + y) / P.atrN;
    else if (i >= P.atrN) a = (a * (P.atrN - 1) + tr[i]) / P.atrN;
    atr[i] = a;
  }
  // beating Bitcoin; a missing Bitcoin day restarts the 50-day window. Bitcoin itself always passes.
  const rsOk = Array(N).fill(!!isBtc),
    rsVs = Array(N).fill(null);
  if (!isBtc) {
    const q = [];
    let sum = 0;
    for (let i = 0; i < N; i++) {
      const b = btcClose(d.t[i]);
      if (!b) {
        q.length = 0;
        sum = 0;
        continue;
      }
      const r = C[i] / b;
      q.push(r);
      sum += r;
      if (q.length > P.rsN) sum -= q.shift();
      if (q.length === P.rsN) {
        rsVs[i] = r / (sum / P.rsN) - 1;
        rsOk[i] = rsVs[i] > 0;
      }
    }
  }
  return { sma, sma150, atr, rsOk, rsVs };
}

// Walk one coin's history through the buy and sell rules.
// Returns every trade { ei, xi, entry, risk, peak, exit } (xi/exit null while open) and the open position, if any.
// useRS false = the same rules without the beat-Bitcoin filter (for comparisons).
function walk(d, ind, P = RULES, useRS = true) {
  const N = d.c.length,
    C = d.c,
    H = d.h;
  const trades = [];
  let pos = null;
  for (let i = P.trendN; i < N; i++) {
    let hh = -Infinity;
    for (let k = i - P.entryN; k < i; k++) hh = Math.max(hh, H[k]);
    if (pos) {
      pos.peak = Math.max(pos.peak, C[i]);
      if (P.paraX && i >= 15 && C[i] / C[i - 15] >= 1 + P.paraX) pos.m = P.paraM;
      pos.stop = Math.max(pos.stop, pos.peak - pos.m * ind.atr[i]);
      trades[trades.length - 1].sp.push(pos.stop); // the stop after each close (the bot dry run places its Binance safety stop from it)
      if (C[i] < pos.stop) {
        const t = trades[trades.length - 1];
        t.xi = i;
        t.exit = C[i];
        t.peak = pos.peak;
        pos = null;
      }
    } else if (C[i] > ind.sma[i] && C[i] > hh && (!useRS || ind.rsOk[i])) {
      const stop = C[i] - P.atrM * ind.atr[i];
      pos = { ei: i, entry: C[i], peak: C[i], stop, m: P.atrM };
      trades.push({ ei: i, xi: null, entry: C[i], risk: (C[i] - stop) / C[i], peak: C[i], exit: null, sp: [stop] });
    }
  }
  if (pos) trades[trades.length - 1].peak = pos.peak;
  return { trades, open: pos };
}

module.exports = { RULES, VERSION, SAME_SIGNALS, coreShare, lightOf, tierOf, DAY, indicators, walk };
