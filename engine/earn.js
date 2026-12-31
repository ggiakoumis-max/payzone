// Earn recall rule: how much of the core's waiting cash may sit in an Earn product, decided by Bitcoin's
// daily closes. The cash comes back out of Earn BEFORE the 150-day buy signal, because Earn can take up to 48 hours
// to redeem and buying a day late cost about 30% in testing. A false alarm only costs a few days' interest.
//
//   up        Bitcoin above its 150-day average: nothing in Earn, so the cash is ready whenever the core buys
//   flip      within 2% below the 150-day average: everything out of Earn, no new deposits
//   turning   above its 50-day average, or within 5% of the 150-day: half out (45% of the cash stays in Earn)
//   bear      more than 5% below and under its 50-day average: 90% in Earn, 10% kept ready
//   after a recall, the cash goes back into Earn only once Bitcoin has closed more than 8% below its 150-day
//   average for 5 days in a row (stops the money bouncing in and out on every wobble)
'use strict';

const EARN = { slowN: 150, fastN: 50, share: 0.9, halfShare: 0.45, near: 0.05, flip: 0.02, deep: 0.08, deepDays: 5 };
const SHARE = P => ({ up: 0, flip: 0, turning: P.halfShare, bear: P.share });
const WHY = {
  up: 'Bitcoin is above its 150-day average: cash stays out of Earn, ready to buy',
  flip: 'Bitcoin is within 2% of its 150-day average: all cash out of Earn, ready to buy',
  turning: 'Bitcoin is turning up: half the cash out of Earn',
  bear: 'Bitcoin is well below its 150-day average: 90% of the cash in Earn, 10% ready'
};

const smaAt = (C, i, n) => {
  if (i < n - 1) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += C[k];
  return s / n;
};

// One stage per daily close (null until there are 150 closes). Walks the history, so the 5-day rule is exact.
function earnStages(C, P = EARN) {
  const out = Array(C.length).fill(null),
    share = SHARE(P);
  let prev = null,
    deepRun = 0;
  for (let i = 0; i < C.length; i++) {
    const slow = smaAt(C, i, P.slowN),
      fast = smaAt(C, i, P.fastN);
    if (!(slow > 0) || !(fast > 0)) continue;
    const gap = C[i] / slow - 1;
    let stage;
    if (gap > 0) stage = 'up';
    else if (gap >= -P.flip) stage = 'flip';
    else if (gap >= -P.near || C[i] > fast) stage = 'turning';
    else stage = 'low'; // bear-looking close: more than 5% below the 150-day and under the 50-day
    // bear-looking days more than 8% below, in a row; any recall signal resets the count
    deepRun = stage === 'low' && gap < -P.deep ? deepRun + 1 : 0;
    if (stage === 'low') {
      if (prev === null || prev === 'bear' || deepRun >= P.deepDays) stage = 'bear';
      else stage = prev === 'up' ? 'flip' : prev; // recalled: stay out until the 5-day rule says the bear is back
    }
    out[i] = { stage, share: share[stage], gap: Math.round(gap * 1000) / 1000 };
    prev = stage;
  }
  return out;
}

// Today's stage from a run of daily closes (oldest first), with its reason. null if there isn't enough history.
function earnNow(C, P = EARN) {
  const s = earnStages(C, P).at(-1);
  return s ? Object.assign({}, s, { why: WHY[s.stage] }) : null;
}

const ICON = { up: '🟢', flip: '🟠', turning: '🟡', bear: '🔵' };
const earnLine = e =>
  e ? `${ICON[e.stage]} Earn: ${Math.round(e.share * 100)}% of waiting cash in Binance Earn · ${e.why}` : null;

module.exports = { earnStages, earnNow, earnLine };
