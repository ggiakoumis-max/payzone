// The model account, day by day: one implementation shared by the live record (engine/scan.js) and the stress test
// (scan/backtest.js), so the two can never drift apart.
//
// Money not in picks is the "idle" pot: held in Bitcoin while Bitcoin is above its 150-day average (the core), else cash
// earning cashYield. Picks are bought from the pot, sized so a stop-out loses `risk` of the account (at most maxWeight
// of it), and sold when their trade exits. Costs: `cost` per trade, plus one more when the pot is in Bitcoin, because
// buying a pick then means selling Bitcoin first (and selling a pick means buying Bitcoin back).
//
// Each caller supplies its data through hooks, so the money rules live here once:
//   btcClose(i)          Bitcoin's close on day i, or null for a missing day (the account just carries over)
//   coreUp(i)            true when the core should hold Bitcoin
//   exitPrice(p, i)      the price a held pick sells at on day i, or null to keep holding
//   markPrice(p, i)      today's price for valuing a held pick, or null to keep the last one
//   candidates(i, s)     today's buy signals, best first: [{ key, entry, risk, size?, ...extra }] (size scales risk)
//   record(p, i, value)  what to keep about a pick when it is sold
//   beforeExits(s, i)    optional: runs before exits (the stress test's take-profit uses it); may change s.idle and s.pos
//   coreShare(i)         optional: share of the pot held in Bitcoin while the core is on (volatility test); default all of it
//   cashShare(i)         optional: share of the cash earning cashYield on day i (Earn recall rule); default all of it
'use strict';

function runAccount(days, h, { start = 1000, cost, cashYield, risk, maxPicks, maxWeight }) {
  const s = { idle: start, parked: false, share: 1, pos: [], closed: [], eq: [] };
  let prevBc = null;
  for (let i = 0; i < days; i++) {
    const bc = h.btcClose(i);
    if (bc == null) { s.eq.push(s.eq.length ? s.eq[s.eq.length - 1] : start); continue; }
    // 1. the pot moves with Bitcoin, or earns interest as cash; switching costs one trade
    if (h.coreShare) { // volatility-scaled core: only part of the pot rides Bitcoin, the rest earns cash interest
      const f = s.parked ? s.share : 0;
      if (prevBc) s.idle *= 1 + f * (bc / prevBc - 1) + (1 - f) * cashYield / 365 * (h.cashShare ? h.cashShare(i) : 1);
    } else if (s.parked && prevBc) s.idle *= bc / prevBc; else if (!s.parked) s.idle *= 1 + cashYield / 365 * (h.cashShare ? h.cashShare(i) : 1);
    prevBc = bc;
    const up = h.coreUp(i);
    if (h.coreShare) { const want = up ? h.coreShare(i) : 0, have = s.parked ? s.share : 0; // rebalance only on a real change
      if (up !== s.parked || Math.abs(want - have) >= 0.1) { s.idle *= 1 - cost * Math.abs(want - have); s.share = want; } s.parked = up; }
    else if (up !== s.parked) { s.idle *= 1 - cost; s.parked = up; }
    if (h.beforeExits) h.beforeExits(s, i);
    // 2. sell picks whose trade exits today
    for (let k = s.pos.length - 1; k >= 0; k--) {
      const p = s.pos[k], px = h.exitPrice(p, i); if (px == null) continue;
      let v = p.q * px * (1 - cost); if (s.parked) v *= 1 - cost;
      s.idle += v; s.closed.push(h.record(p, i, v, px)); s.pos.splice(k, 1);
    }
    // 3. value the account, then buy today's signals in order while there are free slots and money
    let val = s.idle;
    s.pos.forEach(p => { const x = h.markPrice(p, i); if (x != null) p.last = x; val += p.q * p.last; });
    h.candidates(i, s).forEach(c => {
      if (s.pos.length >= maxPicks || s.pos.some(p => p.key === c.key)) return;
      const amt = Math.min(val * Math.min(maxWeight, (c.size ?? 1) * risk / c.risk), s.idle); if (amt < 1) return;
      s.idle -= amt; let net = amt * (1 - cost); if (s.parked) net *= 1 - cost;
      s.pos.push(Object.assign({ q: net / c.entry, q0: net / c.entry, last: c.entry, cost: amt, day: i }, c));
    });
    let v2 = s.idle; s.pos.forEach(p => v2 += p.q * p.last); s.eq.push(v2);
  }
  return s;
}

module.exports = { runAccount };
