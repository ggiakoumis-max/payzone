// Pay Zone daily scan (the rules in engine/rules.js). Pure calculation: the caller supplies the data sources.
//   scan(top, { list, bybit, klines }) -> the scan result written to site/data/scan.json
//   list(top)     -> coins by market cap [{ id, symbol, name, tags, market_cap_rank, market_cap, current_price,
//                     price_change_percentage_24h, price_change_percentage_7d_in_currency }]
//   bybit         -> array of coin symbols with a USDT spot pair on Bybit, or null if unknown
//   klines(sym)   -> Binance-format daily candles [openTime, open, high, low, close, vol, closeTime, quoteVol], or null
// History: v18 standalone runner; v19 (Dec 2026) shares engine/rules.js with the stress test and drops unused code paths.
'use strict';
const { RULES: P, VERSION, DAY, indicators, walk, tierOf } = require('./rules');
const { runAccount } = require('./account');
const { earnNow, earnStages } = require('./earn');
const { DEFAULTS: BOT } = require('../autotrade/plan'); // the auto-trader's own settings: the bot dry run follows them exactly
const CASH_YIELD = 0.04; // interest on the cash side (USDT in Bybit Earn), a year

const ENGINE = 19;
const LIVE0 = Date.UTC(2026, 9, 1); // Live record start: a model $1,000 on these rules from 1 Oct 2026
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rd = (x, n = 4) => x == null ? null : +(+x).toPrecision(n);
const day = t => new Date(t).toISOString().slice(0, 10);

// Left out of the universe: stablecoins, wrapped/staked/bridged copies, tokenised gold and similar
const STABLE = new Set('USDT USDC DAI USDS USDE USD1 USDG PYUSD RLUSD USYC USDY BUIDL FDUSD TUSD USDP GUSD FRAX LUSD USDD USD0 USDX EURC EURT SUSDE SUSDS BFUSD USDF USDTB USR DEUSD CRVUSD GHO USDB USDL USTB OUSG USX'.split(' '));
const BADNAME = /wrapped|staked|bridged|restaked|liquid stak|tokeni[sz]ed|treasur|heloc|gold|stable|\busd\b|dollar|euro|mapped|binance-peg|ondo us|\beur/i;
const excluded = c => STABLE.has(c.symbol.toUpperCase()) || BADNAME.test(c.name) || (c.tags || []).includes('stablecoin') ||
  (Math.abs((c.current_price || 0) - 1) < 0.03 && Math.abs(c.price_change_percentage_24h || 0) < 1) ||
  /^(W|ST|WST|CB|WE|R|EZ|M|JITO|B|LS|OS)?(BTC|ETH|SOL)$/.test(c.symbol.toUpperCase()) && !['BTC', 'ETH', 'SOL'].includes(c.symbol.toUpperCase());

// Daily candles for one coin, or the reason there are none
async function history(c, klines) {
  let k = null;
  try { k = await klines(c.symbol.toUpperCase()); } catch { k = null; }
  if (!Array.isArray(k) || !k.length) return { why: 'not on Binance' };
  const now = Date.now(), done = k.filter(x => x[6] < now); // completed candles only
  // the same ticker can be a different coin on Binance: require the price within 10% of the market-cap list
  if (Math.abs(+k[k.length - 1][4] / c.current_price - 1) >= 0.1) return { why: 'different coin on Binance' };
  if (done.length < 220) return { why: 'less than 220 days of history' };
  return { src: 'binance', t: done.map(x => x[0]), o: done.map(x => +x[1]), h: done.map(x => +x[2]), l: done.map(x => +x[3]), c: done.map(x => +x[4]), v: done.map(x => +x[7]) };
}

// The rules applied to one coin: today's status, levels and its full trade record
function run(d, btcMap, isBtc, noRS) {
  const N = d.c.length, C = d.c, H = d.h;
  if (N < P.trendN + 20) return null;
  const ind = indicators(d, t => btcMap && btcMap.get(Math.floor(t / DAY)), isBtc || !!noRS);
  if (!isBtc && !btcMap && !noRS) ind.rsOk.fill(false);
  const { trades, open } = walk(d, ind, P, true);
  const { sma, sma150, atr, rsOk, rsVs } = ind;
  const S = P.trendN, i = N - 1, px = C[i];

  // system equity on this coin alone (backtest column), same order of operations as before v19
  const entryAt = new Set(), exitAt = new Set();
  trades.forEach(t => { entryAt.add(t.ei); if (t.xi != null) exitAt.add(t.xi); });
  let eq = 1, pk = 1, mdd = 0, held = false;
  for (let k = S; k < N; k++) {
    if (held) eq *= C[k] / C[k - 1];
    if (exitAt.has(k)) { eq *= 1 - P.cost; held = false; }
    else if (entryAt.has(k)) { eq *= 1 - P.cost; held = true; }
    pk = Math.max(pk, eq); mdd = Math.min(mdd, eq / pk - 1);
  }
  const closed = trades.filter(t => t.xi != null);
  const wins = closed.filter(t => t.exit > t.entry).length;
  const tl = closed.map(t => ({ t: d.t[t.ei], risk: t.risk, ret: (t.exit / t.entry) * (1 - P.cost) * (1 - P.cost) - 1, mfe: t.peak / t.entry - 1 }));
  // sf: the Bybit safety stop resting through each day of the trade (set after the previous close), for the bot dry run
  const safeBy = t => { const o = {}; (t.sp || []).forEach((st, k) => { const j = t.ei + k; if (j + 1 < N && d.t[j + 1] >= LIVE0) o[d.t[j + 1]] = st - P.safetyK * atr[j]; }); return o; };
  const trs = trades.map(t => ({ et: d.t[t.ei], ep: t.entry, risk: t.risk, xt: t.xi != null ? d.t[t.xi] : null, xp: t.xi != null ? t.exit : null, sf: safeBy(t) }));
  const last = trades[trades.length - 1];
  const lastSigI = last ? (last.xi != null ? last.xi : last.ei) : -1;
  const lastExit = closed[closed.length - 1];
  const fresh = lastSigI === i;
  const sellNow = fresh && last && last.xi === i;
  let nextHH = -Infinity;
  for (let k = i - P.entryN + 1; k <= i; k++) nextHH = Math.max(nextHH, H[k]);
  const stopNow = open ? open.stop : null; // walk() already ratcheted it with today's close and ATR
  return {
    asOf: day(d.t[i]), px, days: N,
    trend: px > sma[i], vs200: px / sma[i] - 1,
    status: open ? (fresh ? 'buy' : 'in') : (sellNow ? 'sell' : 'out'),
    sellRet: sellNow ? last.exit / last.entry - 1 : null,
    entryDate: open ? day(d.t[open.ei]) : null, entryPx: open ? open.entry : null,
    stop: stopNow, tight: !!open && open.m !== P.atrM,
    safety: open ? stopNow - P.safetyK * atr[i] : null, // Bybit stop-loss: safety net below the close-based stop
    rs: rsOk[i], rsVs: rsVs[i], lastExit: lastExit ? day(d.t[lastExit.xi]) : null, lastExitRet: lastExit ? lastExit.exit / lastExit.entry - 1 : null,
    trigger: open ? null : nextHH,          // a close above this (and above the 200-day, beating Bitcoin) = buy
    sma200: sma[i], sma150: sma150[i],
    atrPct: atr[i] / px,
    mom90: N > 90 ? px / C[i - 90] - 1 : null,
    atrNow: atr[i], barsIn: open ? i - open.ei : null, tl,
    trs: trs.filter(x => x.et >= LIVE0 - DAY * 400 && (x.xt == null || x.xt >= LIVE0)),
    qv30: d.v ? d.v.slice(-30).reduce((a, b) => a + b, 0) / Math.min(30, d.v.length) : null,
    rec: (() => { const o = { t: [], o: [], l: [], c: [], s150: [], s200: [], m90: [], v200: [] }; for (let k = 0; k < N; k++) if (d.t[k] >= LIVE0) { o.t.push(d.t[k]); o.o.push(d.o ? d.o[k] : (k ? C[k - 1] : C[k])); o.l.push(d.l ? d.l[k] : null); o.c.push(C[k]); o.s150.push(sma150[k]); o.s200.push(sma[k]); o.m90.push(k >= 90 ? C[k] / C[k - 90] - 1 : null); o.v200.push(C[k] / sma[k] - 1); } return o; })(),
    momT: C.map((x, k) => k >= 90 ? [d.t[k], x / C[k - 90] - 1] : null).filter(Boolean),
    bt: { from: day(d.t[S]), sys: eq, hold: px / C[S], dd: mdd, trades: closed.length, win: closed.length ? wins / closed.length : null }
  };
}

// How past signals worked out, pooled
function summarise(a) {
  if (!a.length) return { n: 0 };
  const w = a.filter(x => x.ret > 0), l = a.filter(x => x.ret <= 0);
  const avg = v => v.length ? v.reduce((s, x) => s + x.ret, 0) / v.length : null;
  const reach = k => a.filter(x => x.mfe >= k * x.risk).length / a.length;
  return { n: a.length, win: rd(w.length / a.length, 3), r1: rd(reach(1), 3), r2: rd(reach(2), 3), r3: rd(reach(3), 3),
    avgWin: rd(avg(w), 3), avgLoss: rd(avg(l), 3), avgRet: rd(avg(a), 3) };
}

// Live record: a model $1,000 following the rules from LIVE0, replayed from today's data. The money rules are in
// engine/account.js (shared with the stress test). The bot dry run below is deliberately separate: it fills orders a day
// later, at the next open, to show what a real bot would get.
function liveRecord(rows, btcMap) {
  const btc = rows.find(r => r.sym === 'BTC'); if (!btc || !btc.rec.t.length) return null;
  const days = btc.rec.t, cost = P.cost, risk = P.risk;
  const elig = rows.filter(r => r.pickable);
  elig.forEach(r => { try { const r2 = run(r._d, btcMap, false, true); r.trsNoRS = r2 ? r2.trs : []; } catch { r.trsNoRS = []; } });
  const pxOn = (r, t) => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec.c[i] : null; };
  // breadth filter on each past day: the same 50 most-traded coins (Bitcoin excluded) as today's market reading
  const top50 = rows.filter(r => r.sym !== 'BTC' && r.qv30 != null).sort((a, b) => b.qv30 - a.qv30).slice(0, P.pickTop);
  const breadthOn = t => { let n = 0, up = 0; top50.forEach(r => { const i = r.rec.t.indexOf(t); const v = i >= 0 ? r.rec.v200[i] : null; if (v != null && isFinite(v)) { n++; if (v > 0) up++; } }); return n < 10 || up / n >= P.breadthMin; };
  const pctArr = (arr, v) => arr.filter(x => x != null && x < v).length / Math.max(1, arr.filter(x => x != null).length - 1);
  // the model account (engine/account.js, shared with the stress test), on the live data
  function sim(key, withPicks, o = {}) { // o: { risk, earn } to run the model at the bot's settings
    const T = []; if (withPicks) elig.forEach(r => (r[key] || []).forEach(tr => { if (tr.et >= LIVE0 && tr.risk <= P.maxRisk) T.push(Object.assign({ sym: r.sym, row: r }, tr)); }));
    const s = runAccount(days.length, {
      btcClose: di => btc.rec.c[di],
      coreUp: di => btc.rec.c[di] > btc.rec.s150[di],
      exitPrice: (p, di) => p.tr.xt === days[di] ? p.tr.xp : null,
      markPrice: (p, di) => pxOn(p.tr.row, days[di]),
      record: (p, di, v) => ({ sym: p.tr.sym, in: day(p.tr.et), out: day(days[di]), ret: rd(p.tr.xp / p.tr.ep * (1 - cost) * (1 - cost) - 1, 3), usd: Math.round(v - p.cost) }),
      candidates: di => {
        const t = days[di]; if (!(btc.rec.c[di] > btc.rec.s200[di]) || !breadthOn(t)) return [];
        const cand = T.filter(tr => tr.et === t); if (!cand.length) return [];
        const ms = rows.map(r => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec.m90[i] : null; }), vs = rows.map(r => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec.v200[i] : null; });
        return cand.map(tr => { const i = tr.row.rec.t.indexOf(t); const mp = pctArr(ms, tr.row.rec.m90[i]); return { key: tr.sym, tr, entry: tr.ep, risk: tr.risk, size: P.tilt[tierOf(mp)], sc: 0.6 * mp + 0.2 * pctArr(vs, tr.row.rec.v200[i]) }; })
          .sort((a, b) => b.sc - a.sc);
      },
      ...(o.earn ? { cashShare: di => di ? (o.earn[days[di - 1]] || 0) : 0 } : {})
    }, { cost, cashYield: CASH_YIELD, risk: o.risk ?? risk, maxPicks: P.maxPicks, maxWeight: P.maxWeight });
    return { eq: s.eq.map(v => Math.round(v * 100) / 100), closed: s.closed, inBtc: s.parked,
      open: s.pos.map(p => ({ sym: p.tr.sym, in: day(p.tr.et), entry: rd(p.tr.ep, 6), now: rd(p.last, 6), ret: rd(p.last / p.tr.ep - 1, 3), usd: Math.round(p.q * p.last - p.cost) })) };
  }
  // Bot dry run: the auto-trader's protocol (autotrade/plan.js and its settings), replayed on paper from 1 Oct. Each morning,
  // with the orders decided after the previous daily close and filled at the day's open (the bot runs at 10:20 am Brisbane):
  //   1. sell picks the model has exited
  //   2. buy new picks: at most 3 a day, 1% risk each (times the strength multiplier), max 40% in one coin, skipped if the price
  //      is more than 5% from the signal, or if it would take the picks past the managed value
  //   3. Bitcoin core: target = everything not in picks while Bitcoin is above its 150-day, else nothing; traded only when it is
  //      more than 5% (and $10) off target, so small leftovers stay in USDT
  //   4. orders: sells first, then buys paid from free USDT (0.1% kept back), each order between $10 and $5,000
  //   5. Earn: the Earn recall rule's share of the waiting USDT sits in Bybit Earn (moved only when 5% off target) and earns interest
  //   6. during the day: each pick's Bybit safety stop-loss sells if the price trades down to it
  // Not modelled (no history for them): Bybit's own prices (Binance candles are used), Bybit's $2m daily turnover check,
  // lot-size rounding, and Earn's up-to-48-hour redemption (the recall rule brings the cash back early for that reason).
  // No real orders. orders = what it would place at tomorrow's open; fills = what it did, with the slippage from the signal.
  function bot(withPicks) {
    const B = BOT, T = []; if (withPicks) elig.forEach(r => (r.trs || []).forEach(tr => { if (tr.et >= LIVE0) T.push(Object.assign({ sym: r.sym, row: r }, tr)); }));
    const at = (r, k, t) => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec[k][i] : null; };
    const stg = earnStages(btc._d.c), earnOf = {}; btc._d.t.forEach((t, k) => { if (t >= LIVE0 && stg[k]) earnOf[t] = stg[k]; });
    let usdt = 1000, earn = 0, btcQ = 0, pend = null; const pos = [], eq = [], closed = [], fills = [];
    const fill = (t, order, ref, px) => fills.push({ date: day(t), order, ref: rd(ref, 6), fill: rd(px, 6), slip: rd(px / ref - 1, 4) });
    const sellPick = (p, t, px, why, ref) => { const v = p.q * px * (1 - cost); usdt += v; pos.splice(pos.indexOf(p), 1);
      closed.push({ sym: p.tr.sym, in: p.inDay, out: day(t), ret: rd(v / p.cost - 1, 3), usd: Math.round(v - p.cost), why });
      fill(t, 'Sell ' + p.tr.sym + (why === 'safety' ? ' (Bybit safety stop)' : ''), ref, px); };
    // the bot's morning plan, from the decisions made after the previous close (d), at today's opening prices
    function morning(t, d, bo, prevC) {
      const pxOf = p => at(p.tr.row, 'o', t) || p.last;
      const V = usdt + earn + btcQ * bo + pos.reduce((a, p) => a + p.q * pxOf(p), 0);
      const drift = Math.max(B.minUsd, B.driftPct * V);
      const exits = pos.filter(p => d.sells.includes(p));
      let used = pos.filter(p => !exits.includes(p)).reduce((a, p) => a + p.q * pxOf(p), 0);
      const buys = [];
      if (d.picksOn) d.buys.slice(0, Math.max(0, Math.min(B.maxPicks - (pos.length - exits.length), B.maxBuys))).forEach(tr => {
        if (pos.some(p => p.tr.sym === tr.sym && !exits.includes(p))) return; const px = at(tr.row, 'o', t); if (!(px > 0)) return;
        if (Math.abs(px / tr.ep - 1) > B.priceTol) return;
        const safety = tr.sf[t]; if (!(tr.risk > 0 && tr.risk <= 0.35) || !(safety > 0 && safety < px)) return;
        const amt = Math.min(B.maxWeight, (tr.size ?? 1) * B.risk / tr.risk) * V;
        if (amt < B.minUsd || used + amt > V) return;
        used += amt; buys.push({ tr, px, usd: amt });
      });
      const target = d.coreUp ? Math.max(0, V - used) : 0, diff = target - btcQ * bo;
      // core sale: above target by more than the band, or (as the bot does) just enough to pay for today's picks
      let coreQ = diff < -drift && btcQ > 0 ? Math.min(btcQ, -diff / bo) : 0;
      const pickNeed = buys.reduce((a, b) => a + b.usd, 0), have = usdt + exits.reduce((a, p) => a + p.q * pxOf(p), 0) + coreQ * bo;
      if (pickNeed > have && btcQ > 0 && !(diff > drift)) coreQ = Math.min(btcQ, coreQ + Math.max((pickNeed - have) * 1.005, B.minUsd * 1.01) / bo);
      // sells first: exits, then the core
      exits.forEach(p => sellPick(p, t, pxOf(p), 'exit', p.tr.xp));
      if (coreQ > 0) { let q = coreQ; if (q * bo > B.maxOrderUsd) q = B.maxOrderUsd / bo;
        if (q * bo >= B.minUsd) { btcQ -= q; usdt += q * bo * (1 - cost); fill(t, d.coreUp ? 'Sell BTC (core) to pay for picks' : 'Sell BTC to USDT (core)', prevC, bo); } }
      // buys from free USDT (Earn is redeemed first when the buys need it)
      const want = buys.map(b => b.usd).concat(diff > drift ? [diff] : []).reduce((a, x) => a + x, 0);
      if (want > usdt && earn > 0) { const r = Math.min(earn, want - usdt); earn -= r; usdt += r; }
      buys.forEach(b => { const u = Math.min(b.usd, B.maxOrderUsd, usdt * 0.999); if (u < B.minUsd) return; usdt -= u;
        pos.push({ tr: b.tr, q: u * (1 - cost) / b.px, last: b.px, cost: u, inDay: day(t) }); fill(t, 'Buy ' + b.tr.sym, b.tr.ep, b.px); });
      if (diff > drift) { const u = Math.min(diff, B.maxOrderUsd, usdt * 0.999); if (u >= B.minUsd) { usdt -= u; btcQ += u * (1 - cost) / bo; fill(t, 'Buy BTC (core)', prevC, bo); } }
      // Earn: move waiting USDT in or out when it is more than 5% off the recall rule's share
      const share = d.earn ? d.earn.share : 0, eTarget = share * (usdt + earn), eDiff = eTarget - earn;
      if (eDiff > drift) { const u = Math.min(eDiff, usdt); usdt -= u; earn += u; } else if (eDiff < -drift) { const u = Math.min(-eDiff, earn); earn -= u; usdt += u; }
    }
    days.forEach((t, di) => {
      const bc = btc.rec.c[di], bo = btc.rec.o[di] || bc;
      earn *= 1 + CASH_YIELD / 365; // interest on the USDT in Bybit Earn
      if (pend) morning(t, pend, bo, btc.rec.c[di - 1]);
      // during the day: Bybit safety stop-losses
      pos.slice().forEach(p => { const st = p.tr.sf[t], l = at(p.tr.row, 'l', t); if (st > 0 && l != null && l <= st) { const o = at(p.tr.row, 'o', t); sellPick(p, t, o != null ? Math.min(o, st) : st, 'safety', st); } });
      // after the close: what the scan tells the bot for tomorrow
      pos.forEach(p => { const c = pxOn(p.tr.row, t); if (c != null) p.last = c; });
      const picksOn = bc > btc.rec.s200[di] && breadthOn(t);
      let cands = [];
      if (picksOn) {
        cands = T.filter(tr => tr.et === t); const ms = rows.map(r => at(r, 'm90', t)), vs = rows.map(r => at(r, 'v200', t));
        cands.forEach(tr => { const mp = pctArr(ms, at(tr.row, 'm90', t)); tr.sc = 0.6 * mp + 0.2 * pctArr(vs, at(tr.row, 'v200', t)); tr.size = P.tilt[tierOf(mp)]; });
        cands.sort((a, b) => b.sc - a.sc);
      }
      pend = { coreUp: bc > btc.rec.s150[di], picksOn, buys: cands, sells: pos.filter(p => p.tr.xt === t), earn: earnOf[t] || null };
      eq.push(Math.round((usdt + earn + btcQ * bc + pos.reduce((a, p) => a + p.q * p.last, 0)) * 100) / 100);
    });
    const total = eq[eq.length - 1] || 1000, btcNow = btcQ * btc.rec.c[days.length - 1];
    const orders = [];
    pend.sells.forEach(p => orders.push({ order: 'Sell all ' + p.tr.sym, share: rd(p.q * p.last / total, 3) }));
    if (pend.picksOn) pend.buys.slice(0, Math.max(0, Math.min(B.maxPicks - pos.length + pend.sells.length, B.maxBuys))).forEach(tr => orders.push({ order: 'Buy ' + tr.sym + ' at market', share: rd(Math.min(B.maxWeight, (tr.size ?? 1) * B.risk / tr.risk), 3),
      stop: rd(tr.row.safety != null ? tr.row.safety : tr.ep * (1 - tr.risk), 6) }));
    const drift = Math.max(B.minUsd, B.driftPct * total), coreGap = (pend.coreUp ? total - pos.reduce((a, p) => a + p.q * p.last, 0) : 0) - btcNow;
    if (coreGap < -drift) orders.push({ order: 'Sell the core BTC to USDT', share: rd(-coreGap / total, 3) });
    else if (coreGap > drift) orders.push({ order: 'Buy BTC with the core cash (USDT)', share: rd(coreGap / total, 3) });
    return { eq, closed, fills: fills.slice(-30), orders, inBtc: btcNow > drift, risk: B.risk, earn: pend.earn ? pend.earn.share : null,
      cash: { usdt: Math.round(usdt * 100) / 100, earn: Math.round(earn * 100) / 100, btc: Math.round(btcNow * 100) / 100 },
      open: pos.map(p => ({ sym: p.tr.sym, in: p.inDay, entry: rd(p.q ? p.cost / p.q : 0, 6), now: rd(p.last, 6), ret: rd(p.q * p.last / p.cost - 1, 3), stop: rd(p.tr.row.safety, 6) })),
      avgSlip: fills.length ? rd(fills.reduce((a, f) => a + Math.abs(f.slip || 0), 0) / fills.length, 4) : null };
  }
  const main = sim('trs', true), noRS = sim('trsNoRS', true), core = sim('trs', false);
  let dry = null; try { dry = bot(true); } catch (e) { dry = { error: String(e).slice(0, 120) }; }
  // the model at the bot's settings (1% risk, Earn stages): what the dry run is compared with, so the gap shows only the bot's timing
  let botModel = null; try { const st = earnStages(btc._d.c), es = {}; btc._d.t.forEach((t, k) => { if (t >= LIVE0 && st[k]) es[t] = st[k].share; }); botModel = sim('trs', true, { risk: BOT.risk, earn: es }).eq; } catch { botModel = null; }
  return { start: day(LIVE0), rules: VERSION.replace('Pay Zone ', ''), days: days.map(day), eq: main.eq, btc: btc.rec.c.map(c => Math.round(1000 * c / btc.rec.c[0] * 100) / 100), core: core.eq, noRS: noRS.eq,
    closed: main.closed, open: main.open, inBtc: main.inBtc, bot: dry, botModel };
}

async function scan(TOP, opts) {
  const list = await opts.list(TOP);
  const skipped = list.slice(0, 80).filter(excluded).map(c => c.symbol.toUpperCase());
  const uni = list.filter(c => !excluded(c)).slice(0, TOP);
  const bybit = opts.bybit ? new Set(opts.bybit) : null;

  // 1. price history
  const rows = [], failed = [], hist = [];
  for (const c of uni) {
    try { hist.push([c, await history(c, opts.klines)]); } catch (e) { failed.push({ sym: c.symbol.toUpperCase(), why: String(e).slice(0, 80) }); }
    await sleep(opts.pause == null ? 120 : opts.pause);
  }
  const bh = hist.find(([c, d]) => c.symbol.toUpperCase() === 'BTC' && d.src);
  const btcMap = bh ? new Map(bh[1].t.map((t, i) => [Math.floor(t / DAY), bh[1].c[i]])) : null;

  // 2. the rules on every coin
  hist.forEach(([c, d]) => {
    const sym = c.symbol.toUpperCase();
    if (!d.src) { failed.push({ sym, why: d.why }); return; }
    try {
      const r = run(d, btcMap, sym === 'BTC');
      if (!r) { failed.push({ sym, why: 'less than 220 days of history' }); return; }
      rows.push(Object.assign({ sym, name: c.name, rank: c.market_cap_rank, mcap: c.market_cap, chg7d: (c.price_change_percentage_7d_in_currency || 0) / 100, src: d.src, uniIdx: uni.indexOf(c), _d: d }, r));
    } catch (e) { failed.push({ sym, why: String(e).slice(0, 80) }); }
  });
  // pick-eligible = the 50 most-traded coins (30-day volume), as in the backtest, and on Bybit spot
  rows.filter(r => r.qv30 != null).sort((a, b) => b.qv30 - a.qv30).forEach((r, i) => r.volRank = i + 1);
  rows.forEach(r => { r.pickable = r.sym !== 'BTC' && r.volRank != null && r.volRank <= P.pickTop && (!bybit || bybit.has(r.sym)); });
  [...rows].filter(r => r.mom90 != null).sort((a, b) => b.mom90 - a.mom90).forEach((r, i) => r.momRank = i + 1);

  // 3. past signals, pooled by momentum tier and by volatility (similar coins)
  const byT = new Map();
  rows.forEach(r => r.momT.forEach(([t, m]) => { if (!byT.has(t)) byT.set(t, []); byT.get(t).push(m); }));
  const pctAt = (t, m) => { const a = byT.get(t); if (!a || a.length < 10) return null; return a.filter(x => x < m).length / (a.length - 1 || 1); };
  const pool = { top: [], upper: [], lower: [], all: [] };
  rows.forEach(r => r.tl.forEach(tr => {
    const mt = r.momT.find(x => x[0] === tr.t); if (!mt) return;
    const p = pctAt(tr.t, mt[1]); if (p == null) return;
    pool[tierOf(p)].push(tr); pool.all.push(tr);
  }));
  const stats = { top: summarise(pool.top), upper: summarise(pool.upper), lower: summarise(pool.lower), all: summarise(pool.all) };
  // similar coins = same daily swing at entry (risk = 3.5 x ATR / price); cuts at 5.7% and 7.3% a day (terciles of the backtest trades)
  const volTier = rk => rk == null || !(rk > 0) ? null : rk < 0.2 ? 'low' : rk < 0.255 ? 'mid' : 'high';
  const vpool = { low: [], mid: [], high: [] };
  rows.forEach(r => r.tl.forEach(tr => { const k = volTier(tr.risk); if (k) vpool[k].push(tr); }));
  stats.vol = { low: summarise(vpool.low), mid: summarise(vpool.mid), high: summarise(vpool.high) };
  rows.forEach(r => { r.own = Object.assign(summarise(r.tl), { since: r.bt.from }); });

  // 4. picks: fresh or near-trigger setups, ranked by momentum, trend and closeness to entry
  const pctNow = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
  const moms = rows.filter(r => r.mom90 != null).map(r => r.mom90), trends = rows.map(r => r.vs200);
  const cands = [];
  rows.forEach(r => {
    if (!r.trend || r.mom90 == null || !r.pickable) return;
    let type = null, entry, stop, dist = 0;
    if (r.status === 'buy') { type = 'buy'; entry = r.px; stop = r.stop; }
    else if (r.status === 'in' && r.barsIn <= 5 && r.px / r.entryPx - 1 <= 0.05) { type = 'recent'; entry = r.px; stop = r.stop; }
    else if (r.status === 'out' && r.rs && r.trigger / r.px - 1 <= 0.08) { type = 'pending'; entry = r.trigger; stop = r.trigger - P.atrM * r.atrNow; dist = r.trigger / r.px - 1; }
    if (!type) return;
    const risk = (entry - stop) / entry; if (!(risk > 0 && risk <= P.maxRisk)) return;
    const mp = pctNow(moms, r.mom90), tp = pctNow(trends, r.vs200), close = type === 'pending' ? 1 - dist / 0.08 : 1;
    const score = Math.round(100 * (0.6 * mp + 0.2 * tp + 0.2 * close));
    cands.push({ sym: r.sym, name: r.name, type, px: rd(r.px, 6), entry: rd(entry, 6), stop: rd(stop, 6), risk: rd(risk, 3), dist: rd(dist, 3),
      safety: rd(stop - P.safetyK * r.atrNow, 6), rsVs: rd(r.rsVs, 3), score, momPct: rd(mp, 2), mom90: rd(r.mom90, 3), vs200: rd(r.vs200, 3),
      tier: tierOf(mp), odds: stats[tierOf(mp)], vol: volTier(risk), peer: volTier(risk) ? stats.vol[volTier(risk)] : null,
      coin: { trades: r.tl.length, wins: r.tl.filter(x => x.ret > 0).length }, own: r.own, entryDate: r.entryDate,
      ...(P.tilt[tierOf(mp)] !== 1 ? { size: P.tilt[tierOf(mp)] } : {}) }); // size: risk multiplier by strength (left out when it is 1)
  });
  // market: no new picks while Bitcoin is below its 200-day average; the core holds Bitcoin above its 150-day average
  const btcRow = rows.find(r => r.sym === 'BTC');
  // breadth filter: share of the 50 most-traded coins (Bitcoin excluded) closing above their own 200-day average
  const top = rows.filter(r => r.sym !== 'BTC' && r.qv30 != null && r.vs200 != null).sort((a, b) => b.qv30 - a.qv30).slice(0, P.pickTop);
  const breadth = top.length >= 10 ? top.filter(r => r.vs200 > 0).length / top.length : null;
  const market = { breadth: breadth == null ? null : rd(breadth, 3), breadthMin: P.breadthMin, breadthOk: breadth == null ? null : breadth >= P.breadthMin, btcUp: btcRow ? btcRow.trend : null, btcVs200: btcRow ? rd(btcRow.vs200, 3) : null, btcPx: btcRow ? rd(btcRow.px, 6) : null, sma200: btcRow ? rd(btcRow.sma200, 6) : null,
    coreUp: btcRow && btcRow.sma150 ? btcRow.px > btcRow.sma150 : null, sma150: btcRow ? rd(btcRow.sma150, 6) : null,
    earn: btcRow && btcRow._d && btcRow._d.c ? earnNow(btcRow._d.c) : null }; // how much waiting cash may sit in Bybit Earn (engine/earn.js)
  const ranked = cands.sort((a, b) => b.score - a.score).slice(0, P.maxPicks);
  const paused = market.btcUp === false || market.breadthOk === false; // new picks need Bitcoin above its 200-day AND enough breadth
  const picks = paused ? [] : ranked;
  const watch = paused ? ranked.map(k => k.sym) : [];

  let live; try { live = liveRecord(rows, btcMap); } catch (e) { live = { error: String(e).slice(0, 120) }; }
  const coins = rows.map(r => ({
    sym: r.sym, name: r.name, rank: r.rank, mcap: Math.round(r.mcap), px: rd(r.px, 6), chg7d: rd(r.chg7d, 3), src: r.src, days: r.days, asOf: r.asOf,
    trend: r.trend, vs200: rd(r.vs200, 3), status: r.status, sellRet: rd(r.sellRet, 3),
    entryDate: r.entryDate, entryPx: rd(r.entryPx, 6), stop: rd(r.stop, 6), trigger: rd(r.trigger, 6),
    safety: rd(r.safety, 6), rs: r.rs, rsVs: rd(r.rsVs, 3), lastExit: r.lastExit, lastExitRet: rd(r.lastExitRet, 3), top50: !!(r.volRank && r.volRank <= P.pickTop), volRank: r.volRank || null,
    atrPct: rd(r.atrPct, 3), mom90: rd(r.mom90, 3), momRank: r.momRank || null, tight: r.tight || false,
    bybit: bybit ? bybit.has(r.sym) : null, trailPct: r.stop != null ? rd((r.px - r.stop) / r.px, 3) : null,
    bt: { from: r.bt.from, sys: rd(r.bt.sys, 3), hold: rd(r.bt.hold, 3), dd: rd(r.bt.dd, 3), trades: r.bt.trades, win: rd(r.bt.win, 2) },
    own: r.own
  }));
  return { ranAt: new Date().toISOString(), rules: VERSION, engine: ENGINE, live, top: TOP, count: coins.length, skipped, failed, market, picks, watch, stats, exchange: bybit ? 'Bybit spot' : null, coins };
}

module.exports = { scan, run, excluded };
