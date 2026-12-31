// The bot dry run: the auto-trader's protocol (autotrade/plan.js and its settings) replayed on paper, day by day.
// One copy, used by the daily scan's dry run (engine/scan.js, from 1 Oct 2026) and by the stress test (scan/backtest.js,
// from 2018), so the two can never drift apart.
//
// Each morning, with the orders decided after the previous daily close and filled at the day's open (the bot runs at
// 10:20 am Brisbane, just after the 10:00 am close):
//   1. sell picks the model has exited; all of them when the core rule says out of Bitcoin (one light for everything, rules v1.5)
//   2. buy new picks, only while the core rule holds Bitcoin: at most 3 a day, 1% risk each (times the strength multiplier), max 40% in one coin, skipped if the
//      price is more than 5% from the signal, or if it would take the picks past the managed value
//   3. Bitcoin core: target = the core rule's share (engine/rules.js) of everything not in picks; traded only when
//      more than 5% (and $10) off target, except that just enough Bitcoin is always sold to pay for the day's picks, and
//      when the rule says out, all of it goes
//   4. sells first, then buys paid from free USDT (0.1% kept back), nothing under $10. Any size trades in full the same
//      morning (the bot splits it into orders of about $5,000); a new pick needs $2m of daily trading on Binance and is at
//      most 1% of it
//      Waiting USDT earns no interest
//   5. during the day: each pick's Binance safety stop-loss sells if the price trades down to it (at the stop, or at the
//      open if it opened below). Binance refuses a stop too far below the price, so it goes where the bot would put it that
//      morning (safetyStop in autotrade/plan.js, the bot's own function), and during the day the stop keeper (autotrade/keeper.js)
//      lowers it as the price falls. On the few days when that matters the day's 5-minute candles decide (keepStop below); without
//      them the stop is taken as hit, the worse case, and the day is listed in `need` so the caller can fetch them and run again
// cfg.stopSlip (stress test only): the safety stop sells this much below its price, as it might in a crash.
// cfg.ratchetStop (stress test only): the Binance safety stop may only move up. By default it also widens when the coin's daily
// swings grow; the exit stop, which decides the sale at the daily close, never falls in either case.
// picksAnyLight (comparison only): the rules before v1.5, where picks ignored the core rule.
// Not modelled (no history for them): the price impact of large orders and lot-size rounding.
//
// Days are numbered 0..n-1. The caller describes the market through these functions:
//   btcOpen(i), btcClose(i)  Bitcoin's open and close on day i (open may be null: the previous close is used)
//   coreUp(i), picksOn(i)    after day i's close: the share of the core to hold in Bitcoin, 0 to 1 · new picks allowed (200-day and breadth)
//   cands(i)                 the picks signalled at day i's close, best first: [{ x, size }] where x describes the trade:
//                            { sym, ep (signal price), risk, xp (exit price), exitAt(i) (exit signalled at day i's close),
//                              open(i), low(i), close(i), safety(i) (the Binance safety stop resting during day i), safetyNow,
//                              candles(i) (optional: day i's 5-minute candles [[open, low, close], ...], or null),
//                              turnover(i) (optional: Binance's traded value known on the morning of day i) }
//   label(i)                 the date of day i, for the fills list
'use strict';
const { safetyStop } = require('../autotrade/plan');

const DRY_START = 2000; // the dry run's starting capital (daily dry run and the stress test's history)
const rd = (x, n = 4) => (x == null || !isFinite(x) ? null : +(+x).toPrecision(n));

// One day of the stop keeper on 5-minute candles. stop: where it rests in the morning · rule: the rule's price, never gone below.
// After each candle the stop may come down to the furthest Binance takes, if that is at least cfg.stopKeep lower; it counts one candle
// later, and the limit is measured from the higher of the close and the candle's middle, as Binance uses an average. Returns { hit: the price it sold at, or null, stop }.
function keepStop(candles, stop, rule, cfg) {
  let next = null;
  for (const [o, l, c] of candles) {
    if (l <= stop) return { hit: Math.min(o, stop), stop };
    if (next != null) {
      stop = next;
      next = null;
      if (l <= stop) return { hit: stop, stop };
    }
    const at = safetyStop(rule, Math.max(c, (o + c) / 2), cfg).at;
    if (stop > at * (1 + cfg.stopKeep)) next = at;
  }
  return { hit: null, stop };
}

function botSim({
  n,
  btcOpen,
  btcClose,
  coreUp,
  picksOn,
  cands,
  label,
  cfg: B,
  cost,
  start = DRY_START,
  picksAnyLight = false
}) {
  let usdt = start,
    btcQ = 0,
    pend = null;
  const need = [],
    pos = [],
    eq = [],
    closed = [],
    fills = [];
  const fill = (i, order, ref, px) =>
    fills.push({ date: label(i), order, ref: rd(ref, 6), fill: rd(px, 6), slip: rd(px / ref - 1, 4) });
  const sellPick = (p, i, px, why, ref) => {
    const v = p.q * px * (1 - cost);
    usdt += v;
    pos.splice(pos.indexOf(p), 1);
    closed.push({
      sym: p.x.sym,
      in: p.inDay,
      out: label(i),
      ret: rd(v / p.cost - 1, 3),
      usd: Math.round(v - p.cost),
      why
    });
    fill(i, 'Sell ' + p.x.sym + (why === 'safety' ? ' (safety stop)' : ''), ref, px);
  };

  // the bot's morning plan, from the decisions made after the previous close (d), at day i's opening prices
  function morning(i, d) {
    const prevC = btcClose(i - 1),
      bo = btcOpen(i) || prevC;
    const pxOf = p => p.x.open(i) || p.last;
    const V = usdt + btcQ * bo + pos.reduce((a, p) => a + p.q * pxOf(p), 0);
    const drift = Math.max(B.minUsd, B.driftPct * V);
    const exits = pos.filter(p => d.sells.includes(p));
    let used = pos.filter(p => !exits.includes(p)).reduce((a, p) => a + p.q * pxOf(p), 0);
    const buys = [];
    if (d.picksOn)
      d.buys
        .slice(0, Math.max(0, Math.min(B.maxPicks - (pos.length - exits.length), B.maxBuys)))
        .forEach(({ x, size }) => {
          if (pos.some(p => p.x.sym === x.sym && !exits.includes(p))) return;
          const px = x.open(i);
          if (!(px > 0)) return;
          if (Math.abs(px / x.ep - 1) > B.priceTol) return; // moved too far since the signal: the bot skips it
          const safety = x.safety(i);
          if (!(x.risk > 0 && x.risk <= 0.35) || !(safety > 0 && safety < px)) return;
          let amt = Math.min(B.maxWeight, ((size ?? 1) * B.risk) / x.risk) * V;
          const to = x.turnover ? x.turnover(i) : null;
          if (to != null) {
            if (!(to >= B.minTurnover)) return;
            amt = Math.min(amt, B.maxTurnoverPct * to);
          }
          if (amt < B.minUsd || used + amt > V) return;
          used += amt;
          buys.push({ x, px, usd: amt });
        });
    const target = Math.max(0, V - used) * d.coreUp,
      diff = target - btcQ * bo;
    // core sale: above target by more than the band, or just enough to pay for today's picks
    let coreQ = !d.coreUp ? btcQ : diff < -drift && btcQ > 0 ? Math.min(btcQ, -diff / bo) : 0;
    const pickNeed = buys.reduce((a, b) => a + b.usd, 0),
      have = usdt + exits.reduce((a, p) => a + p.q * pxOf(p), 0) + coreQ * bo;
    if (pickNeed > have && btcQ > 0 && !(diff > drift))
      coreQ = Math.min(btcQ, coreQ + Math.max((pickNeed - have) * 1.005, B.minUsd * 1.01) / bo);
    // sells first: exits, then the core
    exits.forEach(p => sellPick(p, i, pxOf(p), 'exit', p.x.xp));
    if (coreQ * bo >= B.minUsd) {
      btcQ -= coreQ;
      usdt += coreQ * bo * (1 - cost);
      fill(
        i,
        !d.coreUp
          ? 'Sell BTC to USDT (core)'
          : buys.length
            ? 'Sell BTC (core) to pay for picks'
            : 'Sell some BTC (core)',
        prevC,
        bo
      );
    }
    // then the buys, from free USDT
    buys.forEach(b => {
      const u = Math.min(b.usd, usdt * 0.999);
      if (u < B.minUsd) return;
      usdt -= u;
      pos.push({ x: b.x, q: (u * (1 - cost)) / b.px, last: b.px, cost: u, inDay: label(i) });
      fill(i, 'Buy ' + b.x.sym, b.x.ep, b.px);
    });
    if (diff > drift) {
      const u = Math.min(diff, usdt * 0.999);
      if (u >= B.minUsd) {
        usdt -= u;
        btcQ += (u * (1 - cost)) / bo;
        fill(i, 'Buy BTC (core)', prevC, bo);
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const bc = btcClose(i);
    if (bc == null) {
      eq.push(eq.length ? eq[eq.length - 1] : start);
      continue;
    } // no Bitcoin price that day: carry on
    if (pend) morning(i, pend);
    // during the day: Binance safety stop-losses
    pos.slice().forEach(p => {
      let st = p.x.safety(i);
      if (st > 0) {
        const s = safetyStop(st, p.x.open(i) || p.last, B);
        st = p.st = s.limit && p.st > 0 && Math.abs(p.st / s.at - 1) <= B.stopFarMove ? p.st : s.at;
      } // resting at Binance's limit: moved only when it is well off
      const rule = p.x.safety(i),
        low0 = p.x.low(i);
      if (rule > 0 && st > rule && low0 != null && low0 <= st && B.stopKeep != null) {
        // the keeper's kind of day
        const k = p.x.candles ? p.x.candles(i) : null;
        if (!k) need.push({ sym: p.x.sym, day: i });
        else {
          const r = keepStop(k, st, rule, B);
          if (r.hit == null) {
            p.st = r.stop;
            return;
          }
          sellPick(p, i, r.hit * (1 - (B.stopSlip || 0)), 'safety', st);
          return;
        }
      }
      if (B.ratchetStop && st > 0) st = p.best = Math.max(p.best || 0, st);
      const l = p.x.low(i);
      if (st > 0 && l != null && l <= st) {
        const o = p.x.open(i);
        sellPick(p, i, (o != null ? Math.min(o, st) : st) * (1 - (B.stopSlip || 0)), 'safety', st);
      }
    });
    // after the close: what the scan tells the bot for tomorrow
    pos.forEach(p => {
      const c = p.x.close(i);
      if (c != null) p.last = c;
    });
    const up = +coreUp(i),
      green = up > 0 || picksAnyLight,
      on = green && picksOn(i);
    pend = { coreUp: up, picksOn: on, buys: on ? cands(i) : [], sells: pos.filter(p => !green || p.x.exitAt(i)) };
    eq.push(Math.round((usdt + btcQ * bc + pos.reduce((a, p) => a + p.q * p.last, 0)) * 100) / 100);
  }

  // what it would do at the next open
  const total = eq[eq.length - 1] || start,
    lastC = btcClose(n - 1),
    btcNow = btcQ * (lastC || 0),
    orders = [];
  if (pend) {
    pend.sells.forEach(p => orders.push({ order: 'Sell all ' + p.x.sym, share: rd((p.q * p.last) / total, 3) }));
    if (pend.picksOn)
      pend.buys
        .slice(0, Math.max(0, Math.min(B.maxPicks - pos.length + pend.sells.length, B.maxBuys)))
        .forEach(({ x, size }) =>
          orders.push({
            order: 'Buy ' + x.sym + ' at market',
            share: rd(Math.min(B.maxWeight, ((size ?? 1) * B.risk) / x.risk), 3),
            stop: rd(safetyStop(x.safetyNow != null ? x.safetyNow : x.ep * (1 - x.risk), x.ep, B).at, 6)
          })
        );
    const drift = Math.max(B.minUsd, B.driftPct * total),
      coreGap = (total - pos.reduce((a, p) => a + p.q * p.last, 0)) * pend.coreUp - btcNow;
    if (coreGap < -drift)
      orders.push({
        order: pend.coreUp ? 'Sell some of the core BTC to USDT' : 'Sell the core BTC to USDT',
        share: rd(-coreGap / total, 3)
      });
    else if (coreGap > drift)
      orders.push({ order: 'Buy BTC with the core cash (USDT)', share: rd(coreGap / total, 3) });
  }
  return {
    start,
    eq,
    closed,
    fills,
    need,
    orders,
    inBtc: btcNow > Math.max(B.minUsd, B.driftPct * total),
    risk: B.risk,
    cash: { usdt: Math.round(usdt * 100) / 100, btc: Math.round(btcNow * 100) / 100 },
    open: pos.map(p => ({
      sym: p.x.sym,
      in: p.inDay,
      entry: rd(p.q ? p.cost / p.q : 0, 6),
      now: rd(p.last, 6),
      ret: rd((p.q * p.last) / p.cost - 1, 3),
      stop: p.x.safetyNow == null ? null : rd(safetyStop(p.x.safetyNow, p.last, B).at, 6)
    })),
    avgSlip: fills.length ? rd(fills.reduce((a, f) => a + Math.abs(f.slip || 0), 0) / fills.length, 4) : null
  };
}

module.exports = { botSim, keepStop, DRY_START };
