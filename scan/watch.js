// Pay Zone watch list: is the newest rule earning its place? The monthly stress test compares it with the rule it replaced, on prices nobody
// had seen when it was chosen. Nothing here changes the scan, the alerts or the bot.
//   coreV14 (30 Dec 2026): the v1.4 Bitcoin core (above both averages, less when Bitcoin swings more) against v1.3 (all in above the 150-day).
//   It was adopted for smaller falls, not for more profit: tested with many other settings, its profit was about the same.
'use strict';
const rd = (x, n = 4) => (x == null || !isFinite(x) ? null : +(+x).toPrecision(n));

// closes, averages and v1.4 shares by day (oldest first), day: 'YYYY-MM-DD' of each · a decision at one close earns from there to the next
function coreV14({ c, share, sma150, day, cost = 0.002, band = 0.05 }) {
  const n = c.length,
    was = c.map((x, i) => (x > sma150[i] ? 1 : 0));
  const run = (want, from) => {
    let i0 = day.findIndex(d => d >= from),
      v = 1000,
      w = 0,
      pk = v,
      dd = 0,
      trades = 0;
    if (i0 < 0) i0 = n - 1;
    for (let i = i0; i < n; i++) {
      pk = Math.max(pk, v);
      dd = Math.min(dd, v / pk - 1);
      if (i === n - 1) break;
      const off = Math.abs(want[i] - w);
      if (off > band || (want[i] === 0 && w > 0)) {
        v *= 1 - cost * off;
        w = want[i];
        trades++;
      }
      const m = c[i + 1] / c[i],
        g = 1 - w + w * m;
      v *= g;
      w = (w * m) / g;
    }
    return { final: Math.round(v), dd: rd(dd, 3), trades };
  };
  const since = from => ({ v13: run(was, from), v14: run(share, from), days: day.filter(d => d >= from).length });
  return { found: '2026-12-30', s2019: since('2019-01-01'), s2022: since('2022-01-01'), unseen: since('2026-12-31') }; // unseen: only days after the rule was chosen
}
module.exports = { coreV14 };
