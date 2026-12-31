// The model account, day by day: one implementation shared by the live record (engine/scan.js) and the stress test
// (scan/backtest.js), so the two can never drift apart.
//
// Money not in picks is the "idle" pot: held in Bitcoin as far as the core rule says (engine/rules.js), the rest as cash
// earning cashYield. Picks are bought from the pot, sized so a stop-out loses `risk` of the account (at most maxWeight
// of it), and sold when their trade exits or the core rule goes to cash (one light for everything, rules v1.5). Costs: `cost` per trade, plus one more on the share of the pot in Bitcoin, because
// buying a pick then means selling Bitcoin first (and selling a pick means buying Bitcoin back).
//
// Each caller supplies its data through hooks, so the money rules live here once:
//   btcClose(i)          Bitcoin's close on day i, or null for a missing day (the account just carries over)
//   coreUp(i)            the share of the pot to hold in Bitcoin, 0 to 1 (true = 1, false = 0)
//   exitPrice(p, i)      the price a held pick sells at on day i, or null to keep holding
//   markPrice(p, i)      today's price for valuing a held pick, or null to keep the last one
//   candidates(i, s)     today's buy signals, best first (none unless the core rule held Bitcoin when they were given): [{ key, entry, risk, size?, ...extra }] (size scales risk)
//   record(p, i, value, px)  what to keep about a pick when it is sold
//   cashShare(i)         optional: share of the cash earning cashYield on day i (Earn recall rule); default all of it
'use strict';
const BAND = 0.05; // the Bitcoin share is only adjusted when it is more than 5% of the pot off

function runAccount(days, h, { start = 1000, cost, cashYield, risk, maxPicks, maxWeight }) {
  const s = { idle: start, parked: 0, pos: [], closed: [], eq: [] };
  let prevBc = null;
  for (let i = 0; i < days; i++) {
    const bc = h.btcClose(i);
    if (bc == null) {
      s.eq.push(s.eq.length ? s.eq[s.eq.length - 1] : start);
      continue;
    }
    // 1. the pot moves with Bitcoin, or earns interest as cash; switching costs one trade
    const move = prevBc ? bc / prevBc : 1,
      grow = s.parked * move + (1 - s.parked) * (1 + (cashYield / 365) * (h.cashShare ? h.cashShare(i) : 1));
    s.idle *= grow;
    s.parked = s.parked === 1 ? 1 : (s.parked * move) / grow;
    prevBc = bc;
    const up = +h.coreUp(i),
      off = Math.abs(up - s.parked);
    if (off > BAND || (off > 0 && up === 0)) {
      s.idle *= 1 - cost * off;
      s.parked = up;
    } // small drifts are left alone, as the bot does; out means all out
    // 2. sell picks whose trade exits today, and all of them when the core rule is out of Bitcoin
    for (let k = s.pos.length - 1; k >= 0; k--) {
      const p = s.pos[k],
        px = h.exitPrice(p, i) ?? (up > 0 ? null : (h.markPrice(p, i) ?? p.last));
      if (px == null) continue;
      let v = p.q * px * (1 - cost);
      v *= 1 - cost * s.parked;
      s.idle += v;
      s.closed.push(h.record(p, i, v, px));
      s.pos.splice(k, 1);
    }
    // 3. value the account, then buy today's signals in order while there are free slots and money
    let val = s.idle;
    s.pos.forEach(p => {
      const x = h.markPrice(p, i);
      if (x != null) p.last = x;
      val += p.q * p.last;
    });
    h.candidates(i, s).forEach(c => {
      if (s.pos.length >= maxPicks || s.pos.some(p => p.key === c.key)) return;
      const amt = Math.min(val * Math.min(maxWeight, ((c.size ?? 1) * risk) / c.risk), s.idle);
      if (amt < 1) return;
      s.idle -= amt;
      let net = amt * (1 - cost);
      net *= 1 - cost * s.parked;
      s.pos.push(Object.assign({ q: net / c.entry, q0: net / c.entry, last: c.entry, cost: amt, day: i }, c));
    });
    let v2 = s.idle;
    s.pos.forEach(p => (v2 += p.q * p.last));
    s.eq.push(v2);
  }
  return s;
}

module.exports = { runAccount };
