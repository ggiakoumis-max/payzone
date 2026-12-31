// Bitcoin halving-cycle clock, for the Telegram alert. Context only: it never changes a signal.
// Same dates and phase rules as the page's cycle clock (site/app.js, CYC); dev/test.js checks the two agree.
'use strict';
const HALVINGS = ['2012-11-28', '2016-07-09', '2020-05-11', '2024-04-20'];
const NEXT = '2028-04-15'; // estimate: the halving happens at block 1,050,000, so the date can move by a few weeks
// [halving, top date, bottom date before the next halving]
const PAST = [
  ['2012-11-28', '2013-12-04', '2015-01-14'],
  ['2016-07-09', '2017-12-17', '2018-12-15'],
  ['2020-05-11', '2021-11-10', '2022-11-21'],
  ['2024-04-20', '2025-10-06', null]
];
const dayN = s => Date.parse(s + 'T00:00:00Z') / 864e5;

// date: 'YYYY-MM-DD' (the day the alert is for)
function cycle(date) {
  const today = dayN(date),
    H = HALVINGS.map(dayN),
    last = H.filter(h => h <= today).pop(),
    next = dayN(NEXT);
  const T = next - last,
    d = today - last,
    toNext = next - today;
  const tops = PAST.slice(1).map(c => dayN(c[1]) - dayN(c[0]));
  const bots = PAST.filter(c => c[2]).map(c => H[HALVINGS.indexOf(c[0]) + 1] - dayN(c[2]));
  const tLo = Math.min(...tops),
    tHi = Math.max(...tops),
    bLo = Math.min(...bots, 500),
    bHi = Math.max(...bots);
  const Z = [
    [0, tLo - 15, 'past bull runs'],
    [tLo - 15, tHi + 15, 'past tops'],
    [tHi + 15, T - bHi, 'past bear markets'],
    [T - bHi, T - bLo, 'past bottoms (the 500-day area)'],
    [T - bLo, T, 'past recoveries into the halving']
  ];
  const zone = Z.find(z => d >= z[0] && d < z[1]) || Z[Z.length - 1];
  return {
    d,
    toNext,
    m500: next - 500 - today,
    phase: zone[2],
    mark500: new Date((next - 500) * 864e5).toISOString().slice(0, 10)
  };
}
function cycleLine(date) {
  const c = cycle(date);
  const m =
    c.m500 > 0
      ? `500-day mark in ${c.m500} days`
      : c.m500 === 0
        ? '500-day mark today'
        : `500-day mark was ${-c.m500} days ago`;
  return `🟣 Cycle clock (context only, not a signal): day ${c.d} since the halving · phase: ${c.phase} · ${m} · next halving in ~${c.toNext} days`;
}
module.exports = { cycle, cycleLine, HALVINGS, NEXT };
