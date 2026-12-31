// Pay Zone daily scan (the rules in engine/rules.js). Pure calculation: the caller supplies the data sources.
//   scan(top, { list, listed, traded, klines }) -> the scan result written to site/data/scan.json
//   traded        -> the most-traded coins on Binance, biggest first [{ symbol, price }], or null if unknown
//   list(top)     -> coins by market cap [{ id, symbol, name, tags, market_cap_rank, market_cap, current_price,
//                     price_change_percentage_24h, price_change_percentage_7d_in_currency }]
//   listed        -> array of coin symbols with a USDT spot pair on Binance (the bot's exchange), or null if unknown
//   klines(sym)   -> Binance-format daily candles [openTime, open, high, low, close, vol, closeTime, quoteVol], or null
// History: v18 standalone runner; v19 (Dec 2026) shares engine/rules.js with the stress test and drops unused code paths.
'use strict';
const { RULES: P, VERSION, SAME_SIGNALS, DAY, indicators, walk, tierOf, coreShare, lightOf } = require('./rules');
const { runAccount } = require('./account');
const { earnNow } = require('./earn');
const { excludedCoin, universe } = require('./coins');
const { DEFAULTS: BOT, safetyStop } = require('../autotrade/plan');
const { botSim, DRY_START } = require('./botsim'); // the auto-trader's own settings: the bot dry run follows them exactly
const CASH_YIELD = 0.04; // interest on the cash side (USDT in an Earn product), a year. The bot leaves its USDT in the account, so its dry run earns none

const ENGINE = 20;
const LIVE0 = Date.UTC(2026, 9, 1); // Live record start: a model $1,000 on these rules from 1 Oct 2026
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TOO_SHORT = `less than ${P.minDays} days of history`;
const RANKED = 100; // strength is measured among this many of the most-traded coins, as in the stress test
// where a stop-loss can really go: the rule's safety price, or the furthest below the price that Binance accepts
const binanceStop = (safety, px) => (safety > 0 && px > 0 ? safetyStop(safety, px, BOT).at : null);
const rd = (x, n = 4) => (x == null ? null : +(+x).toPrecision(n));
const day = t => new Date(t).toISOString().slice(0, 10);

// Daily candles for one coin, or the reason there are none
async function history(c, klines) {
  let k = null;
  try {
    k = await klines(c.symbol.toUpperCase());
  } catch {
    k = null;
  }
  if (!Array.isArray(k) || !k.length) return { why: 'not on Binance' };
  const now = Date.now(),
    done = k.filter(x => x[6] < now); // completed candles only
  // the same ticker can be a different coin on Binance: require the price within 10% of the market-cap list (a followed coin
  // that is no longer on the list is compared with its own last price instead, with more room)
  if (Math.abs(+k[k.length - 1][4] / c.current_price - 1) >= (c.room || 0.1))
    return { why: 'different coin on Binance' };
  if (done.length < P.minDays) return { why: TOO_SHORT };
  return {
    src: 'binance',
    t: done.map(x => x[0]),
    o: done.map(x => +x[1]),
    h: done.map(x => +x[2]),
    l: done.map(x => +x[3]),
    c: done.map(x => +x[4]),
    v: done.map(x => +x[7])
  };
}

// The rules applied to one coin: today's status, levels and its full trade record
function run(d, btcMap, isBtc, noRS) {
  const N = d.c.length,
    C = d.c,
    H = d.h;
  if (N < P.minDays) return null;
  const ind = indicators(d, t => btcMap && btcMap.get(Math.floor(t / DAY)), isBtc || !!noRS);
  if (!isBtc && !btcMap && !noRS) ind.rsOk.fill(false);
  const { trades, open } = walk(d, ind, P, true);
  const { sma, sma150, atr, rsOk, rsVs } = ind,
    core = isBtc ? coreShare(C) : null;
  const S = P.trendN,
    i = N - 1,
    px = C[i];

  // system equity on this coin alone (backtest column), same order of operations as before v19
  const entryAt = new Set(),
    exitAt = new Set();
  trades.forEach(t => {
    entryAt.add(t.ei);
    if (t.xi != null) exitAt.add(t.xi);
  });
  let eq = 1,
    pk = 1,
    mdd = 0,
    held = false;
  for (let k = S; k < N; k++) {
    if (held) eq *= C[k] / C[k - 1];
    if (exitAt.has(k)) {
      eq *= 1 - P.cost;
      held = false;
    } else if (entryAt.has(k)) {
      eq *= 1 - P.cost;
      held = true;
    }
    pk = Math.max(pk, eq);
    mdd = Math.min(mdd, eq / pk - 1);
  }
  const closed = trades.filter(t => t.xi != null);
  const wins = closed.filter(t => t.exit > t.entry).length;
  const tl = closed.map(t => ({
    t: d.t[t.ei],
    risk: t.risk,
    ret: (t.exit / t.entry) * (1 - P.cost) * (1 - P.cost) - 1,
    mfe: t.peak / t.entry - 1
  }));
  // sf: the Binance safety stop resting through each day of the trade (set after the previous close), for the bot dry run
  const safeBy = t => {
    const o = {};
    (t.sp || []).forEach((st, k) => {
      const j = t.ei + k;
      if (j + 1 < N && d.t[j + 1] >= LIVE0) o[d.t[j + 1]] = st - P.safetyK * atr[j];
    });
    return o;
  };
  const trs = trades.map(t => ({
    et: d.t[t.ei],
    ep: t.entry,
    risk: t.risk,
    xt: t.xi != null ? d.t[t.xi] : null,
    xp: t.xi != null ? t.exit : null,
    sf: safeBy(t)
  }));
  const last = trades[trades.length - 1];
  const lastSigI = last ? (last.xi != null ? last.xi : last.ei) : -1;
  const lastExit = closed[closed.length - 1];
  const fresh = lastSigI === i;
  const sellNow = fresh && last && last.xi === i;
  let nextHH = -Infinity;
  for (let k = i - P.entryN + 1; k <= i; k++) nextHH = Math.max(nextHH, H[k]);
  const stopNow = open ? open.stop : null; // walk() already ratcheted it with today's close and ATR
  return {
    asOf: day(d.t[i]),
    px,
    days: N,
    trend: px > sma[i],
    vs200: px / sma[i] - 1,
    status: open ? (fresh ? 'buy' : 'in') : sellNow ? 'sell' : 'out',
    sellRet: sellNow ? last.exit / last.entry - 1 : null,
    entryDate: open ? day(d.t[open.ei]) : null,
    entryPx: open ? open.entry : null,
    stop: stopNow,
    tight: !!open && open.m !== P.atrM,
    safety: open ? stopNow - P.safetyK * atr[i] : null, // Binance stop-loss: safety net below the close-based stop
    rs: rsOk[i],
    rsVs: rsVs[i],
    lastExit: lastExit ? day(d.t[lastExit.xi]) : null,
    lastExitRet: lastExit ? lastExit.exit / lastExit.entry - 1 : null,
    trigger: open ? null : nextHH, // a close above this (and above the 200-day, beating Bitcoin) = buy
    sma200: sma[i],
    sma150: sma150[i],
    core: core ? { sma50: core.sma50[i], vol: core.vol[i], share: core.share[i] } : null,
    atrPct: atr[i] / px,
    mom90: N > 90 ? px / C[i - 90] - 1 : null,
    atrNow: atr[i],
    barsIn: open ? i - open.ei : null,
    tl,
    trs: trs.filter(x => x.et >= LIVE0 - DAY * 400 && (x.xt == null || x.xt >= LIVE0)),
    qv30: d.v ? d.v.slice(-30).reduce((a, b) => a + b, 0) / Math.min(30, d.v.length) : null,
    rec: (() => {
      const o = { t: [], o: [], l: [], v: [], c: [], s150: [], cs: [], s200: [], m90: [], v200: [] };
      for (let k = 0; k < N; k++)
        if (d.t[k] >= LIVE0) {
          o.t.push(d.t[k]);
          o.o.push(d.o ? d.o[k] : k ? C[k - 1] : C[k]);
          o.l.push(d.l ? d.l[k] : null);
          o.v.push(d.v ? d.v[k] : null);
          o.c.push(C[k]);
          o.s150.push(sma150[k]);
          if (core) o.cs.push(core.share[k]);
          o.s200.push(sma[k]);
          o.m90.push(k >= 90 ? C[k] / C[k - 90] - 1 : null);
          o.v200.push(C[k] / sma[k] - 1);
        }
      return o;
    })(),
    momT: C.map((x, k) => (k >= 90 ? [d.t[k], x / C[k - 90] - 1] : null)).filter(Boolean),
    bt: {
      from: day(d.t[S]),
      sys: eq,
      hold: px / C[S],
      dd: mdd,
      trades: closed.length,
      win: closed.length ? wins / closed.length : null
    }
  };
}

// How past signals worked out, pooled
function summarise(a) {
  if (!a.length) return { n: 0 };
  const w = a.filter(x => x.ret > 0),
    l = a.filter(x => x.ret <= 0);
  const avg = v => (v.length ? v.reduce((s, x) => s + x.ret, 0) / v.length : null);
  const reach = k => a.filter(x => x.mfe >= k * x.risk).length / a.length;
  return {
    n: a.length,
    win: rd(w.length / a.length, 3),
    r1: rd(reach(1), 3),
    r2: rd(reach(2), 3),
    r3: rd(reach(3), 3),
    avgWin: rd(avg(w), 3),
    avgLoss: rd(avg(l), 3),
    avgRet: rd(avg(a), 3)
  };
}

// Live record: a model $1,000 following the rules from LIVE0, replayed from today's data. The money rules are in
// engine/account.js (shared with the stress test). The bot dry run below is deliberately separate: it fills orders a day
// later, at the next open, to show what a real bot would get.
// Signals are remembered: once a day has been scanned, its accepted signals (coin, day, size, order) are kept in live.log and
// replayed from there. Without that, a coin leaving today's top 50 would vanish from the past record, taking its result with it.
// extra = coins with a remembered signal or an open position that are no longer in the scan's list; they never count towards
// rankings or breadth. prevLive = the previous scan's record.
function liveRecord(rows, btcMap, extra = [], prevLive = null, minutes = new Map()) {
  // minutes: 5-minute candles by 'SYM|day', for the bot dry run's stop keeper days
  const btc = rows.find(r => r.sym === 'BTC');
  if (!btc || !btc.rec.t.length) return null;
  const days = btc.rec.t,
    cost = P.cost,
    risk = P.risk;
  const elig = rows.filter(r => r.pickable),
    ranking = rows.filter(r => r.ranked);
  elig.forEach(r => {
    try {
      const r2 = run(r._d, btcMap, false, true);
      r.trsNoRS = r2 ? r2.trs : [];
    } catch {
      r.trsNoRS = [];
    }
  });
  const pxOn = (r, t) => {
    const i = r.rec.t.indexOf(t);
    return i >= 0 ? r.rec.c[i] : null;
  };
  // breadth filter on each past day: the same 50 most-traded coins (Bitcoin excluded) as today's market reading
  const top50 = rows.filter(r => r.top50);
  const breadthOn = t => {
    let n = 0,
      up = 0;
    top50.forEach(r => {
      const i = r.rec.t.indexOf(t);
      const v = i >= 0 ? r.rec.v200[i] : null;
      if (v != null && isFinite(v)) {
        n++;
        if (v > 0) up++;
      }
    });
    return n < 10 || up / n >= P.breadthMin;
  };
  const pctArr = (arr, v) =>
    arr.filter(x => x != null && x < v).length / Math.max(1, arr.filter(x => x != null).length - 1);
  const old = prevLive && Array.isArray(prevLive.log) && prevLive.days ? prevLive : null,
    through = old ? old.days[old.days.length - 1] : '';
  const bySym = new Map([...extra, ...rows].map(r => [r.sym, r])),
    memo = new Map(),
    log = old ? old.log.slice() : [];
  // one day's buy signals, best first, sized by strength: every coin is ranked among the 100 most-traded, as in the stress test
  const rankSignals = (t, key) => {
    const di = days.indexOf(t);
    if (!(btc.rec.c[di] > btc.rec.s200[di]) || !breadthOn(t)) return [];
    const val = (r, k) => {
      const i = r.rec.t.indexOf(t);
      return i >= 0 ? r.rec[k][i] : null;
    };
    const found = elig
      .map(row => ({ row, tr: (row[key] || []).find(z => z.et === t && z.risk <= P.maxRisk) }))
      .filter(x => x.tr);
    if (!found.length) return [];
    const ms = ranking.map(r => val(r, 'm90')),
      vs = ranking.map(r => val(r, 'v200'));
    return found
      .map(({ row, tr }) => {
        const mp = pctArr(ms, val(row, 'm90'));
        return {
          tr: Object.assign({ sym: row.sym, row }, tr),
          size: P.tilt[tierOf(mp)],
          sc: 0.6 * mp + 0.2 * pctArr(vs, val(row, 'v200'))
        };
      })
      .sort((a, b) => b.sc - a.sc);
  };
  // the signals accepted at day di's close (whatever the light: the accounts below apply it, so the old rules can be compared)
  const signals = di => {
    if (memo.has(di)) return memo.get(di);
    const t = days[di],
      d = day(t);
    let out;
    if (d <= through) {
      out = old.log
        .filter(x => x.d === d)
        .map(x => {
          const row = bySym.get(x.s),
            tr = row && row.trs.find(z => z.et === t);
          return tr ? { tr: Object.assign({ sym: row.sym, row }, tr), size: x.z, sc: x.c } : null;
        })
        .filter(Boolean);
    } else {
      out = rankSignals(t, 'trs');
      out.forEach(x => log.push({ s: x.tr.sym, d, z: x.size, c: rd(x.sc, 6) }));
    }
    memo.set(di, out);
    return out;
  };
  // the model account (engine/account.js, shared with the stress test), on the live data
  function sim(key, withPicks, o = {}) {
    // o: { risk, noYield, start } to run the model at the bot's settings and capital
    const s = runAccount(
      days.length,
      {
        btcClose: di => btc.rec.c[di],
        coreUp: di => btc.rec.cs[di],
        exitPrice: (p, di) => (p.tr.xt === days[di] ? p.tr.xp : null),
        markPrice: (p, di) => pxOn(p.tr.row, days[di]),
        record: (p, di, v, px) => ({
          sym: p.tr.sym,
          in: day(p.tr.et),
          out: day(days[di]),
          ret: rd((px / p.tr.ep) * (1 - cost) * (1 - cost) - 1, 3),
          usd: Math.round(v - p.cost)
        }),
        candidates: di => {
          if (!(btc.rec.cs[di] > 0)) return []; // picks need the core rule to hold Bitcoin
          const found = !withPicks ? [] : key === 'trs' ? signals(di) : rankSignals(days[di], key);
          return found.map(x => ({ key: x.tr.sym, tr: x.tr, entry: x.tr.ep, risk: x.tr.risk, size: x.size, sc: x.sc }));
        }
      },
      {
        start: o.start ?? 1000,
        cost,
        cashYield: o.noYield ? 0 : CASH_YIELD,
        risk: o.risk ?? risk,
        maxPicks: P.maxPicks,
        maxWeight: P.maxWeight
      }
    );
    return {
      eq: s.eq.map(v => Math.round(v * 100) / 100),
      closed: s.closed,
      inBtc: s.parked > 0,
      open: s.pos.map(p => ({
        sym: p.tr.sym,
        in: day(p.tr.et),
        entry: rd(p.tr.ep, 6),
        now: rd(p.last, 6),
        ret: rd(p.last / p.tr.ep - 1, 3),
        usd: Math.round(p.q * p.last - p.cost)
      }))
    };
  }
  // Bot dry run: the auto-trader's exact protocol on paper from 1 Oct (engine/botsim.js, shared with the stress test).
  function bot(picksAnyLight = false) {
    const at = (r, k, t) => {
      const i = r.rec.t.indexOf(t);
      return i >= 0 ? r.rec[k][i] : null;
    };
    const adapt = tr =>
      tr.x ||
      (tr.x = {
        sym: tr.sym,
        ep: tr.ep,
        risk: tr.risk,
        xp: tr.xp,
        exitAt: i => tr.xt === days[i],
        open: i => at(tr.row, 'o', days[i]),
        low: i => at(tr.row, 'l', days[i]),
        close: i => pxOn(tr.row, days[i]),
        safety: i => tr.sf[days[i]],
        safetyNow: tr.row.safety,
        candles: i => minutes.get(tr.sym + '|' + days[i]),
        turnover: i => {
          const v = i > 0 ? at(tr.row, 'v', days[i - 1]) : null;
          return v;
        }
      });
    const r = botSim({
      n: days.length,
      cfg: BOT,
      cost,
      picksAnyLight,
      label: i => day(days[i]),
      btcOpen: i => btc.rec.o[i],
      btcClose: i => (i >= 0 ? btc.rec.c[i] : null),
      coreUp: i => btc.rec.cs[i],
      picksOn: i => btc.rec.c[i] > btc.rec.s200[i] && (signals(i).length > 0 || breadthOn(days[i])),
      cands: i => signals(i).map(x => ({ x: adapt(x.tr), size: x.size, sc: x.sc }))
    });
    r.fills = r.fills.slice(-30);
    r.need = r.need.map(x => [x.sym, days[x.day]]);
    return r;
  }
  const main = sim('trs', true),
    noRS = sim('trsNoRS', true),
    core = sim('trs', false);
  let dry = null;
  try {
    dry = bot();
  } catch (e) {
    dry = { error: String(e).slice(0, 120) };
  }
  // the same bot on the rules before v1.5 (picks whatever the light), so the two can be compared as time goes by
  let botOld = null;
  try {
    const b = bot(true);
    botOld = { eq: b.eq, need: b.need };
  } catch {
    botOld = null;
  }
  // the model at the bot's settings (1% risk, no interest on cash): what the dry run is compared with, so the gap shows only the bot's timing
  let botModel = null;
  try {
    botModel = sim('trs', true, { risk: BOT.risk, noYield: true, start: DRY_START }).eq;
  } catch {
    botModel = null;
  }
  return {
    start: day(LIVE0),
    rules: VERSION.replace('Pay Zone ', ''),
    days: days.map(day),
    eq: main.eq,
    btc: btc.rec.c.map(c => Math.round(((1000 * c) / btc.rec.c[0]) * 100) / 100),
    core: core.eq,
    noRS: noRS.eq,
    closed: main.closed,
    open: main.open,
    inBtc: main.inBtc,
    bot: dry,
    botOld,
    botModel,
    log
  };
}

async function scan(TOP, opts) {
  const list = await opts.list(TOP);
  const skipped = list
    .slice(0, 80)
    .filter(excludedCoin)
    .map(c => c.symbol.toUpperCase());
  const listed = opts.listed ? new Set(opts.listed) : null;
  const uni = universe(list, opts.traded, listed, TOP);

  // 1. price history
  const rows = [],
    failed = [],
    hist = [];
  for (const c of uni) {
    try {
      hist.push([c, await history(c, opts.klines)]);
    } catch (e) {
      failed.push({ sym: c.symbol.toUpperCase(), why: String(e).slice(0, 80) });
    }
    await sleep(opts.pause == null ? 120 : opts.pause);
  }
  const bh = hist.find(([c, d]) => c.symbol.toUpperCase() === 'BTC' && d.src);
  const btcMap = bh ? new Map(bh[1].t.map((t, i) => [Math.floor(t / DAY), bh[1].c[i]])) : null;

  // coins to keep watching although they are no longer in the top list: open positions (their stop must keep trailing and their
  // exit must still be signalled, whatever their rank) and coins with a signal in the live record
  const prev = opts.prev && SAME_SIGNALS.includes(opts.prev.rules) ? opts.prev : null,
    inList = new Set(uni.map(c => c.symbol.toUpperCase())),
    extra = [];
  const isOpen = r => r.status === 'in' || r.status === 'buy' || r.status === 'sell';
  const before = prev
    ? prev.follow || prev.coins.filter(isOpen).map(c => ({ sym: c.sym, name: c.name, px: c.px, seen: c.asOf }))
    : [];
  const want = new Map(before.map(f => [f.sym, f]));
  ((prev && prev.live && prev.live.log) || []).forEach(x => {
    if (!want.has(x.s)) want.set(x.s, { sym: x.s, name: x.s, px: (prev.watched || {})[x.s] || null, record: true });
  });
  for (const f of want.values()) {
    if (inList.has(f.sym)) continue;
    const c = list.find(x => x.symbol.toUpperCase() === f.sym && (x.name === f.name || f.record)) || {
      symbol: f.sym,
      name: f.name,
      market_cap_rank: null,
      market_cap: 0,
      current_price: f.px,
      room: 0.5
    };
    let d;
    try {
      d = await history(c, opts.klines);
    } catch (e) {
      d = { why: String(e).slice(0, 80) };
    }
    const r = d.src ? run(d, btcMap, false) : null;
    if (r)
      extra.push(
        Object.assign(
          {
            sym: f.sym,
            name: c.name,
            rank: c.market_cap_rank,
            mcap: c.market_cap || 0,
            chg7d: (c.price_change_percentage_7d_in_currency || 0) / 100,
            src: d.src,
            record: !!f.record,
            _d: d
          },
          r
        )
      );
    else if (!f.record) failed.push({ sym: f.sym, why: d.why || TOO_SHORT, following: true });
    await sleep(opts.pause == null ? 120 : opts.pause);
  }

  // 2. the rules on every coin
  hist.forEach(([c, d]) => {
    const sym = c.symbol.toUpperCase();
    if (!d.src) {
      failed.push({ sym, why: d.why });
      return;
    }
    try {
      const r = run(d, btcMap, sym === 'BTC');
      if (!r) {
        failed.push({ sym, why: TOO_SHORT });
        return;
      }
      rows.push(
        Object.assign(
          {
            sym,
            name: c.name,
            rank: c.market_cap_rank,
            mcap: c.market_cap || 0,
            chg7d: (c.price_change_percentage_7d_in_currency || 0) / 100,
            src: d.src,
            _d: d
          },
          r
        )
      );
    } catch (e) {
      failed.push({ sym, why: String(e).slice(0, 80) });
    }
  });
  // pick-eligible = the 50 most-traded coins (30-day volume), as in the backtest, and on Binance spot
  // (coins that aren't there don't take a place, and neither does Bitcoin, which is never a pick)
  const onBinance = r => !listed || listed.has(r.sym),
    byVolume = rows.filter(r => r.qv30 != null && onBinance(r)).sort((a, b) => b.qv30 - a.qv30);
  byVolume.forEach((r, i) => (r.ranked = i < RANKED));
  byVolume
    .filter(r => r.sym !== 'BTC')
    .forEach((r, i) => {
      r.volRank = i + 1;
      r.top50 = r.pickable = i < P.pickTop;
    });
  [...rows]
    .filter(r => r.mom90 != null)
    .sort((a, b) => b.mom90 - a.mom90)
    .forEach((r, i) => (r.momRank = i + 1));

  // 3. past signals, pooled by momentum tier and by volatility (similar coins)
  const byT = new Map();
  rows.forEach(r =>
    r.momT.forEach(([t, m]) => {
      if (!byT.has(t)) byT.set(t, []);
      byT.get(t).push(m);
    })
  );
  const pctAt = (t, m) => {
    const a = byT.get(t);
    if (!a || a.length < 10) return null;
    return a.filter(x => x < m).length / (a.length - 1 || 1);
  };
  const pool = { top: [], upper: [], lower: [], all: [] };
  rows.forEach(r =>
    r.tl.forEach(tr => {
      const mt = r.momT.find(x => x[0] === tr.t);
      if (!mt) return;
      const p = pctAt(tr.t, mt[1]);
      if (p == null) return;
      pool[tierOf(p)].push(tr);
      pool.all.push(tr);
    })
  );
  const stats = {
    top: summarise(pool.top),
    upper: summarise(pool.upper),
    lower: summarise(pool.lower),
    all: summarise(pool.all)
  };
  // similar coins = same daily swing at entry (risk = 3.5 x ATR / price); cuts at 5.7% and 7.3% a day (terciles of the backtest trades)
  const volTier = rk => (rk == null || !(rk > 0) ? null : rk < 0.2 ? 'low' : rk < 0.255 ? 'mid' : 'high');
  const vpool = { low: [], mid: [], high: [] };
  rows.forEach(r =>
    r.tl.forEach(tr => {
      const k = volTier(tr.risk);
      if (k) vpool[k].push(tr);
    })
  );
  stats.vol = { low: summarise(vpool.low), mid: summarise(vpool.mid), high: summarise(vpool.high) };
  rows.forEach(r => {
    r.own = Object.assign(summarise(r.tl), { since: r.bt.from });
  });

  // 4. picks: fresh or near-trigger setups, ranked by momentum, trend and closeness to entry
  const pctNow = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
  const moms = rows.filter(r => r.ranked && r.mom90 != null).map(r => r.mom90),
    trends = rows.filter(r => r.ranked).map(r => r.vs200);
  const cands = [];
  rows.forEach(r => {
    if (!r.trend || r.mom90 == null || !r.pickable) return;
    let type = null,
      entry,
      stop,
      dist = 0;
    if (r.status === 'buy') {
      type = 'buy';
      entry = r.px;
      stop = r.stop;
    } else if (r.status === 'in' && r.barsIn <= 5 && r.px / r.entryPx - 1 <= 0.05) {
      type = 'recent';
      entry = r.px;
      stop = r.stop;
    } else if (r.status === 'out' && r.rs && r.trigger / r.px - 1 <= 0.08) {
      type = 'pending';
      entry = r.trigger;
      stop = r.trigger - P.atrM * r.atrNow;
      dist = r.trigger / r.px - 1;
    }
    if (!type) return;
    const risk = (entry - stop) / entry;
    if (!(risk > 0 && risk <= P.maxRisk)) return;
    const mp = pctNow(moms, r.mom90),
      tp = pctNow(trends, r.vs200),
      close = type === 'pending' ? 1 - dist / 0.08 : 1;
    const score = Math.round(100 * (0.6 * mp + 0.2 * tp + 0.2 * close));
    cands.push({
      sym: r.sym,
      name: r.name,
      type,
      px: rd(r.px, 6),
      entry: rd(entry, 6),
      stop: rd(stop, 6),
      risk: rd(risk, 3),
      dist: rd(dist, 3),
      safety: rd(stop - P.safetyK * r.atrNow, 6),
      binanceStop: rd(binanceStop(stop - P.safetyK * r.atrNow, entry), 6),
      rsVs: rd(r.rsVs, 3),
      score,
      momPct: rd(mp, 2),
      mom90: rd(r.mom90, 3),
      vs200: rd(r.vs200, 3),
      tier: tierOf(mp),
      odds: stats[tierOf(mp)],
      vol: volTier(risk),
      peer: volTier(risk) ? stats.vol[volTier(risk)] : null,
      coin: { trades: r.tl.length, wins: r.tl.filter(x => x.ret > 0).length },
      own: r.own,
      entryDate: r.entryDate,
      ...(P.tilt[tierOf(mp)] !== 1 ? { size: P.tilt[tierOf(mp)] } : {})
    }); // size: risk multiplier by strength (left out when it is 1)
  });
  // market: no new picks unless the core rule holds Bitcoin and Bitcoin is above its 200-day average; the core follows the rule in engine/rules.js (coreShare)
  const btcRow = rows.find(r => r.sym === 'BTC');
  // breadth filter: share of the 50 most-traded coins (Bitcoin excluded) closing above their own 200-day average
  const top = rows.filter(r => r.top50);
  const breadth = top.length >= 10 ? top.filter(r => r.vs200 > 0).length / top.length : null;
  const K = btcRow && btcRow.core && btcRow.sma150 && btcRow.core.vol != null ? btcRow.core : null;
  const market = {
    breadth: breadth == null ? null : rd(breadth, 3),
    breadthMin: P.breadthMin,
    breadthOk: breadth == null ? null : breadth >= P.breadthMin,
    btcUp: btcRow ? btcRow.trend : null,
    btcVs200: btcRow ? rd(btcRow.vs200, 3) : null,
    btcPx: btcRow ? rd(btcRow.px, 6) : null,
    sma200: btcRow ? rd(btcRow.sma200, 6) : null,
    coreUp: K ? K.share > 0 : null,
    coreShare: K ? rd(K.share, 4) : null,
    light: K ? lightOf(btcRow.px, K.sma50, btcRow.sma150) : null,
    vol60: K ? rd(K.vol, 3) : null, // coreShare: how much of the money not in picks to hold in Bitcoin
    sma50: K ? rd(K.sma50, 6) : null,
    sma150: btcRow ? rd(btcRow.sma150, 6) : null,
    earn: btcRow && btcRow._d && btcRow._d.c ? earnNow(btcRow._d.c) : null
  }; // how much waiting cash may sit in Binance Earn (engine/earn.js)
  // today's buys first: a coin still waiting for its signal must never take the place of one that has it (the stress test ranks buys only)
  const byScore = (a, b) => b.score - a.score,
    buys = cands.filter(k => k.type === 'buy').sort(byScore).slice(0, P.maxPicks),
    others = cands.filter(k => k.type !== 'buy').sort(byScore).slice(0, P.maxPicks - buys.length),
    ranked = [...buys, ...others].sort(byScore);
  const paused = !market.coreUp || market.btcUp === false || market.breadthOk === false; // new picks need the light green, Bitcoin above its 200-day AND enough breadth
  const picks = paused ? [] : ranked;
  const watch = paused ? ranked.map(k => k.sym) : [];

  let live;
  const minutes = new Map(),
    needs = l => [...(l.bot.need || []), ...((l.botOld || {}).need || [])];
  try {
    live = liveRecord(rows, btcMap, extra, prev && prev.live);
    for (let k = 0; k < 5 && opts.candles && live && live.bot && needs(live).length; k++) {
      // a coin fell far in one day: fetch that day and work out what the stop keeper would have done
      for (const [s, t] of needs(live)) minutes.set(s + '|' + t, await opts.candles(s, t).catch(() => null));
      if (!needs(live).some(([s, t]) => minutes.get(s + '|' + t))) break;
      live = liveRecord(rows, btcMap, extra, prev && prev.live, minutes);
    }
    if (live && live.bot) {
      if ((live.bot.need || []).length) live.bot.unsure = live.bot.need.length;
      delete live.bot.need;
    }
    if (live && live.botOld) live.botOld = live.botOld.eq; // unsure: days counted as the worse case
  } catch (e) {
    live = { error: String(e).slice(0, 120) };
  }
  const out = r => ({
    sym: r.sym,
    name: r.name,
    rank: r.rank,
    mcap: Math.round(r.mcap),
    px: rd(r.px, 6),
    chg7d: rd(r.chg7d, 3),
    src: r.src,
    days: r.days,
    asOf: r.asOf,
    trend: r.trend,
    vs200: rd(r.vs200, 3),
    status: r.status,
    sellRet: rd(r.sellRet, 3),
    entryDate: r.entryDate,
    entryPx: rd(r.entryPx, 6),
    stop: rd(r.stop, 6),
    trigger: rd(r.trigger, 6),
    safety: rd(r.safety, 6),
    binanceStop: rd(binanceStop(r.safety, r.px), 6),
    rs: r.rs,
    rsVs: rd(r.rsVs, 3),
    lastExit: r.lastExit,
    lastExitRet: rd(r.lastExitRet, 3),
    top50: r.sym === 'BTC' || !!r.top50,
    volRank: r.volRank || null,
    atrPct: rd(r.atrPct, 3),
    mom90: rd(r.mom90, 3),
    momRank: r.momRank || null,
    tight: r.tight || false,
    listed: listed ? listed.has(r.sym) : null,
    trailPct: r.stop != null ? rd((r.px - r.stop) / r.px, 3) : null,
    bt: {
      from: r.bt.from,
      sys: rd(r.bt.sys, 3),
      hold: rd(r.bt.hold, 3),
      dd: rd(r.bt.dd, 3),
      trades: r.bt.trades,
      win: rd(r.bt.win, 2)
    },
    own: r.own
  });
  const coins = rows.map(out),
    followed = extra
      .filter(r => !r.record)
      .map(r => out(Object.assign(r, { own: Object.assign(summarise(r.tl), { since: r.bt.from }) })));
  // tomorrow's list: every coin that was eligible as a pick and is still open, for 10 days after its exit (in case a bot run was
  // missed), and for up to 60 days while its prices can't be loaded
  const today = btcRow ? btcRow.asOf : day(Date.now()),
    ago = d => (d ? (Date.parse(today) - Date.parse(d)) / DAY : Infinity),
    follow = [];
  const known = new Set(before.map(f => f.sym)),
    all = [...rows, ...extra.filter(r => !r.record)];
  all.forEach(r => {
    if (r.sym !== 'BTC' && (r.pickable || known.has(r.sym)) && (isOpen(r) || ago(r.lastExit) <= 10))
      follow.push({ sym: r.sym, name: r.name, px: rd(r.px, 6), seen: r.asOf });
  });
  before.forEach(f => {
    if (!all.some(r => r.sym === f.sym) && ago(f.seen) <= 60) follow.push(f);
  });
  const watched = {};
  ((live && live.log) || []).forEach(x => {
    const r = rows.find(z => z.sym === x.s) || extra.find(z => z.sym === x.s);
    const px = r ? rd(r.px, 6) : ((prev && prev.watched) || {})[x.s];
    if (px) watched[x.s] = px;
  });
  return {
    ranAt: new Date().toISOString(),
    rules: VERSION,
    engine: ENGINE,
    live,
    top: TOP,
    count: coins.length,
    skipped,
    failed,
    market,
    picks,
    watch,
    stats,
    exchange: listed ? 'Binance spot' : null,
    traded: !!(opts.traded && opts.traded.length),
    coins,
    followed,
    follow,
    watched
  };
}

module.exports = { scan, run };
