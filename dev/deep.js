// Pay Zone weekly deep check (.github/workflows/deepcheck.yml, Sundays). About three minutes, no keys, no real orders.
//   node dev/deep.js            all four parts; prints the result
//   HEALTH=1 node dev/deep.js   also writes the result to site/data/health.json (the page's health line) and, if something
//                               serious is wrong, sends one Telegram message (TG_TOKEN, TG_CHAT)
//   OFFLINE=1                   skips part 4 (live data)
// 1. both test suites, planted faults included      2. thousands of random accounts on a pretend Binance, with orders that fail, part-fill or vanish
// 3. 200 mornings of scan + bot on a made-up market where coins keep dropping out of the list, every stop recalculated
// 3b. the 5-minute stop keeper through 1,200 random days with crashes and failing orders, compared with the dry run
// 4. the live public data still has the shape Pay Zone expects, and two exchanges agree on the prices
'use strict';
const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process');
const { main } = require('../autotrade/run'),
  { keeper } = require('../autotrade/keeper'),
  { keepStop } = require('../engine/botsim'),
  { scan } = require('../engine/scan'),
  { checkScan } = require('../scan/check');
const { fakeAccount } = require('./fakeaccount'),
  { asBinance } = require('./fakebinance'),
  { fakeMarket, scanInputs, DAY } = require('./fake'),
  src = require('../scan/sources');
const ROOT = path.join(__dirname, '..'),
  items = [],
  bad = (level, text) => {
    items.push({ level, text });
    console.log(level === 'red' ? '🔴' : '🟡', text);
  };
const quiet = async fn => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    process.exitCode = 0;
  }
};
const scanFile = path.join(os.tmpdir(), `pz-deep-${process.pid}.json`);
const bot = async (s, fx, now) => {
  fs.writeFileSync(scanFile, JSON.stringify(s));
  const sent = [];
  const r = await main({
    env: { AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' },
    fetchFn: asBinance(fx),
    send: async t => sent.push(t),
    wait: async () => {},
    updates: async () => [],
    now,
    scanFile,
    stateFile: fx.stateFile
  });
  return {
    r,
    alarms: sent
      .join('\n')
      .split('\n')
      .filter(x => /🔴 CHECK/.test(x))
  };
};
const faults = (name, F) => {
  const n = Object.keys(F).length;
  Object.entries(F).forEach(([k, v]) =>
    bad('red', `${name}: ${k} (${v.length} time${v.length === 1 ? '' : 's'}, first: ${JSON.stringify(v[0])})`)
  );
  return n ? 'FAULTS' : 'no faults';
};

function part1() {
  for (const f of ['dev/test.js', 'autotrade/test.js']) {
    let out,
      failed = false;
    try {
      out = execFileSync(process.execPath, [path.join(ROOT, f)], { stdio: 'pipe', encoding: 'utf8' });
    } catch (e) {
      out = String(e.stdout || e.message);
      failed = true;
    }
    const n = (out.match(/(\d+) passed, (\d+) failed/g) || ['did not finish']).join(' · ');
    console.log(f + ':', n);
    if (failed || !/ 0 failed/.test(n) || / [1-9]\d* failed/.test(n)) bad('red', `automatic tests in ${f}: ${n}`);
  }
}

async function part2(count = 4000) {
  const NOW = Date.UTC(2026, 11, 23, 0, 20);
  let seed = +(process.env.SEED || Math.floor(Date.now() / DAY));
  const R = () => (seed = (seed * 16807) % 2147483647) / 2147483647,
    F = {},
    flag = (k, v) => (F[k] = F[k] || []).push(v);
  let runs = 0;
  await quiet(async () => {
    for (let t = 0; t < count; t++) {
      const V = 10 ** (2 + R() * 4.5),
        up = R() < 0.5,
        share = up ? 0.2 + 0.8 * Math.min(1, R() * 1.5) : 0,
        w = R(),
        mode = R(),
        px = { BTC: 50000, SOL: 100, ETH: 3000 },
        solHeld = R() < 0.5,
        solOut = R() < 0.5;
      let k = 0;
      const bal = {
        USDT: V * w,
        BTC: (V * (1 - w) * 0.6) / 50000,
        SOL: solHeld ? (V * (1 - w) * 0.25) / 100 : 0,
        ETH: R() < 0.4 ? (V * (1 - w) * 0.15) / 3000 : 0
      };
      const trouble = () => k < 3; // Binance misbehaves for the first three runs of the morning, then works again: the bot must recover by itself
      const fx = fakeAccount({
        bal,
        px,
        partial: () => (trouble() && mode < 0.3 && R() < 0.4 ? R() : 1),
        lost: () => trouble() && mode > 0.7 && R() < 0.1 && (R() < 0.5 ? 'silent' : true),
        fail: b => trouble() && mode > 0.3 && mode < 0.5 && !b.orderFilter && R() < 0.2
      });
      if (solHeld) fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: String(Math.floor(bal.SOL * 1000) / 1000) }];
      const s = {
        rules: 'Pay Zone v1.5',
        ranAt: new Date(NOW - 3e5).toISOString(),
        market: { coreUp: up, coreShare: share, btcUp: up, btcPx: 50000 },
        coins: [
          { sym: 'SOL', status: !solHeld ? 'buy' : solOut ? 'sell' : 'in', safety: solHeld ? 82 : 60 },
          { sym: 'ETH', status: 'sell' },
          ...Array.from({ length: 60 }, (_, i) => ({ sym: 'F' + i, status: 'out' }))
        ],
        picks: !solHeld && up ? [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.05 + R() * 0.28, safety: 60 }] : []
      };
      let x;
      for (; k < 6; k++) {
        try {
          x = await bot(s, fx, NOW);
        } catch (e) {
          flag('the bot crashed', e.message);
          break;
        }
        runs++;
        if (Object.values(fx.bal).some(v => v < -1e-6)) flag('negative balance', V);
        if (x.r.done) break;
      }
      if (!x || !x.r.done) {
        flag('trades not finished after 6 runs', [Math.round(V), x && x.r.reason]);
        continue;
      }
      const sol = fx.bal.SOL * 100,
        B = fx.bal.BTC * 50000,
        total = fx.bal.USDT + B + sol,
        cover = (fx.stops.SOLUSDT || []).reduce((a, o) => a + +o.qty, 0) * 100;
      const wrong =
        sol > 12 && cover < sol * 0.97 - 1
          ? 'coin without a full stop-loss'
          : !up && B > 12
            ? 'Bitcoin left after the sell signal'
            : fx.bal.ETH * 3000 > 12 || (solHeld && solOut && sol > 12)
              ? 'exited coin still held'
              : !up && sol > 12
                ? 'a pick left after the light turned off'
                : up && Math.abs(B - (total - sol) * share) > Math.max(10, total * 0.05) + total * 0.02 + 10
                  ? 'the wrong amount of Bitcoin'
                  : null;
      if (wrong) flag(wrong, Math.round(V));
      if (x.alarms.length && !wrong && k === 0) flag("false alarm from the bot's own check", x.alarms[0]);
    }
  });
  console.log(`random accounts: ${count} accounts, ${runs} runs, ${faults('random accounts', F)}`);
}

async function part3(N = 200) {
  const LAST = Date.UTC(2026, 11, 20) / DAY,
    G1 = LAST - 420,
    m = fakeMarket({ last: LAST }),
    F = {},
    flag = (k, v) => (F[k] = F[k] || []).push(v),
    T = { days: 0, buys: 0, exits: 0, safety: 0, stops: 0, followed: 0 };
  m.forEach((c, n) => {
    if (!c.live) return;
    const k = c.sym === 'BTC' ? 0.003 : 0.0035,
      up = n % 3 === 1 ? 0.012 : 0,
      B0 = LAST - N + 5 + ((n * 7) % (N - 60)); // a bull market with coins taking turns to run and fall
    c.d.t.forEach((g, i) => {
      if (g < G1) return;
      let f = Math.exp(k * (g - G1));
      if (up && g >= B0) {
        const q = g - B0,
          w = 25 + (n % 30);
        f *= Math.exp(up * Math.min(q, w) * 2 - 0.03 * Math.max(0, q - w));
      }
      ['c', 'h', 'l'].forEach(x => (c.d[x][i] *= f));
    });
  });
  const by = new Map(m.map(c => [c.sym, c])),
    at = (c, g) => c.d.t.indexOf(g);
  // the exit stop from the raw prices, day by day since the bot bought: a third calculation, separate from the scan and its check
  const atrOf = c => {
    if (c.atr) return c.atr;
    const { h, l, c: C } = c.d;
    let a = 0;
    return (c.atr = C.map((x, i) => {
      const p = i ? C[i - 1] : null,
        t = p == null ? h[i] - l[i] : Math.max(h[i], p) - Math.min(l[i], p);
      a = i < 20 ? a + t / 20 : a + (t - a) / 20;
      return i < 19 ? null : a;
    }));
  };
  const mine = (c, from, to) => {
    const A = atrOf(c),
      C = c.d.c,
      a = at(c, from),
      b = at(c, to);
    let best = C[a],
      w = 3.5,
      st = C[a] - 3.5 * A[a];
    for (let i = a + 1; i <= b; i++) {
      best = Math.max(best, C[i]);
      if (C[i] >= 2 * C[i - 15]) w = 2;
      st = Math.max(st, best - w * A[i]);
      if (C[i] < st) return { out: c.d.t[i] };
    }
    return { safety: st - 2 * A[b] };
  };
  const px = {},
    fx = fakeAccount({ bal: { USDT: 20000 }, px, anyCoin: true }),
    held = {};
  fx.turnover = new Proxy({}, { get: () => 1e9 });
  let prev = null;
  await quiet(async () => {
    for (let g = LAST - N; g <= LAST; g++) {
      for (const s of Object.keys(held)) {
        const i = at(by.get(s), g),
          st = (fx.stops[s + 'USDT'] || [])[0];
        if (i >= 0 && st && by.get(s).d.l[i] <= +st.triggerPrice) {
          fx.bal.USDT += +st.qty * +st.triggerPrice * 0.999;
          fx.bal[s] -= +st.qty;
          fx.stops[s + 'USDT'] = [];
          T.safety++;
          delete held[s];
        }
      }
      const cut = m
        .filter(c => c.live)
        .map(c => {
          const n = c.d.t.filter(t => t <= g).length;
          return n < 250
            ? null
            : {
                sym: c.sym,
                live: true,
                d: Object.fromEntries(Object.entries(c.d).map(([k, v]) => [k, v.slice(0, n)]))
              };
        })
        .filter(Boolean);
      const drift = s => Math.sin(+s.slice(1) * 9 + g / 25);
      cut.sort((a, b) => (a.sym === 'BTC' ? -1 : b.sym === 'BTC' ? 1 : drift(a.sym) - drift(b.sym))); // market-cap order changes, so held coins leave the list
      const now = (g + 1) * DAY + 12e5,
        inp = scanInputs(cut),
        raw = new Map(),
        all = new Map(cut.map(c => [c.sym, c]));
      const klines = async s => {
        const c = all.get(s);
        if (!c || (s !== 'BTC' && +s.slice(1) % 7 === 6)) return null;
        const k = c.d.t.map((t, i) => [
          t * DAY,
          c.d.c[i],
          c.d.h[i],
          c.d.l[i],
          c.d.c[i],
          1,
          t * DAY + DAY - 1,
          c.d.v[i]
        ]);
        raw.set(s, k);
        return k;
      };
      const r = JSON.parse(
        JSON.stringify(await scan(75, Object.assign({}, inp, { klines, listed: cut.map(c => c.sym), pause: 0, prev })))
      );
      const h = checkScan(r, prev, raw, now);
      h.items
        .filter(i => i.level === 'red' && !/moved .* in one day/.test(i.text))
        .forEach(i => flag('false alarm from the scan check', i.text));
      prev = r;
      T.followed = Math.max(T.followed, r.followed.length);
      cut.forEach(c => (px[c.sym] = c.d.c.at(-1)));
      r.ranAt = new Date(now - 6e5).toISOString();
      const x = await bot(r, fx, now);
      T.days++;
      if (!x.r.done) flag('the bot stopped', x.r.reason);
      x.alarms.forEach(a => flag("false alarm from the bot's own check", a));
      for (const s of Object.keys(fx.bal))
        if (s !== 'USDT' && s !== 'BTC' && fx.bal[s] * px[s] > 10 && !held[s]) {
          held[s] = g;
          T.buys++;
        }
      for (const s of Object.keys(held)) {
        const w = mine(by.get(s), held[s], g),
          left = fx.bal[s] * px[s] > 10,
          st = (fx.stops[s + 'USDT'] || [])[0];
        if (w.out || !r.market.coreUp) {
          if (left) flag(w.out ? 'not sold at the exit stop' : 'not sold when the light turned off', [s, g]);
          else {
            T.exits++;
            delete held[s];
          }
          continue;
        }
        if (!left) {
          flag('sold too early', s);
          delete held[s];
          continue;
        }
        T.stops++;
        if (!st) flag('no stop-loss', s);
        else if (
          Math.abs(+st.triggerPrice / Math.max(w.safety, 0.81 * px[s]) - 1) >
          (0.81 * px[s] > w.safety ? 0.0301 : 0.0052)
        )
          flag('stop at the wrong price', [s, +st.triggerPrice, w.safety, px[s]]);
        else if (+st.qty < fx.bal[s] * 0.98) flag('stop covers too little', s);
      }
    }
  });
  if (T.buys < 10 || T.exits < 10 || !T.followed)
    bad('yellow', 'the 200-morning rehearsal made too few trades to prove anything');
  console.log(`200 mornings: ${JSON.stringify(T)}, ${faults('200 mornings', F)}`);
}

// the stop keeper, candle by candle: random days with crashes, half of them with a misbehaving Binance. Checks after every healthy look
// that the coin has its stop in the right place, and on the calm half that the dry run (engine/botsim.js) sells at the same price
async function part3b(N = 1200) {
  let seed = +(process.env.SEED || Math.floor(Date.now() / DAY)) + 5;
  const R = () => (seed = (seed * 16807) % 2147483647) / 2147483647,
    F = {},
    flag = (k, v) => (F[k] = F[k] || []).push(v),
    T = { days: 0, looks: 0, sold: 0, moved: 0, compared: 0, same: 0, faults: 0 };
  const cfg = require('../autotrade/plan').DEFAULTS;
  await quiet(async () => {
    for (let t = 0; t < N; t++) {
      const rule = 45 + R() * 40,
        rough = t % 2 === 1,
        px = { BTC: 50000, SOL: 100 },
        vol = 0.002 + R() * 0.012,
        crashAt = R() < 0.6 ? Math.floor(R() * 60) : -1,
        crash = 0.03 + R() * 0.25,
        start = Math.max(rule, 81),
        candles = [];
      let bad = false,
        soldAt = null;
      const fx = fakeAccount({
          bal: { USDT: 100, SOL: 5 },
          px,
          fail: b => {
            const x = bad && R() < 0.3;
            if (x) T.faults++;
            return x;
          }
        }),
        real = asBinance(fx);
      fx.stops.SOLUSDT = [{ triggerPrice: String(+start.toFixed(2)), qty: '5' }];
      fs.writeFileSync(fx.stateFile, JSON.stringify({ guard: { SOL: { rule, low: 0.8, qty: 5 } } }));
      let p = 100;
      T.days++;
      for (let i = 0; i < 60; i++) {
        const o = p,
          c = +(p * (1 + (R() - 0.5) * 2 * vol) * (i === crashAt ? 1 - crash : 1)).toFixed(2),
          l = +(Math.min(o, c) * (1 - R() * vol)).toFixed(2);
        candles.push([o, l, c]);
        p = c;
        const s = (fx.stops.SOLUSDT || [])[0];
        if (s && l <= +s.triggerPrice) {
          soldAt = Math.min(o, +s.triggerPrice);
          fx.bal.USDT += +s.qty * soldAt;
          fx.bal.SOL -= +s.qty;
          fx.stops.SOLUSDT = [];
        } // Binance triggers it inside the candle
        px.SOL = c;
        bad = rough && R() < 0.4;
        const was = fx.bal.SOL,
          sent = [];
        let r;
        try {
          r = await keeper({
            env: { AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' },
            fetchFn: async (u, q) => {
              if (bad && R() < 0.08) {
                T.faults++;
                throw new Error('network down');
              }
              return real(u, q);
            },
            send: async x => sent.push(x),
            updates: async () => [],
            wait: async () => {},
            stateFile: fx.stateFile
          });
        } catch (e) {
          flag('the stop keeper crashed', e.message);
          break;
        }
        T.looks++;
        T.moved += r.moved || 0;
        if (fx.bal.SOL > was + 1e-9 || Object.values(fx.bal).some(v => v < -1e-6))
          flag('it bought something, or a balance went negative', t);
        if (soldAt == null && fx.bal.SOL < 0.01) {
          soldAt = c;
          if (c > rule * 1.0001) flag('sold above the rule price without a stop', [c, rule]);
        }
        if (fx.bal.SOL < 0.01) {
          if (!bad && sent.length > 1) flag('more than one message for one sale', sent.length);
          break;
        }
        if (!bad) {
          const st = fx.stops.SOLUSDT || [],
            cover = st.reduce((a, x) => a + +x.qty, 0),
            at = +(st[0] || {}).triggerPrice,
            most = Math.max(rule, 0.81 * c);
          if (!r.done) flag('a healthy look failed', r.reason);
          else if (st.length !== 1 || cover < 4.99) flag('no full stop after a healthy look', [t, i]);
          else if (at < rule - 0.011) flag('stop below the rule price', [at, rule]);
          else if (at > most * 1.0201) flag('stop left too high', [at, most]);
        }
      }
      if (soldAt != null) T.sold++;
      if (!rough) {
        const k = keepStop(candles, start, rule, cfg);
        T.compared++;
        if ((k.hit == null) === (soldAt == null) && (k.hit == null || Math.abs(k.hit / soldAt - 1) < 0.03)) T.same++;
      }
      try {
        fs.unlinkSync(fx.stateFile);
      } catch {
        /* never written */
      }
    }
  });
  if (T.same < T.compared * 0.97) flag('the dry run and the stop keeper disagree', `${T.same} of ${T.compared}`);
  if (T.sold < N / 10 || T.faults < N / 10) flag('too little happened to prove anything', T);
  console.log(`stop keeper: ${JSON.stringify(T)}, ${faults('stop keeper', F)}`);
}

async function part4() {
  const look = async (name, level, fn) => {
      try {
        const r = await fn();
        console.log('live data:', name, r || 'ok');
      } catch (e) {
        bad(level, `${name}: ${String(e.message || e).slice(0, 140)}`);
      }
    },
    must = (c, why) => {
      if (!c) throw new Error(why);
    };
  let bin = null;
  await look('Binance daily prices', 'red', async () => {
    bin = await src.binanceKlines('BTCUSDT');
    const l = bin[bin.length - 1];
    must(bin.length > 3000 && l.length >= 8 && [0, 1, 2, 3, 4, 6, 7].every(i => isFinite(+l[i])), 'the format changed');
    must(Date.now() - l[0] < 2 * DAY, 'the prices are out of date');
    must(+l[7] > 1e7 && l[6] - l[0] === DAY - 1, 'the volume or closing time moved to another place');
  });
  await look('Binance coin list', 'yellow', async () => {
    const p = await src.binancePairs();
    must(p.filter(x => x.live).length > 200, 'far fewer coins than usual');
    return p.filter(x => x.live).length + ' coins';
  });
  await look('Binance most-traded list', 'yellow', async () => {
    const p = await src.binancePairs(),
      t = await src.binanceTraded(p.filter(x => x.live).map(x => x.base));
    must(t.length >= 100 && t.slice(0, 5).some(x => x.symbol === 'BTC'), 'the format changed');
    return t.length + ' coins';
  });
  await look('OKX prices (the backup) against Binance', 'yellow', async () => {
    const j = await src.getJSON('https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=1Dutc&limit=30'),
      m = new Map((bin || []).map(x => [+x[0], +x[4]]));
    const same = (j.data || []).filter(x => m.has(+x[0]) && +x[8] === 1);
    must(same.length >= 20, 'the format changed');
    const worst = Math.max(...same.map(x => Math.abs(+x[4] / m.get(+x[0]) - 1)));
    must(worst < 0.01, `the two exchanges differ by ${(worst * 100).toFixed(1)}%`);
    return `differ by at most ${(worst * 100).toFixed(2)}%`;
  });
  await look('coin list by market cap', 'red', async () => {
    const c = await src.coinList(100, process.env.CG_KEY);
    must(
      c.length >= 100 && c.slice(0, 50).every(x => x.symbol && x.name && x.current_price > 0 && x.market_cap > 0),
      'the format changed'
    );
    must(
      c.some(x => String(x.symbol).toUpperCase() === 'BTC'),
      'Bitcoin is missing'
    );
    return c.length + ' coins';
  });
  await look('Bitcoin funding rate', 'yellow', async () => {
    const f = await src.funding();
    must(Math.abs(f.fund7) < 5, 'impossible value');
  });
  await look("Binance's trading rules", 'red', async () => {
    const j = await src.getJSON('https://data-api.binance.vision/api/v3/exchangeInfo?symbol=BTCUSDT'),
      i = j.symbols[0],
      f = t => i.filters.find(x => x.filterType === t) || {}; // the same fields autotrade/binance.js reads
    must(
      +f('LOT_SIZE').stepSize > 0 &&
        +f('PRICE_FILTER').tickSize > 0 &&
        +f('NOTIONAL').minNotional > 0 &&
        i.orderTypes.includes('STOP_LOSS') &&
        i.orderTypes.includes('MARKET') &&
        Array.isArray(i.permissionSets) &&
        +f('PERCENT_PRICE_BY_SIDE').askMultiplierDown > 0,
      'the format changed'
    );
    must(
      +f('PERCENT_PRICE_BY_SIDE').askMultiplierDown <= 0.8,
      'Binance now wants stop-losses closer to the price than the dry run assumes'
    );
  });
}

(async () => {
  const t0 = Date.now();
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      bad('red', `${name} didn't finish: ${String(e.message || e).slice(0, 140)}`);
    }
  };
  await step('the automatic tests', part1);
  await step('the random accounts', part2);
  await step('the 200 mornings', part3);
  await step('the stop keeper', part3b);
  if (!process.env.OFFLINE) await step('the live data check', part4);
  const level = items.some(i => i.level === 'red') ? 'red' : items.length ? 'yellow' : 'green',
    now = new Date().toISOString();
  console.log(`Deep check: ${level}, ${Math.round((Date.now() - t0) / 1000)}s`);
  if (process.env.HEALTH) {
    const f = path.join(ROOT, 'site', 'data', 'health.json');
    let h = {};
    try {
      h = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      /* first time */
    }
    h.weekly = { day: now.slice(0, 10), at: now, level, items: items.slice(0, 20) };
    fs.writeFileSync(f, JSON.stringify(h));
    if (level === 'red')
      await require('../scan/alert')
        .sendTelegram(
          `🔴 PAY ZONE WEEKLY CHECK\n${items
            .filter(i => i.level === 'red')
            .slice(0, 8)
            .map(i => '• ' + i.text)
            .join(
              '\n'
            )}\n\nNothing was traded or changed. Stop-losses already on Binance stay in place. Ask Claude to look before the next morning run; to pause the bot until then, send /stop.`
        )
        .catch(e => console.log('Telegram:', String(e)));
  }
  fs.rmSync(scanFile, { force: true });
  process.exitCode = level === 'red' && !process.env.HEALTH ? 1 : 0;
})();
