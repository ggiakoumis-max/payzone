// Pay Zone scan check: a second opinion on every scan, before it is saved. No network. Used by scan/run.js.
// It works out every coin's status and stops again from the raw exchange candles, with its own code (deliberately NOT
// engine/rules.js: sharing code would share its bugs), and looks for damaged data.
//   checkScan(scan, prev, raw, now) -> { block, aside, items: [{ level, text }] }     raw: symbol -> candles as downloaded
//   block   the whole scan can't be trusted (Bitcoin wrong, or many coins): it isn't saved, so the bot won't trade on it
//   aside   coins that can't be trusted: setAside() takes them out, so nothing is bought or sold on bad data and the bot
//           keeps any it holds, with its stop-loss on Binance, and warns
//   level   'red' = Telegram · 'yellow' = shown on the page only
'use strict';
const { SAME_SIGNALS } = require('../engine/rules'); // only the list of version names, none of the calculations
const DAY = 864e5;
const iso = t => new Date(t).toISOString().slice(0, 10);
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const near = (a, b, tol = 2e-4) =>
  a == null || b == null ? a == null && b == null : Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b), 1e-12);
const isOpen = c => c.status === 'in' || c.status === 'buy';

// The rulebook (v1.5), written out a second time. k: raw candles · btc: Bitcoin's close by day · returns today's reading
function secondOpinion(k, btc, isBtc, now) {
  const d = k.filter(x => +x[6] < now).map(x => ({ t: +x[0], h: +x[2], l: +x[3], c: +x[4], q: +x[7] })),
    n = d.length;
  if (n < 201) return null; // the 200-day average plus one day
  const avg = (i, m) => {
    let s = 0;
    for (let j = i - m + 1; j <= i; j++) s += d[j].c;
    return s / m;
  };
  const atr = [];
  let first = 0;
  d.forEach((x, i) => {
    const pc = i ? d[i - 1].c : x.c,
      range = Math.max(x.h, i ? pc : x.h) - Math.min(x.l, i ? pc : x.l);
    if (i < 20) {
      first += range;
      atr.push(i === 19 ? first / 20 : NaN);
    } else atr.push(atr[i - 1] + (range - atr[i - 1]) / 20);
  });
  const beatsBtc = i => {
    if (isBtc) return true;
    let s = 0;
    for (let j = i - 49; j <= i; j++) {
      const b = j >= 0 && btc.get(Math.floor(d[j].t / DAY));
      if (!b) return false;
      s += d[j].c / b;
    }
    return d[i].c / btc.get(Math.floor(d[i].t / DAY)) > s / 50;
  };
  const high55 = (from, to) => {
    let m = 0;
    for (let j = from; j <= to; j++) m = Math.max(m, d[j].h);
    return m;
  };
  let on = false,
    best,
    width,
    stop,
    since,
    soldToday = false;
  for (let i = 200; i < n; i++) {
    soldToday = false;
    const c = d[i].c;
    if (!on) {
      if (c > high55(i - 55, i - 1) && c > avg(i, 200) && beatsBtc(i)) {
        on = true;
        best = c;
        width = 3.5;
        stop = c - 3.5 * atr[i];
        since = i;
      }
      continue;
    }
    if (c > best) best = c;
    if (c >= 2 * d[i - 15].c) width = 2;
    if (best - width * atr[i] > stop) stop = best - width * atr[i];
    if (c < stop) {
      on = false;
      soldToday = true;
    }
  }
  const i = n - 1,
    vol = d.slice(-30);
  // Bitcoin core: above both averages, and full size only while its yearly swing over 60 days is 50% or less
  const moves = d.slice(-60).map((x, j) => Math.log(x.c / d[n - 61 + j].c)),
    swing = Math.sqrt(365 * (mean(moves.map(x => x * x)) - mean(moves) ** 2));
  const hold = d[i].c > avg(i, 150) && d[i].c > avg(i, 50) ? (swing > 0.5 ? 0.5 / swing : 1) : 0;
  return {
    asOf: iso(d[i].t),
    px: d[i].c,
    sma200: avg(i, 200),
    sma150: avg(i, 150),
    sma50: avg(i, 50),
    hold,
    status: on ? (since === i ? 'buy' : 'in') : soldToday ? 'sell' : 'out',
    entryDate: on ? iso(d[since].t) : null,
    stop: on ? stop : null,
    safety: on ? stop - 2 * atr[i] : null,
    vol30: mean(vol.map(x => x.q))
  };
}

// Damaged candles: returns what is wrong, or null. Only the last 250 days matter for today's reading.
function badCandles(k, now, want) {
  const d = k.filter(x => +x[6] < now).slice(-250);
  if (!d.length) return 'no finished candles';
  for (let i = 0; i < d.length; i++) {
    const [t, , h, l, c] = d[i].map(Number);
    if (![t, h, l, c].every(isFinite) || !(l > 0) || h < l * (1 - 1e-9) || c > h * (1 + 1e-9) || c < l * (1 - 1e-9))
      return `impossible price on ${iso(t)}`;
    if (i && !(t > +d[i - 1][0])) return `repeated or shuffled days at ${iso(t)}`;
  }
  const last = iso(+d[d.length - 1][0]);
  return last === want ? null : `prices stop at ${last}`;
}

// Days missing from the last 30. Only a warning: a coin that was halted for a few days must still be able to give its exit.
function gap(k, now) {
  const d = k.filter(x => +x[6] < now).slice(-30);
  for (let i = 1; i < d.length; i++) if (d[i][0] - d[i - 1][0] > DAY) return iso(+d[i][0]);
  return null;
}

function checkScan(scan, prev, raw, now = Date.now()) {
  const items = [],
    aside = new Set(),
    say = (level, text) => items.push({ level, text });
  let block = null;
  const stopAll = why => {
    if (!block) block = why;
  };
  const all = [...(scan.coins || []), ...(scan.followed || [])],
    M = scan.market || {},
    get = s => raw.get(s);
  const want = iso(Math.floor(now / DAY) * DAY - DAY); // the latest finished daily candle
  const picks = scan.picks || [],
    pick = new Map(picks.map(p => [p.sym, p]));
  const matters = c =>
    (isOpen(c) && (c.top50 || (scan.followed || []).includes(c))) || c.status === 'sell' || pick.has(c.sym); // a coin someone could hold or buy today
  const drop = (c, why) => {
    if (aside.has(c.sym)) return;
    aside.add(c.sym);
    say(matters(c) ? 'red' : 'yellow', `${c.sym}: ${why}. Set aside today: no buy or sell on this data`);
  };

  // 1. Bitcoin first: everything else is measured against it
  const kb = get('BTC'),
    btcBad = kb ? badCandles(kb, now, want) : 'no prices',
    b = btcBad ? null : secondOpinion(kb, null, true, now);
  if (!b) stopAll(`Bitcoin's prices are damaged (${btcBad || 'too short'})`);
  else if (
    !near(M.btcPx, b.px) ||
    !near(M.sma150, b.sma150) ||
    !near(M.sma200, b.sma200) ||
    !near(M.sma50, b.sma50) ||
    !near(M.coreShare, b.hold, 2e-3) ||
    M.coreUp !== b.hold > 0 ||
    M.light !== (b.hold > 0 ? 'up' : b.px > b.sma150 || b.px > b.sma50 ? 'choppy' : 'down') ||
    M.btcUp !== b.px > b.sma200
  )
    stopAll(
      `Bitcoin's trend doesn't match the second calculation (scan: ${M.light}, ${Math.round(M.coreShare * 100)}% in Bitcoin, averages $${M.sma50} and $${M.sma150}; check: ${Math.round(b.hold * 100)}%, $${+b.sma50.toPrecision(6)} and $${+b.sma150.toPrecision(6)})`
    );
  if (block) return { block, aside: [], items: [{ level: 'red', text: block }], checked: 0 };

  // 2. every coin: clean candles, then the rules worked out a second time
  const btc = new Map(kb.map(x => [Math.floor(+x[0] / DAY), +x[4]])),
    view = new Map();
  let wrong = 0;
  all.forEach(c => {
    const k = get(c.sym);
    if (!k) return drop(c, 'the scan shows it but no prices were downloaded');
    const bad = badCandles(k, now, want),
      o = secondOpinion(k, btc, c.sym === 'BTC', now);
    if (o) view.set(c.sym, o);
    if (bad) return drop(c, `damaged price data (${bad})`);
    if (!o) return drop(c, 'too little price history');
    const off = ['status', 'entryDate', 'asOf']
      .filter(f => (c[f] ?? null) !== (o[f] ?? null))
      .concat(['px', 'stop', 'safety'].filter(f => !near(c[f], o[f])));
    if (c.trend !== o.px > o.sma200) off.push('trend');
    if (off.length) {
      wrong++;
      return drop(
        c,
        `the second calculation disagrees (${off.map(f => (f === 'trend' ? 'trend' : `${f}: scan ${c[f]}, check ${typeof o[f] === 'number' ? +o[f].toPrecision(6) : o[f]}`)).join('; ')})`
      );
    }
    if (isOpen(c) && !(c.stop <= c.px * (1 + 1e-6) && c.safety < c.stop))
      return drop(c, `its stop ($${c.stop}) isn't below its price ($${c.px})`);
    const hole = gap(k, now);
    if (hole)
      say(
        matters(c) || c.sym === 'BTC' ? 'red' : 'yellow',
        `${c.sym}: days are missing from its prices just before ${hole}. Its stop may be slightly off for a few weeks`
      );
    const d = k.filter(x => +x[6] < now),
      a = +d[d.length - 1][4],
      y = +d[d.length - 2][4];
    if (Math.abs(Math.log(a / y)) > Math.log(1.6))
      say(
        matters(c) ? 'red' : 'yellow',
        `${c.sym} moved ${Math.round((a / y - 1) * 100)}% in one day. The prices agree with the coin list, so nothing was changed, but have a look`
      );
  });
  if (wrong >= 5) stopAll(`${wrong} of ${all.length} coins don't match the second calculation`);

  // 3. breadth and the picks list
  const top = (scan.coins || [])
    .filter(c => c.sym !== 'BTC' && c.listed !== false && view.has(c.sym))
    .map(c => view.get(c.sym))
    .sort((x, y) => y.vol30 - x.vol30)
    .slice(0, 50);
  const breadth = top.length >= 10 ? top.filter(o => o.px > o.sma200).length / top.length : null;
  if (
    breadth != null &&
    (M.breadth == null ||
      Math.abs(M.breadth - breadth) > 0.021 ||
      (M.breadthOk !== breadth >= 0.4 && Math.abs(breadth - 0.4) > 0.021))
  )
    stopAll(`market breadth doesn't match the second calculation (scan ${M.breadth}, check ${breadth.toFixed(3)})`);
  if (picks.length && (!M.coreUp || !M.btcUp || M.breadthOk === false))
    stopAll('there are picks although the market filters are closed');
  if (picks.length > 8 || new Set(picks.map(p => p.sym)).size !== picks.length)
    stopAll('the picks list is too long or repeats a coin');
  picks.forEach(p => {
    const c = all.find(x => x.sym === p.sym);
    if (!c) return drop({ sym: p.sym }, 'picked, but not among the scanned coins');
    if (
      !(p.stop < p.entry && p.safety < p.stop && p.safety > 0 && p.risk > 0 && p.risk <= 0.35) ||
      (p.type === 'buy' && (c.status !== 'buy' || !near(p.stop, c.stop) || !near(p.safety, c.safety))) ||
      !c.top50 ||
      c.listed === false
    )
      drop(c, "its pick details don't add up");
  });

  // 4. against the previous scan: nothing may vanish, and an exit stop only ever rises
  if (prev && Array.isArray(prev.coins) && SAME_SIGNALS.includes(prev.rules)) {
    const now1 = new Map(all.map(c => [c.sym, c])),
      follow = new Set((scan.follow || []).map(f => f.sym));
    [...prev.coins, ...(prev.followed || [])]
      .filter(p => p.sym !== 'BTC' && isOpen(p) && (p.top50 || (prev.followed || []).includes(p)))
      .forEach(p => {
        const c = now1.get(p.sym);
        if (!c) {
          if (!follow.has(p.sym)) say('red', `${p.sym} was open yesterday and is gone from the scan, with no exit`);
          else
            say(
              'red',
              `${p.sym} is open but its prices couldn't be loaded today: its stop can't move and an exit can't be signalled`
            );
          return;
        }
        if (aside.has(p.sym)) return;
        if (isOpen(c) && c.entryDate === p.entryDate && c.src === p.src && c.stop < p.stop * (1 - 2e-4))
          say(
            'red',
            `${p.sym}: its exit stop fell from $${p.stop} to $${c.stop}. Stops only rise, so its price history was changed by the exchange`
          );
        if (c.status === 'out' && !(c.lastExit > p.asOf))
          say(
            'red',
            `${p.sym} was open yesterday and now shows as never bought: its price history was changed by the exchange`
          );
        if (isOpen(c) && c.entryDate !== p.entryDate && !(c.entryDate > p.asOf))
          say('yellow', `${p.sym}: its buy date changed from ${p.entryDate} to ${c.entryDate}`);
      });
    if (scan.coins.length < prev.coins.length * 0.8)
      say('yellow', `only ${scan.coins.length} coins today, ${prev.coins.length} last time`);
  }
  // 5. the extras: the page still works without them, but they shouldn't fail quietly
  if (!scan.live || scan.live.error)
    say('yellow', `the live record couldn't be worked out${scan.live ? ` (${scan.live.error})` : ''}`);
  else {
    if (!scan.live.bot || scan.live.bot.error) say('yellow', "the bot dry run couldn't be worked out");
    if (['eq', 'core', 'btc'].some(k => (scan.live[k] || []).some(v => !(v > 0))))
      say('yellow', 'the live record holds impossible values');
  }
  if (!M.earn || ![0, 0.45, 0.9].includes(M.earn.share))
    say('yellow', 'no valid Earn reading: the bot keeps its cash ready');
  if (scan.exchange == null)
    say('yellow', "the list of Binance's coins is missing. The bot still checks every coin on Binance itself");
  if (scan.traded === false)
    say(
      'yellow',
      "Binance's list of most-traded coins couldn't be read, so a pick outside the 100 biggest coins may be missing today"
    );
  if (scan.source && scan.source.candles !== 'Binance')
    say('yellow', `prices came from ${scan.source.candles} (backup), not Binance`);

  if (block) items.unshift({ level: 'red', text: block });
  return { block, aside: block ? [] : [...aside], items, checked: view.size };
}

// Takes coins that failed the check out of the scan. They stay on the follow list, so they are tried again tomorrow.
function setAside(scan, syms) {
  if (!syms.length) return scan;
  const bad = new Set(syms),
    keep = x => !bad.has(x.sym),
    today = ((scan.live && scan.live.days) || []).slice(-1)[0];
  const open = [...scan.coins, ...(scan.followed || [])].filter(
    c => bad.has(c.sym) && c.sym !== 'BTC' && isOpen(c) && (c.top50 || (scan.followed || []).includes(c))
  );
  scan.follow = [
    ...(scan.follow || []),
    ...open
      .filter(c => !(scan.follow || []).some(f => f.sym === c.sym))
      .map(c => ({ sym: c.sym, name: c.name, px: c.px, seen: c.asOf }))
  ];
  scan.coins = scan.coins.filter(keep);
  scan.followed = (scan.followed || []).filter(keep);
  scan.picks = scan.picks.filter(keep);
  scan.count = scan.coins.length;
  if (scan.watch) scan.watch = scan.watch.filter(s => !bad.has(s));
  if (scan.live && scan.live.log) scan.live.log = scan.live.log.filter(x => !(bad.has(x.s) && x.d === dayOf(today))); // today's signal isn't remembered either
  scan.failed = [...(scan.failed || []), ...syms.map(sym => ({ sym, why: 'set aside by the health check' }))];
  return scan;
}
const dayOf = d => (typeof d === 'number' ? iso(d) : d);

const levelOf = items => (items.some(i => i.level === 'red') ? 'red' : items.length ? 'yellow' : 'green');
module.exports = { checkScan, setAside, levelOf };
