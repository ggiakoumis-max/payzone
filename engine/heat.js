// Market heat: Bitcoin's funding rate (the fee traders using leverage pay), as context for the alert. Never a signal.
// Levels come from the 23 Dec 2026 stress test (Bitcoin's next 30 days after each level, 2020 on). The page uses the
// same levels (site/app.js, HEAT); dev/test.js checks they agree.
'use strict';
const LEVELS = [0, 0.1, 0.3, 0.5];
// fund7: 7-day average funding, as a yearly rate (0.06 = 6% a year)
function heat(fund7) {
  if (fund7 == null || !isFinite(fund7)) return null;
  if (fund7 < LEVELS[0])
    return { icon: '🟢', label: 'negative', note: 'bets on a fall are crowded; in the past often near rebounds' };
  if (fund7 < LEVELS[1]) return { icon: '🟢', label: 'normal', note: 'no sign of overheating' };
  if (fund7 < LEVELS[2]) return { icon: '🟡', label: 'warm', note: 'leverage building, usually still fine' };
  if (fund7 < LEVELS[3])
    return {
      icon: '🟠',
      label: 'hot',
      note: 'liquidation risk high; in the past Bitcoin fell 10%+ within a month about 1 time in 3'
    };
  return { icon: '🔴', label: 'very hot', note: 'euphoric; sharp swings both ways' };
}
function heatLine(h) {
  if (!h || h.fund7 == null) return null;
  const v = heat(h.fund7);
  if (!v) return null;
  return `🌡️ Market heat (context only): Bitcoin funding ${(h.fund7 * 100).toFixed(0)}% a year · ${v.icon} ${v.label}, ${v.note}`;
}
module.exports = { heat, heatLine, LEVELS };
