// The bot dry run: the auto-trader's protocol (autotrade/plan.js and its settings) replayed on paper, day by day.
// One copy, used by the daily scan's dry run (engine/scan.js, from 1 Oct 2026) and by the stress test (scan/backtest.js,
// from 2018), so the two can never drift apart.
//
// Each morning, with the orders decided after the previous daily close and filled at the day's open (the bot runs at
// 10:20 am Brisbane, just after the 10:00 am close):
//   1. sell picks the model has exited
//   2. buy new picks: at most 3 a day, 1% risk each (times the strength multiplier), max 40% in one coin, skipped if the
//      price is more than 5% from the signal, or if it would take the picks past the managed value
//   3. Bitcoin core: target = everything not in picks while Bitcoin is above its 150-day, else nothing; traded only when
//      more than 5% (and $10) off target, except that just enough Bitcoin is always sold to pay for the day's picks, and
//      below the 150-day all of it goes
//   4. sells first, then buys paid from free USDT (0.1% kept back), nothing under $10. Any size trades in full the same
//      morning (the bot splits it into orders of about $5,000); a new pick needs $2m of daily trading on Bybit and is at
//      most 1% of it (Bybit's past trading is estimated from Binance's, see BYBIT_SHARE)
//   5. Earn: the Earn recall rule's share of the waiting USDT sits in Bybit Earn (moved only when 5% off target) and earns
//      interest; Earn is drawn on first when the buys need it
//   6. during the day: each pick's Bybit safety stop-loss sells if the price trades down to it (at the stop, or at the
//      open if it opened below)
// cfg.ratchetStop (stress test only): the Bybit safety stop may only move up. By default it also widens when the coin's daily
// swings grow; the exit stop, which decides the sale at the daily close, never falls in either case.
// cfg.dayCapUsd (stress test only): the bot before 28 Dec 2026, which traded at most this much per coin per day, sells included.
// Not modelled (no history for them): Bybit's own prices, the price impact of large orders, lot-size rounding, and
// Earn's up-to-48-hour redemption (the recall rule brings the cash back early for that reason).
//
// Days are numbered 0..n-1. The caller describes the market through these functions:
//   btcOpen(i), btcClose(i)  Bitcoin's open and close on day i (open may be null: the previous close is used)
//   coreUp(i), picksOn(i)    after day i's close: Bitcoin above its 150-day · new picks allowed (200-day and breadth)
//   earnShare(i)             after day i's close: the Earn recall rule's share of the waiting cash (0 to 1)
//   cands(i)                 the picks signalled at day i's close, best first: [{ x, size }] where x describes the trade:
//                            { sym, ep (signal price), risk, xp (exit price), exitAt(i) (exit signalled at day i's close),
//                              open(i), low(i), close(i), safety(i) (the Bybit safety stop resting during day i), safetyNow,
//                              turnover(i) (optional: Bybit's traded value known on the morning of day i) }
//   label(i)                 the date of day i, for the fills list
'use strict';

// Bybit's spot trading as a share of Binance's, to estimate Bybit's past turnover from Binance's candles: the median of 36 coins
// listed on both on 28 Dec 2026 was 0.31 (middle half 0.22 to 0.63). An estimate: it varies by coin and by day.
const BYBIT_SHARE = 0.31;
const DRY_START = 2000; // the dry run's starting capital (daily dry run and the stress test's history)
const rd = (x, n = 4) => x == null || !isFinite(x) ? null : +(+x).toPrecision(n);

function botSim({ n, btcOpen, btcClose, coreUp, picksOn, earnShare, cands, label, cfg: B, cost, cashYield, start = DRY_START }) {
  let usdt = start, earn = 0, btcQ = 0, pend = null;
  const dayCap = B.dayCapUsd || Infinity;
  const pos = [], eq = [], closed = [], fills = [];
  const fill = (i, order, ref, px) => fills.push({ date: label(i), order, ref: rd(ref, 6), fill: rd(px, 6), slip: rd(px / ref - 1, 4) });
  const sellPick = (p, i, px, why, ref) => {
    if (why === 'exit' && p.q * px > dayCap) { const q = dayCap / px, v = q * px * (1 - cost); usdt += v; p.q -= q; p.got = (p.got || 0) + v; p.exiting = true; return; } // old bot: one part a day
    const last = p.q * px * (1 - cost), v = last + (p.got || 0); usdt += last; pos.splice(pos.indexOf(p), 1);
    closed.push({ sym: p.x.sym, in: p.inDay, out: label(i), ret: rd(v / p.cost - 1, 3), usd: Math.round(v - p.cost), why });
    fill(i, 'Sell ' + p.x.sym + (why === 'safety' ? ' (Bybit safety stop)' : ''), ref, px);
  };

  // the bot's morning plan, from the decisions made after the previous close (d), at day i's opening prices
  function morning(i, d) {
    const prevC = btcClose(i - 1), bo = btcOpen(i) || prevC;
    const pxOf = p => p.x.open(i) || p.last;
    const V = usdt + earn + btcQ * bo + pos.reduce((a, p) => a + p.q * pxOf(p), 0);
    const drift = Math.max(B.minUsd, B.driftPct * V);
    const exits = pos.filter(p => d.sells.includes(p) || p.exiting);
    let used = pos.filter(p => !exits.includes(p)).reduce((a, p) => a + p.q * pxOf(p), 0);
    const buys = [];
    if (d.picksOn) d.buys.slice(0, Math.max(0, Math.min(B.maxPicks - (pos.length - exits.length), B.maxBuys))).forEach(({ x, size }) => {
      if (pos.some(p => p.x.sym === x.sym && !exits.includes(p))) return;
      const px = x.open(i); if (!(px > 0)) return;
      if (Math.abs(px / x.ep - 1) > B.priceTol) return; // moved too far since the signal: the bot skips it
      const safety = x.safety(i); if (!(x.risk > 0 && x.risk <= 0.35) || !(safety > 0 && safety < px)) return;
      let amt = Math.min(B.maxWeight, (size ?? 1) * B.risk / x.risk) * V;
      const to = x.turnover ? x.turnover(i) : null; if (to != null) { if (!(to >= B.minTurnover)) return; amt = Math.min(amt, B.maxTurnoverPct * to); }
      if (amt < B.minUsd || used + amt > V) return;
      used += amt; buys.push({ x, px, usd: amt });
    });
    const target = d.coreUp ? Math.max(0, V - used) : 0, diff = target - btcQ * bo;
    // core sale: above target by more than the band, or just enough to pay for today's picks
    let coreQ = !d.coreUp && (dayCap === Infinity || diff < -drift) ? btcQ : diff < -drift && btcQ > 0 ? Math.min(btcQ, -diff / bo) : 0;
    const pickNeed = buys.reduce((a, b) => a + b.usd, 0), have = usdt + exits.reduce((a, p) => a + p.q * pxOf(p), 0) + coreQ * bo;
    if (pickNeed > have && btcQ > 0 && !(diff > drift)) coreQ = Math.min(btcQ, coreQ + Math.max((pickNeed - have) * 1.005, B.minUsd * 1.01) / bo);
    // sells first: exits, then the core
    exits.forEach(p => sellPick(p, i, pxOf(p), 'exit', p.x.xp));
    if (coreQ > 0) {
      const q = Math.min(coreQ, dayCap / bo);
      if (q * bo >= B.minUsd) { btcQ -= q; usdt += q * bo * (1 - cost); fill(i, d.coreUp ? 'Sell BTC (core) to pay for picks' : 'Sell BTC to USDT (core)', prevC, bo); }
    }
    // buys from free USDT (Earn is drawn on first when the buys need it)
    const want = pickNeed + (diff > drift ? diff : 0);
    if (want > usdt && earn > 0) { const r = Math.min(earn, want - usdt); earn -= r; usdt += r; }
    buys.forEach(b => {
      const u = Math.min(b.usd, dayCap, usdt * 0.999); if (u < B.minUsd) return; usdt -= u;
      pos.push({ x: b.x, q: u * (1 - cost) / b.px, last: b.px, cost: u, inDay: label(i) }); fill(i, 'Buy ' + b.x.sym, b.x.ep, b.px);
    });
    if (diff > drift) { const u = Math.min(diff, dayCap, usdt * 0.999); if (u >= B.minUsd) { usdt -= u; btcQ += u * (1 - cost) / bo; fill(i, 'Buy BTC (core)', prevC, bo); } }
    // Earn: move waiting USDT in or out when it is more than 5% off the recall rule's share
    const eTarget = d.earn * (usdt + earn), eDiff = eTarget - earn;
    if (eDiff > drift) { const u = Math.min(eDiff, usdt); usdt -= u; earn += u; } else if (eDiff < -drift) { const u = Math.min(-eDiff, earn); earn -= u; usdt += u; }
  }

  for (let i = 0; i < n; i++) {
    const bc = btcClose(i);
    if (bc == null) { eq.push(eq.length ? eq[eq.length - 1] : start); continue; } // no Bitcoin price that day: carry on
    earn *= 1 + cashYield / 365; // interest on the USDT in Bybit Earn
    if (pend) morning(i, pend);
    // during the day: Bybit safety stop-losses
    pos.slice().forEach(p => { let st = p.x.safety(i); if (B.ratchetStop && st > 0) st = p.best = Math.max(p.best || 0, st); const l = p.x.low(i); if (st > 0 && l != null && l <= st) { const o = p.x.open(i); sellPick(p, i, o != null ? Math.min(o, st) : st, 'safety', st); } });
    // after the close: what the scan tells the bot for tomorrow
    pos.forEach(p => { const c = p.x.close(i); if (c != null) p.last = c; });
    const on = picksOn(i);
    pend = { coreUp: coreUp(i), picksOn: on, buys: on ? cands(i) : [], sells: pos.filter(p => p.x.exitAt(i)), earn: earnShare(i) || 0 };
    eq.push(Math.round((usdt + earn + btcQ * bc + pos.reduce((a, p) => a + p.q * p.last, 0)) * 100) / 100);
  }

  // what it would do at the next open
  const total = eq[eq.length - 1] || start, lastC = btcClose(n - 1), btcNow = btcQ * (lastC || 0), orders = [];
  if (pend) {
    pend.sells.forEach(p => orders.push({ order: 'Sell all ' + p.x.sym, share: rd(p.q * p.last / total, 3) }));
    if (pend.picksOn) pend.buys.slice(0, Math.max(0, Math.min(B.maxPicks - pos.length + pend.sells.length, B.maxBuys))).forEach(({ x, size }) =>
      orders.push({ order: 'Buy ' + x.sym + ' at market', share: rd(Math.min(B.maxWeight, (size ?? 1) * B.risk / x.risk), 3), stop: rd(x.safetyNow != null ? x.safetyNow : x.ep * (1 - x.risk), 6) }));
    const drift = Math.max(B.minUsd, B.driftPct * total), coreGap = (pend.coreUp ? total - pos.reduce((a, p) => a + p.q * p.last, 0) : 0) - btcNow;
    if (coreGap < -drift) orders.push({ order: 'Sell the core BTC to USDT', share: rd(-coreGap / total, 3) });
    else if (coreGap > drift) orders.push({ order: 'Buy BTC with the core cash (USDT)', share: rd(coreGap / total, 3) });
  }
  return { start, eq, closed, fills, orders, inBtc: btcNow > Math.max(B.minUsd, B.driftPct * total), risk: B.risk, earn: pend ? pend.earn : null,
    cash: { usdt: Math.round(usdt * 100) / 100, earn: Math.round(earn * 100) / 100, btc: Math.round(btcNow * 100) / 100 },
    open: pos.map(p => ({ sym: p.x.sym, in: p.inDay, entry: rd(p.q ? p.cost / p.q : 0, 6), now: rd(p.last, 6), ret: rd(p.q * p.last / p.cost - 1, 3), stop: rd(p.x.safetyNow, 6) })),
    avgSlip: fills.length ? rd(fills.reduce((a, f) => a + Math.abs(f.slip || 0), 0) / fills.length, 4) : null };
}

module.exports = { botSim, DRY_START, BYBIT_SHARE };
