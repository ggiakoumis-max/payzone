// Pay Zone watch list: ideas that nearly passed. They are NOT rules: the scan, the alerts and the bot don't use them. The monthly stress test
// measures them on fresh prices, so they can be judged later on days nobody had seen when the idea was found.
//   early50 (30 Dec 2026): Bitcoin core as now (above the 150-day average), but also out while Bitcoin closes below its 50-day average.
//   Why it isn't a rule: it beat the core from 2019 and 2022 with a smaller worst fall, but it helped in only about 2 of every 5 early
//   sales, and without its two best ones the gain disappears.
'use strict';
const rd = (x, n = 4) => x == null || !isFinite(x) ? null : +(+x).toPrecision(n);

// closes and averages by day (oldest first), day: 'YYYY-MM-DD' of each · a decision at one close earns from there to the next
function early50({ c, sma50, sma150, day, cost = 0.002 }) {
  const n = c.length, now = c.map((x, i) => x > sma150[i]), early = c.map((x, i) => x > sma150[i] && x > sma50[i]);
  const run = (sig, from) => { let i0 = day.findIndex(d => d >= from), v = 1000, held = false, pk = v, dd = 0; if (i0 < 0) i0 = n - 1; const eq = new Array(n).fill(null);
    for (let i = i0; i < n; i++) { eq[i] = v; pk = Math.max(pk, v); dd = Math.min(dd, v / pk - 1); if (i === n - 1) break; if (sig[i] !== held) { v *= 1 - cost; held = sig[i]; } if (held) v *= c[i + 1] / c[i]; }
    return { final: Math.round(v), dd: rd(dd, 3), eq, i0 }; };
  // every stretch when the two differ: how much better (or worse) the early sale came out, costs included
  const since = from => { const a = run(now, from), b = run(early, from), g = [];
    for (let i = a.i0; i < n - 1; i++) if (now[i] !== early[i]) { let j = i; while (j < n - 1 && now[j] !== early[j]) j++; const e = Math.min(j + 1, n - 1); g.push(b.eq[e] / a.eq[e] / (b.eq[i] / a.eq[i]) - 1); i = j; }
    const best = g.slice().sort((x, y) => y - x), all = x => x.reduce((p, y) => p * (1 + y), 1);
    return { now: { final: a.final, dd: a.dd }, early: { final: b.final, dd: b.dd }, times: g.length, helped: g.filter(x => x > 0).length, gain: rd(all(g) - 1, 3), gainWithoutBest2: rd(all(best.slice(2)) - 1, 3) }; };
  return { found: '2026-12-30', s2019: since('2019-01-01'), s2022: since('2022-01-01'), unseen: since('2026-12-31') }; // unseen: only days after the idea was found
}
module.exports = { early50 };
