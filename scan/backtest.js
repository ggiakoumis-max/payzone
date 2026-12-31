// Pay Zone stress test. Rebuilds the backtest of the current rules from Binance daily candles, delisted coins included,
// and asks three questions a single backtest can't answer on its own:
//   1. Every year: did the coin picks add anything on top of the Bitcoin core, year by year?
//   2. Nearby settings: do slightly different settings (breakout 40/55/70 days, stop 3/3.5/4 x ATR) also work,
//      or do the rules only work because they were tuned to the past?
//   3. Tune, then test: pick the best setting using 2019-2022 only, then see how it did from 2023 on.
// The buy and sell rules come from engine/rules.js and the account from engine/account.js: the same code the daily scan
// and its live record use. The checks behind the rules in use (bot fills, sizing, breadth, Earn) are in scan/experiments.js.
// Run by .github/workflows/backtest.yml (manual, and monthly). Writes site/data/robust.json. Its keys keep the old name
// "v11" for "the current rules" because the page (site/app.js) reads them by that name.
// BT_FAKE=1 runs on made-up prices (dev/fake.js) to test the code without internet; BT_FAKE_LAST=<day number> fixes
// the made-up market's last day (repeatable results) and BT_OUT=<file> writes the result elsewhere (used by dev/test.js).
'use strict';
const fs = require('fs'),
  path = require('path');
const { RULES, VERSION, DAY, indicators, walk, tierOf, coreShare } = require('../engine/rules');
const { excludedSymbol } = require('../engine/coins');
const { earnStages } = require('../engine/earn');
const { runAccount } = require('../engine/account');
const { runExperiments } = require('./experiments');
const { coreV14 } = require('./watch');
const { botSim, DRY_START } = require('../engine/botsim');
const { DEFAULTS: BOT } = require('../autotrade/plan'); // the auto-trader's own settings
const src = require('./sources');
const ROOT = path.join(__dirname, '..'),
  OUT = process.env.BT_OUT || path.join(ROOT, 'site', 'data', 'robust.json');
const STRAT = path.join(ROOT, 'site', 'data', 'strategy.json');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const G0 = Date.UTC(2017, 0, 1) / DAY;
const gOf = iso => Date.parse(iso + 'T00:00:00Z') / DAY;
const iso = g => new Date(g * DAY).toISOString().slice(0, 10);
const rd = (x, n = 4) => (x == null || !isFinite(x) ? null : +(+x).toPrecision(n));

// the current rules, as the settings varied here; everything else comes from RULES
const BASE = {
  entryN: RULES.entryN,
  atrM: RULES.atrM,
  risk: RULES.risk,
  maxPicks: RULES.maxPicks,
  rs: true,
  pickTop: RULES.pickTop,
  maxRisk: RULES.maxRisk
};
const FIX = { cost: RULES.cost, cashYield: 0.04 };

// ---------- coin list: every Binance USDT pair, including delisted ones ----------
async function binanceMarket() {
  const pairs = await src.binancePairs(),
    bases = new Set(pairs.map(p => p.base));
  const list = pairs.filter(p => !excludedSymbol(p.base, bases));
  log('Binance USDT coins (incl. delisted):', list.length, '- downloading daily candles…');
  let done = 0;
  const now = Date.now();
  const got = await pool(list, 4, async c => {
    const k = (await src.binanceKlines(c.pair, { pages: 6, tries: 5 })).filter(x => x[6] < now);
    if (++done % 100 === 0) log(done, 'coins');
    return k.length >= 30
      ? {
          sym: c.base,
          live: c.live,
          d: {
            t: k.map(x => Math.round(x[0] / DAY)),
            o: k.map(x => +x[1]),
            h: k.map(x => +x[2]),
            l: k.map(x => +x[3]),
            c: k.map(x => +x[4]),
            v: k.map(x => +x[7])
          }
        }
      : null;
  });
  const raw = got.filter(Boolean);
  log(
    `Got candles for ${raw.length} of ${list.length} coins (${list.filter(c => !c.live).length} of them delisted on Binance).`
  );
  return raw;
}
async function pool(items, n, fn) {
  let next = 0;
  const out = new Array(items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const k = next++;
        try {
          out[k] = await fn(items[k], k);
        } catch {
          out[k] = null;
        }
        await src.sleep(80);
      }
    })
  );
  return out;
}

// ---------- per-coin series on one shared calendar (indicators from engine/rules.js) ----------
function prepare(coins) {
  const lastG = Math.max(...coins.map(c => c.d.t[c.d.t.length - 1]));
  const W = lastG - G0 + 1;
  const btc = coins.find(c => c.sym === 'BTC');
  if (!btc) throw new Error('no Bitcoin data');
  const btcAt = new Map(btc.d.t.map((t, i) => [t, btc.d.c[i]]));
  coins.forEach(c => {
    const d = c.d,
      N = d.c.length;
    // rules.js works on millisecond times; this file keeps day numbers
    const ind = indicators(
      { t: d.t.map(g => g * DAY), h: d.h, l: d.l, c: d.c },
      t => btcAt.get(t / DAY),
      c.sym === 'BTC'
    );
    const qv = new Float64Array(N).fill(NaN);
    let sv = 0;
    for (let i = 0; i < N; i++) {
      sv += d.v[i];
      if (i >= 30) sv -= d.v[i - 30];
      if (i >= 29) qv[i] = sv / 30;
    }
    const idx = new Int32Array(W).fill(-1);
    d.t.forEach((t, i) => {
      if (t - G0 >= 0 && t - G0 < W) idx[t - G0] = i;
    });
    const ff = new Int32Array(W).fill(-1);
    {
      let k = -1;
      for (let g = 0; g < W; g++) {
        if (idx[g] >= 0) k = idx[g];
        ff[g] = g + G0 > d.t[N - 1] ? -1 : k;
      }
    }
    Object.assign(c, {
      N,
      ind,
      sma: ind.sma.map(x => (x == null ? NaN : x)),
      sma150: ind.sma150.map(x => (x == null ? NaN : x)),
      qv,
      idx,
      ff,
      lastG: d.t[N - 1],
      delisted: !c.live && d.t[N - 1] < lastG - 3
    });
  });
  // each day's 50 (and 100) most-traded coins, Bitcoin excluded from picks, needing 200 days of history
  const top50 = new Array(W),
    top100 = new Array(W);
  for (let g = 0; g < W; g++) {
    const a = [];
    coins.forEach((c, ci) => {
      const i = c.idx[g];
      if (i >= RULES.minDays - 1 && isFinite(c.qv[i])) a.push([ci, c.qv[i]]);
    });
    a.sort((x, y) => y[1] - x[1]);
    top100[g] = a.slice(0, 100).map(x => x[0]);
    top50[g] = new Set(
      a
        .filter(x => coins[x[0]].sym !== 'BTC')
        .slice(0, RULES.pickTop)
        .map(x => x[0])
    );
  }
  // breadth: each day's share of the 50 most-traded coins closing above their own 200-day average (rule since v1.3)
  const breadth = new Array(W).fill(null);
  for (let g = 0; g < W; g++) {
    let n = 0,
      up = 0;
    top50[g].forEach(ci => {
      const c = coins[ci],
        j = c.idx[g];
      if (j >= 0 && isFinite(c.sma[j])) {
        n++;
        if (c.d.c[j] > c.sma[j]) up++;
      }
    });
    if (n >= 10) breadth[g] = up / n;
  }
  btc.share = coreShare(btc.d.c).share; // the Bitcoin core rule: each day's share in Bitcoin
  return { coins, btc, W, lastG, top50, top100, breadth, btcEarn: earnStages(btc.d.c) }; // Earn recall stage for each Bitcoin day
}

// ---------- each coin's own trades under one setting (engine/rules.js) ----------
// Harsh execution (see the "exec" test): exec 'nextOpen' = a bot fills at the next day's open; 'nextClose' = a whole day late.
// miss = about 1 buy in 10 fails (fixed pattern, so runs repeat). The stop stays where the signal set it, so a worse fill means more risk.
const missed = (sym, ei) => {
  let h = ei;
  for (const ch of sym) h = (h * 31 + ch.charCodeAt(0)) % 1000003;
  return h % 10 === 0;
};
function coinTrades(c, P) {
  const raw = walk(c.d, c.ind, Object.assign({}, RULES, { entryN: P.entryN, atrM: P.atrM }), P.rs).trades;
  const T = c.d.t,
    C = c.d.c,
    O = c.d.o,
    N = C.length;
  const fillAt = i =>
    P.exec === 'nextClose'
      ? i + 1 < N
        ? [T[i + 1], C[i + 1]]
        : null
      : P.exec === 'nextOpen'
        ? i + 1 < N
          ? [T[i + 1], O ? O[i + 1] : C[i]]
          : null
        : [T[i], C[i]];
  const trades = [];
  raw.forEach(t => {
    if (P.miss && missed(c.sym, t.ei)) return;
    const f = fillAt(t.ei);
    if (!f) return;
    const stop = t.entry * (1 - t.risk),
      risk = (f[1] - stop) / f[1];
    if (!(risk > 0)) return; // filled below the stop: no trade
    let xt = null,
      xp = null;
    if (t.xi != null) {
      [xt, xp] = fillAt(t.xi) || [T[t.xi], C[t.xi]];
    }
    trades.push({ ei: t.ei, entry: f[1], et: f[0], sg: T[t.ei], risk, xt, xp });
  });
  // sg = the signal day: the market checks and the strength ranking use that day's close (all a bot knows when it buys)
  const out = trades.map(t => ({ et: t.et, sg: t.sg, ep: t.entry, risk: t.risk, xt: t.xt, xp: t.xp }));
  // a coin that was delisted while held: sold at its last price (usually after a collapse)
  const last = out[out.length - 1];
  if (last && last.xt == null && c.delisted) {
    last.xt = T[c.N - 1];
    last.xp = C[c.N - 1];
    last.delisted = true;
  }
  return out;
}

// ---------- the account, day by day (same accounting as the Live record in engine/scan.js) ----------
// P.breadth: minimum breadth for new picks (default the rule's 40%; 0 = off) · P.tilt: sizing by strength (default the rule's)
// P.earn: 'recall' = only the share the Earn recall rule allows earns interest, 'none' = no interest, unset = all of the cash
function simulate(M, tradesByCoin, P, from, to, withPicks) {
  const { coins, btc, top50, top100 } = M,
    cost = P.cost || FIX.cost;
  const g0 = Math.max(gOf(from), G0) - G0,
    g1 = Math.min(gOf(to), M.lastG) - G0;
  const byDay = new Map();
  if (withPicks)
    tradesByCoin.forEach((list, ci) =>
      list.forEach(tr => {
        const g = tr.et - G0;
        if (g >= g0 && g <= g1 && tr.risk > 0 && tr.risk <= P.maxRisk) {
          if (!byDay.has(g)) byDay.set(g, []);
          byDay.get(g).push({ ci, tr });
        }
      })
    );
  const close = (c, g) => {
    const i = c.ff[g];
    return i >= 0 ? c.d.c[i] : null;
  };
  const btcAt = g => {
    const bi = btc.ff[g];
    return bi < 0 ? null : { bi, bc: btc.d.c[bi] };
  };
  const pct = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
  const bmin = P.breadth ?? RULES.breadthMin,
    tilt = P.tilt || RULES.tilt;
  const s = runAccount(
    g1 - g0 + 1,
    {
      btcClose: i => {
        const b = btcAt(g0 + i);
        return b ? b.bc : null;
      },
      coreUp: i => btc.share[btcAt(g0 + i).bi],
      cashShare: P.earn
        ? i => {
            if (P.earn === 'none') return 0;
            const b = btcAt(g0 + i),
              e = b && M.btcEarn[b.bi];
            return e ? e.share : 0;
          }
        : null,
      exitPrice: (p, i) => (p.tr.xt != null && p.tr.xt - G0 <= g0 + i ? p.tr.xp : null),
      markPrice: (p, i) => close(coins[p.ci], g0 + i),
      record: (p, i, v, px) => ({ ret: (px / p.tr.ep) * (1 - cost) * (1 - cost) - 1, delisted: !!p.tr.delisted }),
      candidates: i => {
        const g = g0 + i,
          cand = byDay.get(g);
        if (!cand) return [];
        // Every check uses the SIGNAL day's close (sg), the last close known when the order is placed. With fills at the signal
        // close that is the fill day itself; with next-open fills it is the day before (using the fill day's close would peek ahead).
        // New picks need the core rule to hold Bitcoin, Bitcoin above its 200-day average and enough breadth.
        const okOn = h => {
          const b = btcAt(h);
          if (!b || !(btc.share[b.bi] > 0 && isFinite(btc.sma[b.bi]) && b.bc > btc.sma[b.bi])) return false;
          if (bmin > 0 && !(M.breadth[h] != null && M.breadth[h] >= bmin)) return false;
          return true;
        };
        const ranks = new Map(),
          rankOn = h => {
            if (!ranks.has(h)) {
              const ms = [],
                vs = [];
              top100[h].forEach(ci => {
                const c = coins[ci],
                  j = c.idx[h];
                if (j >= 90) ms.push(c.d.c[j] / c.d.c[j - 90] - 1);
                if (j >= 0 && isFinite(c.sma[j])) vs.push(c.d.c[j] / c.sma[j] - 1);
              });
              ranks.set(h, { ms, vs });
            }
            return ranks.get(h);
          };
        return cand
          .map(x => ({ x, h: (x.tr.sg ?? x.tr.et) - G0 }))
          .filter(({ x, h }) => h >= 0 && okOn(h) && top50[h].has(x.ci))
          .map(({ x, h }) => {
            const c = coins[x.ci],
              j = c.idx[h],
              { ms, vs } = rankOn(h);
            const mp = j >= 90 ? pct(ms, c.d.c[j] / c.d.c[j - 90] - 1) : 0;
            return {
              key: x.ci,
              ci: x.ci,
              tr: x.tr,
              entry: x.tr.ep,
              risk: x.tr.risk,
              size: tilt[tierOf(mp)],
              sc: 0.6 * mp + 0.2 * (j >= 0 && isFinite(c.sma[j]) ? pct(vs, c.d.c[j] / c.sma[j] - 1) : 0)
            };
          })
          .sort((a, b) => b.sc - a.sc);
      }
    },
    { cost, cashYield: FIX.cashYield, risk: P.risk, maxPicks: P.maxPicks, maxWeight: RULES.maxWeight }
  );
  return summary(s.eq, s.closed, g0);
}
// ---------- the bot dry run over history (engine/botsim.js: the same code as the daily scan's dry run) ----------
// Each coin's raw signals (signal-day close, as the scan reports them) with the Binance safety stop resting each day; the bot
// itself then fills at the next open, skips what the bot would skip, and sells at the safety stop when the day's low reaches it.
// Binance's own prices, volumes and coin list, delisted coins included. Its USDT earns no interest, as in the real bot. Breadth needs at
// least 10 coins with 200 days of history; before that (early 2018) no new picks are bought.
const MIN = new Map(),
  NEED = new Set(); // 5-minute candles for the days when the bot's stop keeper had to work, by 'SYM|day number'
let BOT_TR = null;
function botTrades(M) {
  if (BOT_TR) return BOT_TR;
  BOT_TR = M.coins.map(c => {
    if (c.sym === 'BTC') return [];
    const T = c.d.t,
      C = c.d.c,
      atr = c.ind.atr;
    return walk(c.d, c.ind, RULES, true).trades.map(t => {
      const sf = new Map();
      (t.sp || []).forEach((st, k) => {
        const j = t.ei + k;
        if (j + 1 < c.N && atr[j] != null) sf.set(T[j + 1], st - RULES.safetyK * atr[j]);
      });
      let xt = t.xi != null ? T[t.xi] : null,
        xp = t.xi != null ? C[t.xi] : null;
      if (xt == null && c.delisted) {
        xt = T[c.N - 1];
        xp = C[c.N - 1];
      } // delisted while held: sold at its last price
      return { et: T[t.ei], ep: t.entry, risk: t.risk, xt, xp, sf };
    });
  });
  return BOT_TR;
}
function botRun(M, from, to, over = {}) {
  // over: { picksAnyLight: the rules before v1.5, start: capital, noTurnover: ignore Binance's trading volume, cfg: bot settings to change, noSafety: ignore the Binance safety stop, cost: fee and slippage per trade } (to measure what each bot rule costs)
  const { coins, btc, top50, top100 } = M;
  const g0 = Math.max(gOf(from), G0) - G0,
    g1 = Math.min(gOf(to), M.lastG) - G0,
    n = g1 - g0 + 1,
    bmin = RULES.breadthMin;
  const byDay = new Map();
  botTrades(M).forEach((list, ci) =>
    list.forEach(tr => {
      const g = tr.et - G0;
      if (g >= g0 && g <= g1) {
        if (!byDay.has(g)) byDay.set(g, []);
        byDay.get(g).push({ ci, tr });
      }
    })
  );
  const bi = i => (g0 + i >= 0 ? btc.ff[g0 + i] : -1);
  const pct = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
  const xs = new Map(); // one trade description per trade, for this run
  const adapt = (ci, tr) => {
    if (xs.has(tr)) return xs.get(tr);
    const c = coins[ci],
      j = i => c.idx[g0 + i];
    const x = {
      sym: c.sym,
      ep: tr.ep,
      risk: tr.risk,
      xp: tr.xp,
      exitAt: i => tr.xt === G0 + g0 + i,
      safetyNow: null,
      open: i => {
        const k = j(i);
        return k < 0 ? null : c.d.o ? c.d.o[k] : k > 0 ? c.d.c[k - 1] : null;
      },
      low: i => {
        const k = j(i);
        return k < 0 ? null : c.d.l[k];
      },
      close: i => {
        const k = j(i);
        return k < 0 ? null : c.d.c[k];
      },
      safety: i => (over.noSafety ? (tr.sf.get(G0 + g0 + i) > 0 ? 1e-12 : undefined) : tr.sf.get(G0 + g0 + i)),
      candles: i => {
        const key = c.sym + '|' + (G0 + g0 + i);
        if (!MIN.has(key)) NEED.add(key);
        return MIN.get(key);
      },
      turnover: i => {
        const k = over.noTurnover ? -1 : j(i - 1);
        return k < 0 ? null : c.d.v[k];
      }
    };
    xs.set(tr, x);
    return x;
  };
  const start = over.start || DRY_START;
  const r = botSim({
    n,
    start,
    cfg: Object.assign({}, BOT, over.noSafety ? { stopFar: 1 } : {}, over.cfg || {}),
    cost: over.cost || FIX.cost,
    picksAnyLight: over.picksAnyLight,
    label: i => iso(G0 + g0 + i),
    btcOpen: i => {
      const k = btc.idx[g0 + i];
      return k >= 0 && btc.d.o ? btc.d.o[k] : null;
    },
    btcClose: i => {
      const k = bi(i);
      return k >= 0 ? btc.d.c[k] : null;
    },
    coreUp: i => {
      const k = bi(i);
      return k < 0 ? 0 : btc.share[k];
    },
    picksOn: i => {
      const k = bi(i),
        g = g0 + i;
      return k >= 0 && isFinite(btc.sma[k]) && btc.d.c[k] > btc.sma[k] && M.breadth[g] != null && M.breadth[g] >= bmin;
    },
    cands: i => {
      const g = g0 + i,
        cand = byDay.get(g);
      if (!cand) return [];
      const ms = [],
        vs = [];
      top100[g].forEach(ci => {
        const c = coins[ci],
          j = c.idx[g];
        if (j >= 90) ms.push(c.d.c[j] / c.d.c[j - 90] - 1);
        if (j >= 0 && isFinite(c.sma[j])) vs.push(c.d.c[j] / c.sma[j] - 1);
      });
      return cand
        .filter(x => top50[g].has(x.ci))
        .map(x => {
          const c = coins[x.ci],
            j = c.idx[g];
          const mp = j >= 90 ? pct(ms, c.d.c[j] / c.d.c[j - 90] - 1) : 0;
          return {
            x: adapt(x.ci, x.tr),
            size: RULES.tilt[tierOf(mp)],
            sc: 0.6 * mp + 0.2 * (isFinite(c.sma[j]) ? pct(vs, c.d.c[j] / c.sma[j] - 1) : 0)
          };
        })
        .sort((a, b) => b.sc - a.sc);
    }
  });
  const sm = summary(r.eq, r.closed, g0, start);
  const safety = r.closed.filter(x => x.why === 'safety').length;
  return Object.assign(sm, { safety, fills: r.fills.length, cash: r.cash, open: r.open.length });
}
function btcHold(M, from, to) {
  const g0 = Math.max(gOf(from), G0) - G0,
    g1 = Math.min(gOf(to), M.lastG) - G0,
    eq = [];
  let first = null;
  for (let g = g0; g <= g1; g++) {
    const i = M.btc.ff[g];
    const c = i >= 0 ? M.btc.d.c[i] : null;
    if (first == null && c) first = c;
    eq.push(c && first ? (1000 * c) / first : 1000);
  }
  return summary(eq, [], g0);
}
function summary(eq, closed, g0, start = 1000) {
  // start: the capital the run began with (first year's return is measured from it)
  let pk = 0,
    dd = 0;
  eq.forEach(v => {
    pk = Math.max(pk, v);
    dd = Math.min(dd, v / pk - 1);
  });
  const years = {};
  let prev = start,
    yPrev = null;
  eq.forEach((v, k) => {
    const y = +iso(g0 + G0 + k).slice(0, 4);
    if (yPrev != null && y !== yPrev) {
      years[yPrev] = eq[k - 1] / prev - 1;
      prev = eq[k - 1];
    }
    yPrev = y;
  });
  if (yPrev != null) years[yPrev] = eq[eq.length - 1] / prev - 1;
  const monthly = [];
  eq.forEach((v, k) => {
    const d = iso(g0 + G0 + k);
    if (d.endsWith('-01') || k === eq.length - 1) monthly.push([d, Math.round(v)]);
  });
  return {
    final: Math.round(eq[eq.length - 1]),
    dd: rd(dd, 3),
    trades: closed.length,
    win: closed.length ? rd(closed.filter(x => x.ret > 0).length / closed.length, 3) : null,
    delistedLosses: closed.filter(x => x.delisted).length,
    years,
    monthly,
    avgRet: closed.length ? rd(closed.reduce((a, x) => a + x.ret, 0) / closed.length, 3) : null
  };
}

(async () => {
  const t0 = Date.now();
  const raw = process.env.BT_FAKE
    ? require('../dev/fake').fakeMarket({ last: process.env.BT_FAKE_LAST ? +process.env.BT_FAKE_LAST : undefined })
    : await binanceMarket();
  if (process.env.BT_FAKE) log('Made-up market:', raw.length, 'coins');
  const M = prepare(raw);
  const end = iso(M.lastG),
    now = new Date(M.lastG * DAY);
  log(`${M.coins.length} coins (${M.coins.filter(c => c.delisted).length} delisted), up to ${end}. Running the tests…`);

  const cache = new Map();
  const tradesFor = P => {
    const k = `${P.entryN}|${P.atrM}|${P.rs}|${P.exec || ''}|${P.miss ? 1 : ''}`;
    if (!cache.has(k))
      cache.set(
        k,
        M.coins.map(c => (c.sym === 'BTC' ? [] : coinTrades(c, P)))
      );
    return cache.get(k);
  };
  const run = (P, from, to = end, picks = true) => simulate(M, tradesFor(P), P, from, to, picks);
  const slim = r => ({ final: r.final, dd: r.dd, trades: r.trades, win: r.win, delistedLosses: r.delistedLosses });

  const S19 = '2019-01-01',
    S22 = '2022-01-01',
    A1 = '2022-12-31',
    B0 = '2023-01-01';
  const v11 = run(BASE, S19),
    core = run(BASE, S19, end, false),
    btc = btcHold(M, S19, end),
    noRS = run(Object.assign({}, BASE, { rs: false }), S19);
  const v11b = run(BASE, S22),
    coreb = run(BASE, S22, end, false),
    btcb = btcHold(M, S22, end),
    noRSb = run(Object.assign({}, BASE, { rs: false }), S22);

  // 1. every year
  const years = Object.keys(v11.years).map(y => ({
    y: +y,
    partial: +y === now.getUTCFullYear(),
    v11: rd(v11.years[y], 3),
    core: rd(core.years[y], 3),
    btc: rd(btc.years[y], 3),
    noRS: rd(noRS.years[y], 3)
  }));
  years.forEach(r => (r.added = rd(r.v11 - r.core, 3)));
  const fullYears = years.filter(r => !r.partial),
    picksWon = fullYears.filter(r => r.added > 0.005).length;

  // 2. nearby settings
  const ENTRY = [40, 55, 70],
    STOPM = [3, 3.5, 4];
  const coreA = run(BASE, S19, A1, false),
    coreB = run(BASE, B0, end, false),
    btcA = btcHold(M, S19, A1),
    btcB = btcHold(M, B0, end);
  const cells = [];
  ENTRY.forEach(entryN =>
    STOPM.forEach(atrM => {
      const P = Object.assign({}, BASE, { entryN, atrM });
      const a = run(P, S19),
        b = run(P, S22),
        pa = run(P, S19, A1),
        pb = run(P, B0);
      cells.push({
        entryN,
        atrM,
        v11: entryN === BASE.entryN && atrM === BASE.atrM,
        s2019: a.final,
        dd2019: a.dd,
        s2022: b.final,
        dd2022: b.dd,
        a: pa.final,
        b: pb.final,
        trades: a.trades,
        win: a.win
      });
    })
  );
  const beatBoth = cells.filter(c => c.s2019 > core.final && c.s2022 > coreb.final).length;

  // 3. tune on 2019-2022, test on 2023 on
  const best = cells.slice().sort((x, y) => y.a - x.a)[0],
    v11cell = cells.find(c => c.v11);
  const wf = {
    tuned: { entryN: best.entryN, atrM: best.atrM, a: best.a, b: best.b },
    v11: { a: v11cell.a, b: v11cell.b },
    core: { a: coreA.final, b: coreB.final },
    btc: { a: btcA.final, b: btcB.final }
  };

  // sizing
  const sizing = [];
  [0.01, 0.015, 0.02].forEach(risk =>
    [5, 8].forEach(maxPicks => {
      const P = Object.assign({}, BASE, { risk, maxPicks });
      const a = run(P, S19),
        b = run(P, S22);
      sizing.push({
        risk,
        maxPicks,
        v11: risk === BASE.risk && maxPicks === BASE.maxPicks,
        s2019: a.final,
        dd2019: a.dd,
        s2022: b.final,
        dd2022: b.dd
      });
    })
  );

  // the bot dry run over history: the exact bot protocol from four start dates, against Bitcoin and the Bitcoin core
  const BOTSTARTS = [
    ['2018-02-01', 'Feb 2018 (just after the 2017 top)'],
    [S19, 'Jan 2019 (near a bottom)'],
    [S22, 'Jan 2022 (into a crash)'],
    [B0, 'Jan 2023 (in a recovery)']
  ];
  const coreE = Object.assign({}, BASE, { earn: 'none' }); // no interest here either, so the comparison is fair
  const k = DRY_START / 1000,
    scale = x =>
      Object.assign({}, x, {
        final: Math.round(x.final * k),
        monthly: x.monthly.map(([d, v]) => [d, Math.round(v * k)])
      }); // core and Bitcoin scale exactly
  const botTests = () => {
    const botHist = BOTSTARTS.map(([from, label]) => {
      const b = botRun(M, from, end),
        old = botRun(M, from, end, { picksAnyLight: true }),
        c = scale(run(coreE, from, end, false)),
        h = scale(btcHold(M, from, end));
      return {
        from,
        label,
        start: DRY_START,
        bot: Object.assign(slim(b), { safety: b.safety, years: b.years }),
        old: Object.assign(slim(old), { years: old.years }),
        core: slim(c),
        btc: slim(h),
        botCurve: b.monthly,
        coreCurve: c.monthly,
        btcCurve: h.monthly
      };
    });

    // what each bot rule costs: the bot with its rules switched off one at a time, then all together (which should come close to
    // the model at the bot's settings: if it doesn't, something is wrong). Per $1,000, like the rest of the stress test.
    const half = x => Math.round(x / (DRY_START / 1000));
    const botModel = Object.assign({}, BASE, { risk: BOT.risk, exec: 'nextOpen', earn: 'none' });
    const GAP = [
      ['The bot, as it trades', {}],
      ['Picks whatever the light (v1.4)', { picksAnyLight: true }],
      ['Without the 3-buys-a-day cap', { cfg: { maxBuys: BOT.maxPicks } }],
      ['Without the Binance safety stop', { noSafety: true }],
      ['If Binance had no 20% limit on stops', { cfg: { stopFar: 1 } }],
      ['Without the 5-minute stop keeper', { cfg: { stopKeep: null } }],
      ['Binance safety stop never lowered', { cfg: { ratchetStop: true } }],
      ['Safety stops sell 10% below their price', { cfg: { stopSlip: 0.1 } }],
      ['Without the 5% core band', { cfg: { driftPct: 0, minUsd: 0.01 } }],
      ['Without the 5% price check', { cfg: { priceTol: 1 } }],
      ['Without the Binance volume limits ($2m a day, 1% of it)', { noTurnover: true }],
      [
        'All of these off',
        { noTurnover: true, cfg: { maxBuys: BOT.maxPicks, driftPct: 0, minUsd: 0.01, priceTol: 1 }, noSafety: true }
      ]
    ];
    const botGap = GAP.map(([label, over]) => {
      const a = botRun(M, S19, end, over),
        b = botRun(M, S22, end, over);
      return {
        stops2019: a.safety,
        stops2022: b.safety,
        label,
        s2019: half(a.final),
        dd2019: a.dd,
        s2022: half(b.final),
        dd2022: b.dd,
        trades: a.trades
      };
    });
    // small and larger accounts, with and without the trading-volume limits, against the model
    const botSizes = [2000, 10000].flatMap(start =>
      [
        ['2018-02-01', 'Feb 2018'],
        [S19, 'Jan 2019']
      ].map(([from, label]) => {
        const now = botRun(M, from, end, { start }),
          free = botRun(M, from, end, { start, noTurnover: true });
        const m = run(botModel, from),
          s = r => ({ final: r.final, dd: r.dd, trades: r.trades });
        return {
          start,
          label,
          now: s(now),
          noVolumeLimit: s(free),
          model: { final: Math.round((m.final * start) / 1000), dd: m.dd, trades: m.trades }
        };
      })
    );
    {
      const a = run(botModel, S19),
        b = run(botModel, S22);
      botGap.push({
        label: "Model at the bot's settings (for comparison)",
        s2019: a.final,
        dd2019: a.dd,
        s2022: b.final,
        dd2022: b.dd,
        trades: a.trades,
        model: true
      });
    }

    return { botHist, botGap, botSizes };
  };
  let bt;
  for (let k = 0; ; k++) {
    // run, fetch the 5-minute candles it turned out to need, run again
    NEED.clear();
    bt = botTests();
    if (!NEED.size || process.env.BT_FAKE || k === 8) break;
    log('5-minute candles for', NEED.size, 'coin days…');
    await pool([...NEED], 4, async key => {
      const [sym, g] = key.split('|');
      MIN.set(key, await src.dayCandles(sym, g * DAY).catch(() => null));
    });
  }
  const { botHist, botGap, botSizes } = bt;

  // the checks behind the rules in use (scan/experiments.js)
  const { exec, tilt, breadth, earn } = runExperiments({ M, run, BASE, S19, S22, end });

  const watch = {
    coreV14: coreV14({ c: M.btc.d.c, share: M.btc.share, sma150: M.btc.sma150, day: M.btc.d.t.map(iso) })
  }; // is the newest rule earning its place on prices it hasn't seen? (scan/watch.js)

  let ref = null;
  try {
    const s = JSON.parse(fs.readFileSync(STRAT, 'utf8'));
    const row = l => s.rows.find(r => r.label.startsWith(l));
    ref = {
      v11: { s2019: row('Pay Zone v1.1')?.s2019?.[0], s2022: row('Pay Zone v1.1')?.s2022?.[0] },
      core: { s2019: row('Bitcoin core')?.s2019?.[0], s2022: row('Bitcoin core')?.s2022?.[0] }
    };
  } catch {}

  const out = {
    ranAt: new Date().toISOString(),
    fake: !!process.env.BT_FAKE,
    to: end,
    seconds: Math.round((Date.now() - t0) / 1000),
    coins: M.coins.length,
    delisted: M.coins.filter(c => c.delisted).length,
    rules: VERSION,
    warn:
      M.coins.filter(c => c.delisted).length < 60 && !process.env.BT_FAKE
        ? 'Few delisted coins could be downloaded, so this test may look better than reality.'
        : null,
    main: {
      s2019: { v11: slim(v11), core: slim(core), btc: slim(btc), noRS: slim(noRS) },
      s2022: { v11: slim(v11b), core: slim(coreb), btc: slim(btcb), noRS: slim(noRSb) }
    },
    curve: { v11: v11.monthly, core: core.monthly, btc: btc.monthly },
    watch,
    botHist,
    botGap,
    botSizes,
    exec,
    tilt,
    breadth,
    earn,
    years,
    grid: { entry: ENTRY, stop: STOPM, cells, core: { s2019: core.final, s2022: coreb.final } },
    wf,
    sizing,
    ref,
    verdict: {
      picksWon,
      fullYears: fullYears.length,
      beatBoth,
      cells: cells.length,
      tunedBeatV11: wf.tuned.b > wf.v11.b,
      v11BeatCoreB: wf.v11.b > wf.core.b
    }
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  log(`Done in ${out.seconds}s.`);
  {
    const w = watch.coreV14;
    [
      ['2019', w.s2019],
      ['2022', w.s2022],
      ['31 Dec 2026 (unseen)', w.unseen]
    ].forEach(([l, x]) =>
      log(
        `Watch, the v1.4 Bitcoin core from ${l} (${x.days} days): $${x.v14.final} (worst ${Math.round(x.v14.dd * 100)}%, ${x.v14.trades} trades) against v1.3 $${x.v13.final} (${Math.round(x.v13.dd * 100)}%, ${x.v13.trades} trades)`
      )
    );
  }
  [
    ['Bot fills', exec.picks],
    ['Sizing by strength', tilt],
    ['Breadth', breadth]
  ].forEach(([n, rows]) =>
    rows.forEach(r =>
      log(
        `${n}, ${r.label}: from 2019 $${r.s2019} (worst ${Math.round(r.dd2019 * 100)}%), from 2022 $${r.s2022} (worst ${Math.round(r.dd2022 * 100)}%)`
      )
    )
  );
  botHist.forEach(r =>
    log(
      `Bot dry run from ${r.label}: $${r.bot.final} (worst ${Math.round(r.bot.dd * 100)}%, ${r.bot.trades} picks, ${r.bot.safety} safety stops), v1.4 bot $${r.old.final} (worst ${Math.round(r.old.dd * 100)}%), Bitcoin core $${r.core.final} (worst ${Math.round(r.core.dd * 100)}%), Bitcoin $${r.btc.final} (worst ${Math.round(r.btc.dd * 100)}%)`
    )
  );
  botSizes.forEach(r =>
    log(
      `Bot from ${r.label} with $${r.start}: $${r.now.final}, no volume limits $${r.noVolumeLimit.final}, model $${r.model.final}`
    )
  );
  botGap.forEach(r =>
    log(
      `Bot rule cost, ${r.label}: from 2019 $${r.s2019} (worst ${Math.round(r.dd2019 * 100)}%), from 2022 $${r.s2022}, ${r.trades} picks, ${r.stops2019 ?? '-'} / ${r.stops2022 ?? '-'} safety stops`
    )
  );
  earn.runs.forEach(r =>
    log(`Earn, ${r.label}: with picks $${r.s2019} / $${r.s2022}, core only $${r.core2019} / $${r.core22}`)
  );
  log(
    `Earn recall: cash out of Earn 2+ days before ${earn.ready2days} of ${earn.buys} core buys since 2019 (1+ day: ${earn.ready1day})`
  );
  log(
    `From 2019: Pay Zone $${v11.final} (worst fall ${Math.round(v11.dd * 100)}%), Bitcoin core $${core.final}, Bitcoin $${btc.final}`
  );
  log(`From 2022: Pay Zone $${v11b.final}, Bitcoin core $${coreb.final}, Bitcoin $${btcb.final}`);
  if (ref)
    log(
      `October table for comparison: Pay Zone $${ref.v11.s2019} / $${ref.v11.s2022}, Bitcoin core $${ref.core.s2019} / $${ref.core.s2022}`
    );
  log(
    `Picks added value in ${picksWon} of ${fullYears.length} full years. ${beatBoth} of ${cells.length} nearby settings beat the Bitcoin core from both 2019 and 2022.`
  );
  log(
    `Tuned on 2019-22 (breakout ${best.entryN}d, stop ${best.atrM}x) then 2023-on: $${best.b} vs the rules now $${v11cell.b} vs Bitcoin core $${coreB.final}`
  );
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
