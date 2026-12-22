// Pay Zone stress test. Rebuilds the Rules v1.1 backtest from Binance daily candles, delisted coins included,
// and asks three questions a single backtest can't answer on its own:
//   1. Every year: did the coin picks add anything on top of the Bitcoin core, year by year?
//   2. Nearby settings: do slightly different settings (breakout 40/55/70 days, stop 3/3.5/4 x ATR) also work,
//      or does v1.1 only work because it was tuned to the past?
//   3. Tune, then test: pick the best setting using 2019-2022 only, then see how it did from 2023 on.
// The buy and sell rules come from engine/rules.js, the same code the daily scan uses.
// Run by .github/workflows/backtest.yml (manual, and monthly). Writes site/data/robust.json.
// BT_FAKE=1 runs on made-up prices (dev/fake.js) to test the code without internet; BT_FAKE_LAST=<day number> fixes
// the made-up market's last day (repeatable results) and BT_OUT=<file> writes the result elsewhere (used by dev/test.js).
'use strict';
const fs = require('fs'), path = require('path');
const { RULES, DAY, indicators, walk } = require('../engine/rules');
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
  return { coins, btc, W, lastG, top50, top100 };
}

// ---------- each coin's own trades under one setting (engine/rules.js) ----------
// Early-momentum entries (see the "early" test below). Same exit as v1.1 (3.5 x ATR trailing stop, parabolic lock); only the buy differs:
//   rsFirst: the coin's price in Bitcoin makes a 55-day high (it starts beating Bitcoin) while above its 200-day average, before any price breakout
//   volume:  a 20-day price breakout on a volume surge (3-day volume over 2x its 50-day average), above the 200-day, beating Bitcoin
//   ma50:    the price crosses above a rising 50-day average, above the 200-day, beating Bitcoin
//   b20:     a 20-day price breakout, above the 200-day, beating Bitcoin
function walkEarly(c, P, mode) {
  const d = c.d, ind = c.ind, N = d.c.length, C = d.c, H = d.h, V = d.v, R = c.ratio, trades = [];
  const m50 = new Float64Array(N).fill(NaN); { let s = 0; for (let i = 0; i < N; i++) { s += C[i]; if (i >= 50) s -= C[i - 50]; if (i >= 49) m50[i] = s / 50; } }
  const avgV = (i, n) => { let s = 0; for (let k = i - n + 1; k <= i; k++) s += V[k]; return s / n; };
  const hi = (A, i, n) => { let m = -Infinity; for (let k = i - n; k < i; k++) m = Math.max(m, A[k]); return m; };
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
    if (go) { const stop = C[i] - P.atrM * ind.atr[i]; pos = { peak: C[i], stop, m: P.atrM };
      trades.push({ ei: i, xi: null, entry: C[i], risk: (C[i] - stop) / C[i], exit: null }); }
  }
  return trades;
}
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
  let idle = 1000, parked = false, prevBc = null; const pos = [], eq = [], closed = [];
  for (let g = g0; g <= g1; g++) {
    const bi = btc.ff[g]; if (bi < 0) { eq.push(eq.length ? eq[eq.length - 1] : 1000); continue; }
    const bc = btc.d.c[bi];
    if (parked && prevBc) idle *= bc / prevBc; else if (!parked) idle *= 1 + FIX.cashYield / 365;
    prevBc = bc;
    const coreUp = isFinite(btc.sma150[bi]) && bc > btc.sma150[bi];
    if (coreUp !== parked) { idle *= 1 - cost; parked = coreUp; }
    // take profit (see the "tp" test below): P.tp = [[R, share], ...] sells that share of the starting amount at entry × (1 + R × risk),
    // on the first day after entry whose high reaches it (a resting limit order). Whatever is left follows the trailing stop as usual.
    if (P.tp) for (let k = pos.length - 1; k >= 0; k--) { const p = pos[k], c = coins[p.ci], i = c.idx[g];
      if (i < 0 || g <= p.tr.et - G0 || (p.tr.xt != null && p.tr.xt - G0 < g)) continue;
      P.tp.forEach(([R, share], j) => { if (p.tpDone[j] || p.q <= 0) return; const tgt = p.tr.ep * (1 + R * p.tr.risk);
        if (c.d.h[i] >= tgt) { const qs = Math.min(p.q, p.q0 * share); let v = qs * tgt * (1 - cost); if (parked) v *= 1 - cost; idle += v; p.tpGot += v; p.q -= qs; p.tpDone[j] = true; p.tpHit = true; } });
      if (p.q <= 1e-12) { closed.push({ ret: p.tpGot / p.cost - 1, delisted: false, under: p.under, cost: p.cost, gain: p.tpGot - p.cost, tp: true }); pos.splice(k, 1); } }
    for (let k = pos.length - 1; k >= 0; k--) { const p = pos[k];
      if (p.tr.xt != null && p.tr.xt - G0 <= g) { let v = p.q * p.tr.xp * (1 - cost); if (parked) v *= 1 - cost; idle += v;
        closed.push({ ret: P.tp ? (p.tpGot + v) / p.cost - 1 : p.tr.xp / p.tr.ep * (1 - cost) * (1 - cost) - 1, delisted: !!p.tr.delisted, under: p.under, cost: p.cost, gain: (p.tpGot || 0) + v - p.cost, tp: !!p.tpHit }); pos.splice(k, 1); } }
    let val = idle; pos.forEach(p => { const x = close(coins[p.ci], g); if (x != null) p.last = x; val += p.q * p.last; });
    const cand = byDay.get(g);
    // when new picks are allowed (see the "gate" test below): '200' = Bitcoin above its 200-day average (v1.1),
    // '150' = above its 150-day average, 'half' = always, at half size while Bitcoin is below its 200-day, 'none' = always
    const up200 = isFinite(btc.sma[bi]) && bc > btc.sma[bi], gate = P.gate || '200';
    const open = gate === '200' ? up200 : gate === '150' ? coreUp : true, size = gate === 'half' && !up200 ? 0.5 : 1;
    const fundOk = !(P.hot && M.f7 && isFinite(M.f7[g]) && M.f7[g] > P.hot); // no new picks while funding is overheated (funding test)
    if (cand && open && fundOk) {
      const ms = [], vs = [];
      top100[g].forEach(ci => { const c = coins[ci], i = c.idx[g]; if (i >= 90) ms.push(c.d.c[i] / c.d.c[i - 90] - 1); if (i >= 0 && isFinite(c.sma[i])) vs.push(c.d.c[i] / c.sma[i] - 1); });
      const pct = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
      cand.filter(x => top50[g].has(x.ci)).map(x => { const c = coins[x.ci], i = c.idx[g];
        x.sc = 0.6 * (i >= 90 ? pct(ms, c.d.c[i] / c.d.c[i - 90] - 1) : 0) + 0.2 * pct(vs, c.d.c[i] / c.sma[i] - 1); return x; })
        .sort((a, b) => b.sc - a.sc).forEach(x => {
          if (pos.length >= P.maxPicks || pos.some(p => p.ci === x.ci)) return;
          const amt = Math.min(val * Math.min(RULES.maxWeight, size * P.risk / x.tr.risk), idle); if (amt < 1) return;
          idle -= amt; let net = amt * (1 - cost); if (parked) net *= 1 - cost;
          pos.push({ ci: x.ci, tr: x.tr, q: net / x.tr.ep, q0: net / x.tr.ep, last: x.tr.ep, cost: amt, under: !up200, tpGot: 0, tpDone: [] });
        });
    }
    let v2 = idle; pos.forEach(p => v2 += p.q * p.last); eq.push(v2);
  }
  return summary(eq, closed, g0);
}
// ---------- the core on its own, with other switch rules ----------
// n = moving-average length, confirm = closes in a row on the new side before switching, mix = share of each coin (e.g. {BTC: 0.5, ETH: 0.5});
// each coin is held while its own close is above its own average and parked in cash (4% a year) otherwise. n 150, confirm 1, BTC only = the Bitcoin core.
// Weinstein stage-analysis versions (see coreTests): weekly = switch only on the weekly close (Sunday's daily close, UTC);
// wk30 = the average is the 30-week average of weekly closes; rise = only buy when the average is higher than it was `rise` days ago.
// Funding versions (see the "funding" test): hot = an annualised 7-day funding level; mode 'noBuy' = don't switch into Bitcoin while
// funding is above it, 'exit' = also go to cash while it is above it; neg = also hold Bitcoin early when funding turns negative and the
// price is back above its 50-day average (a washed-out market), until it closes below the 50-day.
function coreOnly(M, from, to, { n = 150, confirm = 1, mix = { BTC: 1 }, weekly = false, wk30 = false, rise = 0, hot = 0, mode = 'noBuy', neg = false, costX = 0 } = {}) {
  const g0 = Math.max(gOf(from), G0) - G0, g1 = Math.min(gOf(to), M.lastG) - G0, cost = costX || FIX.cost;
  const legs = Object.entries(mix).map(([sym, w]) => {
    const c = M.coins.find(x => x.sym === sym); if (!c) throw new Error('no data for ' + sym);
    const C = c.d.c, avg = new Float64Array(C.length).fill(NaN); let s = 0;
    if (wk30) { const wk = []; let last = NaN; for (let i = 0; i < C.length; i++) { if (c.d.t[i] % 7 === 3) { wk.push(C[i]); if (wk.length > 30) wk.shift(); if (wk.length === 30) last = wk.reduce((a, x) => a + x) / 30; } avg[i] = last; } }
    else for (let i = 0; i < C.length; i++) { s += C[i]; if (i >= n) s -= C[i - n]; if (i >= n - 1) avg[i] = s / n; }
    const a50 = new Float64Array(C.length).fill(NaN); { let t = 0; for (let i = 0; i < C.length; i++) { t += C[i]; if (i >= 50) t -= C[i - 50]; if (i >= 49) a50[i] = t / 50; } }
    return { c, avg, a50, v: 1000 * w, held: false, prev: null, streak: 0, switches: 0, early: false };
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
    ['Weinstein: 30-week average, weekly close, rising', { wk30: true, weekly: true, rise: 28 }]];
  CT.filter(([, o]) => Object.keys(o.mix || { BTC: 1 }).every(sym => M.coins.some(c => c.sym === sym))).forEach(([label, o]) => { const a = coreOnly(M, S19, end, o), b = coreOnly(M, S22, end, o);
    coreTests.push({ label, s2019: a.final, dd2019: a.dd, s2022: b.final, dd2022: b.dd, switches: a.switches, years: Object.fromEntries(Object.entries(a.years).map(([y, v]) => [y, rd(v, 3)])) }); });

  let ref = null; try { const s = JSON.parse(fs.readFileSync(STRAT, 'utf8')); const row = l => s.rows.find(r => r.label.startsWith(l));
    ref = { v11: { s2019: row('Pay Zone v1.1')?.s2019?.[0], s2022: row('Pay Zone v1.1')?.s2022?.[0] }, core: { s2019: row('Bitcoin core')?.s2019?.[0], s2022: row('Bitcoin core')?.s2022?.[0] } }; } catch (e) {}

  const out = {
    ranAt: new Date().toISOString(), fake: !!process.env.BT_FAKE, to: end, seconds: Math.round((Date.now() - t0) / 1000),
    coins: M.coins.length, delisted: M.coins.filter(c => c.delisted).length, rules: 'Pay Zone v1.1',
    warn: M.coins.filter(c => c.delisted).length < 60 && !process.env.BT_FAKE ? 'Few delisted coins could be downloaded, so this test may look better than reality.' : null,
    main: { s2019: { v11: slim(v11), core: slim(core), btc: slim(btc), noRS: slim(noRS) }, s2022: { v11: slim(v11b), core: slim(coreb), btc: slim(btcb), noRS: slim(noRSb) } },
    curve: { v11: v11.monthly, core: core.monthly, btc: btc.monthly },
    gate, stops, coreTests, tp, early, funding, exec, years, grid: { entry: ENTRY, stop: STOPM, cells, core: { s2019: core.final, s2022: coreb.final } }, wf, sizing, ref,
    verdict: { picksWon, fullYears: fullYears.length, beatBoth, cells: cells.length,
      tunedBeatV11: wf.tuned.b > wf.v11.b, v11BeatCoreB: wf.v11.b > wf.core.b }
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  log(`Done in ${out.seconds}s.`);
  gate.forEach(r => log(`Gate ${r.gate} at ${r.risk * 100}% risk: from 2019 $${r.s2019.final} (worst ${Math.round(r.s2019.dd * 100)}%), from 2022 $${r.s2022.final} (worst ${Math.round(r.s2022.dd * 100)}%); bought under the 200-day: ${r.s2019.under.trades} trades, win ${r.s2019.under.win}, avg ${r.s2019.under.avg}, $${r.s2019.under.dollars}`));
  log(`From 2019: Pay Zone $${v11.final} (worst fall ${Math.round(v11.dd * 100)}%), Bitcoin core $${core.final}, Bitcoin $${btc.final}`);
  log(`From 2022: Pay Zone $${v11b.final}, Bitcoin core $${coreb.final}, Bitcoin $${btcb.final}`);
  if (ref) log(`October table for comparison: Pay Zone $${ref.v11.s2019} / $${ref.v11.s2022}, Bitcoin core $${ref.core.s2019} / $${ref.core.s2022}`);
  log(`Picks added value in ${picksWon} of ${fullYears.length} full years. ${beatBoth} of ${cells.length} nearby settings beat the Bitcoin core from both 2019 and 2022.`);
  log(`Tuned on 2019-22 (breakout ${best.entryN}d, stop ${best.atrM}x) then 2023-on: $${best.b} vs v1.1 $${v11cell.b} vs Bitcoin core $${coreB.final}`);
})().catch(e => { console.error(e); process.exitCode = 1; });
