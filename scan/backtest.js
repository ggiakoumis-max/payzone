// Pay Zone stress test. Rebuilds the Rules v1.1 backtest from Binance daily candles, delisted coins included,
// and asks three questions a single backtest can't answer on its own:
//   1. Every year: did the coin picks add anything on top of the Bitcoin core, year by year?
//   2. Nearby settings: do slightly different settings (breakout 40/55/70 days, stop 3/3.5/4 x ATR) also work,
//      or does v1.1 only work because it was tuned to the past?
//   3. Tune, then test: pick the best setting using 2019-2022 only, then see how it did from 2023 on.
// The buy and sell rules come from engine/rules.js and the account from engine/account.js: the same code the daily scan
// and its live record use. Ideas tested against v1.1 every month live in scan/experiments.js.
// Run by .github/workflows/backtest.yml (manual, and monthly). Writes site/data/robust.json.
// BT_FAKE=1 runs on made-up prices (dev/fake.js) to test the code without internet; BT_FAKE_LAST=<day number> fixes
// the made-up market's last day (repeatable results) and BT_OUT=<file> writes the result elsewhere (used by dev/test.js).
'use strict';
const fs = require('fs'), path = require('path');
const { RULES, VERSION, DAY, indicators, walk, tierOf } = require('../engine/rules');
const { earnStages } = require('../engine/earn');
const { runAccount } = require('../engine/account');
const { walkEarly, runExperiments } = require('./experiments');
const { binanceFunding, fakeFunding, fundSeries } = require('./funding');
const { liquidityData, fakeLiquidity, liqSeries } = require('./liquidity');
const src = require('./sources');
const ROOT = path.join(__dirname, '..'), OUT = process.env.BT_OUT || path.join(ROOT, 'site', 'data', 'robust.json');
const STRAT = path.join(ROOT, 'site', 'data', 'strategy.json');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const G0 = Date.UTC(2017, 0, 1) / DAY;
const gOf = iso => Date.parse(iso + 'T00:00:00Z') / DAY;
const iso = g => new Date(g * DAY).toISOString().slice(0, 10);
const rd = (x, n = 4) => x == null || !isFinite(x) ? null : +(+x).toPrecision(n);

// the settings varied here; everything else comes from RULES
const V11 = { entryN: RULES.entryN, atrM: RULES.atrM, risk: RULES.risk, maxPicks: RULES.maxPicks, rs: true, pickTop: RULES.pickTop, maxRisk: RULES.maxRisk };
const FIX = { cost: RULES.cost, cashYield: 0.04 };

// ---------- coin list: every Binance USDT pair, including delisted ones ----------
const STABLE = new Set(('USDT USDC DAI USDS USDE USD1 USDG PYUSD RLUSD FDUSD TUSD USDP GUSD FRAX LUSD USDD USD0 EURC EURT BUSD PAX USDSB SUSD UST ' +
  'AEUR EURI XUSD BKRW BFUSD USDF USDTB USR DEUSD CRVUSD GHO PAXG XAUT EUR GBP AUD TRY BRL RUB NGN UAH BIDR IDRT BVND ZAR JPY ARS PLN RON MXN COP CZK').split(' '));
function excluded(base, all) {
  if (STABLE.has(base)) return true;
  if (/^(W|ST|WST|CB|WE|R|EZ|M|JITO|B|LS|OS)(BTC|ETH|SOL)$/.test(base) || base === 'BETH' || base === 'WBETH') return true; // wrapped / staked copies
  const m = base.match(/^(.+?)(UP|DOWN|BULL|BEAR)$/); if (m && base.length >= 5 && all.has(m[1])) return true; // leveraged tokens (BTCUP, ETHBEAR…)
  return false;
}
async function binanceMarket() {
  const pairs = await src.binancePairs(), bases = new Set(pairs.map(p => p.base));
  const list = pairs.filter(p => !excluded(p.base, bases));
  log('Binance USDT coins (incl. delisted):', list.length, '- downloading daily candles…');
  let done = 0; const now = Date.now();
  const got = await pool(list, 4, async c => {
    const k = (await src.binanceKlines(c.pair, { pages: 6, tries: 5 })).filter(x => x[6] < now);
    if (++done % 100 === 0) log(done, 'coins');
    return k.length >= 30 ? { sym: c.base, live: c.live, d: { t: k.map(x => Math.round(x[0] / DAY)), o: k.map(x => +x[1]), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]), v: k.map(x => +x[7]) } } : null;
  });
  const raw = got.filter(Boolean);
  log(`Got candles for ${raw.length} of ${list.length} coins (${list.filter(c => !c.live).length} of them delisted on Binance).`);
  return raw;
}
async function pool(items, n, fn) {
  let next = 0; const out = new Array(items.length);
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const k = next++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } await src.sleep(80); }
  }));
  return out;
}

// ---------- per-coin series on one shared calendar (indicators from engine/rules.js) ----------
function prepare(coins) {
  const lastG = Math.max(...coins.map(c => c.d.t[c.d.t.length - 1]));
  const W = lastG - G0 + 1;
  const btc = coins.find(c => c.sym === 'BTC'); if (!btc) throw new Error('no Bitcoin data');
  const btcAt = new Map(btc.d.t.map((t, i) => [t, btc.d.c[i]]));
  coins.forEach(c => {
    const d = c.d, N = d.c.length;
    // rules.js works on millisecond times; this file keeps day numbers
    const ind = indicators({ t: d.t.map(g => g * DAY), h: d.h, l: d.l, c: d.c }, t => btcAt.get(t / DAY), c.sym === 'BTC');
    c.ratio = d.t.map((t, i) => { const b = btcAt.get(t); return b ? d.c[i] / b : NaN; }); // price in Bitcoin, for the early-momentum test
    const qv = new Float64Array(N).fill(NaN); let sv = 0;
    for (let i = 0; i < N; i++) { sv += d.v[i]; if (i >= 30) sv -= d.v[i - 30]; if (i >= 29) qv[i] = sv / 30; }
    const idx = new Int32Array(W).fill(-1); d.t.forEach((t, i) => { if (t - G0 >= 0 && t - G0 < W) idx[t - G0] = i; });
    const ff = new Int32Array(W).fill(-1); { let k = -1; for (let g = 0; g < W; g++) { if (idx[g] >= 0) k = idx[g]; ff[g] = g + G0 > d.t[N - 1] ? -1 : k; } }
    Object.assign(c, { N, ind, sma: ind.sma.map(x => x == null ? NaN : x), sma150: ind.sma150.map(x => x == null ? NaN : x), qv, idx, ff,
      lastG: d.t[N - 1], delisted: !c.live && d.t[N - 1] < lastG - 3 });
  });
  // each day's 50 (and 100) most-traded coins, Bitcoin excluded from picks, needing 200 days of history
  const top50 = new Array(W), top100 = new Array(W);
  for (let g = 0; g < W; g++) {
    const a = [];
    coins.forEach((c, ci) => { const i = c.idx[g]; if (i >= RULES.trendN - 1 && isFinite(c.qv[i])) a.push([ci, c.qv[i]]); });
    a.sort((x, y) => y[1] - x[1]);
    top100[g] = a.slice(0, 100).map(x => x[0]);
    top50[g] = new Set(a.filter(x => coins[x[0]].sym !== 'BTC').slice(0, RULES.pickTop).map(x => x[0]));
  }
  // breadth: each day's share of the 50 most-traded coins closing above their own 200-day average (breadth test)
  const breadth = new Array(W).fill(null);
  for (let g = 0; g < W; g++) { let n = 0, up = 0; top50[g].forEach(ci => { const c = coins[ci], j = c.idx[g]; if (j >= 0 && isFinite(c.sma[j])) { n++; if (c.d.c[j] > c.sma[j]) up++; } }); if (n >= 10) breadth[g] = up / n; }
  // Bitcoin's 30-day swing, yearly (volatility test)
  const bc = btc.d.c, btcVol30 = bc.map((x, i) => { if (i < 30) return NaN; let s = 0, s2 = 0; for (let k = i - 29; k <= i; k++) { const r = Math.log(bc[k] / bc[k - 1]); s += r; s2 += r * r; } const m = s / 30; return Math.sqrt(Math.max(0, s2 / 30 - m * m) * 365); });
  return { coins, btc, W, lastG, top50, top100, breadth, btcVol30, btcEarn: earnStages(btc.d.c) }; // Earn recall stage for each Bitcoin day
}

// ---------- each coin's own trades under one setting (engine/rules.js) ----------
// Harsh execution (see the "exec" test): exec 'nextOpen' = a bot fills at the next day's open; 'nextClose' = a whole day late.
// miss = about 1 buy in 10 fails (fixed pattern, so runs repeat). The stop stays where the signal set it, so a worse fill means more risk.
const missed = (sym, ei) => { let h = ei; for (const ch of sym) h = (h * 31 + ch.charCodeAt(0)) % 1000003; return h % 10 === 0; };
function coinTrades(c, P) {
  const raw = P.early ? walkEarly(c, P, P.early) : walk(c.d, c.ind, Object.assign({}, RULES, { entryN: P.entryN, atrM: P.atrM }), P.rs).trades;
  const T = c.d.t, C = c.d.c, O = c.d.o, N = C.length;
  const fillAt = i => P.exec === 'nextClose' ? (i + 1 < N ? [T[i + 1], C[i + 1]] : null) : P.exec === 'nextOpen' ? (i + 1 < N ? [T[i + 1], O ? O[i + 1] : C[i]] : null) : [T[i], C[i]];
  const trades = [];
  raw.forEach(t => {
    if (P.miss && missed(c.sym, t.ei)) return;
    const f = fillAt(t.ei); if (!f) return;
    const stop = t.entry * (1 - t.risk), risk = (f[1] - stop) / f[1]; if (!(risk > 0)) return; // filled below the stop: no trade
    let xt = null, xp = null;
    if (t.xi != null) { const g = fillAt(t.xi) || [T[t.xi], C[t.xi]]; xt = g[0]; xp = g[1]; }
    trades.push({ ei: t.ei, entry: f[1], et: f[0], risk, xt, xp });
  });
  const out = trades.map(t => ({ et: t.et, ep: t.entry, risk: t.risk, xt: t.xt, xp: t.xp }));
  // a coin that was delisted while held: sold at its last price (usually after a collapse)
  const last = out[out.length - 1];
  if (last && last.xt == null && c.delisted) { last.xt = T[c.N - 1]; last.xp = C[c.N - 1]; last.delisted = true; }
  return out;
}

// ---------- the account, day by day (same accounting as the Live record in engine/scan.js) ----------
function simulate(M, tradesByCoin, P, from, to, withPicks) {
  const { coins, btc, top50, top100 } = M, cost = P.cost || FIX.cost;
  const g0 = Math.max(gOf(from), G0) - G0, g1 = Math.min(gOf(to), M.lastG) - G0;
  const byDay = new Map();
  if (withPicks) tradesByCoin.forEach((list, ci) => list.forEach(tr => { const g = tr.et - G0; if (g >= g0 && g <= g1 && tr.risk > 0 && tr.risk <= P.maxRisk) { if (!byDay.has(g)) byDay.set(g, []); byDay.get(g).push({ ci, tr }); } }));
  const close = (c, g) => { const i = c.ff[g]; return i >= 0 ? c.d.c[i] : null; };
  const btcAt = g => { const bi = btc.ff[g]; return bi < 0 ? null : { bi, bc: btc.d.c[bi] }; };
  const pct = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
  const s = runAccount(g1 - g0 + 1, {
    btcClose: i => { const b = btcAt(g0 + i); if (!b) return null; const ci = P.coreAsset ? coreIndex(M, P.coreAsset, cost) : null; return ci && isFinite(ci[g0 + i]) ? ci[g0 + i] : b.bc; },
    coreUp: i => { const { bi, bc } = btcAt(g0 + i); if (P.coreRule === 'krownStochW') return !!(M.krownUp || (M.krownUp = krownCoreUp(btc)))[bi];
      const up = isFinite(btc.sma150[bi]) && bc > btc.sma150[bi]; if (!P.liqCore) return up;
      // liquidity test: 'net' / 'stable' = the core also needs that liquidity rising; 'loose' = it may also hold Bitcoin above its 100-day while both rise
      const L = M.liq, g = g0 + i, n = L.netUp[g], s = L.stableUp[g];
      if (P.liqCore === 'net') return up && n !== false; if (P.liqCore === 'stable') return up && s !== false;
      const a100 = (M.btcSma100 || (M.btcSma100 = btc.d.c.map((x, k) => { if (k < 99) return NaN; let t = 0; for (let j = k - 99; j <= k; j++) t += btc.d.c[j]; return t / 100; })))[bi];
      return up || (n === true && s === true && bc > a100); },
    beforeExits: P.tp || P.pyr ? (st, i) => { if (P.tp) takeProfit(st, g0 + i, P, coins, cost); if (P.pyr) pyramid(st, g0 + i, P, coins, cost); } : null,
    // volatility test: share of the pot in Bitcoin = target yearly swing ÷ Bitcoin's 30-day swing (at most all of it)
    coreShare: P.volTarget ? i => { const b = btcAt(g0 + i); const v = b && M.btcVol30[b.bi]; return isFinite(v) && v > 0 ? Math.min(1, P.volTarget / v) : 1; } : null,
    // Earn test: 'recall' = only the share the Earn recall rule allows earns interest; 'none' = no interest; default = all of the cash
    cashShare: P.earn ? i => { if (P.earn === 'none') return 0; const b = btcAt(g0 + i); const e = b && M.btcEarn[b.bi]; return e ? e.share : 0; } : null,
    exitPrice: (p, i) => p.tr.xt != null && p.tr.xt - G0 <= g0 + i ? p.tr.xp : null,
    markPrice: (p, i) => close(coins[p.ci], g0 + i),
    record: (p, i, v) => ({ ret: P.tp ? (p.tpGot + v) / p.cost - 1 : P.pyr ? v / p.cost - 1 : p.tr.xp / p.tr.ep * (1 - cost) * (1 - cost) - 1, delisted: !!p.tr.delisted, under: p.under, cost: p.cost, gain: (p.tpGot || 0) + v - p.cost, tp: !!p.tpHit }),
    candidates: (i, st) => {
      const g = g0 + i, cand = byDay.get(g); if (!cand) return [];
      const { bi, bc } = btcAt(g);
      // when new picks are allowed (see the "gate" test): '200' = Bitcoin above its 200-day average (v1.1),
      // '150' = above its 150-day average, 'half' = always, at half size while Bitcoin is below its 200-day, 'none' = always
      const up200 = isFinite(btc.sma[bi]) && bc > btc.sma[bi], gate = P.gate || '200';
      const open = gate === '200' ? up200 : gate === '150' ? st.parked : true, size = gate === 'half' && !up200 ? 0.5 : 1;
      const fundOk = !(P.hot && M.f7 && isFinite(M.f7[g]) && M.f7[g] > P.hot); // no new picks while funding is overheated (funding test)
      // breadth test: share of the 50 most-traded coins above their own 200-day average; P.breadth = minimum share, P.breadthOnly = instead of Bitcoin's 200-day
      const bmin = P.breadth ?? RULES.breadthMin, breadthOk = !(bmin > 0) || (M.breadth[g] != null && M.breadth[g] >= bmin);
      // liquidity test: new picks only while that liquidity is rising (no data yet = allowed)
      const lq = M.liq, liqOk = !P.liqGate || ((P.liqGate === 'stable' || lq.netUp[g] !== false) && (P.liqGate === 'net' || lq.stableUp[g] !== false));
      if (P.breadthOnly ? !breadthOk || !fundOk || !liqOk : !open || !fundOk || !breadthOk || !liqOk) return [];
      const ms = [], vs = [];
      top100[g].forEach(ci => { const c = coins[ci], j = c.idx[g]; if (j >= 90) ms.push(c.d.c[j] / c.d.c[j - 90] - 1); if (j >= 0 && isFinite(c.sma[j])) vs.push(c.d.c[j] / c.sma[j] - 1); });
      return cand.filter(x => top50[g].has(x.ci)).map(x => { const c = coins[x.ci], j = c.idx[g];
        const mp = j >= 90 ? pct(ms, c.d.c[j] / c.d.c[j - 90] - 1) : 0, tilt = (P.tilt || RULES.tilt)[tierOf(mp)]; // sizing by strength (tilt test)
        return { key: x.ci, ci: x.ci, tr: x.tr, entry: x.tr.ep, risk: x.tr.risk, size: size * tilt, under: !up200, tpGot: 0, tpDone: [],
          sc: 0.6 * mp + 0.2 * pct(vs, c.d.c[j] / c.sma[j] - 1) }; }).sort((a, b) => b.sc - a.sc);
    }
  }, { cost, cashYield: FIX.cashYield, risk: P.risk, maxPicks: P.maxPicks, maxWeight: RULES.maxWeight });
  return summary(s.eq, s.closed, g0);
}
// ETH/BTC rotation (see the "ethbtc" test, after James Fickel's ETH-over-BTC view, made systematic and without leverage): the core
// holds ETH instead of BTC while the ETH/BTC ratio closes above its own n-day average, switching at a trade's cost. Returned as a
// price-like index per day number so the account can use it in place of Bitcoin's price; coreUp still follows Bitcoin's 150-day.
function coreIndex(M, n, cost) {
  const key = 'ci' + n; if (M[key]) return M[key];
  const eth = M.coins.find(c => c.sym === 'ETH'), b = M.btc, out = new Float64Array(M.W).fill(NaN);
  if (!eth) return (M[key] = null); // no ETH data: the core stays in Bitcoin
  const ratio = []; let lvl = 1, prevB = null, prevE = null, inEth = false, s = 0;
  for (let g = 0; g < M.W; g++) {
    const bi = b.ff[g], ei = eth.ff[g]; if (bi < 0) continue;
    const bc = b.d.c[bi], ec = ei >= 0 ? eth.d.c[ei] : null;
    if (prevB != null) lvl *= inEth && ec && prevE ? ec / prevE : bc / prevB;
    const r = ec ? ec / bc : NaN; ratio.push(r); s += isFinite(r) ? r : 0;
    if (ratio.length > n) { const o = ratio[ratio.length - 1 - n]; s -= isFinite(o) ? o : 0; }
    const want = ratio.length >= n && isFinite(r) && r > s / n;
    if (want !== inEth) { lvl *= 1 - cost; inEth = want; }
    out[g] = lvl; prevB = bc; prevE = ec;
  }
  return (M[key] = out);
}
// Turtle pyramiding (see the "pyramid" test): P.pyr = { step, max, size } adds `size` × the first amount each time a held pick closes
// another `step` × ATR above its entry, up to `max` adds, while the account has cash and the coin stays under the 40% cap.
// ATR at entry is taken from the stop distance (risk = 3.5 × ATR ÷ entry). Adds ride the same trailing-stop exit.
function pyramid(st, g, P, coins, cost) {
  let val = st.idle; st.pos.forEach(p => val += p.q * p.last);
  st.pos.forEach(p => {
    const c = coins[p.ci], i = c.idx[g]; if (i < 0 || g <= p.tr.et - G0 || (p.tr.xt != null && p.tr.xt - G0 <= g)) return;
    p.adds = p.adds || 0; p.cost0 = p.cost0 || p.cost; if (p.adds >= P.pyr.max) return;
    const atr = p.tr.ep * p.tr.risk / RULES.atrM, px = c.d.c[i];
    if (!(px >= p.tr.ep + (p.adds + 1) * P.pyr.step * atr)) return;
    const room = RULES.maxWeight * val - p.q * px, amt = Math.min(p.cost0 * P.pyr.size, st.idle, room); if (amt < 1) return;
    st.idle -= amt; let net = amt * (1 - cost); if (st.parked) net *= 1 - cost;
    p.q += net / px; p.cost += amt; p.adds++;
  });
}
// take profit (see the "tp" test): P.tp = [[R, share], ...] sells that share of the starting amount at entry × (1 + R × risk),
// on the first day after entry whose high reaches it (a resting limit order). Whatever is left follows the trailing stop as usual.
function takeProfit(st, g, P, coins, cost) {
  for (let k = st.pos.length - 1; k >= 0; k--) {
    const p = st.pos[k], c = coins[p.ci], i = c.idx[g];
    if (i < 0 || g <= p.tr.et - G0 || (p.tr.xt != null && p.tr.xt - G0 < g)) continue;
    P.tp.forEach(([R, share], j) => { if (p.tpDone[j] || p.q <= 0) return; const tgt = p.tr.ep * (1 + R * p.tr.risk);
      if (c.d.h[i] >= tgt) { const qs = Math.min(p.q, p.q0 * share); let v = qs * tgt * (1 - cost); if (st.parked) v *= 1 - cost; st.idle += v; p.tpGot += v; p.q -= qs; p.tpDone[j] = true; p.tpHit = true; } });
    if (p.q <= 1e-12) { st.closed.push({ ret: p.tpGot / p.cost - 1, delisted: false, under: p.under, cost: p.cost, gain: p.tpGot - p.cost, tp: true }); st.pos.splice(k, 1); }
  }
}
// ---------- the core on its own, with other switch rules ----------
// n = moving-average length, confirm = closes in a row on the new side before switching, mix = share of each coin (e.g. {BTC: 0.5, ETH: 0.5});
// each coin is held while its own close is above its own average and parked in cash (4% a year) otherwise. n 150, confirm 1, BTC only = the Bitcoin core.
// Weinstein stage-analysis versions (see coreTests): weekly = switch only on the weekly close (Sunday's daily close, UTC);
// wk30 = the average is the 30-week average of weekly closes; rise = only buy when the average is higher than it was `rise` days ago.
// Funding versions (see the "funding" test): hot = an annualised 7-day funding level; mode 'noBuy' = don't switch into Bitcoin while
// funding is above it, 'exit' = also go to cash while it is above it; neg = also hold Bitcoin early when funding turns negative and the
// price is back above its 50-day average (a washed-out market), until it closes below the 50-day.
// Eric Krown versions (see coreTests): krown 'rsiEma' = hold Bitcoin while daily RSI(14) is above both 50 and its own 9-day EMA
// (his RSI/EMA bull-bear read), cash otherwise; 'stochW' = the 150-day rule, plus an early buy when the weekly stochastic RSI
// crosses up from below 20 with the price above its 50-day average, held until a close below the 50-day.
function krownSeries(C, T) {
  const N = C.length, rsi = new Float64Array(N).fill(NaN), ema = new Float64Array(N).fill(NaN), stochUp = new Uint8Array(N);
  const wilder = (A, n) => { const out = new Float64Array(A.length).fill(NaN); let g = 0, l = 0;
    for (let i = 1; i < A.length; i++) { const d = A[i] - A[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
      if (i <= n) { g += up / n; l += dn / n; if (i === n) out[i] = l ? 100 - 100 / (1 + g / l) : 100; }
      else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = l ? 100 - 100 / (1 + g / l) : 100; } } return out; };
  rsi.set(wilder(C, 14));
  const k = 2 / 10; for (let i = 0; i < N; i++) if (isFinite(rsi[i])) ema[i] = isFinite(ema[i - 1]) ? ema[i - 1] + k * (rsi[i] - ema[i - 1]) : rsi[i];
  // weekly closes (the Sunday daily close, UTC), stochastic RSI 14/14, %K and %D smoothed over 3 weeks
  const wi = []; for (let i = 0; i < N; i++) if (T[i] % 7 === 3) wi.push(i);
  const wr = wilder(wi.map(i => C[i]), 14), st = wr.map((v, j) => { if (j < 27) return NaN; let lo = Infinity, hi = -Infinity; for (let q = j - 13; q <= j; q++) { lo = Math.min(lo, wr[q]); hi = Math.max(hi, wr[q]); } return hi > lo ? 100 * (v - lo) / (hi - lo) : 50; });
  const sma3 = A => A.map((v, j) => j >= 2 ? (A[j] + A[j - 1] + A[j - 2]) / 3 : NaN), K = sma3(st), D = sma3(K);
  for (let j = 1; j < wi.length; j++) if (K[j] > D[j] && K[j - 1] <= D[j - 1] && D[j - 1] < 20) stochUp[wi[j]] = 1;
  return { rsi, ema, stochUp };
}
// The Krown early-buy core as a day-by-day yes/no for Bitcoin (same logic as coreOnly's 'stochW'), so the full account
// with picks can use it (see the "krown" test): above the 150-day average, or an early buy after a weekly stochastic RSI
// cross up from below 20 with the price above its 50-day average, held until a close below the 50-day.
function krownCoreUp(c) {
  const C = c.d.c, N = C.length, kr = krownSeries(C, c.d.t), up = new Uint8Array(N); let s50 = 0, early = false;
  for (let i = 0; i < N; i++) {
    s50 += C[i]; if (i >= 50) s50 -= C[i - 50]; const a50 = i >= 49 ? s50 / 50 : NaN, above = isFinite(c.sma150[i]) && C[i] > c.sma150[i];
    if (!above && kr.stochUp[i] && C[i] > a50) early = true;
    if (early && !(C[i] > a50)) early = false;
    up[i] = above || early ? 1 : 0;
    if (above) early = false;
  }
  return up;
}
function coreOnly(M, from, to, { n = 150, confirm = 1, mix = { BTC: 1 }, weekly = false, wk30 = false, rise = 0, hot = 0, mode = 'noBuy', neg = false, costX = 0, krown = '' } = {}) {
  const g0 = Math.max(gOf(from), G0) - G0, g1 = Math.min(gOf(to), M.lastG) - G0, cost = costX || FIX.cost;
  const legs = Object.entries(mix).map(([sym, w]) => {
    const c = M.coins.find(x => x.sym === sym); if (!c) throw new Error('no data for ' + sym);
    const C = c.d.c, avg = new Float64Array(C.length).fill(NaN); let s = 0;
    if (wk30) { const wk = []; let last = NaN; for (let i = 0; i < C.length; i++) { if (c.d.t[i] % 7 === 3) { wk.push(C[i]); if (wk.length > 30) wk.shift(); if (wk.length === 30) last = wk.reduce((a, x) => a + x) / 30; } avg[i] = last; } }
    else for (let i = 0; i < C.length; i++) { s += C[i]; if (i >= n) s -= C[i - n]; if (i >= n - 1) avg[i] = s / n; }
    const a50 = new Float64Array(C.length).fill(NaN); { let t = 0; for (let i = 0; i < C.length; i++) { t += C[i]; if (i >= 50) t -= C[i - 50]; if (i >= 49) a50[i] = t / 50; } }
    return { c, avg, a50, kr: krown ? krownSeries(C, c.d.t) : null, v: 1000 * w, held: false, prev: null, streak: 0, switches: 0, early: false };
  });
  const eq = [];
  for (let g = g0; g <= g1; g++) {
    let tot = 0;
    legs.forEach(L => {
      const i = L.c.ff[g];
      if (i >= 0) {
        const px = L.c.d.c[i];
        if (L.held && L.prev) L.v *= px / L.prev; else if (!L.held) L.v *= 1 + FIX.cashYield / 365;
        L.prev = px;
        const rising = !rise || (i >= rise && L.avg[i] > L.avg[i - rise]);
        let up = isFinite(L.avg[i]) && px > L.avg[i] && (L.held || rising);
        if (weekly && L.c.d.t[i] % 7 !== 3) up = L.held; // between weekly closes: no change
        const f = M.f7 ? M.f7[g] : NaN;
        if (hot && isFinite(f) && f > hot && (mode === 'exit' || !L.held)) up = false;
        if (neg) { if (!up && isFinite(f) && f < 0 && px > L.a50[i]) L.early = true; if (L.early && !(px > L.a50[i])) L.early = false; if (L.early) up = true; if (isFinite(L.avg[i]) && px > L.avg[i]) L.early = false; }
        if (krown === 'rsiEma') up = L.kr.rsi[i] > 50 && L.kr.rsi[i] > L.kr.ema[i];
        if (krown === 'stochW') { if (!up && L.kr.stochUp[i] && px > L.a50[i]) L.early = true; if (L.early && !(px > L.a50[i])) L.early = false; if (L.early) up = true; if (isFinite(L.avg[i]) && px > L.avg[i]) L.early = false; }
        L.streak = up !== L.held ? L.streak + 1 : 0;
        if (L.streak >= confirm) { L.v *= 1 - cost; L.held = up; L.streak = 0; L.switches++; }
      } else if (!L.held) L.v *= 1 + FIX.cashYield / 365;
      tot += L.v;
    });
    eq.push(tot);
  }
  const r = summary(eq, [], g0); r.switches = legs.reduce((a, L) => a + L.switches, 0); return r;
}
function btcHold(M, from, to) {
  const g0 = Math.max(gOf(from), G0) - G0, g1 = Math.min(gOf(to), M.lastG) - G0, eq = []; let first = null;
  for (let g = g0; g <= g1; g++) { const i = M.btc.ff[g]; const c = i >= 0 ? M.btc.d.c[i] : null; if (first == null && c) first = c; eq.push(c && first ? 1000 * c / first : 1000); }
  return summary(eq, [], g0);
}
// the picks bought while Bitcoin was below its 200-day average: how many, how often they won, average result, dollars made or lost
function underStats(closed) {
  const u = closed.filter(x => x.under), w = u.filter(x => x.ret > 0);
  return { trades: u.length, win: u.length ? rd(w.length / u.length, 3) : null, avg: u.length ? rd(u.reduce((a, x) => a + x.ret, 0) / u.length, 3) : null,
    best: u.length ? rd(Math.max(...u.map(x => x.ret)), 3) : null, worst: u.length ? rd(Math.min(...u.map(x => x.ret)), 3) : null,
    dollars: Math.round(u.reduce((a, x) => a + (x.gain || 0), 0)) };
}
function summary(eq, closed, g0) {
  let pk = 0, dd = 0; eq.forEach(v => { pk = Math.max(pk, v); dd = Math.min(dd, v / pk - 1); });
  const years = {}; let prev = 1000, yPrev = null;
  eq.forEach((v, k) => { const y = +iso(g0 + G0 + k).slice(0, 4); if (yPrev != null && y !== yPrev) { years[yPrev] = (eq[k - 1]) / prev - 1; prev = eq[k - 1]; } yPrev = y; });
  if (yPrev != null) years[yPrev] = eq[eq.length - 1] / prev - 1;
  const monthly = []; eq.forEach((v, k) => { const d = iso(g0 + G0 + k); if (d.endsWith('-01') || k === eq.length - 1) monthly.push([d, Math.round(v)]); });
  return { final: Math.round(eq[eq.length - 1]), dd: rd(dd, 3), trades: closed.length, win: closed.length ? rd(closed.filter(x => x.ret > 0).length / closed.length, 3) : null,
    delistedLosses: closed.filter(x => x.delisted).length, years, monthly, under: underStats(closed), tpHits: closed.filter(x => x.tp).length,
    avgRet: closed.length ? rd(closed.reduce((a, x) => a + x.ret, 0) / closed.length, 3) : null };
}

(async () => {
  const t0 = Date.now();
  const raw = process.env.BT_FAKE ? require('../dev/fake').fakeMarket({ last: process.env.BT_FAKE_LAST ? +process.env.BT_FAKE_LAST : undefined }) : await binanceMarket();
  if (process.env.BT_FAKE) log('Made-up market:', raw.length, 'coins');
  const M = prepare(raw);
  const FUND = process.env.BT_FAKE ? fakeFunding(M.btc) : await binanceFunding(); M.f7 = fundSeries(M, FUND);
  M.liq = liqSeries(M, process.env.BT_FAKE ? fakeLiquidity(M.btc) : await liquidityData()); // liquidity test
  const end = iso(M.lastG), now = new Date(M.lastG * DAY);
  log(`${M.coins.length} coins (${M.coins.filter(c => c.delisted).length} delisted), up to ${end}. Running the tests…`);

  const cache = new Map();
  const tradesFor = P => { const k = `${P.entryN}|${P.atrM}|${P.rs}|${P.early || ''}|${P.exec || ''}|${P.miss ? 1 : ''}`; if (!cache.has(k)) cache.set(k, M.coins.map(c => c.sym === 'BTC' ? [] : coinTrades(c, P))); return cache.get(k); };
  const run = (P, from, to = end, picks = true) => simulate(M, tradesFor(P), P, from, to, picks);
  const slim = r => ({ final: r.final, dd: r.dd, trades: r.trades, win: r.win, delistedLosses: r.delistedLosses });

  const S19 = '2019-01-01', S22 = '2022-01-01', A1 = '2022-12-31', B0 = '2023-01-01';
  const v11 = run(V11, S19), core = run(V11, S19, end, false), btc = btcHold(M, S19, end), noRS = run(Object.assign({}, V11, { rs: false }), S19);
  const v11b = run(V11, S22), coreb = run(V11, S22, end, false), btcb = btcHold(M, S22, end), noRSb = run(Object.assign({}, V11, { rs: false }), S22);

  // 1. every year
  const years = Object.keys(v11.years).map(y => ({ y: +y, partial: +y === now.getUTCFullYear(), v11: rd(v11.years[y], 3), core: rd(core.years[y], 3), btc: rd(btc.years[y], 3), noRS: rd(noRS.years[y], 3) }));
  years.forEach(r => r.added = rd(r.v11 - r.core, 3));
  const fullYears = years.filter(r => !r.partial), picksWon = fullYears.filter(r => r.added > 0.005).length;

  // 2. nearby settings
  const ENTRY = [40, 55, 70], STOPM = [3, 3.5, 4];
  const coreA = run(V11, S19, A1, false), coreB = run(V11, B0, end, false), btcA = btcHold(M, S19, A1), btcB = btcHold(M, B0, end);
  const cells = [];
  ENTRY.forEach(entryN => STOPM.forEach(atrM => {
    const P = Object.assign({}, V11, { entryN, atrM });
    const a = run(P, S19), b = run(P, S22), pa = run(P, S19, A1), pb = run(P, B0);
    cells.push({ entryN, atrM, v11: entryN === V11.entryN && atrM === V11.atrM, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, a: pa.final, b: pb.final, trades: a.trades, win: a.win });
  }));
  const beatBoth = cells.filter(c => c.s2019 > core.final && c.s2022 > coreb.final).length;

  // 3. tune on 2019-2022, test on 2023 on
  const best = cells.slice().sort((x, y) => y.a - x.a)[0], v11cell = cells.find(c => c.v11);
  const wf = { tuned: { entryN: best.entryN, atrM: best.atrM, a: best.a, b: best.b }, v11: { a: v11cell.a, b: v11cell.b }, core: { a: coreA.final, b: coreB.final }, btc: { a: btcA.final, b: btcB.final } };

  // sizing
  const sizing = [];
  [0.01, 0.015, 0.02].forEach(risk => [5, 8].forEach(maxPicks => { const P = Object.assign({}, V11, { risk, maxPicks }); const a = run(P, S19), b = run(P, S22);
    sizing.push({ risk, maxPicks, v11: risk === V11.risk && maxPicks === V11.maxPicks, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd }); }));

  // the experiments (scan/experiments.js): ideas tested against v1.1 every month
  const { gate, stops, coreTests, tp, early, funding, exec, tilt, earn, krown, breadth, volCore, pyramid: pyr, ethbtc, reclaim, dca, liquidity } = runExperiments({ M, run, tradesFor, coreOnly, V11, S19, S22, end, FUND });

  let ref = null; try { const s = JSON.parse(fs.readFileSync(STRAT, 'utf8')); const row = l => s.rows.find(r => r.label.startsWith(l));
    ref = { v11: { s2019: row('Pay Zone v1.1')?.s2019?.[0], s2022: row('Pay Zone v1.1')?.s2022?.[0] }, core: { s2019: row('Bitcoin core')?.s2019?.[0], s2022: row('Bitcoin core')?.s2022?.[0] } }; } catch (e) {}

  const out = {
    ranAt: new Date().toISOString(), fake: !!process.env.BT_FAKE, to: end, seconds: Math.round((Date.now() - t0) / 1000),
    coins: M.coins.length, delisted: M.coins.filter(c => c.delisted).length, rules: VERSION,
    warn: M.coins.filter(c => c.delisted).length < 60 && !process.env.BT_FAKE ? 'Few delisted coins could be downloaded, so this test may look better than reality.' : null,
    main: { s2019: { v11: slim(v11), core: slim(core), btc: slim(btc), noRS: slim(noRS) }, s2022: { v11: slim(v11b), core: slim(coreb), btc: slim(btcb), noRS: slim(noRSb) } },
    curve: { v11: v11.monthly, core: core.monthly, btc: btc.monthly },
    gate, stops, coreTests, tp, early, funding, exec, tilt, earn, krown, breadth, volCore, pyramid: pyr, ethbtc, reclaim, dca, liquidity, years, grid: { entry: ENTRY, stop: STOPM, cells, core: { s2019: core.final, s2022: coreb.final } }, wf, sizing, ref,
    verdict: { picksWon, fullYears: fullYears.length, beatBoth, cells: cells.length,
      tunedBeatV11: wf.tuned.b > wf.v11.b, v11BeatCoreB: wf.v11.b > wf.core.b }
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  log(`Done in ${out.seconds}s.`);
  gate.forEach(r => log(`Gate ${r.gate} at ${r.risk * 100}% risk: from 2019 $${r.s2019.final} (worst ${Math.round(r.s2019.dd * 100)}%), from 2022 $${r.s2022.final} (worst ${Math.round(r.s2022.dd * 100)}%); bought under the 200-day: ${r.s2019.under.trades} trades, win ${r.s2019.under.win}, avg ${r.s2019.under.avg}, $${r.s2019.under.dollars}`));
  tilt.forEach(r => log(`Sizing by strength, ${r.label}: from 2019 $${r.s2019} (worst ${Math.round(r.dd2019 * 100)}%), from 2022 $${r.s2022} (worst ${Math.round(r.dd2022 * 100)}%)`));
  [['Breadth', breadth], ['Volatility core', volCore], ['Pyramiding', pyr], ['ETH/BTC', ethbtc], ['Reclaim', reclaim], ['Liquidity', liquidity.rows]].forEach(([n, rows]) => rows.forEach(r => log(`${n}, ${r.label}: from 2019 $${r.s2019} (worst ${Math.round(r.dd2019 * 100)}%), from 2022 $${r.s2022} (worst ${Math.round(r.dd2022 * 100)}%)`)));
  krown.forEach(r => log(`Krown, ${r.set}, ${r.label}: from 2019 $${r.s2019} (worst ${Math.round(r.dd2019 * 100)}%), from 2022 $${r.s2022} (worst ${Math.round(r.dd2022 * 100)}%)`));
  earn.runs.forEach(r => log(`Earn, ${r.label}: with picks $${r.s2019} / $${r.s2022}, core only $${r.core2019} / $${r.core22}`));
  log(`Earn recall: cash out of Earn 2+ days before ${earn.ready2days} of ${earn.buys} core buys since 2019 (1+ day: ${earn.ready1day})`);
  log(`From 2019: Pay Zone $${v11.final} (worst fall ${Math.round(v11.dd * 100)}%), Bitcoin core $${core.final}, Bitcoin $${btc.final}`);
  log(`From 2022: Pay Zone $${v11b.final}, Bitcoin core $${coreb.final}, Bitcoin $${btcb.final}`);
  if (ref) log(`October table for comparison: Pay Zone $${ref.v11.s2019} / $${ref.v11.s2022}, Bitcoin core $${ref.core.s2019} / $${ref.core.s2022}`);
  log(`Picks added value in ${picksWon} of ${fullYears.length} full years. ${beatBoth} of ${cells.length} nearby settings beat the Bitcoin core from both 2019 and 2022.`);
  log(`Tuned on 2019-22 (breakout ${best.entryN}d, stop ${best.atrM}x) then 2023-on: $${best.b} vs v1.1 $${v11cell.b} vs Bitcoin core $${coreB.final}`);
})().catch(e => { console.error(e); process.exitCode = 1; });
