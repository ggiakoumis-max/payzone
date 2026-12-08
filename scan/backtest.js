// Pay Zone stress test. Rebuilds the Rules v1.1 backtest from Binance daily candles, delisted coins included,
// and asks three questions the October 2026 table could not answer on its own:
//   1. Every year: did the coin picks add anything on top of the Bitcoin core, year by year?
//   2. Nearby settings: do slightly different settings (breakout 40/55/70 days, stop 3/3.5/4 x ATR) also work,
//      or does v1.1 only work because it was tuned to the past?
//   3. Tune, then test: pick the best setting using 2019-2022 only, then see how it did from 2023 on.
// Run by .github/workflows/backtest.yml (manual, and monthly). Writes site/data/robust.json.
// BT_FAKE=1 runs on made-up prices (for testing the code without internet).
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..'), OUT = path.join(ROOT, 'site', 'data', 'robust.json');
const STRAT = path.join(ROOT, 'site', 'data', 'strategy.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const DAY = 864e5, G0 = Date.UTC(2017, 0, 1) / DAY;
const gOf = iso => Date.parse(iso + 'T00:00:00Z') / DAY;
const iso = g => new Date(g * DAY).toISOString().slice(0, 10);
const rd = (x, n = 4) => x == null || !isFinite(x) ? null : +(+x).toPrecision(n);

// Pay Zone Rules v1.1 (must match engine/engine.js)
const V11 = { entryN: 55, atrM: 3.5, risk: 0.015, maxPicks: 8, rs: true, pickTop: 50, maxRisk: 0.35 };
const FIX = { trendN: 200, atrN: 20, rsN: 50, paraX: 1, paraM: 2, cost: 0.002, cashYield: 0.04, coreN: 150, filterN: 200 };

// ---------- coin list: every Binance USDT pair, including delisted ones ----------
const STABLE = new Set(('USDT USDC DAI USDS USDE USD1 USDG PYUSD RLUSD FDUSD TUSD USDP GUSD FRAX LUSD USDD USD0 EURC EURT BUSD PAX USDSB SUSD UST ' +
  'AEUR EURI XUSD BKRW BFUSD USDF USDTB USR DEUSD CRVUSD GHO PAXG XAUT EUR GBP AUD TRY BRL RUB NGN UAH BIDR IDRT BVND ZAR JPY ARS PLN RON MXN COP CZK').split(' '));
function excluded(base, all) {
  if (STABLE.has(base)) return true;
  if (/^(W|ST|WST|CB|WE|R|EZ|M|JITO|B|LS|OS)(BTC|ETH|SOL)$/.test(base) || base === 'BETH' || base === 'WBETH') return true; // wrapped / staked copies
  const m = base.match(/^(.+?)(UP|DOWN|BULL|BEAR)$/); if (m && base.length >= 5 && all.has(m[1])) return true; // leveraged tokens (BTCUP, ETHBEAR…)
  return false;
}

const HOST = 'https://data-api.binance.vision';
async function getJSON(url, tries = 5) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'payzone-stress/1.0' } });
      if (r.ok) return await r.json();
      last = new Error(r.status + ' ' + url.split('?')[0]); last.status = r.status;
      if (r.status === 429 || r.status === 418) { await sleep(65000); continue; } // rate limit: wait a minute
      if (r.status >= 400 && r.status < 500) throw last;
    } catch (e) { last = e; if (e.status && e.status !== 429 && e.status !== 418) throw e; }
    await sleep(2000 * (i + 1));
  }
  throw last;
}
async function binanceCoins() {
  const j = await getJSON(HOST + '/api/v3/exchangeInfo');
  const usdt = j.symbols.filter(s => s.quoteAsset === 'USDT');
  const bases = new Set(usdt.map(s => s.baseAsset));
  return usdt.filter(s => !excluded(s.baseAsset, bases)).map(s => ({ sym: s.baseAsset, pair: s.symbol, live: s.status === 'TRADING' }));
}
async function binanceKlines(pair) {
  let st = Date.UTC(2017, 0, 1), k = [];
  for (let n = 0; n < 6; n++) {
    const a = await getJSON(`${HOST}/api/v3/klines?symbol=${pair}&interval=1d&limit=1000&startTime=${st}`);
    if (!a.length) break; k = k.concat(a); if (a.length < 1000) break; st = a[a.length - 1][0] + DAY;
  }
  const now = Date.now(), seen = new Set();
  k = k.filter(x => x[6] < now && !seen.has(x[0]) && seen.add(x[0])).sort((a, b) => a[0] - b[0]);
  return { t: k.map(x => Math.round(x[0] / DAY)), h: k.map(x => +x[2]), l: k.map(x => +x[3]), c: k.map(x => +x[4]), v: k.map(x => +x[7]) };
}
async function pool(items, n, fn) {
  let next = 0; const out = new Array(items.length);
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const k = next++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } await sleep(80); }
  }));
  return out;
}

// made-up market for testing: random walks with trends, crashes and delistings
function fakeMarket() {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const last = Math.floor(Date.now() / DAY) - 1, coins = [];
  const btcRet = [];
  for (let g = G0; g <= last; g++) btcRet.push(0.0012 * Math.sin((g - G0) / 300) + 0.035 * gauss());
  for (let n = 0; n < 140; n++) {
    const sym = n === 0 ? 'BTC' : 'C' + n, start = n === 0 ? G0 : G0 + Math.floor(rnd() * 2200);
    const end = n > 0 && rnd() < 0.3 ? start + 300 + Math.floor(rnd() * 1500) : last;
    const beta = 0.6 + rnd() * 1.2, vol = n === 0 ? 0 : 0.03 + rnd() * 0.05, drift = (rnd() - 0.5) * 0.004;
    let p = n === 0 ? 1000 : 1 + rnd() * 50; const d = { t: [], h: [], l: [], c: [], v: [] };
    for (let g = start; g <= Math.min(end, last); g++) {
      const r = n === 0 ? btcRet[g - G0] : beta * btcRet[g - G0] + drift + vol * gauss() - (end < last && g > end - 60 ? 0.03 : 0);
      const o = p; p = Math.max(1e-6, p * Math.exp(r));
      d.t.push(g); d.c.push(p); d.h.push(Math.max(o, p) * (1 + Math.abs(gauss()) * 0.01)); d.l.push(Math.min(o, p) * (1 - Math.abs(gauss()) * 0.01));
      d.v.push((n === 0 ? 5e8 : 1e6 * (1 + rnd() * 50)) * p / (p + 1));
    }
    if (d.t.length) coins.push({ sym, live: end >= last, d });
  }
  return coins;
}

// ---------- per-coin series on one shared calendar ----------
function prepare(coins) {
  const lastG = Math.max(...coins.map(c => c.d.t[c.d.t.length - 1]));
  const W = lastG - G0 + 1;
  const btc = coins.find(c => c.sym === 'BTC'); if (!btc) throw new Error('no Bitcoin data');
  const btcAt = new Map(btc.d.t.map((t, i) => [t, btc.d.c[i]]));
  coins.forEach(c => {
    const d = c.d, N = d.c.length, C = d.c, H = d.h, L = d.l;
    const sma = new Float64Array(N).fill(NaN), sma150 = new Float64Array(N).fill(NaN), atr = new Float64Array(N).fill(NaN), qv = new Float64Array(N).fill(NaN);
    let s = 0, s1 = 0, sv = 0;
    for (let i = 0; i < N; i++) {
      s += C[i]; if (i >= FIX.trendN) s -= C[i - FIX.trendN]; if (i >= FIX.trendN - 1) sma[i] = s / FIX.trendN;
      s1 += C[i]; if (i >= FIX.coreN) s1 -= C[i - FIX.coreN]; if (i >= FIX.coreN - 1) sma150[i] = s1 / FIX.coreN;
      sv += d.v[i]; if (i >= 30) sv -= d.v[i - 30]; if (i >= 29) qv[i] = sv / 30;
    }
    let a = null;
    for (let i = 0; i < N; i++) {
      const tr = i ? Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1])) : H[i] - L[i];
      if (i < FIX.atrN - 1) { a = (a || 0) + tr; continue; }
      a = i === FIX.atrN - 1 ? (a + tr) / FIX.atrN : (a * (FIX.atrN - 1) + tr) / FIX.atrN; atr[i] = a;
    }
    // beating Bitcoin: coin price in Bitcoin above its own 50-day average (same reset rule as the engine)
    const rsOk = new Uint8Array(N).fill(c.sym === 'BTC' ? 1 : 0);
    if (c.sym !== 'BTC') { const q = []; let sum = 0;
      for (let i = 0; i < N; i++) { const b = btcAt.get(d.t[i]); if (!b) { q.length = 0; sum = 0; continue; }
        const r = C[i] / b; q.push(r); sum += r; if (q.length > FIX.rsN) sum -= q.shift(); if (q.length === FIX.rsN) rsOk[i] = r > sum / FIX.rsN ? 1 : 0; } }
    const idx = new Int32Array(W).fill(-1); d.t.forEach((t, i) => { if (t - G0 >= 0 && t - G0 < W) idx[t - G0] = i; });
    const ff = new Int32Array(W).fill(-1); { let k = -1; for (let g = 0; g < W; g++) { if (idx[g] >= 0) k = idx[g]; if (g + G0 > d.t[N - 1]) { ff[g] = -1; continue; } ff[g] = k; } }
    Object.assign(c, { N, sma, sma150, atr, qv, rsOk, idx, ff, lastG: d.t[N - 1], delisted: !c.live && d.t[N - 1] < lastG - 3 });
  });
  // each day's 50 (and 100) most-traded coins, Bitcoin excluded from picks, needing 200 days of history
  const top50 = new Array(W), top100 = new Array(W);
  for (let g = 0; g < W; g++) {
    const a = [];
    coins.forEach((c, ci) => { const i = c.idx[g]; if (i >= FIX.trendN - 1 && isFinite(c.qv[i])) a.push([ci, c.qv[i]]); });
    a.sort((x, y) => y[1] - x[1]);
    top100[g] = a.slice(0, 100).map(x => x[0]);
    top50[g] = new Set(a.filter(x => coins[x[0]].sym !== 'BTC').slice(0, V11.pickTop).map(x => x[0]));
  }
  return { coins, btc, W, lastG, top50, top100 };
}

// ---------- each coin's own trades under one setting (same logic as engine run()) ----------
function coinTrades(c, P, lastG) {
  const { N } = c, C = c.d.c, H = c.d.h, T = c.d.t, out = [];
  let inPos = false, m = P.atrM, entry = 0, peak = 0, stop = 0, risk = 0;
  for (let i = FIX.trendN; i < N; i++) {
    let hh = -Infinity; for (let k = i - P.entryN; k < i; k++) if (k >= 0) hh = Math.max(hh, H[k]);
    if (inPos) {
      peak = Math.max(peak, C[i]);
      if (FIX.paraX && i >= 15 && C[i] / C[i - 15] >= 1 + FIX.paraX) m = FIX.paraM;
      stop = Math.max(stop, peak - m * c.atr[i]);
      if (C[i] < stop) { inPos = false; out[out.length - 1].xt = T[i]; out[out.length - 1].xp = C[i]; }
    } else if (C[i] > c.sma[i] && C[i] > hh && (!P.rs || c.rsOk[i])) {
      inPos = true; m = P.atrM; entry = C[i]; peak = C[i]; stop = C[i] - P.atrM * c.atr[i]; risk = (entry - stop) / entry;
      out.push({ et: T[i], ep: C[i], risk, xt: null, xp: null });
    }
  }
  // a coin that was delisted while held: sold at its last price (usually after a collapse)
  if (inPos && c.delisted) { out[out.length - 1].xt = T[N - 1]; out[out.length - 1].xp = C[N - 1]; out[out.length - 1].delisted = true; }
  return out;
}

// ---------- the account, day by day (same rules as the Live record in the engine) ----------
function simulate(M, tradesByCoin, P, from, to, withPicks) {
  const { coins, btc, top50, top100 } = M, cost = FIX.cost;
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
    for (let k = pos.length - 1; k >= 0; k--) { const p = pos[k];
      if (p.tr.xt != null && p.tr.xt - G0 <= g) { let v = p.q * p.tr.xp * (1 - cost); if (parked) v *= 1 - cost; idle += v;
        closed.push({ ret: p.tr.xp / p.tr.ep * (1 - cost) * (1 - cost) - 1, delisted: !!p.tr.delisted }); pos.splice(k, 1); } }
    let val = idle; pos.forEach(p => { const x = close(coins[p.ci], g); if (x != null) p.last = x; val += p.q * p.last; });
    const cand = byDay.get(g);
    if (cand && isFinite(btc.sma[bi]) && bc > btc.sma[bi]) {
      const ms = [], vs = [];
      top100[g].forEach(ci => { const c = coins[ci], i = c.idx[g]; if (i >= 90) ms.push(c.d.c[i] / c.d.c[i - 90] - 1); if (i >= 0 && isFinite(c.sma[i])) vs.push(c.d.c[i] / c.sma[i] - 1); });
      const pct = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
      cand.filter(x => top50[g].has(x.ci)).map(x => { const c = coins[x.ci], i = c.idx[g];
        x.sc = 0.6 * (i >= 90 ? pct(ms, c.d.c[i] / c.d.c[i - 90] - 1) : 0) + 0.2 * pct(vs, c.d.c[i] / c.sma[i] - 1); return x; })
        .sort((a, b) => b.sc - a.sc).forEach(x => {
          if (pos.length >= P.maxPicks || pos.some(p => p.ci === x.ci)) return;
          const amt = Math.min(val * Math.min(0.4, P.risk / x.tr.risk), idle); if (amt < 1) return;
          idle -= amt; let net = amt * (1 - cost); if (parked) net *= 1 - cost;
          pos.push({ ci: x.ci, tr: x.tr, q: net / x.tr.ep, last: x.tr.ep, cost: amt });
        });
    }
    let v2 = idle; pos.forEach(p => v2 += p.q * p.last); eq.push(v2);
  }
  return summary(eq, closed, g0);
}
function btcHold(M, from, to) {
  const g0 = Math.max(gOf(from), G0) - G0, g1 = Math.min(gOf(to), M.lastG) - G0, eq = []; let first = null;
  for (let g = g0; g <= g1; g++) { const i = M.btc.ff[g]; const c = i >= 0 ? M.btc.d.c[i] : null; if (first == null && c) first = c; eq.push(c && first ? 1000 * c / first : 1000); }
  return summary(eq, [], g0);
}
function summary(eq, closed, g0) {
  let pk = 0, dd = 0; eq.forEach(v => { pk = Math.max(pk, v); dd = Math.min(dd, v / pk - 1); });
  const years = {}; let prev = 1000, yPrev = null;
  eq.forEach((v, k) => { const y = +iso(g0 + G0 + k).slice(0, 4); if (yPrev != null && y !== yPrev) { years[yPrev] = (eq[k - 1]) / prev - 1; prev = eq[k - 1]; } yPrev = y; });
  if (yPrev != null) years[yPrev] = eq[eq.length - 1] / prev - 1;
  const monthly = []; eq.forEach((v, k) => { const d = iso(g0 + G0 + k); if (d.endsWith('-01') || k === eq.length - 1) monthly.push([d, Math.round(v)]); });
  return { final: Math.round(eq[eq.length - 1]), dd: rd(dd, 3), trades: closed.length, win: closed.length ? rd(closed.filter(x => x.ret > 0).length / closed.length, 3) : null,
    delistedLosses: closed.filter(x => x.delisted).length, years, monthly };
}

(async () => {
  const t0 = Date.now();
  let raw;
  if (process.env.BT_FAKE) { raw = fakeMarket(); log('Made-up market:', raw.length, 'coins'); }
  else {
    const list = await binanceCoins();
    log('Binance USDT coins (incl. delisted):', list.length, '- downloading daily candles…');
    let done = 0;
    const got = await pool(list, 4, async c => { const d = await binanceKlines(c.pair); if (++done % 100 === 0) log(done, 'coins'); return d && d.t.length >= 30 ? { sym: c.sym, live: c.live, d } : null; });
    raw = got.filter(Boolean);
    log(`Got candles for ${raw.length} of ${list.length} coins (${list.filter(c => !c.live).length} of them delisted on Binance).`);
  }
  const M = prepare(raw);
  const end = iso(M.lastG), now = new Date(M.lastG * DAY);
  log(`${M.coins.length} coins (${M.coins.filter(c => c.delisted).length} delisted), up to ${end}. Running the tests…`);

  const cache = new Map();
  const tradesFor = P => { const k = `${P.entryN}|${P.atrM}|${P.rs}`; if (!cache.has(k)) cache.set(k, M.coins.map(c => c.sym === 'BTC' ? [] : coinTrades(c, P, M.lastG))); return cache.get(k); };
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

  let ref = null; try { const s = JSON.parse(fs.readFileSync(STRAT, 'utf8')); const row = l => s.rows.find(r => r.label.startsWith(l));
    ref = { v11: { s2019: row('Pay Zone v1.1')?.s2019?.[0], s2022: row('Pay Zone v1.1')?.s2022?.[0] }, core: { s2019: row('Bitcoin core')?.s2019?.[0], s2022: row('Bitcoin core')?.s2022?.[0] } }; } catch (e) {}

  const out = {
    ranAt: new Date().toISOString(), fake: !!process.env.BT_FAKE, to: end, seconds: Math.round((Date.now() - t0) / 1000),
    coins: M.coins.length, delisted: M.coins.filter(c => c.delisted).length, rules: 'Pay Zone v1.1',
    warn: M.coins.filter(c => c.delisted).length < 60 && !process.env.BT_FAKE ? 'Few delisted coins could be downloaded, so this test may look better than reality.' : null,
    main: { s2019: { v11: slim(v11), core: slim(core), btc: slim(btc), noRS: slim(noRS) }, s2022: { v11: slim(v11b), core: slim(coreb), btc: slim(btcb), noRS: slim(noRSb) } },
    curve: { v11: v11.monthly, core: core.monthly, btc: btc.monthly },
    years, grid: { entry: ENTRY, stop: STOPM, cells, core: { s2019: core.final, s2022: coreb.final } }, wf, sizing, ref,
    verdict: { picksWon, fullYears: fullYears.length, beatBoth, cells: cells.length,
      tunedBeatV11: wf.tuned.b > wf.v11.b, v11BeatCoreB: wf.v11.b > wf.core.b }
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  log(`Done in ${out.seconds}s.`);
  log(`From 2019: Pay Zone $${v11.final} (worst fall ${Math.round(v11.dd * 100)}%), Bitcoin core $${core.final}, Bitcoin $${btc.final}`);
  log(`From 2022: Pay Zone $${v11b.final}, Bitcoin core $${coreb.final}, Bitcoin $${btcb.final}`);
  if (ref) log(`October table for comparison: Pay Zone $${ref.v11.s2019} / $${ref.v11.s2022}, Bitcoin core $${ref.core.s2019} / $${ref.core.s2022}`);
  log(`Picks added value in ${picksWon} of ${fullYears.length} full years. ${beatBoth} of ${cells.length} nearby settings beat the Bitcoin core from both 2019 and 2022.`);
  log(`Tuned on 2019-22 (breakout ${best.entryN}d, stop ${best.atrM}x) then 2023-on: $${best.b} vs v1.1 $${v11cell.b} vs Bitcoin core $${coreB.final}`);
})().catch(e => { console.error(e); process.exitCode = 1; });
