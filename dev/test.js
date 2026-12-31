// Pay Zone automatic tests. No internet needed: everything runs on the made-up market in dev/fake.js.
//   node dev/test.js            run all tests (GitHub runs this on every upload: .github/workflows/test.yml)
//   node dev/test.js --update   accept the current results as the new reference (only after a deliberate rule change)
// The "reference results" check catches any accidental change to what the scan or stress test produces:
// the same made-up market must give exactly the same picks, stops and stress-test numbers as before.
'use strict';
const fs = require('fs'),
  path = require('path'),
  os = require('os'),
  crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const { RULES, indicators, walk } = require('../engine/rules');
const { scan } = require('../engine/scan');
const { DEFAULTS: BOT } = require('../autotrade/plan');
const { botSim } = require('../engine/botsim');
const { fakeMarket, scanInputs, DAY } = require('./fake');
const { buildAlert, tradeLines } = require('../scan/alert');
const { main } = require('../scan/run');
const { build } = require('./build-claude');
const { checkScan, setAside } = require('../scan/check');

const UPDATE = process.argv.includes('--update');
const GOLDEN = path.join(__dirname, 'golden.json');
const golden = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
const LAST = Date.UTC(2026, 11, 1) / DAY; // the made-up market ends on 1 Dec 2026 in every test
const digest = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);

let passed = 0,
  failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log(
      '  FAIL ' +
        name +
        '\n       ' +
        String((e && e.message) || e)
          .split('\n')
          .join('\n       ')
    );
  }
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
// what the followed-coins feature adds to the scan (its own tests are below): the rest must be exactly as before
function plain(r) {
  delete r.followed;
  delete r.follow;
  delete r.watched;
  if (r.live) delete r.live.log;
  return r;
}
function same(name, value) {
  const d = digest(value);
  if (UPDATE) {
    golden[name] = d;
    return;
  }
  ok(golden[name], `no reference for "${name}" yet: run node dev/test.js --update`);
  ok(
    golden[name] === d,
    `"${name}" changed (reference ${golden[name]}, now ${d}). If the rules were changed on purpose, run node dev/test.js --update`
  );
}
const quietLog = async fn => {
  const orig = console.log,
    lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
};

(async () => {
  console.log('Pay Zone tests');
  const market = fakeMarket({ last: LAST });
  const inputs = scanInputs(market);
  let result;

  // ---- the rules ----
  await test('rules: buys a 55-day breakout above the 200-day average, sells on the trailing stop', () => {
    // 260 quiet days, a breakout, a run up, then a fall through the stop
    const c = [];
    for (let i = 0; i < 260; i++) c.push(100 + Math.sin(i / 5));
    for (let i = 0; i < 30; i++) c.push(c[c.length - 1] * 1.02);
    for (let i = 0; i < 30; i++) c.push(c[c.length - 1] * 0.96);
    const d = { t: c.map((_, i) => i * DAY), c, h: c.map(x => x * 1.005), l: c.map(x => x * 0.995) };
    const ind = indicators(d, () => undefined, true);
    const { trades, open } = walk(d, ind);
    ok(trades.length === 1 && !open, 'expected exactly one closed trade, got ' + trades.length);
    const t = trades[0];
    ok(t.ei === 260 && t.xi > 290, `entry ${t.ei} / exit ${t.xi} in the wrong place (breakout is on day 260)`);
    ok(t.risk > 0 && t.risk < RULES.maxRisk, 'risk out of range: ' + t.risk);
    ok(t.exit < t.peak, 'exit should be below the best close');
  });
  await test('rules: coins not beating Bitcoin are not bought', () => {
    const c = [];
    for (let i = 0; i < 260; i++) c.push(100 + Math.sin(i / 5));
    for (let i = 0; i < 30; i++) c.push(c[c.length - 1] * 1.02);
    const d = { t: c.map((_, i) => i * DAY), c, h: c.map(x => x * 1.005), l: c.map(x => x * 0.995) };
    const btc = new Map(d.t.map((t, i) => [t, c[i] * Math.pow(1.03, Math.max(0, i - 250))])); // Bitcoin rising faster
    const { trades } = walk(
      d,
      indicators(d, t => btc.get(t), false)
    );
    ok(trades.length === 0, 'bought a coin that was lagging Bitcoin');
  });

  // ---- the daily scan ----
  await test('scan: runs on the made-up market', async () => {
    result = await scan(100, Object.assign({}, inputs, { pause: 0 }));
    ok(
      result.coins.some(c => c.sym === 'BTC'),
      'no Bitcoin row'
    );
    ok(result.coins.length > 50, 'too few coins: ' + result.coins.length);
    ok(result.live && Array.isArray(result.live.eq) && result.live.eq.length > 30, 'live record missing');
  });
  await test('scan: every pick has sensible levels', () => {
    ok(result.picks.length <= RULES.maxPicks, 'too many picks');
    result.picks.forEach(k => {
      ok(k.stop < k.entry && k.safety < k.stop, `${k.sym}: stop/safety not below entry`);
      ok(k.risk > 0 && k.risk <= RULES.maxRisk, `${k.sym}: risk ${k.risk}`);
      ok(['buy', 'recent', 'pending'].includes(k.type), `${k.sym}: type ${k.type}`);
    });
    if (result.market.btcUp === false)
      ok(result.picks.length === 0, 'picks shown while Bitcoin is below its 200-day average');
  });
  await test('scan: skipped coins say why', () => {
    const why = new Set(result.failed.map(f => f.why));
    ok(
      result.failed.length > 0 &&
        [...why].every(w =>
          ['not on Binance', 'different coin on Binance', 'less than 201 days of history'].includes(w)
        ),
      'unexpected reasons: ' + [...why]
    );
  });
  await test('scan: same results as the reference', () => {
    const r = JSON.parse(JSON.stringify(result));
    delete r.ranAt;
    plain(r);
    if (r.live) {
      delete r.live.bot;
      delete r.live.botModel;
    }
    if (r.market) delete r.market.earn; // the bot dry run has its own test below
    same('scan', r);
  });
  await test('bot dry run: with no picks it matches the model at the bot settings, and earns no interest (the bot leaves its USDT in the account)', () => {
    const L = result.live,
      B = L.bot;
    ok(B && !B.error && B.eq.length === L.eq.length, 'no dry run');
    ok(B.risk === BOT.risk, 'dry run is not at the bot risk');
    ok(
      B.eq.length && B.eq[0] > 1900 && B.eq[0] < 2100 && L.botModel[0] > 1900,
      'dry run and its comparison should start with $2,000'
    );
    ok(
      Math.abs(B.eq.at(-1) / L.botModel.at(-1) - 1) < 0.001,
      `dry run ${B.eq.at(-1)} vs model at bot settings ${L.botModel.at(-1)}`
    ); // within 0.1%: the bot moves cash only when 5% off target
    ok(B.cash && B.cash.usdt + B.cash.btc > 0, 'dry run should report where its cash sits');
    ok(
      L.botModel.at(-1) / L.botModel[0] < L.eq.at(-1) / L.eq[0],
      'the dry run should earn no interest, unlike the plan model'
    );
  });
  await test('bot dry run: follows the bot protocol in a rising market (3 buys a day, 5% price check, Binance safety stop)', async () => {
    const LIVE0 = Date.UTC(2026, 9, 1) / DAY,
      G1 = LIVE0 - 260,
      m = fakeMarket({ last: Date.UTC(2026, 11, 20) / DAY });
    m.forEach((c, n) => {
      if (!c.live) return;
      const k = c.sym === 'BTC' ? 0.003 : 0.004,
        extra = n % 5 === 1 ? 0.012 : 0; // a broad rise, every 5th coin breaking out
      c.d.t.forEach((g, i) => {
        if (g < G1) return;
        let f = Math.exp(k * (g - G1));
        if (g >= LIVE0 + 3) f *= Math.exp(extra * (g - LIVE0 - 3));
        c.d.c[i] *= f;
        c.d.h[i] *= f;
        c.d.l[i] *= f;
      });
    });
    const B = (await scan(100, Object.assign({}, scanInputs(m), { pause: 0 }))).live.bot,
      f = B.fills;
    const buys = f.filter(x => /^Buy (?!BTC)/.test(x.order)),
      per = {};
    buys.forEach(x => (per[x.date] = (per[x.date] || 0) + 1));
    ok(buys.length >= 5, 'expected the dry run to buy picks: ' + buys.length);
    ok(
      Object.values(per).every(n => n <= BOT.maxBuys),
      'more than ' + BOT.maxBuys + ' buys in a day: ' + JSON.stringify(per)
    );
    ok(
      buys.every(x => Math.abs(x.slip) <= BOT.priceTol + 1e-9),
      'bought after the price moved too far from the signal'
    );
    const safe = f.filter(x => /safety/.test(x.order));
    ok(safe.length >= 1, 'expected a Binance safety stop to fire');
    ok(
      safe.every(x => x.fill <= x.ref + 1e-9),
      'a safety stop filled above its stop price'
    );
  });
  await test('followed coins: an open position that leaves the list keeps its trailing stop, then its exit, and the past record stays', async () => {
    const m = fakeMarket({ last: Date.UTC(2026, 11, 20) / DAY }),
      LIVE0 = Date.UTC(2026, 9, 1) / DAY,
      G1 = LIVE0 - 260;
    m.forEach((c, n) => {
      if (!c.live) return;
      const k = c.sym === 'BTC' ? 0.003 : 0.004,
        extra = n % 5 === 1 ? 0.012 : 0;
      c.d.t.forEach((g, i) => {
        if (g < G1) return;
        let f = Math.exp(k * (g - G1));
        if (g >= LIVE0 + 3) f *= Math.exp(extra * (g - LIVE0 - 3));
        c.d.c[i] *= f;
        c.d.h[i] *= f;
        c.d.l[i] *= f;
      });
    });
    const upTo = g =>
      m
        .map(c => {
          let n = c.d.t.length;
          while (n && c.d.t[n - 1] > g) n--;
          return n < 250
            ? null
            : {
                sym: c.sym,
                live: c.live,
                d: {
                  t: c.d.t.slice(0, n),
                  h: c.d.h.slice(0, n),
                  l: c.d.l.slice(0, n),
                  c: c.d.c.slice(0, n),
                  v: c.d.v.slice(0, n)
                }
              };
        })
        .filter(Boolean);
    const day = async (g, gone, prev, dead) => {
      const inp = scanInputs(upTo(g)),
        list = await inp.list(),
        k0 = inp.klines;
      return JSON.parse(
        JSON.stringify(
          await scan(
            100,
            Object.assign({}, inp, {
              pause: 0,
              prev,
              list: async () => list.filter(c => !gone.has(c.symbol.toUpperCase())),
              klines: async s => (dead && gone.has(s) ? null : k0(s))
            })
          )
        )
      );
    };
    let g = LIVE0 + 50,
      prev = await day(g, new Set(), null),
      held = [];
    for (; g < LIVE0 + 78 && !held.length; g++) {
      prev = await day(g, new Set(), prev);
      held = prev.coins
        .filter(c => c.top50 && c.listed && c.status === 'in' && prev.live.open.some(o => o.sym === c.sym))
        .map(c => c.sym);
    }
    ok(held.length, 'no open position to test with');
    const gone = new Set(held);
    let sold = 0,
      last = {};
    prev.coins.forEach(c => (last[c.sym] = c.stop));
    const dead = await day(g, gone, prev, true);
    held.forEach(s =>
      ok(
        dead.follow.some(f => f.sym === s) && dead.failed.some(f => f.sym === s && f.following),
        s + ' forgotten on a day without prices'
      )
    );
    for (; g <= LIVE0 + 80; g++) {
      const full = await day(g, new Set(), prev),
        r = await day(g, gone, prev);
      held.forEach(s => {
        const a = r.followed.find(c => c.sym === s),
          b = full.coins.find(c => c.sym === s);
        if (sold && !a) return;
        ok(a, s + ' is not followed');
        ok(!r.coins.some(c => c.sym === s), s + ' should not be in the ranked list');
        ['status', 'stop', 'safety', 'px'].forEach(k =>
          ok(a[k] === b[k], `${s} ${k}: followed ${a[k]}, listed ${b[k]}`)
        );
        if (a.stop && last[s]) ok(a.stop >= last[s], s + ' stop moved down');
        last[s] = a.stop;
        if (a.status === 'sell') sold++;
      });
      const had = [...prev.live.closed, ...prev.live.open].map(t => t.sym + t.in),
        has = new Set([...r.live.closed, ...r.live.open].map(t => t.sym + t.in));
      had.forEach(x => ok(has.has(x), 'the live record lost ' + x));
      prev = r;
    }
    ok(sold > 0, 'no exit was signalled for a followed coin');
    {
      const up = prev.live;
      ok(up.botOld.length === up.bot.eq.length, 'the v1.4 bot is missing');
    }
  });
  // ---- the shared bot engine (engine/botsim.js) on hand-made markets with known answers ----
  const simBase = (o = {}) =>
    Object.assign(
      {
        n: 365,
        start: 1000,
        cfg: BOT,
        cost: 0.001,
        label: i => 'd' + i,
        btcOpen: () => 100,
        btcClose: i => (i >= 0 ? 100 : null),
        coreUp: () => false,
        picksOn: () => false,
        cands: () => []
      },
      o
    );
  await test('bot engine: any account size gets fully out of Bitcoin on the morning after the sell signal, and back in', () => {
    for (const start of [2000, 10000, 80000, 330000, 2000000]) {
      const r = botSim(simBase({ n: 60, start, coreUp: i => i < 20 || i >= 40 })),
        core = r.fills.filter(f => /BTC/.test(f.order)).map(f => f.date + f.order.slice(0, 4));
      ok(core.join() === 'd1Buy ,d21Sell,d41Buy ', `$${start}: ${core.join()}`);
    }
  });
  await test('bot engine and the real bot agree on every order, for accounts from $2,000 to $2 million', () => {
    const { plan } = require('../autotrade/plan'),
      close = Date.UTC(2026, 11, 1),
      many = Array.from({ length: 60 }, (_, i) => ({ sym: 'F' + i, status: 'out' }));
    for (const V of [2000, 10000, 80000, 330000, 2000000])
      for (const to of [1e6, 5e6, 1e9])
        for (const risk of [0.05, 0.2, 0.3]) {
          const x = {
            sym: 'AAA',
            ep: 10,
            risk,
            xp: null,
            exitAt: i => i === 2,
            safetyNow: 7,
            open: () => 10,
            low: () => 10,
            close: () => 10,
            safety: () => 7,
            turnover: () => to
          };
          const at = n =>
            botSim(
              simBase({
                n,
                start: V,
                cost: 0,
                picksOn: i => i === 1,
                coreUp: () => true,
                cands: i => (i === 1 ? [{ x, size: 1 }] : [])
              })
            );
          const h = at(2).cash,
            f = at(3),
            pick = f.open[0] ? f.fills.find(z => z.order === 'Buy AAA') : null,
            simPick = pick ? V - f.cash.btc - f.cash.usdt : 0; // day 1 core, day 2 pick
          const p = plan({
            scan: {
              rules: BOT.rules,
              ranAt: new Date(close + 6e5).toISOString(),
              market: { coreUp: true, coreShare: 1, btcUp: true, btcPx: 100 },
              picks: [{ sym: 'AAA', type: 'buy', entry: 10, risk, safety: 7 }],
              coins: many
            },
            bal: { BTC: h.btc / 100, USDT: h.usdt },
            px: { BTC: 100, AAA: 10 },
            turnover: { AAA: to },
            now: close + 9e5
          });
          const buy = p.orders.find(o => o.symbol === 'AAA'),
            real = buy ? buy.usdt : 0;
          ok(
            Math.abs(real - simPick) <= 0.02 + real * 0.0011,
            `$${V}, trading $${to}, risk ${risk}: bot buys $${real}, dry run $${simPick.toFixed(2)}`
          );
          if (pick) {
            const out = at(4);
            ok(!out.open.length, 'dry run: exit not completed');
            const q = plan({
              scan: {
                rules: BOT.rules,
                ranAt: new Date(close + 6e5).toISOString(),
                market: { coreUp: true, coreShare: 1, btcUp: true, btcPx: 100 },
                picks: [],
                coins: [{ sym: 'AAA', status: 'sell' }, ...many]
              },
              bal: { AAA: real / 10, BTC: (V - real) / 100 },
              px: { BTC: 100, AAA: 10 },
              now: close + 9e5
            }).orders.find(o => o.type === 'sell' && o.symbol === 'AAA');
            ok(Math.abs(q.qty * 10 - real) < 0.01, 'real bot: exit not completed');
          }
        }
  });
  await test('bot engine: the Binance safety stop sells at the stop, or at the open when the coin opens below it', () => {
    const mk = openDay2 => {
      const x = {
        sym: 'AAA',
        ep: 10,
        risk: 0.2,
        xp: null,
        exitAt: () => false,
        safetyNow: 7.5,
        open: i => (i === 1 ? 10 : i === 2 ? openDay2 : 6),
        low: i => (i === 2 ? 5 : 9.5),
        close: i => (i >= 2 ? 6 : 10),
        safety: () => 7.5
      };
      return botSim(
        simBase({ n: 4, picksAnyLight: true, picksOn: () => true, cands: i => (i === 0 ? [{ x, size: 1 }] : []) })
      );
    };
    const a = mk(9),
      b = mk(6.5);
    const sa = a.fills.find(f => /safety/.test(f.order)),
      sb = b.fills.find(f => /safety/.test(f.order));
    ok(sa && sa.fill === 7.5 && sa.date === 'd2', 'stop fill: ' + JSON.stringify(sa));
    ok(sb && sb.fill === 6.5, 'gap below the stop fills at the open: ' + JSON.stringify(sb));
    ok(a.closed.length === 1 && a.closed[0].why === 'safety' && a.open.length === 0, 'position not closed');
  });
  await test("bot engine: a safety stop beyond Binance's 20% limit rests exactly where the bot itself puts it, over 400 random price paths", () => {
    const { plan, DEFAULTS } = require('../autotrade/plan');
    let seed = 7,
      hits = 0,
      limits = 0;
    const R = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let t = 0; t < 400; t++) {
      const n = 40,
        o = [100],
        rule = [],
        low = [];
      for (let i = 0; i < n; i++) {
        rule.push(o[i] * (0.55 + 0.4 * R()));
        low.push(o[i] * (1 - 0.24 * R() ** 2));
        o.push(o[i] * (0.9 + 0.2 * R()));
      }
      // the bot: one plan each morning, its stop kept between days
      let rest = null,
        sold = null;
      for (let i = 1; i < n && !sold; i++) {
        const scan = {
          rules: BOT.rules,
          ranAt: new Date(Date.UTC(2026, 11, 23, 0, 15)).toISOString(),
          market: { coreUp: true, coreShare: 1e-9, btcUp: false, btcPx: 5e4 },
          picks: [],
          coins: [
            { sym: 'AAA', status: 'in', safety: rule[i] },
            ...Array.from({ length: 60 }, (_, k) => ({ sym: 'F' + k, status: 'out' }))
          ]
        };
        const p = plan({
          scan,
          bal: { USDT: 100, AAA: 1 },
          px: { BTC: 5e4, AAA: o[i] },
          stops: { AAA: rest ? [{ triggerPrice: rest, qty: 1 }] : [] },
          now: Date.UTC(2026, 11, 23, 0, 20)
        });
        ok(p.ok, p.reason);
        if (p.stops[0]) {
          rest = p.stops[0].trigger;
          if (p.stops[0].limit) limits++;
        }
        if (low[i] <= rest) sold = [i, Math.min(o[i], rest)];
      }
      const x = {
        sym: 'AAA',
        ep: 100,
        risk: 0.2,
        xp: null,
        exitAt: () => false,
        safetyNow: null,
        open: i => o[i],
        low: i => low[i],
        close: i => o[i + 1],
        safety: i => rule[i]
      };
      const f = botSim(
        simBase({
          n,
          picksAnyLight: true,
          picksOn: () => true,
          cfg: Object.assign({}, DEFAULTS, { priceTol: 1, stopMove: 0 }),
          cands: i => (i === 0 ? [{ x, size: 1 }] : [])
        })
      ).fills.find(f => /safety/.test(f.order));
      if (!sold && !f) continue;
      hits++;
      ok(
        sold && f && f.date === 'd' + sold[0] && Math.abs(f.fill / sold[1] - 1) < 0.006,
        `path ${t}: bot ${sold}, dry run ${JSON.stringify(f)}`
      );
    }
    ok(hits > 100 && limits > 1000, `too few to prove anything: ${hits} stops hit, ${limits} at the limit`);
  });
  await test('bot engine: the stop keeper day by day: follows the fall, stops at the rule price, and a lowered stop carries over to the next day', () => {
    const { keepStop } = require('../engine/botsim'),
      cfg = require('../autotrade/plan').DEFAULTS,
      near = (a, b) => Math.abs(a - b) < 1e-6;
    let r = keepStop(
      [
        [100, 89, 90],
        [90, 84, 84],
        [84, 83, 84]
      ],
      81,
      60,
      cfg
    );
    ok(r.hit == null && near(r.stop, 0.81 * 87), JSON.stringify(r)); // each move counts one candle later: 0.81 x 95, then 0.81 x 87
    r = keepStop(
      [
        [100, 95, 95],
        [95, 85, 85],
        [85, 80, 80],
        [80, 73.5, 73.5],
        [73.5, 69, 69]
      ],
      81,
      70,
      cfg
    );
    ok(r.hit === 70 || near(r.hit, 70), 'must sell at the rule price, not lower: ' + JSON.stringify(r));
    r = keepStop([[100, 70, 75]], 81, 60, cfg);
    ok(r.hit === 81, 'a crash inside one candle sells at the resting stop');
    r = keepStop([[78, 77, 78]], 81, 60, cfg);
    ok(r.hit === 78, 'opening below it sells at the open');
    // day 2 falls slowly from 100 to 86: the keeper leaves the stop at 68.4. Day 3 opens at 86, where the limit is 69.7: within 3%, so 68.4 stays
    const mk = c3 => {
      const x = {
        sym: 'AAA',
        ep: 100,
        risk: 0.2,
        xp: null,
        exitAt: () => false,
        safetyNow: null,
        open: i => (i < 2 ? 100 : i === 2 ? 100 : 86),
        low: i => (i === 2 ? 80 : i === 3 ? 68 : 99),
        close: i => (i < 2 ? 100 : 86),
        safety: () => 50,
        candles: i =>
          i === 2
            ? [
                [100, 95, 95],
                [95, 90, 90],
                [90, 85, 85],
                [85, 80, 84],
                [84, 84, 86]
              ]
            : c3
      };
      return botSim(
        simBase({
          n: 5,
          picksAnyLight: true,
          cfg: Object.assign({}, cfg, { priceTol: 1 }),
          picksOn: () => true,
          cands: i => (i === 0 ? [{ x, size: 1 }] : [])
        })
      );
    };
    const s = mk([[86, 68, 80]]).fills.find(f => /safety/.test(f.order));
    ok(
      s && s.date === 'd3' && Math.abs(s.fill - 0.81 * 84.5) < 0.01,
      'the lowered stop was forgotten overnight: ' + JSON.stringify(s)
    );
    ok(
      mk(null).need.some(x => x.sym === 'AAA' && x.day === 3),
      'a day without candles must be asked for'
    );
  });
  await test('scan: picks on a day with buy signals (made-up market cut 1,136 days earlier)', async () => {
    const cut = LAST - 1136;
    const early = market
      .map(c => {
        const k = c.d.t.findIndex(g => g > cut);
        if (k === 0) return null;
        const n = k < 0 ? c.d.t.length : k;
        return {
          sym: c.sym,
          live: c.live || c.d.t[c.d.t.length - 1] > cut,
          d: {
            t: c.d.t.slice(0, n),
            h: c.d.h.slice(0, n),
            l: c.d.l.slice(0, n),
            c: c.d.c.slice(0, n),
            v: c.d.v.slice(0, n)
          }
        };
      })
      .filter(Boolean);
    const r = await scan(100, Object.assign({}, scanInputs(early), { pause: 0 }));
    ok(r.picks.length > 0, 'expected picks on that day');
    r.picks.forEach(k => ok(k.stop < k.entry, k.sym + ' stop above entry'));
    const x = JSON.parse(JSON.stringify(r));
    delete x.ranAt;
    if (x.live) delete x.live.bot;
    if (x.market) delete x.market.earn;
    same('scan-with-picks', plain(x));
  });

  // ---- one light for everything (rules v1.5) ----
  await test('one light: when it turns off every pick is sold the next morning, none is bought, and an old signal is not bought again', () => {
    const x = (sym, day) => ({
        day,
        x: {
          sym,
          ep: 10,
          risk: 0.2,
          xp: null,
          exitAt: () => false,
          safetyNow: 6,
          open: () => 10,
          low: () => 9,
          close: () => 10,
          safety: () => 6
        }
      }),
      all = [x('AAA', 1), x('BBB', 6), x('CCC', 9)];
    const go = old =>
        botSim(
          simBase({
            n: 14,
            picksAnyLight: old,
            coreUp: i => (i < 5 || i >= 8 ? 0.5 : 0),
            picksOn: () => true,
            cands: i => all.filter(a => a.day === i).map(a => ({ x: a.x, size: 1 }))
          })
        ),
      trades = r =>
        r.fills
          .filter(f => !/BTC/.test(f.order))
          .map(f => f.date + ' ' + f.order)
          .join();
    ok(trades(go(false)) === 'd2 Buy AAA,d6 Sell AAA,d10 Buy CCC', trades(go(false)));
    ok(trades(go(true)) === 'd2 Buy AAA,d7 Buy BBB,d10 Buy CCC', 'the old rules: ' + trades(go(true)));
  });
  await test("one light: the model account sells every pick at that day's close", () => {
    const { runAccount } = require('../engine/account'),
      rec = [];
    const s = runAccount(
      4,
      {
        btcClose: () => 100,
        coreUp: i => (i < 2 ? 1 : 0),
        exitPrice: () => null,
        markPrice: (p, i) => [10, 11, 12, 13][i],
        candidates: i => (i === 0 ? [{ key: 'A', entry: 10, risk: 0.2 }] : []),
        record: (p, i, v, px) => {
          rec.push([i, px]);
          return {};
        }
      },
      { cost: 0, cashYield: 0, risk: 0.02, maxPicks: 8, maxWeight: 0.4 }
    );
    ok(
      JSON.stringify(rec) === '[[2,12]]' && !s.pos.length && Math.abs(s.eq[3] - 1020) < 1e-9,
      JSON.stringify([rec, s.eq])
    );
  });

  await test('one light: the live record and the dry run buy nothing while Bitcoin is below its 50-day average', async () => {
    const { coreShare } = require('../engine/rules'),
      LIVE0 = Date.UTC(2026, 9, 1) / DAY,
      G1 = LIVE0 - 260,
      m = fakeMarket({ last: Date.UTC(2026, 11, 20) / DAY });
    m.forEach((c, n) => {
      if (!c.live) return;
      const btc = c.sym === 'BTC',
        extra = n % 5 === 1 ? 0.012 : 0; // Bitcoin rises, then slips slowly from 8 October while many coins keep breaking out
      c.d.t.forEach((g, i) => {
        if (g < G1) return;
        const f = btc
          ? Math.exp(0.007 * (Math.min(g, LIVE0 + 8) - G1) - 0.003 * Math.max(0, g - LIVE0 - 8))
          : Math.exp(0.004 * (g - G1) + extra * Math.max(0, g - LIVE0 - 3));
        c.d.c[i] *= f;
        c.d.h[i] *= f;
        c.d.l[i] *= f;
      });
    });
    const L = (await scan(100, Object.assign({}, scanInputs(m), { pause: 0 }))).live,
      B = m.find(c => c.sym === 'BTC').d,
      sh = coreShare(B.c).share,
      dark = new Set(B.t.filter((t, i) => sh[i] === 0).map(t => new Date(t * DAY).toISOString().slice(0, 10)));
    ok(
      L.log.some(x => dark.has(x.d)) && L.closed.length > 5 && L.botOld.at(-1) !== L.bot.eq.at(-1),
      'this market is no good for the test'
    );
    const wrong = [...L.open, ...L.closed].filter(t => dark.has(t.in));
    ok(!wrong.length, 'bought with the light off: ' + JSON.stringify(wrong));
    const before = d => new Date(Date.parse(d) - 864e5).toISOString().slice(0, 10);
    ok(
      !L.bot.fills.some(f => /^Buy/.test(f.order) && dark.has(before(f.date))),
      'the dry run bought with the light off'
    );
  });

  // ---- the stress test ----
  await test('stress test: runs and gives the same results as the reference', () => {
    const out = path.join(os.tmpdir(), 'payzone-robust-test.json');
    execFileSync(process.execPath, [path.join(ROOT, 'scan', 'backtest.js')], {
      env: Object.assign({}, process.env, { BT_FAKE: '1', BT_FAKE_LAST: String(LAST), BT_OUT: out }),
      stdio: 'pipe'
    });
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    ok(r.verdict && r.years.length >= 7 && r.grid.cells.length === 9 && r.sizing.length === 6, 'incomplete result');
    ok(isFinite(r.main.s2019.v11.final) && isFinite(r.main.s2022.core.final), 'missing totals');
    ok(r.exec && r.exec.picks.length === 6 && r.exec.core.length === 3, 'harsh-execution test missing');
    ok(
      r.exec.core[0].s2019 === r.main.s2019.core.final && r.exec.core[0].s2022 === r.main.s2022.core.final,
      'the core cost check should match the Bitcoin core exactly'
    );
    ok(
      r.exec.picks[0].s2019 === r.sizing.find(x => x.risk === 0.01 && x.maxPicks === 8).s2019,
      'the first harsh-execution row should match the 1% sizing row'
    );
    ok(
      Array.isArray(r.tilt) && r.tilt.length === 6 && r.tilt[3].s2019 === r.exec.picks[1].s2019,
      'sizing-by-strength test missing, or its "now" row differs from next-open fills'
    );
    ok(
      Array.isArray(r.breadth) && r.breadth.length === 4 && r.breadth[0].s2019 === r.tilt[3].s2019,
      'breadth test missing, or its "now" row differs'
    );
    ok(
      r.earn &&
        r.earn.runs.length === 3 &&
        r.earn.runs[0].s2019 === r.tilt[3].s2019 &&
        r.earn.runs[1].s2019 <= r.earn.runs[0].s2019 &&
        r.earn.runs[2].s2019 <= r.earn.runs[1].s2019 &&
        r.earn.buys > 0,
      'Earn test missing or out of order'
    );
    ok(
      Array.isArray(r.botHist) &&
        r.botHist.length === 4 &&
        r.botHist.every(
          x =>
            isFinite(x.bot.final) && x.bot.final > 0 && x.bot.dd <= 0 && isFinite(x.core.final) && isFinite(x.btc.final)
        ),
      'historic bot dry run missing'
    );
    ok(
      r.botHist[1].core.final === r.earn.runs[2].core2019 * 2 &&
        r.botHist[2].core.final === r.earn.runs[2].core22 * 2 &&
        r.botHist.every(x => x.start === 2000),
      "the historic run's Bitcoin core should be the core without interest at $2,000"
    );
    ok(
      r.botHist.every(
        x => Math.abs(Object.values(x.bot.years).reduce((a, v) => a * (1 + v), x.start) / x.bot.final - 1) < 0.005
      ),
      'the yearly returns should multiply out to the final value'
    );
    ok(
      r.botHist[0].bot.trades > 0 && r.botHist[0].bot.safety >= 0 && r.botHist[0].botCurve.length > 90,
      'historic bot dry run from 2018 made no trades'
    );
    ok(
      Array.isArray(r.botGap) &&
        r.botGap.length === 13 &&
        Math.abs(r.botGap[0].s2019 * 2 - r.botHist[1].bot.final) <= 1 &&
        r.botGap.every(x => isFinite(x.s2019) && isFinite(x.s2022)),
      'bot rule-cost table missing, or its first row differs from the historic run'
    );
    ok(
      r.botGap[12].model && r.botGap[12].s2019 === r.earn.runs[2].s2019,
      'the model row should be the no-interest run at next-open fills'
    );
    ok(
      r.botSizes.length === 4 &&
        Math.abs(r.botSizes[1].now.final - r.botHist[1].bot.final) <= 1 &&
        r.botSizes.every(x => [x.now, x.noVolumeLimit, x.model].every(y => y.final > 0)),
      'account-size table missing, or it differs from the historic run'
    );
    {
      const w = r.watch.coreV14;
      ok(w.s2019.days > w.s2022.days && w.unseen.days === 0 && w.s2019.v14.trades > 0, 'watch list missing');
      ok(
        Math.abs(w.s2019.v13.final / r.earn.runs[2].core2019 - 1) > 1e-6 &&
          Math.abs(w.s2019.v14.final / r.earn.runs[2].core2019 - 1) < 0.002,
        `the watch list should match the account's Bitcoin core: ${w.s2019.v14.final} / ${r.earn.runs[2].core2019}`
      );
    }
    ok(
      r.botHist.every(x => x.old && x.old.final > 0) &&
        Math.abs(r.botGap[1].s2019 * 2 - r.botHist[1].old.final) <= 1 &&
        r.botHist[1].old.final !== r.botHist[1].bot.final,
      'the v1.4 bot is missing or the same'
    );
    delete r.watch;
    delete r.botHist;
    delete r.botGap;
    delete r.botSizes;
    delete r.ranAt;
    delete r.seconds;
    delete r.exec;
    delete r.tilt;
    delete r.breadth;
    delete r.earn;
    same('stress-test', r);
  });

  // ---- the Telegram alert ----
  const coreUpScan = JSON.parse(JSON.stringify(result));
  Object.assign(coreUpScan.market, { coreUp: true, coreShare: 0.62, light: 'up', btcPx: 100, sma50: 90, sma150: 80 });
  coreUpScan.market.btcUp = true;
  coreUpScan.market.breadthOk = true;
  await test('cycle clock: alert and page use the same dates', () => {
    const { cycle, HALVINGS, NEXT } = require('../engine/cycle');
    const app = fs.readFileSync(path.join(ROOT, 'site', 'app.js'), 'utf8');
    ok(
      app.replace(/\s+/g, ' ').includes(`halvings: ['${HALVINGS.join("', '")}'], next: '${NEXT}'`),
      'site/app.js CYC dates differ from engine/cycle.js'
    );
    const c = cycle('2026-12-23');
    ok(
      c.d === 977 && c.toNext === 479 && c.m500 === -21 && /recoveries/.test(c.phase),
      'unexpected cycle numbers ' + JSON.stringify(c)
    );
  });
  await test('market heat: alert and page use the same levels', () => {
    const { heat, heatLine, LEVELS } = require('../engine/heat');
    const app = fs.readFileSync(path.join(ROOT, 'site', 'app.js'), 'utf8');
    ok(app.includes(`const HEAT = [${LEVELS.join(', ')}];`), 'site/app.js HEAT levels differ from engine/heat.js');
    ok(
      heat(-0.01).label === 'negative' &&
        heat(0.06).label === 'normal' &&
        heat(0.35).label === 'hot' &&
        heatLine({ fund7: 0.06 }).includes('6% a year'),
      'heat levels wrong'
    );
  });
  await test('Earn recall: cash comes out of Earn before the 150-day buy, and goes back only after 5 deep days', () => {
    const { earnStages, earnLine } = require('../engine/earn');
    const C = [];
    for (let i = 0; i < 200; i++) C.push(100 + i * 0.1); // uptrend
    for (let i = 0; i < 60; i++) C.push(80); // crash
    for (let i = 0; i < 3; i++) C.push(84); // rally above the 50-day
    for (let i = 0; i < 129; i++) C.push(78); // back down, long base
    C.push(77.5, 78.5); // creeps up to the 150-day, then crosses it
    const s = earnStages(C),
      at = i => s[i].stage;
    ok(at(199) === 'up' && s[199].share === 0, 'uptrend should be up');
    ok(
      at(200) === 'flip' && at(203) === 'flip' && at(204) === 'bear' && s[204].share === 0.9,
      'after the sell, cash waits 5 deep days before going into Earn'
    );
    ok(at(260) === 'turning' && s[260].share === 0.45, 'a close above the 50-day recalls half');
    ok(
      at(263) === 'turning' && at(266) === 'turning' && at(267) === 'bear',
      'false alarm: back into Earn only after 5 deep days in a row'
    );
    ok(
      at(C.length - 2) === 'flip' && s[C.length - 2].share === 0 && at(C.length - 1) === 'up',
      'within 2% of the 150-day: all out, before the buy'
    );
    ok(/Earn: 90%/.test(earnLine(Object.assign({ why: 'x' }, s[204]))), 'Telegram line wrong');
  });
  await test('Bitcoin core v1.4: above both averages only, and less Bitcoin when it swings more', () => {
    const { coreShare, lightOf } = require('../engine/rules'),
      avg = (C, i, n) => C.slice(i - n + 1, i + 1).reduce((a, x) => a + x, 0) / n;
    let seed = 11;
    const R = () => (seed = (seed * 16807) % 2147483647) / 2147483647,
      C = [100];
    for (let i = 1; i < 900; i++) C.push(C[i - 1] * Math.exp((R() - 0.49) * (i % 300 < 150 ? 0.05 : 0.15)));
    const k = coreShare(C);
    let on = 0,
      part = 0,
      full = 0,
      chop = 0;
    for (let i = 0; i < C.length; i++) {
      if (i < 149) {
        ok(k.share[i] === 0, 'no Bitcoin before there is enough history');
        continue;
      }
      const a50 = avg(C, i, 50),
        a150 = avg(C, i, 150),
        r = [];
      for (let j = i - 59; j <= i; j++) r.push(Math.log(C[j] / C[j - 1]));
      const m = r.reduce((a, x) => a + x, 0) / 60,
        v = Math.sqrt((r.reduce((a, x) => a + (x - m) ** 2, 0) / 60) * 365);
      const want = C[i] > a50 && C[i] > a150 ? Math.min(1, 0.5 / v) : 0;
      ok(Math.abs(k.share[i] - want) < 1e-9, `day ${i}: ${k.share[i]} not ${want}`);
      ok((lightOf(C[i], a50, a150) === 'up') === want > 0, 'the light and the plan must agree');
      if (want) on++;
      if (want > 0 && want < 1) part++;
      if (want === 1) full++;
      if (lightOf(C[i], a50, a150) === 'choppy') chop++;
    }
    ok(on > 50 && part > 20 && full > 5 && chop > 20, `too little covered: ${on} ${part} ${full} ${chop}`);
    ok(lightOf(1, 2, 3) === 'down' && lightOf(1, null, 3) === null, 'light wrong');
    const cut = coreShare(C.slice(0, 500));
    ok(
      cut.share.every((x, i) => x === k.share[i]),
      'a later price must never change an earlier day'
    );
  });
  await test('account: a part share in Bitcoin moves only that part, and drifts are left alone', () => {
    const { runAccount } = require('../engine/account'),
      go = (px, up) =>
        runAccount(
          px.length,
          {
            btcClose: i => px[i],
            coreUp: i => up[i],
            exitPrice: () => null,
            markPrice: () => null,
            candidates: () => [],
            record: () => ({})
          },
          { cost: 0.002, cashYield: 0, risk: 0.01, maxPicks: 8, maxWeight: 0.4 }
        );
    let s = go([100, 110], [0.5, 0.5]);
    ok(Math.abs(s.eq[1] - 1000 * 0.999 * 1.05) < 1e-9, 'half in Bitcoin: ' + s.eq[1]); // the drift to 52% is not traded
    s = go([100, 200], [0.5, 0.5]);
    const w = 1 / 1.5;
    ok(Math.abs(s.eq[1] - 999 * 1.5 * (1 - 0.002 * (w - 0.5))) < 1e-9, 'a big drift is rebalanced: ' + s.eq[1]);
    s = go([100, 100, 200], [0.5, 0, 0]);
    ok(Math.abs(s.eq[2] - 999 * 0.999) < 1e-9, 'out means all out');
    s = go([100, 50, 100], [0.06, 0, 0]);
    ok(Math.abs(s.eq[2] - s.eq[1]) < 1e-9, 'a small leftover must go too: ' + s.eq);
    const { coreV14 } = require('../scan/watch'),
      day = ['2026-12-31', '2027-01-01', '2027-01-02'],
      w14 = coreV14({ c: [100, 50, 100], share: [0.06, 0, 0], sma150: [200, 200, 200], day }).unseen;
    ok(w14.v14.trades === 2 && w14.v13.trades === 0 && w14.v13.final === 1000, 'watch list: ' + JSON.stringify(w14));
  });
  await test('bot engine and the real bot hold the same Bitcoin every day, over 200 random price and share paths', () => {
    const { plan, DEFAULTS } = require('../autotrade/plan');
    let seed = 5,
      trades = 0;
    const R = () => (seed = (seed * 16807) % 2147483647) / 2147483647,
      many = Array.from({ length: 60 }, (_, k) => ({ sym: 'F' + k, status: 'out' }));
    for (let t = 0; t < 200; t++) {
      const n = 30,
        px = [100],
        sh = [];
      for (let i = 0; i < n; i++) {
        sh.push(R() < 0.25 ? 0 : i && R() < 0.5 ? sh[i - 1] : Math.min(1, 0.3 + R()));
        px.push(px[i] * (0.85 + 0.32 * R()));
      }
      let btc = 0,
        usdt = 5000;
      for (let i = 1; i < n; i++) {
        const S = sh[i - 1];
        const p = plan({
          scan: {
            rules: DEFAULTS.rules,
            ranAt: new Date(Date.UTC(2026, 11, 23, 0, 15)).toISOString(),
            market: { coreUp: S > 0, coreShare: S, btcUp: false, btcPx: px[i] },
            picks: [],
            coins: many
          },
          bal: { BTC: btc, USDT: usdt },
          px: { BTC: px[i] },
          now: Date.UTC(2026, 11, 23, 0, 20)
        });
        ok(p.ok, p.reason);
        p.orders.forEach(o => {
          trades++;
          if (o.type === 'sell') {
            btc -= o.qty;
            usdt += o.qty * px[i] * 0.998;
          } else {
            usdt -= o.usdt;
            btc += (o.usdt * 0.998) / px[i];
          }
        });
        const f = botSim(
          simBase({
            n: i + 1,
            start: 5000,
            cost: 0.002,
            cfg: Object.assign({}, DEFAULTS),
            btcOpen: k => px[k],
            btcClose: k => (k >= 0 ? px[k] : null),
            coreUp: k => sh[k]
          })
        ).cash; // up to and including this morning
        ok(
          Math.abs(f.btc - btc * px[i]) < 12 + btc * px[i] * 0.003 &&
            Math.abs(f.usdt - usdt) < 12 + usdt * 0.003 + btc * px[i] * 0.003,
          `path ${t} day ${i}: bot ${(btc * px[i]).toFixed(2)} BTC ${usdt.toFixed(2)} USDT, dry run ${JSON.stringify(f)}`
        );
      }
    }
    ok(trades > 1500, 'too few trades to prove anything: ' + trades);
  });
  await test('moving to v1.5: a v1.4 scan still passes on its open positions and its record; an older one does not', async () => {
    const same = async rules => {
      const p = JSON.parse(JSON.stringify(result));
      p.rules = rules;
      p.follow = [{ sym: 'C7', name: 'x', px: 1, seen: '2026-11-30' }];
      p.live.log = [{ s: 'C3', d: '2026-10-05', z: 1, c: 0.5 }];
      return (await scan(100, Object.assign({}, inputs, { pause: 0, prev: p }))).live.log.some(
        x => x.s === 'C3' && x.d === '2026-10-05'
      );
    };
    ok(await same('Pay Zone v1.4'), 'the record was lost');
    ok(!(await same('Pay Zone v1.3')), 'an older record must not carry over');
    ok(
      result.live.botOld && result.live.botOld.length === result.live.bot.eq.length,
      'the v1.4 bot is missing from the dry run'
    );
  });
  await test('account: one shared implementation for the live record and the stress test', () => {
    const { runAccount } = require('../engine/account');
    const uses = f =>
      fs.readFileSync(path.join(ROOT, f), 'utf8').includes("require('") &&
      /runAccount\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    ok(
      uses('engine/scan.js') && uses('scan/backtest.js'),
      'live record or stress test no longer uses engine/account.js'
    );
    // a year in cash: 4% a year, compounded daily; a Bitcoin switch costs one trade
    const cash = runAccount(
      365,
      {
        btcClose: () => 100,
        coreUp: () => false,
        exitPrice: () => null,
        markPrice: () => null,
        candidates: () => [],
        record: () => ({})
      },
      { cost: 0.002, cashYield: 0.04, risk: 0.01, maxPicks: 8, maxWeight: 0.4 }
    );
    ok(Math.abs(cash.eq[364] - 1000 * Math.pow(1 + 0.04 / 365, 365)) < 1e-6, 'cash interest wrong');
    const core = runAccount(
      2,
      {
        btcClose: i => [100, 110][i],
        coreUp: () => true,
        exitPrice: () => null,
        markPrice: () => null,
        candidates: () => [],
        record: () => ({})
      },
      { cost: 0.002, cashYield: 0, risk: 0.01, maxPicks: 8, maxWeight: 0.4 }
    );
    ok(Math.abs(core.eq[1] - 1000 * 0.998 * 1.1) < 1e-9, 'core switch or Bitcoin move wrong');
  });
  await test('bot dry run: runs alongside the live record', () => {
    const b = result.live && result.live.bot;
    ok(
      b && !b.error && b.eq.length === result.live.eq.length && Array.isArray(b.orders) && Array.isArray(b.fills),
      'bot dry run missing or broken'
    );
  });
  const noExits = s =>
    Object.assign(JSON.parse(JSON.stringify(s)), {
      coins: s.coins.map(c => (c.status === 'sell' ? Object.assign({}, c, { status: 'out' }) : c))
    });
  await test('alert: quiet day sends one short message', () => {
    const a = buildAlert(noExits(result), result, 'https://x/', null, {});
    ok(
      a.quiet && a.text.includes('no action today') && a.text.includes('Cycle clock') && a.text.split('\n').length <= 8,
      'not a short quiet message'
    );
    ok(result.market.earn && a.text.includes('Earn: '), 'Earn line missing: ' + JSON.stringify(result.market.earn));
  });
  await test('alert: a Bitcoin core switch sends the full summary with THE PLAN first', () => {
    const a = buildAlert(coreUpScan, result, '', null, {});
    ok(
      !a.quiet &&
        a.text.includes(
          'ACTION: Bitcoin is back above both its 50-day and 150-day averages. Move 62% of the idle cash'
        ) &&
        /THE PLAN · 🟢 Uptrend: Bitcoin core HOLD 62%/.test(a.text) &&
        a.text.includes('close is below $90'),
      a.text
    );
    const out = JSON.parse(JSON.stringify(coreUpScan));
    Object.assign(out.market, { coreUp: false, coreShare: 0, light: 'choppy', btcPx: 85 });
    const b = buildAlert(out, coreUpScan, '', null, {});
    ok(
      !b.quiet &&
        /🟡 ACTION: Bitcoin closed below its 50-day average\. Move the Bitcoin core to USDT/.test(b.text) &&
        /🟡 Choppy: Bitcoin core in USDT/.test(b.text),
      b.text
    );
    // no message for a change of colour or of amount alone: only for a move in or out of Bitcoin
    const down = JSON.parse(JSON.stringify(out));
    Object.assign(down.market, { light: 'down', btcPx: 75 });
    ok(buildAlert(noExits(down), out, '', null, {}).quiet, 'choppy to downtrend changes nothing to do');
    const less = JSON.parse(JSON.stringify(coreUpScan));
    less.market.coreShare = 0.5;
    less.picks = coreUpScan.picks;
    ok(!/ACTION/.test(buildAlert(less, coreUpScan, '', null, {}).text), 'a change of amount is not an action');
  });
  await test('alert: the exit of a coin that has dropped off the list is still announced', () => {
    const s = noExits(result),
      gone = Object.assign(
        {},
        s.coins.find(c => c.sym !== 'BTC'),
        { sym: 'GONE', status: 'sell', sellRet: -0.1, top50: false }
      );
    s.followed = [gone];
    const a = buildAlert(s, result, '', null, {});
    ok(!a.quiet && /Exits today: GONE/.test(a.text), a.text);
  });
  await test('stops shown for buying by hand: never further away than Binance accepts, in the scan, the alert and My trades', () => {
    const all = [...result.coins, ...coreUpScan.coins, ...result.followed].filter(c => c.safety > 0);
    ok(all.length > 5, 'nothing to check');
    all.forEach(c =>
      ok(Math.abs(c.binanceStop / Math.max(c.safety, 0.81 * c.px) - 1) < 1e-4, `${c.sym}: ${c.binanceStop}`)
    );
    const s = noExits(coreUpScan),
      wide = { sym: 'WIDE', type: 'buy', entry: 100, stop: 75, risk: 0.25, safety: 60, binanceStop: 81 };
    s.picks = [wide];
    ok(
      /Binance safety \$81\.00/.test(buildAlert(s, result, '', null, {}).text),
      'the pick shows a stop Binance refuses'
    );
    const coin = px => {
      const x = noExits(coreUpScan);
      x.coins.push({
        sym: 'WIDE',
        name: 'Wide',
        asOf: '2026-12-20',
        px,
        status: 'in',
        stop: 75,
        safety: 60,
        binanceStop: 0.81 * px,
        top50: true
      });
      return x;
    };
    const line = (px, st) => tradeLines(coin(px), null, [{ s: 'WIDE', d: '2026-12-01', p: 100, st }])[0];
    ok(/HOLD/.test(line(101, 81)), line(101, 81));
    ok(/RAISE STOP.*\$89\.10/.test(line(110, 81)), line(110, 81));
    ok(/HOLD/.test(line(95, 81)), 'a fall must not ask for a lower stop: ' + line(95, 81));
  });
  await test('coins: the most-traded on Binance are scanned whatever their size, and copies, stablecoins and look-alikes are not', () => {
    const { universe, excludedSymbol } = require('../engine/coins');
    const c = (symbol, price, name = symbol) => ({
      symbol,
      name,
      current_price: price,
      price_change_percentage_24h: 5,
      market_cap: 1
    });
    const list = [
      c('btc', 50000),
      c('eth', 3000),
      c('abc', 2),
      c('paxg', 4000),
      c('small', 7),
      c('fake', 9, 'Wrapped Fake')
    ];
    const u = universe(
      list,
      [
        { symbol: 'BTC', price: 50000 },
        { symbol: 'SMALL', price: 7.1 },
        { symbol: 'NEW', price: 3 },
        { symbol: 'ABC', price: 90 },
        { symbol: 'USDC', price: 1 },
        { symbol: 'BTCUP', price: 5 },
        { symbol: 'FAKE', price: 9 }
      ],
      new Set(['BTC', 'SMALL', 'NEW', 'ABC', 'BTCUP']),
      3
    );
    ok(u.map(x => x.symbol.toUpperCase()).join() === 'BTC,ETH,ABC,SMALL,NEW', u.map(x => x.symbol).join());
    ok(u[2].current_price === 90, 'the coin traded on Binance wins over another one with the same ticker');
    ok(
      !excludedSymbol('JUP', new Set(['J', 'JUP'])) && excludedSymbol('ETHBEAR', new Set(['ETH'])),
      'JUP is a coin, ETHBEAR is not'
    );
  });
  await test("coins: tokenised shares are left out of Binance's list, ordinary coins ending in B and FRAX are not", async () => {
    const { excludedSymbol } = require('../engine/coins'),
      { binancePairs } = require('../scan/sources'),
      real = globalThis.fetch;
    const pair = (baseAsset, low) => ({
      symbol: baseAsset + 'USDT',
      baseAsset,
      quoteAsset: 'USDT',
      status: 'TRADING',
      filters: [{ filterType: 'PERCENT_PRICE_BY_SIDE', askMultiplierDown: low }]
    });
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ symbols: [pair('TSLAB', '0.9'), pair('BNB', '0.8'), pair('SOL', '0.8'), pair('HFT', '0.9')] })
    });
    try {
      const got = (await binancePairs()).map(x => x.base).join();
      ok(got === 'BNB,SOL,HFT', got);
    } finally {
      globalThis.fetch = real;
    }
    ok(!excludedSymbol('FRAX') && excludedSymbol('USDC'), 'FRAX is a coin now, USDC is a dollar');
  });
  await test('picks: a coin with a buy signal never loses its place to one that is only close to it', async () => {
    const r = await scan(
      100,
      Object.assign({}, scanInputs(fakeMarket({ last: Date.UTC(2026, 4, 14) / DAY })), { pause: 0 })
    );
    const signals = r.coins.filter(c => c.status === 'buy' && c.top50 && (c.px - c.stop) / c.px <= RULES.maxRisk);
    const bought = r.picks.filter(k => k.type === 'buy').length;
    ok(signals.length > 6, 'this day is no good for the test');
    ok(bought === Math.min(RULES.maxPicks, signals.length), `${signals.length} signals, only ${bought} in the picks`);
  });
  await test('history: 201 days are enough and 200 are not, in the scan and in its second check', async () => {
    const m = fakeMarket({ last: LAST }),
      cut = n => m.map(c => (c.sym === 'C2' ? Object.assign({}, c, { d: Object.fromEntries(Object.entries(c.d).map(([k, v]) => [k, v.slice(-n)])) }) : c));
    ok(m.find(c => c.sym === 'C2').live, 'C2 is no good for the test');
    for (const [n, want] of [[200, false], [201, true]]) {
      const i = scanInputs(cut(n)),
        r = await scan(100, Object.assign({}, i, { pause: 0 }));
      ok(r.coins.some(c => c.sym === 'C2') === want, `${n} days`);
      if (!want) continue;
      const raw = new Map();
      for (const c of r.coins) raw.set(c.sym, await i.klines(c.sym));
      const h = checkScan(r, null, raw, (LAST + 1) * DAY + 6e5);
      ok(!h.aside.includes('C2'), JSON.stringify(h.items.filter(x => /C2:/.test(x.text))));
    }
  });
  await test('scan: the picks come from the 50 most-traded coins on Binance, even when most of them are not among the biggest', async () => {
    const all = await inputs.list(),
      volume = [];
    for (const c of all) {
      const s = c.symbol.toUpperCase(),
        k = inputs.listed.includes(s) && (await inputs.klines(s));
      if (k && k.length > 230)
        volume.push({ symbol: s, price: c.current_price, usd: k.slice(-30).reduce((a, x) => a + x[7], 0) });
    }
    volume.sort((a, b) => b.usd - a.usd);
    const want = volume
      .filter(x => x.symbol !== 'BTC')
      .slice(0, 50)
      .map(x => x.symbol)
      .sort()
      .join();
    const s = await scan(30, Object.assign({}, inputs, { traded: volume, pause: 0 }));
    ok(
      s.coins
        .filter(c => c.top50 && c.sym !== 'BTC')
        .map(c => c.sym)
        .sort()
        .join() === want,
      'a different 50'
    );
  });
  await test('downloads: a stalled connection is given up', async () => {
    const http = require('http').createServer(() => {});
    await new Promise(r => http.listen(0, '127.0.0.1', r));
    const t0 = Date.now();
    let failed = false;
    try {
      await require('../scan/sources').getJSON(`http://127.0.0.1:${http.address().port}/`, { tries: 1, timeout: 200 });
    } catch {
      failed = true;
    }
    http.closeAllConnections();
    http.close();
    ok(failed && Date.now() - t0 < 5000, 'it kept waiting');
  });
  await test('alert: pick sizes follow the account size and plan', () => {
    const s = JSON.parse(JSON.stringify(coreUpScan));
    s.picks = [
      {
        sym: 'AAA',
        type: 'buy',
        entry: 10,
        stop: 8,
        risk: 0.2,
        safety: 7,
        peer: { win: 0.5, n: 40, r1: 0.5, r2: 0.3, r3: 0.2 }
      }
    ];
    const core = buildAlert(s, s, '', null, { account: 2000, full: true }).text,
      picks = buildAlert(s, s, '', null, { account: 2000, plan: 'picks', full: true }).text;
    ok(core.includes('$100') && core.includes('OPTIONAL PICKS'), 'core plan: expected $100 (1% of $2,000 / 20% risk)');
    ok(picks.includes('$150') && picks.includes('TOP PICKS'), 'picks plan: expected $150 (1.5% of $2,000 / 20% risk)');
    ok(core.includes('+1R $12') && core.includes('+3R $16'), 'milestones missing');
  });
  await test('breadth filter: picks pause when too few top-50 coins are in uptrends, and the alert says why', () => {
    ok(
      result.market.breadth != null &&
        result.market.breadthMin === RULES.breadthMin &&
        typeof result.market.breadthOk === 'boolean',
      'scan has no breadth reading'
    );
    ok(
      result.market.breadthOk !== false || result.picks.length === 0,
      'picks shown while breadth is below the minimum'
    );
    const s = JSON.parse(JSON.stringify(coreUpScan));
    s.market.breadthOk = false;
    s.market.breadth = 0.3;
    s.picks = [{ sym: 'AAA', type: 'buy', entry: 10, stop: 8, risk: 0.2, safety: 7 }];
    const t = buildAlert(s, s, '', null, { account: 2000, full: true }).text;
    ok(
      /only 30% of the top-50 coins/.test(t) && !/AAA: buy/.test(t),
      'alert should pause picks and give the breadth reason'
    );
  });
  await test('alert: with the light off it offers no picks and says why, and picks resume only on a green light', () => {
    const y = JSON.parse(JSON.stringify(coreUpScan)),
      k = { sym: 'C3', type: 'buy', entry: 10, stop: 8, safety: 7, risk: 0.2 };
    Object.assign(y.market, { coreUp: false, coreShare: 0, light: 'choppy' });
    y.picks = [k];
    const t = buildAlert(y, coreUpScan, '', [], { full: true }).text;
    ok(
      /No optional picks today \(the market light isn't green\)/.test(t) &&
        !t.includes('OPTIONAL PICKS') &&
        /sell any coin picks/.test(t),
      t
    );
    const still = JSON.parse(JSON.stringify(y));
    still.market.btcUp = false;
    ok(
      !/Picks resume/.test(buildAlert(y, still, '', [], { full: true }).text),
      'picks must not resume on a yellow light'
    );
  });
  await test('alert: your trades get SELL / NEAR STOP / RAISE STOP / HOLD / WAITING / CHECK', () => {
    const s = JSON.parse(JSON.stringify(result));
    s.market.coreUp = true;
    const mk = (sym, o) =>
      Object.assign(s.coins.find(c => c.sym === sym) || (s.coins.push({ sym }), s.coins[s.coins.length - 1]), o);
    mk('C1', { px: 10, status: 'sell', asOf: '2026-11-30', sellRet: -0.1 });
    mk('C2', { px: 10, status: 'in', stop: 9.8, safety: 9 });
    mk('C3', { px: 10, status: 'in', stop: 8, safety: 7 });
    mk('C4', { px: 10, status: 'in', stop: 8, safety: 7 });
    mk('C5', { px: 10, status: 'out', lastExit: null, trigger: 12 });
    const L = tradeLines(s, s, [
      { s: 'C1', d: '2026-11-01', p: 11 },
      { s: 'C2', d: '2026-11-01', p: 9 },
      { s: 'C3', d: '2026-11-01', p: 9, st: 6 },
      { s: 'C4', d: '2026-11-01', p: 9, st: 7 },
      { s: 'C5', d: '2026-11-01', p: 9 },
      { s: 'ZZZ9', d: '2026-11-01', p: 1 }
    ]);
    const want = ['SELL C1', 'NEAR STOP C2', 'RAISE STOP C3', 'WAITING C5', 'ZZZ9: not in', 'HOLD C4'];
    want.forEach((w, i) => ok(L[i] && L[i].includes(w), `line ${i + 1}: expected "${w}", got "${L[i]}"`));
    s.market.coreUp = false;
    const off = tradeLines(s, s, [{ s: 'C4', d: '2026-11-01', p: 9, st: 7 }]);
    ok(/SELL C4.*market light isn't green/.test(off[0]), 'light off: ' + off[0]);
  });

  // ---- the daily runner, end to end ----
  await test('daily run: writes the scan and history, sends one message, keeps trades out of the public log', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payzone-run-'));
    const sent = [];
    const sources = {
      coinList: inputs.list,
      klines: inputs.klines,
      binancePairs: async () => inputs.listed.map(base => ({ base, live: true })),
      state: { binanceOK: true }
    };
    const send = {
      sendTelegram: async t => {
        sent.push(t);
        return 'sent';
      },
      sendEmail: async () => 'skipped'
    };
    const env = {
      FORCE: '1',
      MY_TRADES: JSON.stringify([{ s: 'C3', d: '2026-11-01', p: 9 }]),
      ACCOUNT: '2000',
      SITE_URL: 'https://example.test/'
    };
    const log = await quietLog(() =>
      main({ env, sources, send, dataDir: dir, pause: 0, clock: () => (LAST + 1) * DAY + 12e5 })
    );
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'scan.json'), 'utf8')),
      h = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
    ok(s.coins.length > 50 && s.plan === 'core', 'scan.json not written properly');
    ok(h.length === 1 && h[0].date === s.coins.find(c => c.sym === 'BTC').asOf, 'history.json not written properly');
    ok(sent.length === 1 && sent[0].includes('YOUR TRADES'), 'expected one Telegram message with your trades');
    ok(
      !log.join('\n').includes('YOUR TRADES') && !log.join('\n').includes('2,000'),
      'your trades or account size appeared in the public log'
    );
    const again = await quietLog(() => main({ env: {}, sources, send, dataDir: dir, pause: 0 }));
    ok(
      again.join(' ').includes('Already scanned today') && sent.length === 1,
      'a second run on the same day should do nothing'
    );
  });

  // ---- the health check (scan/check.js): break the scan on purpose, every fault must be caught ----
  const hc = async g => {
    const cut = market
      .map(c => {
        const n = c.d.t.filter(t => t <= g).length;
        return n < 250 || !(c.live || c.d.t[c.d.t.length - 1] > g)
          ? null
          : { sym: c.sym, live: true, d: Object.fromEntries(Object.entries(c.d).map(([k, v]) => [k, v.slice(0, n)])) };
      })
      .filter(Boolean);
    const inp = scanInputs(cut),
      raw = new Map(),
      klines = async s => {
        const k = await inp.klines(s);
        if (k) raw.set(s, k);
        return k;
      };
    return {
      s: JSON.parse(JSON.stringify(await scan(100, Object.assign({}, inp, { klines, pause: 0 })))),
      raw,
      now: (g + 1) * DAY + 12e5
    };
  };
  const HG = LAST - 765,
    dayA = await hc(HG - 1),
    dayB = await hc(HG);
  const again = o => ({
    s: JSON.parse(JSON.stringify(o.s)),
    raw: new Map([...o.raw].map(([k, v]) => [k, v.map(x => x.slice())])),
    now: o.now
  });
  const reds = h =>
    h.items
      .filter(i => i.level === 'red')
      .map(i => i.text)
      .join(' | ');
  await test('health check: a normal day raises no alarm, and every coin is calculated twice', () => {
    ok(
      dayB.s.picks.length > 0 && dayB.s.coins.filter(c => c.status === 'in' && c.top50).length > 3,
      'this day is no good for the test'
    );
    const h = checkScan(dayB.s, dayA.s, dayB.raw, dayB.now);
    ok(!h.block && !h.aside.length && !reds(h), 'false alarm: ' + JSON.stringify(h));
    ok(h.checked === dayB.s.coins.length, 'not every coin was checked');
  });
  await test('one light: no picks on a yellow day even when every other filter is open, and a scan that offers one is blocked', async () => {
    const c = await hc(LAST - 677),
      M = c.s.market;
    ok(
      M.light === 'choppy' && M.btcUp && M.breadthOk && !c.s.picks.length && c.s.watch.length > 0,
      'this day is no good for the test: ' + JSON.stringify(M)
    );
    const x = again(c);
    ok(!checkScan(x.s, null, x.raw, x.now).block, 'false alarm');
    x.s.picks = [dayB.s.picks[0]];
    ok(/filters are closed/.test(checkScan(x.s, null, x.raw, x.now).block), 'a pick on a yellow day got through');
  });
  const held = c => c.status === 'in' && c.top50 && c.sym !== 'BTC' && !dayB.s.picks.some(p => p.sym === c.sym);
  const FAULTS = [
    // [what is broken, how, what must happen]
    ['Bitcoin prices two days old', x => x.raw.get('BTC').splice(-2), h => h.block],
    ['Bitcoin prices missing', x => x.raw.delete('BTC'), h => h.block],
    [
      'Bitcoin core flipped',
      x => {
        x.s.market.coreUp = !x.s.market.coreUp;
      },
      h => h.block
    ],
    [
      'Bitcoin core amount wrong',
      x => {
        x.s.market.coreShare = x.s.market.coreShare > 0.5 ? 0.3 : 0.9;
      },
      h => h.block
    ],
    [
      'the market light wrong',
      x => {
        x.s.market.light = x.s.market.light === 'choppy' ? 'down' : 'choppy';
      },
      h => h.block
    ],
    [
      "Bitcoin's 50-day average 3% off",
      x => {
        x.s.market.sma50 *= 1.03;
      },
      h => h.block
    ],
    [
      "Bitcoin's 150-day average 3% off",
      x => {
        x.s.market.sma150 *= 1.03;
      },
      h => h.block
    ],
    [
      'market breadth wrong',
      x => {
        x.s.market.breadth += 0.2;
      },
      h => h.block
    ],
    [
      'picks while the filters are closed',
      x => {
        x.s.market.breadthOk = false;
      },
      h => h.block
    ],
    [
      'the same pick twice',
      x => {
        x.s.picks[1] = x.s.picks[0];
      },
      h => h.block
    ],
    [
      'ten coins with wrong stops',
      x =>
        x.s.coins
          .filter(c => c.stop)
          .slice(0, 10)
          .forEach(c => {
            c.stop *= 0.9;
          }),
      h => h.block
    ],
    [
      'one stop 2% off',
      x => {
        x.c.stop *= 0.98;
      },
      h => h.aside.length === 1
    ],
    [
      'one Binance safety stop 2% off',
      x => {
        x.c.safety *= 1.02;
      },
      h => h.aside.length === 1
    ],
    [
      'an exit that was missed',
      x => {
        x.c.status = 'out';
        x.c.stop = x.c.safety = x.c.entryDate = null;
      },
      h => h.aside.length === 1
    ],
    [
      'a price of zero in the feed',
      x => {
        x.raw.get(x.c.sym).at(-3)[3] = 0;
      },
      h => h.aside.length === 1
    ],
    [
      'a wrong price in the feed after the scan read it',
      x => {
        x.raw.get(x.c.sym).at(-1)[4] *= 0.7;
        x.raw.get(x.c.sym).at(-1)[3] *= 0.7;
      },
      h => h.aside.length === 1
    ],
    ["a coin's prices stop three days ago", x => x.raw.get(x.c.sym).splice(-3), h => h.aside.length === 1],
    [
      'shuffled days',
      x => {
        const k = x.raw.get(x.c.sym);
        [k[k.length - 5], k[k.length - 6]] = [k[k.length - 6], k[k.length - 5]];
      },
      h => h.aside.length === 1
    ],
    [
      'a pick with its stop above the price',
      x => {
        x.s.picks[0].stop = x.s.picks[0].entry * 1.1;
      },
      (h, x) => h.aside[0] === x.s.picks[0].sym
    ],
    [
      'an open coin vanished',
      x => {
        x.s.coins = x.s.coins.filter(c => c !== x.c);
        x.s.follow = x.s.follow.filter(f => f.sym !== x.c.sym);
      },
      (h, x) => reds(h).includes(x.c.sym + ' was open yesterday and is gone')
    ],
    [
      "an open coin's prices couldn't be loaded",
      x => {
        x.s.coins = x.s.coins.filter(c => c !== x.c);
      },
      (h, x) => reds(h).includes("couldn't be loaded")
    ],
    [
      'an exit stop lower than yesterday',
      x => {
        x.p.stop *= 1.05;
      },
      h => /exit stop fell/.test(reds(h)) && !h.aside.length
    ],
    [
      'the live record broke',
      x => {
        x.s.live = { error: 'x' };
      },
      h => h.items.some(i => /live record/.test(i.text))
    ]
  ];
  await test(`health check: all ${FAULTS.length} planted scan faults are caught`, () => {
    const missed = [];
    for (const [name, breakIt, caught] of FAULTS) {
      const x = again(dayB),
        prev = JSON.parse(JSON.stringify(dayA.s));
      x.c = x.s.coins.find(c => held(c) && prev.coins.some(p => p.sym === c.sym && p.entryDate === c.entryDate));
      x.p = prev.coins.find(p => p.sym === x.c.sym);
      breakIt(x);
      const h = checkScan(x.s, prev, x.raw, x.now);
      if (!caught(h, x)) missed.push(name + ': ' + JSON.stringify(h).slice(0, 200));
    }
    ok(!missed.length, 'not caught:\n' + missed.join('\n'));
  });
  await test('health check: a coin set aside can not be bought or sold, and is tried again tomorrow', () => {
    const x = again(dayB),
      c = x.s.coins.find(held),
      p = x.s.picks[0].sym;
    setAside(x.s, [c.sym, p]);
    ok(!x.s.coins.some(y => y.sym === c.sym || y.sym === p) && !x.s.picks.some(y => y.sym === p), 'still in the scan');
    ok(
      x.s.follow.some(f => f.sym === c.sym),
      'forgotten'
    );
  });
  await test('health check: a bad scan is not saved, one message a day goes out, and the next good scan is saved', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payzone-health-')),
      sent = [],
      clock = () => (LAST + 1) * DAY + 12e5;
    let broken = true;
    const klines = async s => {
      const k = await inputs.klines(s);
      return broken && s === 'BTC' ? k.slice(0, -2) : k;
    };
    const go = () =>
      quietLog(() =>
        main({
          env: { FORCE: '1' },
          sources: {
            coinList: async () =>
              (await inputs.list()).map(c =>
                broken && c.symbol === 'btc' ? Object.assign({}, c, { current_price: market[0].d.c.at(-3) }) : c
              ),
            klines,
            binancePairs: async () => inputs.listed.map(base => ({ base, live: true })),
            state: { binanceOK: true }
          },
          send: { sendTelegram: async t => sent.push(t), sendEmail: async () => '' },
          dataDir: dir,
          pause: 0,
          clock
        })
      );
    const file = f => path.join(dir, f),
      health = () => JSON.parse(fs.readFileSync(file('health.json'), 'utf8')).scan;
    await go();
    await go();
    ok(!fs.existsSync(file('scan.json')), 'the bad scan was saved');
    ok(health().blocked && health().level === 'red', 'the page is not told');
    ok(sent.length === 1 && /NOT saved/.test(sent[0]), 'expected one message, got ' + sent.length);
    broken = false;
    await go();
    ok(
      JSON.parse(fs.readFileSync(file('scan.json'), 'utf8')).health.blocked === false && !health().blocked,
      'the good scan was not saved'
    );
    ok(sent.length === 2 && /PAY ZONE ·/.test(sent[1]), 'the daily message should follow');
  });

  // ---- the page ----
  await test('server: the one-paste script is complete, pinned to one version, and holds no keys', () => {
    const { print, text } = require('./boot').build('a'.repeat(40)),
      srv = f => fs.readFileSync(path.join(ROOT, 'autotrade', 'server', f));
    ok(
      !text.includes('@') &&
        text.includes('C=' + 'a'.repeat(40)) &&
        text.includes('F=' + print) &&
        /^[0-9a-f]{16}$/.test(print),
      'a value was not filled in'
    );
    for (const f of ['setup.sh', 'update.sh', 'keys.sh', 'env.example'])
      ok(text.includes(`${crypto.createHash('sha256').update(srv(f)).digest('hex')}  ${f}`), 'no fingerprint for ' + f);
    ok(
      text.startsWith('#!') && text.length < 16000 && /^AUTOTRADE=check$/m.test(srv('env.example').toString()),
      'must start as a script, fit the box, and start in check-only mode'
    );
    ok(
      /^BINANCE_KEY=$/m.test(srv('env.example').toString()) && /^BINANCE_SECRET=$/m.test(srv('env.example').toString()),
      'the settings file must ship empty'
    );
  });
  await test('page: scripts are valid', () => {
    for (const f of ['app.js', 'data-github.js'])
      execFileSync(process.execPath, ['--check', path.join(ROOT, 'site', f)]);
  });
  await test('page: GitHub page loads its parts', () => {
    const html = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');
    ['payzone.css', 'data-github.js', 'app.js', '<!-- PAGE START', '<!-- PAGE END -->'].forEach(x =>
      ok(html.includes(x), 'index.html is missing ' + x)
    );
  });
  await test('page: the claude.ai copy builds from the same parts', () => {
    const doc = build();
    ok(doc.startsWith('<!doctype html><html><head><meta charset=utf8>'), 'wrong document head');
    ok(
      !doc.includes('<script src="data-github.js') &&
        !doc.includes("window.PZ_ENV = 'github'") &&
        doc.includes('id="mirrorNote"'),
      'copy is missing parts or includes the GitHub data layer'
    );
    ok(
      doc.includes(fs.readFileSync(path.join(ROOT, 'site', 'app.js'), 'utf8')),
      'copy does not contain the same app code'
    );
  });

  if (UPDATE) {
    fs.writeFileSync(GOLDEN, JSON.stringify(golden, null, 2) + '\n');
    console.log('Reference results updated in dev/golden.json');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
