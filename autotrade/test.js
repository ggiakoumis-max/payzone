// Tests for the auto-trader, against a pretend Binance (no internet, no keys, no real orders).
//   node autotrade/test.js
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { plan } = require('./plan');
const { main } = require('./run');
const { asBinance } = require('../dev/fakebinance');
let pass = 0,
  fail = 0;
const test = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log('  ok  ', name);
  } catch (e) {
    fail++;
    console.log('  FAIL', name, '\n      ', e.message);
  }
};

const NOW = Date.UTC(2026, 11, 23, 0, 20); // 10:20 am Brisbane, 15 minutes after the daily close
const scanOf = (o = {}) => {
  const s = scan0(o),
    M = s.market;
  if (M && typeof M.coreUp === 'boolean' && M.coreShare == null) M.coreShare = M.coreUp ? 1 : 0;
  return s;
}; // coreShare: all or nothing unless a test sets it
const scan0 = (o = {}) =>
  Object.assign(
    {
      rules: 'Pay Zone v1.5',
      ranAt: new Date(NOW - 5 * 60000).toISOString(),
      market: Object.assign({ coreUp: true, btcUp: true, btcPx: 50000 }, o.market || {}),
      picks: o.picks || [],
      coins: [...(o.coins || []), ...FILLER]
    },
    o.top || {}
  );
const FILLER = Array.from({ length: 60 }, (_, i) => ({ sym: 'F' + i, status: 'out' })); // a scan covers ~100 coins
const { fakeAccount, KEY, INST } = require('../dev/fakeaccount'); // the account behind the pretend Binance, shared with the weekly deep check

(async () => {
  console.log('Pay Zone auto-trader tests');

  await test('core: Bitcoin above its 150-day average and all in USDT → buy Bitcoin with it', () => {
    const p = plan({ scan: scanOf(), bal: { USDT: 2000 }, px: { BTC: 50000 }, inst: INST, now: NOW });
    assert(p.ok);
    assert.strictEqual(p.orders.length, 1);
    assert.strictEqual(p.orders[0].type, 'buy');
    assert.strictEqual(p.orders[0].symbol, 'BTC');
    assert.strictEqual(p.orders[0].usdt, 2000);
  });
  await test('core: Bitcoin below its 150-day average → sell all the Bitcoin, rounded down to the lot step', () => {
    const p = plan({
      scan: scanOf({ market: { coreUp: false } }),
      bal: { BTC: 0.0412345678, USDT: 3 },
      px: { BTC: 50000 },
      inst: INST,
      now: NOW
    });
    assert.strictEqual(p.orders.length, 1);
    assert.strictEqual(p.orders[0].type, 'sell');
    assert.strictEqual(p.orders[0].qty, 0.041234);
  });
  await test('core: only the share the scan asks for goes into Bitcoin; more or less of it when that changes; small changes are left alone', () => {
    const go = (share, bal) =>
      plan({
        scan: scanOf({ market: { coreUp: share > 0, coreShare: share } }),
        bal,
        px: { BTC: 50000 },
        inst: INST,
        now: NOW
      }).orders;
    let o = go(0.6, { USDT: 2000 });
    assert(o.length === 1 && o[0].type === 'buy' && Math.abs(o[0].usdt - 1200) < 0.01, JSON.stringify(o));
    assert.strictEqual(go(0.6, { USDT: 800, BTC: 0.024 }).length, 0);
    assert.strictEqual(go(0.57, { USDT: 800, BTC: 0.024 }).length, 0, 'inside the 5% band');
    o = go(0.4, { USDT: 800, BTC: 0.024 });
    assert(o.length === 1 && o[0].type === 'sell' && Math.abs(o[0].qty - 0.008) < 1e-6, JSON.stringify(o));
    o = go(0.9, { USDT: 800, BTC: 0.024 });
    assert(o.length === 1 && o[0].type === 'buy' && Math.abs(o[0].usdt - 600) < 0.01, JSON.stringify(o));
    o = go(0, { USDT: 1990, BTC: 0.0004 });
    assert(o.length === 1 && o[0].type === 'sell' && o[0].qty === 0.0004, 'out means all of it, however small');
  });
  await test('core: a scan without a proper Bitcoin share is refused', () => {
    for (const m of [
      { coreShare: undefined },
      { coreShare: null },
      { coreShare: 1.2 },
      { coreShare: -0.1 },
      { coreShare: NaN },
      { coreShare: 0 },
      { coreUp: false, coreShare: 0.5 }
    ]) {
      const s = scanOf();
      Object.assign(s.market, m);
      const p = plan({ scan: s, bal: { USDT: 2000 }, px: { BTC: 50000 }, inst: INST, now: NOW });
      assert(!p.ok && /Bitcoin data/.test(p.reason) && !p.orders.length, JSON.stringify(m));
    }
  });
  await test('core: a new pick is paid from the waiting USDT first, and Bitcoin is not sold for it', () => {
    const s = scanOf({
      market: { coreUp: true, coreShare: 0.5 },
      picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.2, safety: 75 }],
      coins: [{ sym: 'SOL', status: 'buy', safety: 75 }]
    });
    const o = plan({
      scan: s,
      bal: { USDT: 1000, BTC: 0.02 },
      px: { BTC: 50000, SOL: 100 },
      inst: INST,
      now: NOW
    }).orders;
    assert(o.length === 1 && o[0].symbol === 'SOL' && Math.abs(o[0].usdt - 100) < 0.01, JSON.stringify(o));
  });
  await test('the check after trading: too much or too little Bitcoin for the share is reported', () => {
    const { accountCheck } = require('./check'),
      scan = scanOf({ market: { coreUp: true, coreShare: 0.5 } }),
      cfg = { scope: 'core+picks', minUsd: 10, driftPct: 0.05 };
    const see = btc =>
      accountCheck({
        scan,
        before: { bal: { USDT: 2000 }, stops: {} },
        after: { bal: { USDT: 2000 - btc, BTC: btc / 50000 }, stops: {} },
        px: { BTC: 50000 },
        value: 2000,
        cfg
      }).red;
    assert.strictEqual(see(1000).length, 0);
    assert(/should be about \$1,000, but \$1,900/.test(see(1900)[0]), see(1900)[0]);
    assert(/should be about \$1,000, but only \$300/.test(see(300)[0]), see(300)[0]);
  });
  await test('core: already in line → no orders (a second run never double-trades)', () => {
    const p = plan({ scan: scanOf(), bal: { BTC: 0.04, USDT: 5 }, px: { BTC: 50000 }, inst: INST, now: NOW });
    assert(p.ok);
    assert.strictEqual(p.orders.length, 0);
  });
  await test("safety: refuses if today's scan has not run", () => {
    const p = plan({
      scan: scanOf({ top: { ranAt: new Date(NOW - 86400000).toISOString() } }),
      bal: { USDT: 2000 },
      px: { BTC: 50000 },
      now: NOW
    });
    assert(!p.ok && /hasn't run/.test(p.reason));
  });
  await test('safety: refuses to trade late (more than 3 hours after the close)', () => {
    const late = NOW + 4 * 3600000;
    const p = plan({
      scan: scanOf({ top: { ranAt: new Date(NOW).toISOString() } }),
      bal: { USDT: 2000 },
      px: { BTC: 50000 },
      now: late
    });
    assert(!p.ok && /too late/.test(p.reason));
  });
  await test("safety: refuses when Binance's price and the scan disagree by more than 5%", () => {
    const p = plan({ scan: scanOf(), bal: { USDT: 2000 }, px: { BTC: 60000 }, now: NOW });
    assert(!p.ok && /more than 5%/.test(p.reason));
  });
  await test('safety: refuses a scan from a different rules version (new strategies need a fresh check)', () => {
    const p = plan({
      scan: scanOf({ top: { rules: 'Pay Zone v2' } }),
      bal: { USDT: 2000 },
      px: { BTC: 50000 },
      now: NOW
    });
    assert(!p.ok && /set for/.test(p.reason));
  });
  await test('limits: cap on managed money and on each order', () => {
    const p = plan({
      scan: scanOf(),
      bal: { USDT: 20000 },
      px: { BTC: 50000 },
      inst: INST,
      now: NOW,
      cfg: { capUsd: 3000, maxOrderUsd: 1000 }
    });
    assert.strictEqual(p.orders[0].usdt, 3000, 'the whole trade, not one order of it');
    assert.strictEqual(p.orders[0].slice, 1000);
  });
  await test('picks: buy a fresh pick sized to 1% risk, with a stop-loss, and the rest into the core', () => {
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
    const p = plan({
      scan,
      bal: { USDT: 2000 },
      px: { BTC: 50000, SOL: 101 },
      inst: INST,
      now: NOW,
      cfg: { scope: 'core+picks' }
    });
    const sol = p.orders.find(o => o.symbol === 'SOL'),
      btc = p.orders.find(o => o.symbol === 'BTC');
    assert.strictEqual(sol.usdt, 200);
    assert.strictEqual(btc.usdt, 1800);
    assert.deepStrictEqual(
      p.stops.map(w => [w.symbol, w.trigger]),
      [['SOL', 85]]
    );
  });
  await test('picks: a small pick is still bought when the core holds all the Bitcoin (sells just enough Bitcoin to pay for it)', () => {
    // the 12 Oct 2026 NEAR case: $986 account all in Bitcoin, $1 USDT, a $33 pick (under the 5% core band)
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.3, safety: 52 }] });
    const p = plan({ scan, bal: { USDT: 1, BTC: 0.0197 }, px: { BTC: 50000, SOL: 100 }, inst: INST, now: NOW });
    const sol = p.orders.find(o => o.symbol === 'SOL' && o.type === 'buy'),
      btc = p.orders.find(o => o.symbol === 'BTC');
    assert.ok(sol, 'the pick was skipped: ' + JSON.stringify(p.orders));
    assert.ok(Math.abs(sol.usdt - (0.01 / 0.3) * 986) < 0.02, 'pick size ' + sol.usdt);
    assert.ok(
      btc && btc.type === 'sell' && btc.qty * 50000 >= sol.usdt - 1 && btc.qty * 50000 < sol.usdt * 1.02,
      'Bitcoin sale should just cover the pick: ' + JSON.stringify(btc)
    );
    assert.ok(p.orders.indexOf(btc) < p.orders.indexOf(sol), 'sell first, then buy');
  });
  await test('picks: sell a coin the model has exited; no new picks while Bitcoin is below its 200-day', () => {
    const scan = scanOf({
      market: { btcUp: false },
      coins: [{ sym: 'ETH', status: 'sell' }],
      picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }]
    });
    const p = plan({
      scan,
      bal: { USDT: 10, BTC: 0.03, ETH: 0.2 },
      px: { BTC: 50000, ETH: 3000, SOL: 100 },
      inst: INST,
      now: NOW,
      cfg: { scope: 'core+picks' }
    });
    assert(p.orders.some(o => o.type === 'sell' && o.symbol === 'ETH'));
    assert(!p.orders.some(o => o.symbol === 'SOL'));
  });
  await test('core only (AT_SCOPE=core): pick coins in the account are left alone', () => {
    const p = plan({
      scan: scanOf({ coins: [{ sym: 'ETH', status: 'sell' }] }),
      bal: { BTC: 0.04, ETH: 1 },
      px: { BTC: 50000, ETH: 3000 },
      inst: INST,
      now: NOW,
      cfg: { scope: 'core' }
    });
    assert.strictEqual(p.orders.length, 0);
  });
  await test('default scope is core+picks: an exited pick in the account is sold', () => {
    assert.strictEqual(require('./plan').DEFAULTS.scope, 'core+picks');
    const p = plan({
      scan: scanOf({ coins: [{ sym: 'ETH', status: 'sell' }] }),
      bal: { BTC: 0.04, ETH: 1 },
      px: { BTC: 50000, ETH: 3000 },
      inst: INST,
      now: NOW
    });
    assert.ok(
      p.orders.some(o => o.symbol === 'ETH' && o.type === 'sell'),
      JSON.stringify(p.orders)
    );
  });

  // end to end, against the pretend Binance
  const fs = require('fs'),
    os = require('os'),
    path = require('path');
  const file = path.join(os.tmpdir(), 'pz-autotrade-scan.json');
  const run = async (scan, fx, env = {}, now = NOW, tgIn = []) => {
    fs.writeFileSync(file, JSON.stringify(scan));
    const sent = [];
    const r = await main({
      env: Object.assign(
        { AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42', AT_CAP_USD: '10000000' },
        env
      ),
      fetchFn: asBinance(fx),
      send: async t => sent.push(t),
      wait: async () => {},
      updates: async off => tgIn.filter(u => u.update_id >= off),
      now,
      scanFile: file,
      stateFile: fx.stateFile
    });
    return { r, sent };
  };
  const msg = (id, text, chat = 42, from = chat) => ({
    update_id: id,
    message: { chat: { id: chat }, from: { id: from }, text }
  });

  await test('off by default: nothing happens without AUTOTRADE', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const { r } = await run(scanOf(), fx, { AUTOTRADE: '' });
    assert.strictEqual(r.reason, 'off');
    assert.strictEqual(fx.calls.length, 0);
  });
  await test('end to end: buys Bitcoin, reports to Telegram, and a second run does nothing', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const a = await run(scanOf(), fx);
    assert(a.r.done && a.r.actions === 1);
    assert(/TESTNET/.test(a.sent[0]) && /Bought BTC/.test(a.sent[0]));
    const b = await run(scanOf(), fx);
    assert(b.r.done && b.r.actions === 0);
  });
  await test('end to end: picks with a stop-loss placed on the coins actually bought', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
    const { r, sent } = await run(scan, fx, { AT_SCOPE: 'core+picks' });
    assert(r.done);
    assert(/Stop-loss for SOL at \$85/.test(sent[0]));
    assert.strictEqual(fx.stops.SOLUSDT.length, 1);
    assert(+fx.stops.SOLUSDT[0].qty > 0);
  });
  await test('a held pick under its own stop-loss (coins locked) is still seen: the stop trails up, then it is sold on the exit', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, {
      AT_SCOPE: 'core+picks'
    });
    const solHeld = fx.bal.SOL;
    assert(solHeld > 0 && fx.stops.SOLUSDT.length === 1);
    const day2 = scanOf({
      coins: [{ sym: 'SOL', status: 'in', safety: 92 }],
      top: { ranAt: new Date(NOW + 86400000).toISOString() }
    });
    const b = await run(day2, fx, { AT_SCOPE: 'core+picks' }, NOW + 86400000);
    assert(b.r.done, b.r.reason);
    assert(!b.r.plan.orders.some(o => o.symbol === 'SOL'), 'should keep holding SOL');
    assert.deepStrictEqual(
      fx.stops.SOLUSDT.map(x => +x.triggerPrice),
      [92],
      'stop should move up to 92'
    );
    const day3 = scanOf({
      coins: [{ sym: 'SOL', status: 'sell' }],
      top: { ranAt: new Date(NOW + 2 * 86400000).toISOString() }
    });
    const c = await run(day3, fx, { AT_SCOPE: 'core+picks' }, NOW + 2 * 86400000);
    assert(c.r.done, c.r.reason);
    assert(c.sent[0].includes('Sold') && c.sent[0].includes('SOL'), c.sent[0]);
    assert(!(fx.bal.SOL > 1e-6), 'SOL should be sold');
  });
  await test('circuit breaker: a held coin dropping out of the scan is not mistaken for a loss', async () => {
    const fx = fakeAccount({ bal: { USDT: 1000, SOL: 10 }, px: { BTC: 50000, SOL: 100 } });
    await run(scanOf({ coins: [{ sym: 'SOL', status: 'in', safety: 80 }] }), fx, { AT_SCOPE: 'core+picks' });
    const b = await run(scanOf(), fx, { AT_SCOPE: 'core+picks' });
    assert(b.r.done, b.r.reason);
  });
  await test('coins the scan does not cover (a stablecoin, a reward token) are left alone and reported', async () => {
    const fx = fakeAccount({ bal: { USDT: 1000, USDC: 500 }, px: { BTC: 50000, USDC: 1 } });
    const { r, sent } = await run(scanOf(), fx, { AT_SCOPE: 'core+picks' });
    assert(r.done);
    assert(!r.plan.orders.some(o => o.symbol === 'USDC'));
    assert.strictEqual(fx.bal.USDC, 500);
    assert(/USDC is in the account but not in today's scan/.test(sent[0]));
    assert.strictEqual(r.plan.value, 1000, 'USDC must not count as managed money');
  });
  await test('buys are cut to the USDT actually free after the sells (fees make proceeds smaller than planned)', async () => {
    const fx = fakeAccount({ bal: { USDT: 0, ETH: 1, BTC: 0 }, px: { BTC: 50000, ETH: 3000 } });
    const { r, sent } = await run(scanOf({ coins: [{ sym: 'ETH', status: 'sell' }] }), fx, { AT_SCOPE: 'core+picks' });
    assert(r.done, r.reason + ' ' + sent.join(' | '));
    assert(fx.bal.BTC > 0, 'the core buy should still go through');
    assert(fx.bal.USDT >= 0);
  });
  await test('each request is signed with the clock at that moment (Binance refuses signatures older than 10 seconds)', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx); // the plan's clock is fixed at NOW (a past date); the signatures must still use the real time
    const ts = fx.binance.filter(c => c.q.timestamp).map(c => +c.q.timestamp);
    assert(
      ts.length > 1 && ts.every(t => Math.abs(t - Date.now()) < 60000),
      'timestamps should be the real time, not the plan time'
    );
  });
  await test('the bot is self-contained: it loads nothing from outside the autotrade folder (the server installs only these files)', () => {
    const files = ['binance.js', 'plan.js', 'run.js', 'guard.js', 'check.js', 'checkonly.js', 'telegram.js'];
    for (const f of files)
      for (const [, m] of fs.readFileSync(path.join(__dirname, f), 'utf8').matchAll(/require\('([^']+)'\)/g))
        assert(['fs', 'path', 'crypto'].includes(m) || files.includes(m.replace('./', '') + '.js'), f + ' needs ' + m);
    const up = fs.readFileSync(path.join(__dirname, 'server', 'update.sh'), 'utf8');
    files.forEach(f => assert(up.includes('autotrade/' + f), 'server/update.sh does not install ' + f));
  });
  await test('server: the "still here" ping goes out only after a healthy stop-keeper run, and trouble at Healthchecks never stops the bot', () => {
    const fs = require('fs'),
      path = require('path'),
      { spawnSync } = require('child_process'),
      dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'payzone-ping-')),
      at = f => path.join(dir, f);
    const sh = fs
        .readFileSync(path.join(__dirname, 'server', 'daily.sh'), 'utf8')
        .replace(/\/var\/lib\/payzone|\/etc\/payzone|\/opt\/payzone/g, dir),
      url = 'https://hc-ping.com/12345678-1234-1234-1234-123456789abc';
    fs.mkdirSync(at('autotrade'));
    fs.writeFileSync(at('daily.sh'), sh);
    ['keeper.js', 'run.js'].forEach(f =>
      fs.writeFileSync(at('autotrade/' + f), 'process.exitCode = +process.env.KEEPER_RC;')
    );
    fs.mkdirSync(at('bin'));
    fs.writeFileSync(at('bin/curl'), `#!/bin/sh\necho "$*" >> ${at('calls')}\nexit $CURL_RC\n`, { mode: 0o755 });
    fs.writeFileSync(at('scan.new'), '{}');
    const run = (arg, link, keeperRc = 0, curlRc = 0) => {
      fs.writeFileSync(at('env'), `AUTOTRADE=check\n${link}\n`);
      fs.writeFileSync(at('calls'), '');
      const r = spawnSync('bash', [at('daily.sh'), arg], {
        env: Object.assign({}, process.env, {
          PATH: at('bin') + ':' + process.env.PATH,
          KEEPER_RC: keeperRc,
          CURL_RC: curlRc
        })
      });
      return [
        r.status,
        fs
          .readFileSync(at('calls'), 'utf8')
          .split('\n')
          .filter(l => l.includes('hc-ping')).length
      ].join();
    };
    const on = 'HEARTBEAT_URL=' + url;
    assert.strictEqual(run('keep', on), '0,1', 'healthy');
    assert.strictEqual(run('keep', on, 1), '1,0', 'the keeper failed');
    assert.strictEqual(run('keep', on, 0, 22), '0,1', 'Healthchecks is down');
    assert.strictEqual(run('keep', 'HEARTBEAT_URL='), '0,0', 'no link');
    assert.strictEqual(run('keep', ''), '0,0', 'an older settings file');
    assert.strictEqual(run('check', on), '0,0', 'only the stop keeper pings');
    assert(!fs.readFileSync(at('bot.log'), 'utf8').includes('hc-ping'), 'the link must not be in the log');
    fs.rmSync(dir, { recursive: true });
  });
  await test("one light: when it is off, every pick is sold (even one the scan has no data for), nothing is bought, and a stranger's coin is left alone", async () => {
    const s = scanOf({
      market: { coreUp: false },
      picks: [{ sym: 'ETH', type: 'buy', entry: 3000, risk: 0.2, safety: 2000 }],
      coins: [
        { sym: 'SOL', status: 'in', safety: 60 },
        { sym: 'ETH', status: 'buy', safety: 2000 }
      ]
    });
    const p = plan({
      scan: s,
      bal: { USDT: 500, BTC: 0.01, SOL: 2, OWN: 50, XYZ: 50 },
      px: { BTC: 50000, SOL: 100, ETH: 3000, OWN: 1, XYZ: 1 },
      own: ['SOL', 'OWN'],
      inst: INST,
      now: NOW
    });
    assert.deepStrictEqual(p.orders.map(o => o.type + ' ' + o.symbol).sort(), ['sell BTC', 'sell OWN', 'sell SOL']);
    assert(
      !p.stops.length && !Object.keys(p.guard).length && !p.notes.some(n => /OWN/.test(n)),
      'no stop, and no warning, for a coin being sold'
    );
    const fx = fakeAccount({ bal: { USDT: 500, SOL: 2 }, px: { BTC: 50000, SOL: 100 } });
    fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: '2' }];
    const a = await run(
      scanOf({ market: { coreUp: false }, coins: [{ sym: 'SOL', status: 'in', safety: 60 }] }),
      fx,
      {}
    );
    assert(
      a.r.done && fx.bal.SOL * 100 < 1 && !(fx.stops.SOLUSDT || []).length && !/🔴 CHECK/.test(a.sent.join()),
      JSON.stringify([a.r.reason, fx.bal, a.sent])
    );
    const { accountCheck } = require('./check'),
      left = accountCheck({
        scan: s,
        before: { bal: { SOL: 2 }, stops: {} },
        after: { bal: { SOL: 2 }, stops: { SOL: [{ triggerPrice: 81, qty: 2 }] } },
        px: { BTC: 50000, SOL: 100 },
        own: ['SOL'],
        value: 200,
        cfg: { scope: 'core+picks' }
      });
    assert(
      left.red.some(x => /SOL should have been sold/.test(x)),
      'a pick left behind was not noticed'
    );
  });
  // ---- safety guards (autotrade/guard.js) ----
  const { keyCheck, tripCheck, coreCheck, commands } = require('./guard');
  const withPerm = (o, top = {}) => Object.assign({}, KEY, top, { permissions: Object.assign({}, KEY.permissions, o) });
  await test('key guard end to end: a key with withdrawal permission places no orders at all', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 }, key: withPerm({ Wallet: ['Withdraw'] }) });
    const { r, sent } = await run(scanOf(), fx, { AUTOTRADE: 'live' });
    assert(!r.done && /must never have/.test(r.reason));
    assert(!fx.calls.some(c => c.p === '/v5/order/create'));
    assert(/Stopped/.test(sent[0]));
  });
  await test('Telegram /stop pauses the bot (only from your own chat), /resume restarts it', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const a = await run(scanOf(), fx, {}, NOW, [msg(1, '/stop', 999)]);
    assert(a.r.done, "a stranger's /stop must be ignored");
    const fx2 = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const b = await run(scanOf(), fx2, {}, NOW, [msg(1, '/stop')]);
    assert(!b.r.done && /paused/.test(b.r.reason));
    assert(!fx2.calls.some(c => c.p === '/v5/order/create'));
    const c = await run(scanOf(), fx2, {}, NOW, [msg(1, '/stop')]);
    assert(!c.r.done, 'still paused on the next run (the old /stop is not re-read)');
    const d = await run(scanOf(), fx2, {}, NOW, [msg(1, '/stop'), msg(2, '/resume')]);
    assert(d.r.done && fx2.bal.BTC > 0, 'resumed and traded');
    assert.deepStrictEqual(commands([msg(5, '/STATUS'), msg(6, 'hello'), msg(7, '/resume', 1)], '42'), ['status', 'unknown']);
    // a group chat: anyone in it may /stop (always safe); only you (TG_OWNER) may /resume
    assert.deepStrictEqual(
      commands([msg(8, '/stop', -100, 555), msg(9, '/resume', -100, 555), msg(10, '/resume', -100, 7)], '-100', '7'),
      ['stop', 'resume']
    );
  });
  await test('a message the bot doesn\'t know gets one answer and changes nothing; talk in a group and strangers get none', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const a = await run(scanOf(), fx, {}, NOW, [msg(1, 'sell it all'), msg(2, '/selall'), msg(3, 'hi', 999)]);
    assert(a.r.done && a.sent.filter(t => /didn't understand.*\/withdraw/s.test(t)).length === 1, JSON.stringify(a.sent));
    const g = t => commands([msg(1, t, -100, 7)], '-100', '7');
    assert.deepStrictEqual([g('lunch?'), g('/statuss'), commands([msg(1, '/statuss', -100, 555)], '-100', '7')], [[], ['unknown'], []]);
    assert.deepStrictEqual(commands([msg(1, '/ stop'), msg(2, '`/sellallyes`'), msg(3, '/ sellall yes')], '42'), ['stop', 'unknown']);
    assert.deepStrictEqual(commands([{ update_id: 1, message: { chat: { id: 42 }, from: { id: 42 }, date: 1 } }], '42'), [], 'a photo');
  });
  await test('circuit breaker: a sudden fall in managed value pauses trading until /resume', async () => {
    assert(/fell 40%/.test(tripCheck({ lastValue: 1000 }, 600, 0.3)));
    assert.strictEqual(tripCheck({ lastValue: 1000 }, 800, 0.3), null);
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx);
    fx.bal.BTC /= 2; // half the money gone overnight
    const b = await run(scanOf(), fx, {}, NOW + 86400000 * 0, []);
    assert(!b.r.done && /fell/.test(b.r.reason) && /\/resume/.test(b.sent.join(' ')));
    const c = await run(scanOf(), fx);
    assert(!c.r.done && /paused/.test(c.r.reason), 'stays paused');
  });
  await test('tamper checks: no more than 3 new picks in one run; a pick with a bad stop or off the top 50 is refused', () => {
    const many = ['A', 'B', 'C', 'D', 'E'].map(sym => ({ sym, type: 'buy', entry: 10, risk: 0.1, safety: 8.5 }));
    const pxs = { BTC: 50000, A: 10, B: 10, C: 10, D: 10, E: 10 };
    const p = plan({ scan: scanOf({ picks: many }), bal: { USDT: 5000 }, px: pxs, inst: INST, now: NOW });
    assert.strictEqual(p.orders.filter(o => o.symbol !== 'BTC').length, 3);
    const bad = [
      { sym: 'A', type: 'buy', entry: 10, risk: 0.1, safety: 12 },
      { sym: 'B', type: 'buy', entry: 10, risk: 0.9, safety: 1 },
      { sym: 'C', type: 'buy', entry: 10, risk: 0.1, safety: 8.5 }
    ];
    const q = plan({
      scan: scanOf({ picks: bad, coins: [{ sym: 'C', status: 'out', top50: false }] }),
      bal: { USDT: 5000 },
      px: pxs,
      inst: INST,
      now: NOW
    });
    assert.strictEqual(q.orders.filter(o => o.symbol !== 'BTC').length, 0, JSON.stringify(q.orders));
  });
  await test('tamper checks: a scan with too few coins or too many picks is refused', () => {
    const s1 = scanOf();
    s1.coins = s1.coins.slice(0, 10);
    assert(/looks broken/.test(plan({ scan: s1, bal: { USDT: 2000 }, px: { BTC: 50000 }, now: NOW }).reason));
    const s2 = scanOf({
      picks: Array.from({ length: 12 }, (_, i) => ({ sym: 'X' + i, type: 'buy', entry: 1, risk: 0.1, safety: 0.8 }))
    });
    assert(/too many picks/.test(plan({ scan: s2, bal: { USDT: 2000 }, px: { BTC: 50000 }, now: NOW }).reason));
  });
  await test('pump-and-dump guard: a pick barely traded on Binance itself is not bought, whatever the scan says', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    fx.turnover = { SOL: 150000 };
    const { r } = await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, {
      AT_SCOPE: 'core+picks'
    });
    assert(r.done);
    assert(!r.plan.orders.some(o => o.symbol === 'SOL'), 'SOL has only $150k a day on Binance');
  });
  await test('circuit breaker watches the whole account, so a loss above the money cap cannot hide', async () => {
    const fx = fakeAccount({ bal: { USDT: 10000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx, { AT_CAP_USD: '500' });
    fx.bal.USDT /= 2; // half of the account gone; the capped $500 still looks fine
    const b = await run(scanOf(), fx, { AT_CAP_USD: '500' });
    assert(!b.r.done && /fell 4[5-9]%/.test(b.r.reason), b.r.reason);
  });
  await test('new-pick limit is per day: later runs the same morning cannot buy 3 more each time', async () => {
    const many = ['A', 'B', 'C', 'D', 'E', 'G'].map(sym => ({ sym, type: 'buy', entry: 10, risk: 0.1, safety: 8.5 }));
    const pxs = { BTC: 50000, A: 10, B: 10, C: 10, D: 10, E: 10, G: 10 };
    const fx = fakeAccount({ bal: { USDT: 20000 }, px: pxs });
    await run(scanOf({ picks: many }), fx, { AT_SCOPE: 'core+picks' });
    const second = await run(scanOf({ picks: many }), fx, { AT_SCOPE: 'core+picks' });
    const held = ['A', 'B', 'C', 'D', 'E', 'G'].filter(c => fx.bal[c] > 0).length;
    assert.strictEqual(held, 3, 'only 3 picks bought across the whole morning, got ' + held);
    assert(second.r.done);
    const nextDay = scanOf({ picks: many, top: { ranAt: new Date(NOW + 86400000).toISOString() } });
    await run(nextDay, fx, { AT_SCOPE: 'core+picks' }, NOW + 86400000);
    assert(['A', 'B', 'C', 'D', 'E', 'G'].filter(c => fx.bal[c] > 0).length > 3, 'a new day allows new picks');
  });
  await test("core check: a scan that disagrees with Binance's own Bitcoin prices is refused (live)", async () => {
    const up = Array.from({ length: 200 }, (_, i) => 40000 + i * 50),
      down = up.slice().reverse();
    const Y = { coreUp: true, coreShare: 1 },
      N = { coreUp: false, coreShare: 0 };
    assert.strictEqual(coreCheck(up, Y), null);
    assert(/tampered/.test(coreCheck(up, N)));
    assert(/tampered/.test(coreCheck(down, Y)));
    assert.strictEqual(coreCheck(down, N), null);
    assert(/couldn't confirm/.test(coreCheck(up.slice(0, 50), Y)));
    assert(/couldn't confirm/.test(coreCheck(up, null)));
    const flat = Array.from({ length: 200 }, () => 50000);
    flat[199] = 50200;
    assert.strictEqual(coreCheck(flat, N), null, 'right at the average the sources may disagree');
    const dip = up.slice();
    for (let i = 0; i < 10; i++) dip.push(47500);
    assert(/tampered/.test(coreCheck(dip, Y)), 'above the 150-day but well below the 50-day is not an uptrend');
    assert.strictEqual(coreCheck(dip, N), null);
    const wild = up.map((x, i) => x * (i % 2 ? 1.06 : 1));
    wild.push(wild[199] * 1.02); // about 115% a year
    assert(/wants 100% .* say 4\d%/.test(coreCheck(wild, Y)), 'too much Bitcoin for its swings: ' + coreCheck(wild, Y));
    assert.strictEqual(coreCheck(wild, { coreUp: true, coreShare: 0.44 }), null);
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    fx.klines = down.map(c => c);
    const { r } = await run(scanOf(), fx, { AUTOTRADE: 'live' });
    assert(!r.done && /tampered/.test(r.reason), r.reason);
    assert(!fx.calls.some(c => c.p === '/v5/order/create'));
  });
  await test('every Binance call has a time limit, so a stuck connection cannot freeze the bot', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx);
    assert(fx.calls.length && fx.calls.every(c => c.signal), 'missing timeout');
  });
  await test('a stop that repeats each morning goes to Telegram once a day, not every run', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const old = scanOf({ top: { ranAt: new Date(NOW - 86400000).toISOString() } });
    const a = await run(old, fx),
      b = await run(old, fx);
    assert.strictEqual(a.sent.length + b.sent.length, 1);
  });
  // ---- large accounts, and orders that go wrong ----
  for (const size of [10000, 80000, 330000, 2000000])
    await test(`large account ($${size.toLocaleString('en-US')}): out of Bitcoin, and back in, within one run`, async () => {
      const fx = fakeAccount({ bal: { USDT: 0, BTC: size / 50000 }, px: { BTC: 50000 } });
      const a = await run(scanOf({ market: { coreUp: false } }), fx, {});
      assert(a.r.done, a.r.reason);
      assert(
        fx.bal.BTC * 50000 < 10,
        `still holds $${Math.round(fx.bal.BTC * 50000)} of Bitcoin after the sell signal`
      );
      const sold = Object.values(fx.orders);
      assert(sold.length <= 47 && sold.every(o => +o.cumExecValue <= Math.max(5000, size / 40) + 20), 'order sizes');
      const b = await run(scanOf(), fx, {});
      assert(b.r.done, b.r.reason);
      assert(fx.bal.BTC * 50000 > size * 0.99, `only $${Math.round(fx.bal.BTC * 50000)} back in Bitcoin`);
      assert(a.sent[0].split('\n').length < 8, 'one line per trade in Telegram, not one per order');
    });
  await test('large account: an exited pick worth $12,000 is sold completely in one run, and no stop-loss is left behind', async () => {
    const fx = fakeAccount({ bal: { USDT: 0, SOL: 120, BTC: 1 }, px: { BTC: 50000, SOL: 100 } });
    fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: '120' }];
    const { r } = await run(scanOf({ coins: [{ sym: 'SOL', status: 'sell' }] }), fx, {});
    assert(r.done, r.reason);
    assert(fx.bal.SOL < 1e-6, 'SOL left: ' + fx.bal.SOL);
    assert.strictEqual(fx.stops.SOLUSDT.length, 0);
  });
  await test('a small largest-order setting ($250) splits the trade, it does not slow it down', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx, { AT_MAX_ORDER_USD: '250' });
    assert(fx.bal.BTC * 50000 > 1980, 'only $' + Math.round(fx.bal.BTC * 50000));
    assert.strictEqual(Object.keys(fx.orders).length, 8);
  });
  await test("a new pick is at most 1% of the coin's own trading on Binance; its exit is never limited", async () => {
    const fx = fakeAccount({ bal: { USDT: 200000 }, px: { BTC: 50000, SOL: 100 } });
    fx.turnover = { SOL: 3e6 };
    await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.02, safety: 85 }] }), fx, {});
    assert(Math.abs(fx.bal.SOL * 100 - 30000 * 0.999) < 5, 'bought $' + fx.bal.SOL * 100);
    assert(fx.bal.BTC * 50000 > 168000, 'the rest should be in the core');
    assert.strictEqual(
      +fx.stops.SOLUSDT[0].qty,
      Math.floor(fx.bal.SOL * 1000 + 1e-6) / 1000,
      'one stop-loss covering every slice'
    );
  });
  await test('part-filled orders: the rest is sent again until the trade is complete', async () => {
    const fx = fakeAccount({ bal: { BTC: 0.4 }, px: { BTC: 50000 }, partial: (b, n) => (n % 2 ? 1 : 0.5) });
    const { r } = await run(scanOf({ market: { coreUp: false } }), fx, {});
    assert(r.done, r.reason);
    assert(fx.bal.BTC * 50000 < 10, 'left $' + fx.bal.BTC * 50000);
  });
  await test('a lost reply: the order is looked up on Binance and not sent twice', async () => {
    const fx = fakeAccount({ bal: { USDT: 100000, BTC: 0 }, px: { BTC: 50000 }, lost: (b, n) => n === 1 });
    const { r } = await run(scanOf(), fx, { AT_CAP_USD: '20000' });
    assert(r.done, r.reason);
    const spent = 100000 - fx.bal.USDT;
    assert(Math.abs(spent - 20000) < 1, 'spent $' + spent);
  });
  await test('no confirmation at all: stops sending, alerts, and the next run finishes from the real balance', async () => {
    const fx = fakeAccount({ bal: { BTC: 0.4 }, px: { BTC: 50000 }, lost: (b, n) => n === 1 && 'silent' });
    const a = await run(scanOf({ market: { coreUp: false } }), fx, {});
    process.exitCode = 0;
    assert(!a.r.done && Object.keys(fx.orders).length === 2, 'should stop after the unconfirmed order');
    assert(/didn't confirm/.test(a.sent[0]));
    const b = await run(scanOf({ market: { coreUp: false } }), fx, {});
    assert(b.r.done, b.r.reason);
    assert(fx.bal.BTC * 50000 < 10);
  });
  await test("one coin that can't be sold does not stop the others, and it gets its stop-loss back", async () => {
    const fx = fakeAccount({
      bal: { BTC: 0.4, SOL: 50, ETH: 1 },
      px: { BTC: 50000, SOL: 100, ETH: 3000 },
      fail: b => b.symbol === 'SOLUSDT' && b.side === 'Sell' && !b.orderFilter
    });
    fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: '50' }];
    const { r, sent } = await run(
      scanOf({
        market: { coreUp: false, btcUp: false },
        coins: [
          { sym: 'SOL', status: 'sell' },
          { sym: 'ETH', status: 'sell' }
        ]
      }),
      fx,
      {}
    );
    process.exitCode = 0;
    assert(!r.done && /Order failed: sell SOL/.test(sent[0]), sent[0]);
    assert(fx.bal.BTC < 1e-3 && fx.bal.ETH < 1e-3, 'the other sells should go through');
    assert.deepStrictEqual(
      fx.stops.SOLUSDT.map(x => [x.triggerPrice, x.qty]),
      [['81', '50']],
      'back on, as far down as Binance takes'
    );
  });
  await test('swapping coins: if the sale fails, the new pick waits for the next run and is then bought at its full size', async () => {
    let stuck = true;
    const fx = fakeAccount({
      bal: { USDT: 20, SOL: 5, BTC: 0.02 },
      px: { BTC: 50000, SOL: 100, ETH: 3000 },
      fail: b => stuck && b.symbol === 'SOLUSDT' && b.side === 'Sell' && !b.orderFilter
    });
    fx.stops.SOLUSDT = [{ triggerPrice: '85', qty: '5' }];
    const swap = scanOf({
      picks: [{ sym: 'ETH', type: 'buy', entry: 3000, risk: 0.1, safety: 2700 }],
      coins: [
        { sym: 'SOL', status: 'out' },
        { sym: 'ETH', status: 'buy', safety: 2700 }
      ]
    });
    const a = await run(swap, fx, {});
    process.exitCode = 0;
    assert(!a.r.done && /Skipped buying ETH for now/.test(a.sent[0]), a.sent[0]);
    assert(!(fx.bal.ETH > 0), 'a tiny pick was bought with the leftover cash');
    assert.strictEqual(fx.stops.SOLUSDT.length, 1, 'the coin that is still held keeps its stop-loss');
    stuck = false;
    const b = await run(swap, fx, {});
    assert(b.r.done && fx.bal.SOL < 1e-3, 'the sale goes through on the next run');
    assert(Math.abs(fx.bal.ETH * 3000 - 152) < 3, `the pick should be about $152, not $${fx.bal.ETH * 3000}`);
    assert.strictEqual(fx.stops.ETHUSDT.length, 1, 'ETH has its stop-loss');
  });
  await test('a failed core buy still leaves the new pick with its stop-loss', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, fail: b => b.symbol === 'BTCUSDT' });
    const { r } = await run(
      scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }),
      fx,
      {}
    );
    process.exitCode = 0;
    assert(!r.done && fx.bal.SOL > 0);
    assert.strictEqual((fx.stops.SOLUSDT || []).length, 1, 'SOL was bought but has no stop-loss');
  });
  await test('a stop-loss moved twice in one day is replaced, never lost; one covering too few coins is replaced too', async () => {
    const fx = fakeAccount({ bal: { USDT: 0, BTC: 0.04, SOL: 10 }, px: { BTC: 50000, SOL: 100 } });
    const held = safety => scanOf({ coins: [{ sym: 'SOL', status: 'in', safety }] });
    await run(held(80), fx, {});
    await run(held(85), fx, {});
    assert.deepStrictEqual(
      (fx.stops.SOLUSDT || []).map(x => x.triggerPrice),
      ['85'],
      'second stop of the day'
    );
    fx.stops.SOLUSDT = [{ triggerPrice: '85', qty: '4' }];
    await run(held(85), fx, {});
    assert.deepStrictEqual(
      fx.stops.SOLUSDT.map(x => +x.qty),
      [10]
    );
  });
  await test("a pick followed outside the scan's list: its stop trails and its exit is sold", async () => {
    const fx = fakeAccount({ bal: { USDT: 0, BTC: 0.04, SOL: 10 }, px: { BTC: 50000, SOL: 100 } });
    fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: '10' }];
    const f = c => scanOf({ top: { followed: [Object.assign({ sym: 'SOL', top50: false }, c)] } });
    const a = await run(f({ status: 'in', safety: 85 }), fx, {});
    assert(a.r.done, a.r.reason);
    assert.deepStrictEqual(
      fx.stops.SOLUSDT.map(x => x.triggerPrice),
      ['85']
    );
    assert.strictEqual(Math.round(a.r.plan.value), 3000);
    await run(f({ status: 'sell' }), fx, {});
    assert(fx.bal.SOL < 1e-6, 'not sold');
  });
  await test("the bot's own pick with no data in the scan: kept, counted, its stop left in place, one clear warning a day", async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, {});
    const sol = fx.bal.SOL;
    assert(sol > 0);
    const day2 = scanOf({ top: { ranAt: new Date(NOW + 864e5).toISOString() } });
    const b = await run(day2, fx, {}, NOW + 864e5);
    assert(b.r.done, b.r.reason);
    assert(/🔴 CHECK SOL/.test(b.sent[0]) && /stays at \$85/.test(b.sent[0]), b.sent[0]);
    assert.strictEqual(fx.bal.SOL, sol);
    assert.strictEqual(fx.stops.SOLUSDT.length, 1);
    assert(b.r.plan.value > 1990, 'SOL must still count: ' + b.r.plan.value);
    const c = await run(day2, fx, {}, NOW + 864e5);
    assert.strictEqual(c.sent.length, 0, 'the same warning should not repeat every run');
  });
  await test('a failed order stops the buying and alerts', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 }, fail: b => b.side === 'Buy' });
    const { r, sent } = await run(scanOf(), fx);
    process.exitCode = 0;
    assert(!r.done && /order failed/.test(r.reason));
    assert(sent.some(t => /Order failed/.test(t)));
  });
  await test('the public log never shows amounts', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const lines = [],
      orig = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      await run(scanOf(), fx);
    } finally {
      console.log = orig;
    }
    assert(!lines.some(l => /\$\d|2000|USDT \d/.test(l)), 'log shows an amount: ' + lines.join(' | '));
  });

  await test('sizing by strength: a pick with size 1.5 gets 1.5x the money', () => {
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85, size: 1.5 }] });
    const p = plan({ scan, bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, inst: INST, now: NOW });
    assert.strictEqual(p.orders.find(o => o.symbol === 'SOL').usdt, 300);
  });
  await test('breadth filter: no new picks when the scan says breadth is too low', () => {
    const scan = scanOf({
      market: { breadthOk: false },
      picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }]
    });
    const p = plan({ scan, bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, inst: INST, now: NOW });
    assert(!p.orders.some(o => o.symbol === 'SOL'), JSON.stringify(p.orders));
  });
  await test("stop-loss prices are rounded down to the coin's price step", () => {
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85.4567 }] });
    const p = plan({
      scan,
      bal: { USDT: 2000 },
      px: { BTC: 50000, SOL: 100 },
      inst: Object.assign({}, INST, { SOL: Object.assign({}, INST.SOL, { tick: 0.01 }) }),
      now: NOW
    });
    assert.deepStrictEqual(
      p.stops.map(w => [w.symbol, w.trigger]),
      [['SOL', 85.45]]
    );
  });
  const st0 = fx => JSON.parse(fs.readFileSync(fx.stateFile, 'utf8'));
  // ---- the check after trading (autotrade/check.js): Binance misbehaves on purpose, every fault must be caught ----
  const { dryRunCheck } = require('./check');
  const alarm = sent =>
    sent
      .join('\n')
      .split('\n')
      .filter(l => /🔴 CHECK:/.test(l))
      .join('\n');
  // edit: changes Binance's answers. After trading = from the first time the bot asks for all open orders or balances again
  const twist = (fx, edit) => {
    const real = fx.fetch;
    fx.fetch = async (url, opt) => {
      const u = new URL(url),
        body = opt.body ? JSON.parse(opt.body) : null,
        quick = edit(u, body);
      if (quick) return quick;
      const r = await real(url, opt),
        j = await r.json();
      return { ok: true, json: async () => edit(u, body, j) || j };
    };
    return fx;
  };
  const OK = result => ({ ok: true, json: async () => ({ retCode: 0, retMsg: 'OK', result }) });
  const PICK = scanOf({
    picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }],
    coins: [{ sym: 'SOL', status: 'buy', safety: 85 }]
  });
  const isStop = b => b && b.orderFilter === 'tpslOrder' && b.triggerPrice;
  const BOT_FAULTS = [
    [
      'Binance accepts a stop-loss but loses it',
      () =>
        twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), (u, b, j) =>
          !j && isStop(b) ? OK({ orderId: 'x' }) : null
        ),
      PICK,
      /SOL .* has NO stop-loss/
    ],
    [
      'the stop-loss lands at the wrong price',
      () =>
        twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), (u, b, j) => {
          if (j && u.pathname === '/v5/order/realtime' && u.searchParams.get('orderFilter'))
            j.result.list = j.result.list.map(o => Object.assign({}, o, { triggerPrice: '70' }));
          return j;
        }),
      PICK,
      /stop-loss for SOL is at \$70/
    ],
    [
      'the stop-loss covers half the coins',
      () =>
        twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), (u, b, j) => {
          if (j && u.pathname === '/v5/order/realtime' && u.searchParams.get('orderFilter'))
            j.result.list = j.result.list.map(o => Object.assign({}, o, { qty: String(o.qty / 2) }));
          return j;
        }),
      PICK,
      /covers only 50%/
    ],
    [
      'a sale is reported as done but the coins are still there',
      () => {
        const fx = fakeAccount({ bal: { USDT: 100, BTC: 0.04, SOL: 5 }, px: { BTC: 50000, SOL: 100 } });
        return twist(fx, (u, b, j) => {
          if (j && u.pathname === '/v5/account/wallet-balance')
            j.result.list[0].coin.find(c => c.coin === 'SOL').walletBalance = '5';
          return j;
        });
      },
      scanOf({ coins: [{ sym: 'SOL', status: 'sell' }] }),
      /SOL should have been sold/
    ],
    [
      'Bitcoin is still there after the core sale',
      () =>
        twist(fakeAccount({ bal: { USDT: 100, BTC: 0.04 }, px: { BTC: 50000 } }), (u, b, j) => {
          if (j && u.pathname === '/v5/account/wallet-balance')
            j.result.list[0].coin.find(c => c.coin === 'BTC').walletBalance = '0.04';
          return j;
        }),
      scanOf({ market: { coreUp: false } }),
      /Bitcoin should all be sold/
    ],
    [
      'an order nobody asked for is open',
      () =>
        twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => {
          if (j && u.pathname === '/v5/order/realtime' && !u.searchParams.get('symbol'))
            j.result.list = [{ symbol: 'ETHUSDT', orderId: 'q', orderStatus: 'New' }];
          return j;
        }),
      scanOf(),
      /1 order is still open.*ETHUSDT/
    ],
    [
      'the account loses 20% while trading',
      () => {
        let sold = false;
        return twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => {
          if (b && b.side === 'Buy') sold = true;
          if (j && sold && u.pathname === '/v5/account/wallet-balance')
            j.result.list[0].coin.forEach(c => {
              c.walletBalance = String(c.walletBalance * 0.8);
            });
          return j;
        });
      },
      scanOf(),
      /lost 2\d\.\d% during trading|lost 20\.\d% during trading/
    ],
    [
      'something was borrowed',
      () =>
        twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => {
          if (j && u.pathname === '/v5/account/wallet-balance')
            j.result.list[0].coin.push({ coin: 'ETH', walletBalance: '-0.5', locked: '0' });
          return j;
        }),
      scanOf(),
      /ETH balance is negative/
    ],
    [
      "the account can't be read after trading",
      () => {
        let traded = false;
        return twist(fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => {
          if (b && b.side === 'Buy') traded = true;
          if (!j && traded && u.pathname === '/v5/account/wallet-balance') throw new Error('network down');
          return j;
        });
      },
      scanOf(),
      /couldn't be read again after trading/
    ]
  ];
  await test(`check after trading: all ${BOT_FAULTS.length} planted Binance faults are caught and sent to Telegram`, async () => {
    const missed = [];
    for (const [name, make, scan, want] of BOT_FAULTS) {
      const { sent } = await run(scan, make(), {});
      if (!want.test(alarm(sent))) missed.push(`${name}: ${alarm(sent) || 'silence'}`);
    }
    assert(!missed.length, 'not caught:\n' + missed.join('\n'));
  });
  await test('check after trading: the same problem is sent once a day, and /status shows it', async () => {
    const fx = BOT_FAULTS[5][1](),
      a = await run(scanOf(), fx, {}),
      b = await run(scanOf(), fx, {}),
      c = await run(scanOf(), fx, {}, NOW, [msg(1, '/status')]);
    assert(alarm(a.sent));
    assert(!alarm(b.sent), 'sent twice');
    assert(
      c.sent.some(t => /Last check .*🔴 1 order is still open/s.test(t)),
      c.sent.join()
    );
  });
  await test('check after trading: normal days are quiet (buy, hold, core sale), and /status says so', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    let r = await run(PICK, fx);
    assert(r.r.done && !alarm(r.sent), alarm(r.sent));
    const down = scanOf({
      market: { coreUp: false, btcUp: false, earn: { stage: 'bear', share: 0.9, why: 'x' } },
      coins: [{ sym: 'SOL', status: 'in', safety: 85 }]
    });
    r = await run(down, fx);
    assert(r.r.done && !alarm(r.sent), alarm(r.sent));
    r = await run(down, fx, {}, NOW, [msg(1, '/status')]);
    assert(
      r.sent.some(t => /🟢 the account matches the plan/.test(t)),
      r.sent.join()
    );
  });
  await test('check after trading: differences from the dry run are noticed', () => {
    const scan = {
      live: {
        days: ['2026-12-21', '2026-12-22'],
        bot: {
          fills: [
            { date: '2026-12-22', order: 'Buy SOL' },
            { date: '2026-12-22', order: 'Sell ADA' },
            { date: '2026-12-22', order: 'Buy BTC (core)' }
          ]
        }
      }
    };
    assert.deepStrictEqual(dryRunCheck(scan, { '2026-12-22': ['Buy SOL', 'Buy BTC'] }), []);
    const d = dryRunCheck(scan, { '2026-12-22': ['Buy XRP'] }, ['ADA']);
    assert(
      d.length === 3 && /dry run did "Buy SOL"/.test(d[0]) && /"Sell ADA"/.test(d[1]) && /bot did "Buy XRP"/.test(d[2]),
      d.join()
    );
  });
  await test('a crash is never silent: it is reported to Telegram', () => {
    const src = fs.readFileSync(path.join(__dirname, 'run.js'), 'utf8');
    assert(/main\(\)\.catch\(async e => \{[\s\S]*BOT CRASHED/.test(src), 'the crash message is gone');
  });

  // ---- the check-only run (autotrade/checkonly.js): live Binance, reading only ----
  const CHECK = { AUTOTRADE: 'check', AT_CHECK_NOW: '1' };
  const real = o => Object.assign({ sym: 'SOL', status: 'out', top50: true, px: 100 }, o),
    CS = scanOf({
      coins: [real(), { sym: 'BTC', status: 'out', px: 50000 }],
      picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }]
    });
  const mk = (o = {}) =>
      fakeAccount(Object.assign({ bal: { USDT: 100, BTC: 0.04, SOL: 5 }, px: { BTC: 50000, SOL: 100 }, key: KEY }, o)),
    posts = fx => fx.calls.filter(c => c.body).length;
  await test('check-only: Binance is only read, never written to, even with trades waiting', async () => {
    const fx = mk(),
      before = JSON.stringify(fx.bal),
      { r, sent } = await run(CS, fx, CHECK);
    assert(r.done, r.reason);
    assert.strictEqual(posts(fx), 0);
    assert.strictEqual(JSON.stringify(fx.bal), before);
    assert(
      sent.length === 1 &&
        /no orders placed/.test(sent[0]) &&
        /✅ Key/.test(sent[0]) &&
        /2 of 2 ready/.test(sent[0]) &&
        /A live run now would: sell 5 SOL/.test(sent[0]),
      sent[0]
    );
    assert(!st0(fx).buys && !st0(fx).lastValue && !st0(fx).picks, 'it left trading notes behind');
  });
  await test('every request goes through one door, so the check-only lock covers them all', () => {
    assert.strictEqual(
      (fs.readFileSync(path.join(__dirname, 'binance.js'), 'utf8').match(/fetchFn\(/g) || []).length,
      1
    );
  });
  await test('check-only: an empty account is planned with a pretend $500, and it works at any time of day', async () => {
    const { r, sent } = await run(CS, mk({ bal: {} }), CHECK, NOW + 8 * 36e5);
    assert(r.done, r.reason);
    assert(
      /pretend \$500/.test(sent[0]) &&
        /buy SOL with \$50 · buy BTC with \$450 · set the SOL stop-loss at \$85/.test(sent[0]),
      sent[0]
    );
  });
  await test('check-only: finds a bad key, a wrong clock, a trend that differs, a missing coin, odd prices', async () => {
    const see = async (o, env, s, edit) => {
      const fx = mk(o);
      if (edit) edit(fx);
      const x = await run(s || CS, fx, Object.assign({}, CHECK, env));
      assert.strictEqual(posts(fx), 0);
      return x;
    };
    let x = await see({ key: Object.assign({}, KEY, { ips: ['*'] }) });
    assert(!x.r.done && /❌ Key: .*IP address/.test(x.sent[0]), x.sent[0]);
    x = await see({
      key: Object.assign({}, KEY, { permissions: Object.assign({}, KEY.permissions, { Wallet: ['Withdraw'] }) })
    });
    assert(!x.r.done && /❌ Key/.test(x.sent[0]));
    x = await see({ key: Object.assign({}, KEY, { readOnly: 1 }) });
    assert(x.r.done && /🟡 the key is read-only/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, null, fx => {
      fx.skew = 9000;
    });
    assert(!x.r.done && /❌ Clock/.test(x.sent[0]), x.sent[0]);
    x = await see(
      {},
      {},
      Object.assign({}, CS, { market: Object.assign({}, CS.market, { coreUp: false, coreShare: 0 }) })
    );
    assert(!x.r.done && /❌ Bitcoin's trend/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, Object.assign({}, CS, { coins: [...CS.coins, real({ sym: 'GONE' })] }));
    assert(/could be read|skipped: GONE/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, Object.assign({}, CS, { coins: [real({ px: 50 }), ...CS.coins.slice(1)] }));
    assert(/SOL \(Binance 100, scan 50\)/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, Object.assign({}, CS, { ranAt: new Date(NOW - 864e5).toISOString() }));
    assert(/would stop here: today's scan hasn't run/.test(x.sent[0]), x.sent[0]);
  });
  await test('check-only: says so when Telegram is not set up', async () => {
    const fx = mk(),
      log = console.log,
      lines = [];
    fs.writeFileSync(file, JSON.stringify(CS));
    console.log = (...a) => lines.push(a.join(' '));
    try {
      await main({
        env: Object.assign({ BINANCE_KEY: 'k', BINANCE_SECRET: 's', AT_CAP_USD: '10000000' }, CHECK),
        fetchFn: fx.fetch,
        wait: async () => {},
        now: NOW,
        scanFile: file,
        stateFile: fx.stateFile
      });
    } finally {
      console.log = log;
    }
    assert(/could NOT be sent/.test(lines.join()), lines.join());
  });
  await test("check-only on the daily schedule waits for today's scan, then reports", async () => {
    const fx = mk(),
      E = { AUTOTRADE: 'check' },
      a = await run(Object.assign({}, CS, { ranAt: new Date(NOW - 864e5).toISOString() }), fx, E),
      b = await run(CS, fx, E);
    assert(/hasn't run yet/.test(a.sent[0]) && /CHECK-ONLY RUN/.test(b.sent[0]), a.sent + b.sent);
  });
  await test('check-only on the daily schedule: one report a day; /stop still works; the log shows no amounts', async () => {
    const fx = mk(),
      E = { AUTOTRADE: 'check' },
      log = console.log,
      lines = [];
    console.log = (...a) => lines.push(a.join(' '));
    let a, b, c;
    try {
      a = await run(CS, fx, E);
      b = await run(CS, fx, E);
      c = await run(CS, fx, E, NOW, [msg(1, '/stop')]);
    } finally {
      console.log = log;
    }
    assert(a.sent.length === 1 && b.sent.length === 0 && c.sent.some(t => /Paused by your/.test(t)));
    assert(!/\$|100|2,6/.test(lines.join('\n').replace(/\d\d:\d\d:\d\d/g, '')), lines.join('\n'));
  });

  // ---- Binance only (autotrade/binance.js) ----
  const BN = require('./binance').client;
  const speak = (body, status = 200) => {
    const seen = [];
    return {
      seen,
      f: async (url, o) => {
        seen.push({ url, o });
        return { ok: status < 400, status, json: async () => (typeof body === 'function' ? body(url, o) : body) };
      }
    };
  };
  await test("Binance: signing matches the example in Binance's own documentation; the key travels in the header, never the address", async () => {
    const secret = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j',
      q =
        'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
    assert.strictEqual(
      BN({ mode: 'live', key: 'K', secret }).sign(q),
      'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71'
    );
    const x = speak({});
    await BN({ mode: 'live', key: 'KEY1', secret, fetchFn: x.f, now: () => 1700000000000 }).buyUsdt(
      'BTCUSDT',
      50,
      'id1'
    );
    const [body, sig] = new URL(x.seen[0].url).search.slice(1).split('&signature=');
    assert.strictEqual(sig, crypto.createHmac('sha256', secret).update(body).digest('hex'));
    assert(!x.seen[0].url.includes('KEY1') && x.seen[0].o.headers['X-MBX-APIKEY'] === 'KEY1' && x.seen[0].o.signal);
    assert(
      /side=BUY&type=MARKET/.test(body) && /quoteOrderQty=50&/.test(body) && /newClientOrderId=id1/.test(body),
      body
    );
  });
  await test('Binance: practice and live go to different addresses; check-only reads live; amounts are never written as 3e-7', async () => {
    for (const [mode, host] of [
      ['testnet', 'testnet.binance.vision'],
      ['live', 'api.binance.com'],
      ['check', 'api.binance.com']
    ]) {
      const x = speak({ price: '1' });
      await BN({ mode, fetchFn: x.f }).ticker('BTCUSDT');
      assert.strictEqual(new URL(x.seen[0].url).host, host);
    }
    const x = speak({});
    await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: x.f }).stopLoss('PEPEUSDT', 123456789, 0.00000032, 'a');
    const q = new URL(x.seen[0].url).searchParams;
    assert.deepStrictEqual(
      [q.get('quantity'), q.get('stopPrice'), q.get('type'), q.get('side')],
      ['123456789', '0.00000032', 'STOP_LOSS', 'SELL']
    );
  });
  await test('Binance check-only: every order, stop and cancel is refused before it leaves; only Binance\'s own "would you accept this?" test goes out', async () => {
    const x = speak([]),
      c = BN({ mode: 'check', key: 'k', secret: 's', fetchFn: x.f });
    for (const f of [
      () => c.buyUsdt('BTCUSDT', 50, 'a'),
      () => c.sellQty('BTCUSDT', 1, 'a'),
      () => c.stopLoss('BTCUSDT', 1, 1, 'a')
    ])
      await assert.rejects(async () => f(), /check-only/);
    const y = speak(u =>
      /openOrders/.test(u)
        ? [
            {
              symbol: 'BTCUSDT',
              orderId: 7,
              type: 'STOP_LOSS',
              side: 'SELL',
              stopPrice: '1',
              origQty: '1',
              executedQty: '0'
            }
          ]
        : {}
    );
    await assert.rejects(
      BN({ mode: 'check', key: 'k', secret: 's', fetchFn: y.f }).cancelStops('BTCUSDT'),
      /check-only/
    );
    assert.strictEqual(x.seen.length, 0);
    assert(y.seen.every(s => s.o.method === 'GET'));
    await c.testStop('BTCUSDT', 1, 1);
    assert(/\/order\/test\?/.test(x.seen[0].url));
  });
  await test('Binance errors: "busy" is retried, "nobody knows" is looked up and never sent twice, a plain no is a no', async () => {
    const code = async (body, status) => {
      try {
        await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: speak(body, status).f }).buyUsdt('BTCUSDT', 50, 'a');
        return 'ok';
      } catch (e) {
        return e.code;
      }
    };
    assert.strictEqual(await code({ code: -1003, msg: '' }, 429), 10006);
    assert.strictEqual(await code(null, 429), 10006);
    assert.strictEqual(await code({ code: -1015, msg: '' }, 400), 10006);
    for (const c of [-1000, -1001, -1006, -1007]) assert.strictEqual(await code({ code: c, msg: '' }, 400), undefined);
    assert.strictEqual(await code(null, 502), undefined);
    assert.strictEqual(await code({ code: -2010, msg: '' }, 503), undefined);
    assert.strictEqual(await code(null, 200), undefined);
    assert.strictEqual(await code({ code: -2010, msg: '' }, 400), -2010);
    assert.strictEqual(await code(null, 403), 403);
  });
  await test('Binance orders: every status is read correctly, a part-filled one keeps its fill, a lost one is "not found"', async () => {
    const st = async (status, qty = '0') =>
      (
        await BN({
          mode: 'live',
          key: 'k',
          secret: 's',
          fetchFn: speak({ status, executedQty: qty, cummulativeQuoteQty: String(qty * 10) }).f
        }).order('BTCUSDT', 'a')
      ).status;
    assert.deepStrictEqual(
      [
        await st('FILLED', '1'),
        await st('EXPIRED'),
        await st('EXPIRED', '0.4'),
        await st('CANCELED', '0.4'),
        await st('REJECTED'),
        await st('NEW'),
        await st('PARTIALLY_FILLED', '0.2')
      ],
      [
        'Filled',
        'Cancelled',
        'PartiallyFilledCanceled',
        'PartiallyFilledCanceled',
        'Rejected',
        'NEW',
        'PARTIALLY_FILLED'
      ]
    );
    assert.strictEqual(
      await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: speak({ code: -2013, msg: '' }, 400).f }).order(
        'BTCUSDT',
        'a'
      ),
      null
    );
  });
  await test('Binance: only our own stop-losses are cancelled, one by one; an order you placed yourself is left alone', async () => {
    const O = (orderId, type, side) => ({
      symbol: 'SOLUSDT',
      orderId,
      type,
      side,
      stopPrice: '90',
      origQty: '2',
      executedQty: '0'
    });
    const x = speak((u, o) =>
        o.method === 'DELETE'
          ? {}
          : [
              O(1, 'STOP_LOSS', 'SELL'),
              O(2, 'LIMIT', 'SELL'),
              O(3, 'STOP_LOSS', 'BUY'),
              O(4, 'STOP_LOSS_LIMIT', 'SELL')
            ]
      ),
      c = BN({ mode: 'live', key: 'k', secret: 's', fetchFn: x.f });
    await c.cancelStops('SOLUSDT');
    assert.deepStrictEqual(
      x.seen.filter(s => s.o.method === 'DELETE').map(s => new URL(s.url).searchParams.get('orderId')),
      ['1', '4']
    );
    assert.deepStrictEqual(
      (await c.openStops('SOLUSDT')).map(o => [+o.triggerPrice, +o.qty]),
      [
        [90, 2],
        [90, 2]
      ]
    );
  });
  await test("Binance key guard: refuses withdrawals, transfers, margin, futures, no IP lock, or any switch it doesn't know", () => {
    const ok = {
        ipRestrict: true,
        createTime: 1,
        enableReading: true,
        enableSpotAndMarginTrading: true,
        enableWithdrawals: false,
        enableInternalTransfer: false,
        permitsUniversalTransfer: false,
        enableMargin: false,
        enableFutures: false,
        enableVanillaOptions: false,
        enablePortfolioMarginTrading: false
      },
      L = 'live';
    assert.strictEqual(keyCheck(ok, L), null);
    for (const k of [
      'enableWithdrawals',
      'enableInternalTransfer',
      'permitsUniversalTransfer',
      'enableMargin',
      'enableFutures',
      'enableVanillaOptions',
      'enablePortfolioMarginTrading',
      'somethingNew'
    ])
      assert(new RegExp('must never have.*' + k).test(keyCheck(Object.assign({}, ok, { [k]: true }), L)), k);
    assert(/IP address/.test(keyCheck(Object.assign({}, ok, { ipRestrict: false }), L)));
    assert(/read-only/.test(keyCheck(Object.assign({}, ok, { enableSpotAndMarginTrading: false }), L)));
    assert(/couldn't read/.test(keyCheck({}, L)));
    assert(/couldn't read/.test(keyCheck({ testnet: true }, L)), 'the practice shortcut must never work in live mode');
    assert(/couldn't read/.test(keyCheck(null, L)));
  });
  // ---- Binance refuses a stop-loss more than 20% below the price ----
  const WIDE = (safety = 60, status = 'buy') =>
      scanOf({
        picks: status === 'buy' ? [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.3, safety }] : [],
        coins: [{ sym: 'SOL', status, safety }]
      }),
    at = fx => (fx.stops.SOLUSDT || []).map(x => +x.triggerPrice);
  await test('far stops: a safety stop too far away goes to 19% below the price, and the check after trading agrees', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }),
      a = await run(WIDE(), fx, {});
    assert(a.r.done && fx.bal.SOL > 0, a.r.reason);
    assert.deepStrictEqual(at(fx), [81]);
    assert(!alarm(a.sent), alarm(a.sent));
    assert(/Stop-loss for SOL at \$81/.test(a.sent.join()), a.sent.join());
  });
  await test('far stops: at the limit it follows the price, not on every small move, and gives way to the rule once that is closer', async () => {
    const px = { BTC: 50000, SOL: 100 },
      fx = fakeAccount({ bal: { USDT: 0, BTC: 0.04, SOL: 5 }, px }),
      go = async (p, safety) => {
        px.SOL = p;
        const x = await run(WIDE(safety, 'in'), fx, {});
        assert(x.r.done && !alarm(x.sent), x.r.reason + alarm(x.sent));
        return at(fx);
      };
    assert.deepStrictEqual(await go(100, 60), [81]);
    assert.deepStrictEqual(await go(102, 60), [81], 'moved for 2%');
    assert.deepStrictEqual(await go(110, 60), [89.1]);
    assert.deepStrictEqual(await go(100, 60), [81]);
    assert.deepStrictEqual(await go(100, 88), [88], 'the rule is closer');
    assert.deepStrictEqual(await go(104, 89), [89]);
  });
  await test('far stops: the price jumps between the plan and the order', async () => {
    const px = { BTC: 50000, SOL: 100 },
      fx = twist(fakeAccount({ bal: { USDT: 2000 }, px }), (u, b, j) => {
        if (b && b.side === 'Buy' && b.symbol === 'SOLUSDT' && j) px.SOL = 109;
        return j;
      }),
      { sent } = await run(WIDE(), fx, {});
    assert.deepStrictEqual(at(fx), [88.29]);
    assert(!/Couldn't set/.test(sent.join()), sent.join());
    const p2 = { BTC: 50000, SOL: 100 },
      f2 = twist(fakeAccount({ bal: { USDT: 2000 }, px: p2 }), (u, b, j) => {
        if (b && b.side === 'Buy' && b.symbol === 'SOLUSDT' && j) p2.SOL = 96;
        return j;
      });
    await run(WIDE(), f2, {});
    assert.deepStrictEqual(at(f2), [77.76], 'a fall lowers it too');
  });
  // ---- the stop keeper (autotrade/keeper.js), every 5 minutes ----
  const { keeper } = require('./keeper');
  const { settings, settingsProblem, readState, writeState } = require('./run');
  const keep = async (fx, env = {}, o = {}) => {
    const sent = [],
      code = process.exitCode,
      r = await keeper({
        env: Object.assign({ AUTOTRADE: 'live', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' }, env),
        fetchFn: o.fetch || asBinance(fx),
        send: async t => sent.push(t),
        updates: async () => o.updates || [],
        wait: async () => {},
        now: o.now || NOW + 36e5,
        stateFile: fx.stateFile
      });
    process.exitCode = code;
    return { r, sent };
  };
  const held = (rule = 60, o = {}) => {
    const px = { BTC: 50000, SOL: 100 },
      fx = fakeAccount(Object.assign({ bal: { USDT: 0, BTC: 0.04, SOL: 5 }, px, key: KEY }, o));
    fx.px = px;
    fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: '5' }];
    fs.writeFileSync(fx.stateFile, JSON.stringify({ guard: { SOL: { rule, low: 0.8, qty: 5 } } }));
    return fx;
  };
  // ---- a coin just bought must never be left without a stop-loss, whatever goes wrong next ----
  const buySol = () => ({
    scan: scanOf({
      picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.2, safety: 75 }],
      coins: [{ sym: 'SOL', status: 'buy', safety: 75 }]
    }),
    fx: fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, key: KEY })
  });
  // a morning run where Binance goes wrong once SOL has been bought: trouble(url) returns true for each request that fails
  const troubled = async ({ scan, fx }, trouble, { hang = false, ms = 0 } = {}) => {
    const good = asBinance(fx),
      sent = [],
      code = process.exitCode;
    let bought = false;
    fs.writeFileSync(file, JSON.stringify(scan));
    const going = main({
      env: { AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' },
      fetchFn: async (url, opt) => {
        if (bought && trouble(url)) {
          if (hang) return new Promise(() => {}); // the program was killed: nothing after this ever runs
          throw new Error('fetch failed');
        }
        const r = await good(url, opt);
        if (/symbol=SOLUSDT&side=BUY&type=MARKET/.test(url)) bought = true;
        return r;
      },
      send: async t => sent.push(t),
      wait: async () => {},
      updates: async () => [],
      now: NOW,
      scanFile: file,
      stateFile: fx.stateFile
    });
    const r = await (ms ? Promise.race([going, new Promise(done => setTimeout(done, ms))]) : going);
    process.exitCode = code;
    assert(bought && fx.bal.SOL > 0, 'SOL was not bought, so this tests nothing');
    return { r, sent };
  };
  const solSafe = fx => {
    const s = fx.stops.SOLUSDT || [];
    assert(s.length === 1 && +s[0].triggerPrice === 81 && +s[0].qty >= fx.bal.SOL * 0.98, JSON.stringify(fx.stops));
  };
  await test('just bought: if reading the account fails once, the stop-loss still goes on in the same run', async () => {
    const t = buySol();
    let left = 1;
    const { r } = await troubled(t, u => /\/account\?/.test(u) && t.fx.bal.BTC > 0 && left-- > 0);
    assert(r.done, r.reason);
    solSafe(t.fx);
  });
  await test('just bought: if the account stays unreadable, Telegram says what was bought, and the stop keeper puts the stop-loss on', async () => {
    const t = buySol();
    const { r, sent } = await troubled(t, u => /\/account\?/.test(u) && t.fx.bal.BTC > 0);
    assert(!r.done && !(t.fx.stops.SOLUSDT || []).length);
    assert(!/No orders placed/.test(sent.join()), sent.join());
    assert(/Bought SOL/.test(sent.join()) && /stop-loss/.test(sent.join()), sent.join());
    const k = await keep(t.fx);
    assert(k.r.done && /SOL had no full stop-loss on Binance. Put back/.test(k.sent.join()), k.sent.join());
    solSafe(t.fx);
    t.fx.stops.SOLUSDT = [];
    t.fx.bal.SOL = 0; // the stop is hit later that day
    assert(/SOL is no longer in the account/.test((await keep(t.fx)).sent.join()), 'the sale was not reported');
  });
  await test('just bought: if the bot is killed straight after the order, the stop keeper puts the stop-loss on', async () => {
    const t = buySol();
    await troubled(t, () => true, { hang: true, ms: 200 });
    assert(!(t.fx.stops.SOLUSDT || []).length);
    assert((await keep(t.fx)).r.done);
    solSafe(t.fx);
    assert(st0(t.fx).picks.includes('SOL'), 'the bot forgot that it bought SOL');
  });
  await test('just bought: if the stop-loss is refused and the account then unreadable, the stop keeper still knows the coin', async () => {
    const t = buySol();
    let tried = false;
    const { r } = await troubled(t, u => {
      if (/type=STOP_LOSS/.test(u)) return (tried = true);
      return tried && /\/account\?/.test(u);
    });
    assert(tried && r, 'no stop-loss was tried');
    assert((await keep(t.fx)).r.done);
    solSafe(t.fx);
  });
  await test('a planned buy that never happened leaves the stop keeper nothing to do', async () => {
    const t = buySol();
    fs.writeFileSync(t.fx.stateFile, JSON.stringify({ picks: ['SOL'], guard: { SOL: { rule: 75, low: 0.8, tick: 0.01 } } }));
    const k = await keep(t.fx);
    assert(k.r.done && !k.sent.length && !(t.fx.stops.SOLUSDT || []).length, JSON.stringify(k));
  });
  // ---- faults found in the review of 1 Jan 2027 ----
  // one bot run with a fetch of the test's own: around(url, go) may throw, or call go() for the pretend Binance's answer
  const runWith = async (scan, fx, around, env = {}) => {
    const good = asBinance(fx),
      sent = [],
      code = process.exitCode;
    fs.writeFileSync(file, JSON.stringify(scan));
    const r = await main({
      env: Object.assign({ AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' }, env),
      fetchFn: (url, opt) => around(url, () => good(url, opt)),
      send: async t => sent.push(t),
      wait: async () => {},
      updates: async () => [],
      now: NOW,
      scanFile: file,
      stateFile: fx.stateFile
    });
    process.exitCode = code;
    return { r, sent };
  };
  await test('an order whose reply times out is looked up, never sent again', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    let sends = 0;
    const { r } = await runWith(scanOf(), fx, async (url, go) => {
      const a = await go();
      if (!/side=BUY/.test(url)) return a;
      sends++;
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError', code: 23 }); // as Node gives it
    }, { AT_MAX_ORDER_USD: '500' });
    assert(r.done, r.reason);
    assert.strictEqual(sends, 4, 'four orders of $500, each sent once');
  });
  await test('a price that fails to load is tried again, and if it stays away nothing is traded and the circuit breaker is not fooled', async () => {
    const s = scanOf({ coins: [{ sym: 'SOL', status: 'in', safety: 75 }] }),
      account = () => {
        const fx = fakeAccount({ bal: { USDT: 0, BTC: 0.0248, SOL: 7.6 }, px: { BTC: 50000, SOL: 100 } });
        fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: '7.6' }];
        fs.writeFileSync(fx.stateFile, JSON.stringify({ lastValue: 2000, picks: ['SOL'], guard: { SOL: { rule: 75, qty: 7.6 } } }));
        return fx;
      };
    for (const failures of [1, 99]) {
      const fx = account();
      let left = failures;
      const { r, sent } = await runWith(s, fx, async (url, go) => {
        if (/ticker\/price\?symbol=SOL/.test(url) && left-- > 0) throw new Error('fetch failed');
        return go();
      });
      assert(!st0(fx).paused, 'the circuit breaker was fooled');
      assert.strictEqual(r.done, failures === 1, r.reason);
      assert(st0(fx).guard.SOL && fx.stops.SOLUSDT.length === 1 && fx.bal.SOL === 7.6);
      if (failures > 1) assert(/SOL couldn't be read/.test(sent.join()) && /No orders placed/.test(sent.join()), sent.join());
    }
  });
  await test('paused: a missing stop-loss is put back, but nothing is sold and no stop is moved', async () => {
    const pause = fx => fs.writeFileSync(fx.stateFile, JSON.stringify(Object.assign(st0(fx), { paused: 'you sent /stop' })));
    const a = held(60);
    pause(a);
    a.stops.SOLUSDT = [];
    const x = await keep(a);
    assert.deepStrictEqual(at(a), [81]);
    assert(/Put back/.test(x.sent.join()) && x.r.reason === 'paused' && st0(a).paused);
    const b = held(60);
    pause(b);
    b.px.SOL = 90;
    await keep(b);
    assert.deepStrictEqual(at(b), [81], 'the stop was moved');
    const c = held(60);
    pause(c);
    c.stops.SOLUSDT = [];
    c.px.SOL = 50;
    const y = await keep(c);
    assert(c.bal.SOL === 5 && /NO stop-loss/.test(y.sent.join()), 'below the stop: tell, never sell: ' + y.sent.join());
  });
  await test('settings: a typing mistake in AUTOTRADE is reported once a day and fails the run, so the "still here" ping stops', async () => {
    const fx = held(),
      code = process.exitCode;
    process.exitCode = 0;
    const a = await run(scanOf(), fx, { AUTOTRADE: 'liev' }),
      failed = process.exitCode;
    const b = await keep(fx, { AUTOTRADE: 'liev' }, { now: NOW });
    process.exitCode = code;
    assert.strictEqual(failed, 1);
    assert(a.sent.length === 1 && /AUTOTRADE=liev/.test(a.sent[0]) && b.sent.length === 0 && !b.r.done, JSON.stringify([a, b]));
    assert(st0(fx).guard.SOL && fx.calls.length === 0);
    assert.strictEqual(require('./run').modeOf({ AUTOTRADE: ' Live ' }), 'live');
  });
  await test("the money cap: Bitcoin the bot didn't buy is never sold, and its own Bitcoin may grow past the cap", async () => {
    const cap = { AT_CAP_USD: '500' },
      fx = fakeAccount({ bal: { USDT: 100, BTC: 0.1 }, px: { BTC: 50000 } });
    const a = await run(scanOf(), fx, cap);
    assert(!a.r.done && fx.bal.BTC === 0.1 && /AT_CAP_USD/.test(a.sent.join()), JSON.stringify(a));
    const px = { BTC: 50000 },
      f2 = fakeAccount({ bal: { USDT: 500 }, px });
    assert((await run(scanOf(), f2, cap)).r.done);
    px.BTC = 65000; // it grew by itself: the bot trims it to the cap, as before
    const c = await run(scanOf({ market: { btcPx: 65000 } }), f2, cap);
    assert(c.r.done && f2.bal.BTC * px.BTC < 510, c.r.reason);
    f2.bal.BTC += 0.1; // you move your own Bitcoin in
    const d = await run(scanOf({ market: { btcPx: 65000 } }), f2, cap);
    assert(!d.r.done && f2.bal.BTC > 0.1, 'your own Bitcoin was sold');
  });
  await test("AT_SCOPE=core with a pick still held: it keeps its stop-loss and is sold on its exit; other coins and new picks aren't touched", async () => {
    const go = async status => {
      const fx = fakeAccount({ bal: { USDT: 1000, SOL: 5, ETH: 1 }, px: { BTC: 50000, SOL: 100, ETH: 3000 } });
      fs.writeFileSync(fx.stateFile, JSON.stringify({ picks: ['SOL'], guard: { SOL: { rule: 75, qty: 5 } } }));
      const x = await run(
        scanOf({
          coins: [{ sym: 'SOL', status, safety: 75 }, { sym: 'ETH', status: 'sell' }, { sym: 'WLFI', status: 'buy', safety: 0.1 }],
          picks: [{ sym: 'WLFI', type: 'buy', entry: 0.15, risk: 0.2, safety: 0.1 }]
        }),
        fx,
        { AT_SCOPE: 'core' }
      );
      assert(x.r.done, x.r.reason);
      assert(fx.bal.ETH === 1 && !fx.bal.WLFI && !/CHECK/.test(x.sent.join()), x.sent.join());
      return { fx, x };
    };
    const a = await go('in');
    assert(a.fx.bal.SOL === 5 && a.fx.stops.SOLUSDT.length === 1 && st0(a.fx).guard.SOL && /AT_SCOPE is core/.test(a.x.sent.join()));
    assert(!((await go('sell')).fx.bal.SOL > 1e-6), 'the exit was missed');
  });
  await test("a pick Binance refuses doesn't keep the bot out of Bitcoin; an order it didn't confirm still stops the buying", async () => {
    const t = buySol(),
      fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, fail: b => b.symbol === 'SOLUSDT' });
    const a = await run(t.scan, fx);
    process.exitCode = 0;
    assert(!a.r.done && fx.bal.BTC > 0.03 && /Order failed: buy SOL/.test(a.sent.join()), a.sent.join());
    const f2 = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, lost: b => b.symbol === 'SOLUSDT' && 'silent' });
    const b = await run(t.scan, f2);
    process.exitCode = 0;
    assert(!(f2.bal.BTC > 0) && /didn't confirm/.test(b.sent.join()), b.sent.join());
  });
  await test('a full disk: /stop is not forgotten, and nothing is traded while the memory file cannot be saved', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } }),
      open = fs.openSync;
    writeState(fx.stateFile, { picks: [] });
    fs.openSync = () => {
      throw new Error('ENOSPC: no space left on device');
    };
    try {
      const a = await run(scanOf(), fx);
      assert(!a.r.done && fx.bal.USDT === 2000 && /can't be saved/.test(a.sent.join()), a.sent.join());
      await keep(fx, {}, { updates: [msg(1, '/stop')] });
    } finally {
      fs.openSync = open;
    }
    const b = await run(scanOf(), fx); // the disk has room again, and Telegram no longer has the message
    process.exitCode = 0;
    assert(!b.r.done && /paused/.test(b.r.reason) && fx.bal.USDT === 2000, b.r.reason);
  });
  await test("the money cap: after a crash, /resume, /sellall or a move from practice to live, the bot still knows whose Bitcoin it is", async () => {
    const cap = { AT_CAP_USD: '500' },
      grown = memory => {
        const fx = fakeAccount({ bal: { USDT: 100, BTC: 0.0099 }, px: { BTC: 65000 } }); // $643: over the cap by growth
        fs.writeFileSync(fx.stateFile, JSON.stringify(memory));
        return fx;
      },
      scan = scanOf({ market: { btcPx: 65000 } });
    const own = [
      { guard: {}, mode: 'testnet', lastValue: 500 }, // the last run was cut short
      { guard: {}, lastValue: null }, // a memory from before this check, just after /resume
      { guard: {}, mode: 'testnet', btc: 0.0099, lastValue: null }
    ];
    for (const m of own) assert((await run(scan, grown(m), cap)).r.done, JSON.stringify(m));
    const yours = [
      {}, // the first run ever
      { lastValue: null }, // the first run ever, after a /resume
      { guard: {}, mode: 'testnet', btc: 0, lastValue: null }, // after /sellall
      { guard: {}, mode: 'live', btc: 1, lastValue: 500 } // the other exchange
    ];
    for (const m of yours) {
      const fx = grown(m),
        x = await run(scan, fx, cap);
      assert(!x.r.done && fx.bal.BTC === 0.0099, JSON.stringify(m));
    }
  });
  await test("big sales: no single order is ever above Binance's largest for that coin", () => {
    const { applyLimits, DEFAULTS } = require('./plan');
    const inst = { C98: { basePrecision: 1, minQty: 1, minAmt: 5, maxQty: 1000 } },
      o = applyLimits({ type: 'sell', symbol: 'C98', qty: 5003 }, inst, { C98: 0.02 }, DEFAULTS);
    assert(o.slice + o.least <= 1000 && o.slice > 0, JSON.stringify(o));
  });
  // ---- /sellall, the emergency button (run.js) ----
  const tell = (text, id = 1, ageMin = 1, from = 42) => {
      const u = msg(id, text, 42, from);
      u.message.date = (NOW + 36e5) / 1000 - ageMin * 60;
      return u;
    },
    both = (o = {}) => [tell('/sellall', 1, o.age), tell('/sellall yes', 2, o.age)],
    gone = fx => (fx.bal.BTC || 0) * 50000 < 1 && (fx.bal.SOL || 0) * 100 < 1;
  await test('/sellall: explains itself first, and only a fresh "yes" from you sells', async () => {
    for (const u of [
      tell('/sellall'),
      tell('/sellall yes', 1, 45),
      tell('/sellall yes', 1, 1, 7),
      tell('/sellall no'),
      Object.assign(tell('/sellall yes'), {
        message: { chat: { id: 9 }, from: { id: 9 }, text: '/sellall yes', date: (NOW + 36e5) / 1000 }
      })
    ]) {
      const fx = held();
      fs.writeFileSync(fx.stateFile, JSON.stringify(Object.assign(st0(fx), { asked: NOW + 35e5 }))); // the question was just asked
      const { sent } = await keep(fx, {}, { updates: [u] });
      assert(
        fx.bal.BTC === 0.04 && fx.bal.SOL === 5 && at(fx).length === 1 && !st0(fx).paused,
        u.message.text + ' must not sell'
      );
      assert(!/Sold/.test(sent.join()), sent.join());
    }
    const a = await keep(held(), {}, { updates: [tell('/sellall')] }),
      b = await keep(held(), {}, { updates: [tell('/sellall yes', 1, 45)] });
    assert(
      /ARE YOU SURE/.test(a.sent[0]) &&
        /tap \/sellallyes within 30 minutes/.test(a.sent[0]) &&
        /Not for: a price drop/.test(a.sent[0]),
      a.sent.join()
    );
    assert(/nothing was sold/.test(b.sent[0]), b.sent.join());
  });
  await test('/sellall: takes two messages. "yes" alone only asks, and a "yes" long after the question asks again', async () => {
    const fx = held(),
      t0 = NOW + 36e5,
      step = (text, id, min) => {
        const now = t0 + min * 60000,
          u = msg(id, text);
        u.message.date = now / 1000 - 60;
        return keep(fx, {}, { updates: [u], now });
      };
    let r = await step('/sellall yes', 1, 0);
    assert(/ARE YOU SURE/.test(r.sent[0]) && fx.bal.SOL === 5, '"yes" alone must only ask');
    r = await step('/sellall yes', 2, 31);
    assert(/ARE YOU SURE/.test(r.sent[0]) && fx.bal.SOL === 5, 'the question was too long ago');
    r = await step('/sellall yes', 3, 40);
    assert(r.r.done && gone(fx), 'the second step must sell: ' + JSON.stringify(r));
    assert(st0(fx).asked == null, 'one question, one sale');
  });
  await test('/sellall: every way of writing the confirmation counts, and nothing else does', async () => {
    const read = t => require('./guard').commands([tell(t)], '42', undefined, NOW + 36e5)[0];
    for (const t of [
      '/sellallyes',
      '/sellall yes',
      '/sellall yes .',
      '/SellAll  YES',
      '/sellallyes.',
      '/sellall@PayZoneBot yes',
      '/sellallyes@PayZoneBot'
    ])
      assert.strictEqual(read(t), 'sellall yes', t);
    for (const t of ['/sellall', '/sellall no', '/sellall@PayZoneBot', '/sellall yesterday'])
      assert.strictEqual(read(t), 'sellall', t);
    for (const t of ['yes', 'sellall yes', '/sellallyesterday', 'please /sellallyes'])
      assert(read(t) !== 'sellall yes', t);
    const fx = held(),
      { r } = await keep(fx, {}, { updates: [tell('/sellall'), tell('/sellallyes', 2)] });
    assert(r.done && gone(fx), 'one tap must sell');
  });
  await test('/sellall yes: Bitcoin and every pick go to USDT, their stops are cancelled, and nothing is bought until /resume', async () => {
    const fx = held(),
      a = await keep(fx, {}, { updates: both() });
    assert(a.r.done && gone(fx) && !at(fx).length && fx.bal.USDT > 2490, JSON.stringify([a.r, fx.bal]));
    assert(/is finished/.test(a.sent.at(-1)), a.sent.join());
    const s = st0(fx);
    assert(s.paused && !s.sellAll && !s.picks.length && !Object.keys(s.guard).length, JSON.stringify(s));
    fx.calls.length = 0;
    const b = await run(PICK, fx, {});
    assert(!b.r.done && /paused/.test(b.r.reason) && gone(fx), 'it must stay out: ' + b.r.reason);
    const c = await run(PICK, fx, {}, NOW, [msg(3, '/resume')]);
    assert(c.r.done && fx.bal.SOL > 0, 'it must trade again after /resume: ' + c.r.reason);
  });
  await test("/sellall yes: also works from the morning run, without a scan, and leaves a coin that is not the bot's alone", async () => {
    const fx = fakeAccount({
      bal: { USDT: 10, BTC: 0.04, SOL: 5, XYZ: 50 },
      px: { BTC: 50000, SOL: 100, XYZ: 1 },
      key: KEY,
      anyCoin: true
    });
    fs.writeFileSync(fx.stateFile, JSON.stringify({ picks: ['SOL'] }));
    const us = both();
    us.forEach(u => {
      u.message.date = NOW / 1000 - 60;
    });
    const { r } = await run(null, fx, {}, NOW, us);
    assert(r.done && gone(fx) && fx.bal.XYZ === 50, JSON.stringify([r, fx.bal]));
  });
  await test('/sellall yes: a sale that fails is tried again every 5 minutes, the stop goes back on meanwhile, and only one warning is sent', async () => {
    let broken = true;
    const fx = held(60, { fail: b => broken && b.symbol === 'SOLUSDT' && b.side === 'Sell' && !b.orderFilter }),
      a = await keep(fx, {}, { updates: both() });
    assert(
      !a.r.done && fx.bal.BTC * 50000 < 1 && fx.bal.SOL === 5 && at(fx).length === 1 && st0(fx).sellAll,
      JSON.stringify([a.r, fx.bal, at(fx)])
    );
    assert(/isn't finished/.test(a.sent.join()), a.sent.join());
    const b = await keep(fx);
    assert(!b.r.done && !/isn't finished/.test(b.sent.join()), 'warned twice: ' + b.sent.join());
    broken = false;
    const c = await keep(fx);
    assert(
      c.r.done && gone(fx) && !at(fx).length && /is finished/.test(c.sent.join()),
      JSON.stringify([c.r, fx.bal, c.sent])
    );
  });
  await test('/sellall yes: survives Binance being down, and /resume calls it off', async () => {
    let saved;
    const fx = held(),
      down = async () => {
        saved = st0(fx).sellAll;
        throw new Error('fetch failed');
      },
      a = await keep(fx, {}, { updates: both(), fetch: down });
    assert(saved, 'a crash halfway would forget the command');
    assert(!a.r.done && st0(fx).sellAll && fx.bal.SOL === 5, JSON.stringify(a.r));
    const g = held();
    fs.writeFileSync(g.stateFile, fs.readFileSync(fx.stateFile));
    const b = await keep(g);
    assert(b.r.done && gone(g), 'not picked up again');
    const c = await keep(fx, {}, { updates: [msg(3, '/resume')] });
    assert(!st0(fx).sellAll && !st0(fx).paused && fx.bal.SOL === 5, JSON.stringify(c.r));
  });
  await test('/sellall yes in check-only mode: says what it would sell, sells nothing, and is answered within 5 minutes', async () => {
    const fx = held(),
      { r, sent } = await keep(fx, { AUTOTRADE: 'check' }, { updates: both() });
    assert(r.done && fx.bal.BTC === 0.04 && fx.bal.SOL === 5 && at(fx).length === 1, JSON.stringify(fx.bal));
    assert(/nothing was sold\. It would sell: .*0\.04 BTC/.test(sent[1]) && /5 SOL/.test(sent[1]), sent.join());
    assert(st0(fx).paused && !st0(fx).sellAll);
    const b = await keep(fx, { AUTOTRADE: 'check' }, { updates: [msg(3, '/status')] });
    assert(/Paused/.test(b.sent[0]), b.sent.join());
  });
  await test('a crumb left over from an earlier sale does not stop the same coin from being bought again', async () => {
    const t = buySol(),
      fx = fakeAccount({ bal: { USDT: 2000, SOL: 0.0005 }, px: { BTC: 50000, SOL: 100 } }),
      a = await run(t.scan, fx);
    assert(a.r.done && Math.abs(fx.bal.SOL * 100 - 100) < 2 && at(fx).length === 1, JSON.stringify(fx.bal));
    const thin = fakeAccount({ bal: { USDT: 2000, SOL: 0.0005 }, px: { BTC: 50000, SOL: 100 } });
    thin.turnover = { SOL: 1000 };
    await run(t.scan, thin);
    assert(thin.bal.SOL === 0.0005, 'a thinly traded coin is still refused');
  });
  // ---- /withdraw: money made ready for you to take out (run.js) ----
  const LATER = NOW + 36e5,
    wsay = (text, id, now = LATER, ageMin = 1, from = 42) => {
      const u = msg(id, text, 42, from);
      u.message.date = now / 1000 - ageMin * 60;
      return u;
    },
    big = (bal, o = {}) => {
      const px = { BTC: 50000, SOL: 100 },
        fx = fakeAccount(Object.assign({ bal: Object.assign({}, bal), px, key: KEY }, o));
      fx.px = px;
      if (bal.SOL) fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: String(bal.SOL) }];
      const worth = (bal.USDT || 0) + (bal.BTC || 0) * 50000 + (bal.SOL || 0) * 100;
      fs.writeFileSync(
        fx.stateFile,
        JSON.stringify(
          Object.assign(
            { mode: 'testnet', btc: bal.BTC || 0, lastValue: worth },
            bal.SOL ? { picks: ['SOL'], guard: { SOL: { rule: 75, low: 0.8, qty: bal.SOL } } } : {}
          )
        )
      );
      let id = 100;
      fx.tell = (text, o = {}) =>
        keep(fx, Object.assign({ AUTOTRADE: 'testnet' }, o.env), Object.assign({ updates: text ? [wsay(text, ++id, o.now, o.age, o.from)] : [] }, o));
      fx.ask = async amount => [await fx.tell('/withdraw ' + amount), await fx.tell('/withdrawyes')];
      return fx;
    },
    sells = fx => fx.calls.filter(c => c.p === '/v5/order/create' && c.body.side === 'Sell' && !c.body.orderFilter),
    buysOf = fx => fx.calls.filter(c => c.p === '/v5/order/create' && c.body.side === 'Buy'),
    SOLIN = (o = {}) => scanOf(Object.assign({ market: { coreUp: true, coreShare: 0.8 }, coins: [{ sym: 'SOL', status: 'in', safety: 75 }] }, o)),
    FIFTY = { USDT: 9000, BTC: 0.72, SOL: 50 }; // $50,000
  await test('/withdraw: every way of writing it is understood, and an unclear amount is never guessed at', async () => {
    const read = (t, age = 1, from = 42) => require('./guard').commands([wsay(t, 1, LATER, age, from)], '42', undefined, LATER)[0];
    for (const [t, want] of [
      ['/withdraw 25000', 'withdraw 25000'], ['/withdraw 25,000', 'withdraw 25000'], ['/withdraw $25,000.50', 'withdraw 25000.5'],
      ['/withdraw 25k', 'withdraw 25000'], ['/Withdraw 500 USDT', 'withdraw 500'], ['/withdrawal 500', 'withdraw 500'],
      ['/withdraw 50%', 'withdraw 50%'], ['/withdraw 50 %', 'withdraw 50%'], ['/withdraw@PayZoneBot 500.', 'withdraw 500'],
      ['/withdraw', 'withdraw'], ['/withdrawyes', 'withdraw yes'], ['/withdraw yes', 'withdraw yes'], ['/withdrawyes@PayZoneBot', 'withdraw yes'],
      ['/withdrawcancel', 'withdraw cancel'], ['/withdraw cancel.', 'withdraw cancel'],
      ['/withdraw 25.000', 'withdraw ?'], ['/withdraw 25,5', 'withdraw ?'], ['/withdraw -5', 'withdraw ?'], ['/withdraw 0', 'withdraw ?'],
      ['/withdraw 101%', 'withdraw ?'], ['/withdraw 500 aud', 'withdraw ?'], ['/withdraw all', 'withdraw ?'], ['/withdraw 1e9', 'withdraw ?'],
      ['/withdraw 10 20', 'withdraw ?'], ['/withdrawyesterday', 'withdraw ?'], ['withdraw 500', 'unknown'], ['please /withdraw 500', 'unknown'],
      // small slips that used to be met with silence
      ['/withdraw50%', 'withdraw 50%'], ['/withdraw$500', 'withdraw 500'], ['/ withdraw 50%', 'withdraw 50%'], ['`/withdraw 50%`', 'withdraw 50%'],
      ['\u200e“/withdraw 50%”', 'withdraw 50%'], ['/withdrawl 50%', 'withdraw ?'], ['/withdraw .50', 'withdraw ?'], ['/withdraw.50', 'withdraw ?'],
      ['/withdraw. 500', 'withdraw 500'], ['/withdrawyes5', 'withdraw ?'], ['/ withdrawyes', 'unknown'], ['`/withdrawyes`', 'unknown']
    ])
      assert.strictEqual(read(t), want, t);
    assert.strictEqual(read('/withdrawyes', 45), 'withdraw late');
    assert.strictEqual(read('/withdraw 500', 1, 7), undefined, 'someone else in the chat');
  });
  await test('/withdraw 50%: says what it would do, sells only after the yes, and only the Bitcoin it needs', async () => {
    const fx = big(FIFTY),
      a = await fx.tell('/withdraw 50%');
    assert(/WITHDRAW \$25,000/.test(a.sent[0]) && /sell about \$16,000 of Bitcoin/.test(a.sent[0]) && /carries on with about \$25,000/.test(a.sent[0]), a.sent.join());
    assert(!sells(fx).length && !st0(fx).wd, 'sold before the yes');
    const b = await fx.tell('/withdrawyes');
    assert(/\$25,000 is ready to withdraw/.test(b.sent.join()), b.sent.join());
    assert(fx.bal.USDT >= 25000 && fx.bal.USDT < 25100 && fx.bal.SOL === 50 && at(fx)[0] === 81, JSON.stringify(fx.bal));
    assert(sells(fx).every(c => c.body.symbol === 'BTCUSDT' && +c.body.qty * 50000 <= 10001), 'orders are split');
    const n = sells(fx).length,
      c = await fx.tell('/withdrawyes');
    assert(sells(fx).length === n && /set aside/.test(c.sent[0]), 'a second tap must not sell again');
  });
  await test('/withdraw: the whole way through. No breaker, no /resume, and the bot goes on with the smaller account', async () => {
    const fx = big(FIFTY);
    await fx.ask('25000');
    const a = await run(SOLIN(), fx); // the next morning, money not taken out yet
    assert(a.r.done && fx.bal.USDT >= 24999 && !st0(fx).paused, a.r.reason + JSON.stringify(fx.bal));
    assert(Math.abs(fx.bal.BTC * 50000 - 16000) < 1300, 'Bitcoin fits the smaller account: ' + fx.bal.BTC * 50000);
    assert(!/CHECK(?!: the 5-minute)/.test(a.sent.join()), a.sent.join());
    fx.bal.USDT -= 25000;
    const b = await fx.tell();
    assert(/\$25,000 has left .* complete/.test(b.sent.join()) && !st0(fx).wd, b.sent.join());
    const c = await run(SOLIN(), fx);
    assert(c.r.done && !st0(fx).paused && Math.abs(st0(fx).lastValue - 25000) < 200, c.r.reason);
    assert(!/CHECK(?!: the 5-minute)|fell/.test(c.sent.join()), c.sent.join());
  });
  await test('/withdraw: taken out just before the morning run, which then sees it by itself', async () => {
    const fx = big(FIFTY);
    await fx.ask('25000');
    fx.bal.USDT -= 25000;
    const a = await run(SOLIN(), fx);
    assert(a.r.done && /complete/.test(a.sent.join()) && !st0(fx).paused, a.r.reason);
  });
  await test('/withdraw with the market light off: nothing to sell, and it is noticed although plenty of cash stays', async () => {
    const fx = big({ USDT: 50000 }),
      off = scanOf({ market: { coreUp: false } });
    const [a, b] = await fx.ask('20000');
    assert(/already there/.test(a.sent[0]) && /is ready/.test(b.sent[0]) && !sells(fx).length, a.sent + b.sent);
    await run(off, fx); // the morning run must not forget what it last saw
    fx.bal.USDT -= 20000;
    const c = await run(off, fx);
    assert(c.r.done && /complete/.test(c.sent.join()) && !st0(fx).wd && !st0(fx).paused, c.sent.join());
  });
  await test('/withdraw: the market turns green while the money waits, and not a cent of it is spent', async () => {
    const fx = big({ USDT: 50000 });
    await fx.ask('30000');
    const t = buySol(),
      a = await run(t.scan, fx);
    assert(a.r.done && buysOf(fx).length && fx.bal.USDT >= 30000 && fx.bal.BTC * 50000 > 15000, JSON.stringify(fx.bal));
    fx.bal.USDT -= 30000;
    const b = await fx.tell();
    assert(/complete/.test(b.sent.join()), 'not noticed after the trades: ' + b.sent.join());
    assert((await run(t.scan, fx)).r.done && !st0(fx).paused);
  });
  await test('/withdraw: a failed Bitcoin sale in the morning run never lets a new pick eat the money set aside', async () => {
    const fx = big({ USDT: 10000, BTC: 0.8 }, { fail: b => b.symbol === 'BTCUSDT' && b.side === 'Sell' });
    await fx.ask('10000');
    const a = await run(buySol().scan, fx);
    process.exitCode = 0;
    assert(fx.bal.USDT >= 9999.99, 'spent: ' + fx.bal.USDT + a.sent.join());
  });
  await test('/withdraw: a real crash still trips the breaker, and so does money beyond the planned amount', async () => {
    const fx = big(FIFTY);
    await fx.ask('25000');
    await run(SOLIN(), fx);
    fx.bal.USDT -= 25000;
    await fx.tell();
    fx.px.BTC = 20000;
    fx.px.SOL = 45;
    const a = await run(SOLIN({ market: { coreUp: true, coreShare: 0.8, btcPx: 20000 } }), fx);
    assert(!a.r.done && st0(fx).paused === 'circuit breaker', a.r.reason);
    const g = big({ USDT: 50000 });
    await g.ask('5000');
    g.bal.USDT -= 30000;
    const b = await g.tell();
    assert(/\$25,000 more than planned/.test(b.sent.join()), b.sent.join());
    const c = await run(scanOf({ market: { coreUp: false } }), g);
    assert(!c.r.done && st0(g).paused === 'circuit breaker', 'only the planned amount is excused');
  });
  await test('/withdraw: taken out in parts (a small test first), then the rest', async () => {
    const fx = big({ USDT: 50000 });
    await fx.ask('20000');
    fx.bal.USDT -= 50;
    const a = await fx.tell();
    assert(/\$50 has left .*\$19,950 is still set aside/.test(a.sent.join()), a.sent.join());
    assert(!(await fx.tell()).sent.length, 'said twice');
    fx.bal.USDT -= 19950;
    assert(/complete/.test((await fx.tell()).sent.join()));
    assert.strictEqual(st0(fx).lastValue, 30000);
  });
  await test('/withdraw: changed to Australian dollars first. Neither step looks like a loss', async () => {
    const fx = big({ USDT: 50000 }, { anyCoin: true }),
      off = scanOf({ market: { coreUp: false } });
    fx.px.AUD = 0.65;
    await fx.ask('25000');
    fx.bal.USDT -= 25000;
    fx.bal.AUD = 25000 / 0.65;
    assert(/complete/.test((await fx.tell()).sent.join()));
    assert((await run(off, fx)).r.done);
    fx.bal.AUD = 0;
    const a = await run(off, fx);
    assert(a.r.done && !st0(fx).paused, a.r.reason);
  });
  await test('/withdraw: too much, too little, unclear or none at all gets an answer and changes nothing', async () => {
    const fx = big({ USDT: 1000, BTC: 0.02, SOL: 50 });
    for (const [t, re] of [
      ['/withdraw 5000', /The most right now is \$1,990.*\$5,000 is in coin picks.*\/sellall/s],
      ['/withdraw 5', /too small/],
      ['/withdraw 25.000', /couldn't read that amount/],
      ['/withdraw', /for example \/withdraw 500/],
      ['/withdrawyes', /no withdrawal to confirm/],
      ['/withdrawcancel', /no withdrawal to cancel/]
    ]) {
      const { sent } = await fx.tell(t);
      assert(sent.length === 1 && re.test(sent[0]), t + ': ' + sent.join());
      assert(!st0(fx).wd && !st0(fx).wdAsk && !sells(fx).length, t);
    }
  });
  await test('/withdraw: a yes counts only for an answer you have seen, and only for 30 minutes', async () => {
    const fx = big(FIFTY);
    await keep(fx, { AUTOTRADE: 'testnet' }, { updates: [wsay('/withdraw 25000', 1), wsay('/withdrawyes', 2)] });
    assert(!st0(fx).wd && !sells(fx).length, 'both at once: the amount was never shown');
    const a = await fx.tell('/withdrawyes', { now: LATER + 31 * 60000 });
    assert(/more than 30 minutes ago/.test(a.sent[0]) && !st0(fx).wd && !sells(fx).length, a.sent.join());
    await fx.tell('/withdraw 25000');
    const b = await fx.tell('/withdrawyes', { age: 45 });
    assert(/nothing was done/.test(b.sent[0]) && !sells(fx).length, b.sent.join());
    const c = await fx.tell('/withdrawyes', { from: 7 });
    assert(!c.sent.length && !sells(fx).length, 'someone else said yes');
  });
  await test('/withdrawcancel: the money goes back to work the next morning', async () => {
    const fx = big({ USDT: 50000 });
    await fx.ask('30000');
    assert(/cancelled/.test((await fx.tell('/withdrawcancel')).sent[0]) && !st0(fx).wd);
    await run(scanOf(), fx);
    assert(fx.bal.BTC * 50000 > 49000, JSON.stringify(fx.bal));
  });
  await test('/withdrawcancel after the money already left, while Binance could not be reached: still not taken for a loss', async () => {
    const fx = big({ USDT: 50000 }),
      down = async () => { throw new Error('fetch failed'); };
    await fx.ask('25000');
    fx.bal.USDT -= 25000;
    const a = await fx.tell('/withdrawcancel', { fetch: down });
    assert(a.sent.length === 1 && /cancelled/.test(a.sent[0]), a.sent.join());
    assert(/WITHDRAW \$5,000/.test((await fx.tell('/withdraw 5000')).sent[0]), 'a new one is answered straight away');
    await run(scanOf({ market: { coreUp: false } }), fx);
    assert(!st0(fx).paused && !st0(fx).wd, JSON.stringify(st0(fx)));
  });
  await test('/withdraw: a morning run cut short after buying is not mistaken for money that left', async () => {
    const fx = big({ USDT: 50000 });
    await fx.ask('20000');
    const real = fx.fetch;
    fx.fetch = async (u, o) => {
      if (buysOf(fx).length && /wallet-balance/.test(u)) throw new Error('fetch failed');
      return real(u, o);
    };
    await run(scanOf(), fx);
    process.exitCode = 0;
    fx.fetch = real;
    assert(buysOf(fx).length, 'the test needs a buy');
    const a = await fx.tell();
    assert(!/left/.test(a.sent.join()) && st0(fx).wd.amt === 20000 && fx.bal.USDT >= 20000, a.sent.join());
  });
  await test('/withdraw: the morning plan sells Bitcoin for it even when the gap is small', () => {
    const p = plan({ scan: scanOf({ market: { coreUp: true, coreShare: 1 } }), bal: { USDT: 100, BTC: 0.2 }, px: { BTC: 50000 }, inst: INST, cfg: { reserve: 300 }, now: NOW });
    assert(p.orders.length === 1 && p.orders[0].type === 'sell' && Math.abs(p.orders[0].qty * 50000 - 201) < 2 && /withdrawal/.test(p.orders[0].why), JSON.stringify(p.orders));
  });
  await test('/withdraw: a sale that fails is tried again every 5 minutes with one warning, and the stop-losses are still looked after', async () => {
    let broken = true;
    const fx = big(FIFTY, { fail: b => broken && b.symbol === 'BTCUSDT' });
    const [, a] = await fx.ask('25000');
    assert(/isn't ready yet/.test(a.sent.join()) && st0(fx).wd && !st0(fx).wd.ready, a.sent.join());
    fx.stops.SOLUSDT = [];
    const b = await fx.tell();
    assert(!/isn't ready/.test(b.sent.join()) && at(fx).length === 1, 'the stop must go back on: ' + b.sent.join());
    broken = false;
    const c = await fx.tell();
    assert(/is ready/.test(c.sent.join()) && fx.bal.USDT >= 25000, c.sent.join());
  });
  await test('/withdraw: Binance down, an order nobody confirmed, or a price fall halfway never sells twice or too much', async () => {
    const fx = big(FIFTY),
      down = async () => { throw new Error('fetch failed'); };
    const a = await fx.tell('/withdraw 25000', { fetch: down });
    assert(/can't be answered yet/.test(a.sent[0]) && st0(fx).wdAsk, a.sent.join());
    assert(/WITHDRAW/.test((await fx.tell()).sent[0]), 'answered when Binance is back');
    await fx.tell('/withdrawyes', { fetch: down });
    assert(st0(fx).wd && !st0(fx).wd.ready && !sells(fx).length);
    assert(/is ready/.test((await fx.tell()).sent.join()) && fx.bal.USDT < 25100);
    const g = big(FIFTY, { lost: () => 'silent' }); // it went through, but Binance never says so
    await g.ask('25000');
    for (let i = 0; i < 6; i++) await g.tell();
    assert(st0(g).wd.ready && g.bal.USDT >= 24999 && g.bal.USDT < 30100, JSON.stringify(g.bal));
    const h = big({ USDT: 0, BTC: 0.2 });
    await h.tell('/withdraw 9900');
    h.px.BTC = 40000;
    const r = await h.tell('/withdrawyes');
    assert(/less than you asked for/.test(r.sent.join()) && st0(h).wd.amt <= h.bal.USDT, r.sent.join());
  });
  await test('/withdraw with real money: works the same, and a key that could withdraw sells nothing', async () => {
    const env = { AUTOTRADE: 'live' },
      fx = big(FIFTY);
    await fx.tell('/withdraw 25000', { env });
    assert(/LIVE.*\$25,000 is ready/s.test((await fx.tell('/withdrawyes', { env })).sent.join()) && fx.bal.USDT >= 25000);
    const g = big(FIFTY, { key: Object.assign({}, KEY, { permissions: Object.assign({}, KEY.permissions, { Wallet: ['Withdraw'] }) }) });
    await g.tell('/withdraw 25000', { env });
    const b = await g.tell('/withdrawyes', { env });
    assert(/isn't ready yet/.test(b.sent.join()) && !sells(g).length, b.sent.join());
  });
  await test('/withdraw while paused: no sale, but cash that is there can be taken out', async () => {
    const fx = big(FIFTY);
    await fx.tell('/stop');
    assert(/can't sell Bitcoin.*\$9,000/s.test((await fx.tell('/withdraw 25000')).sent[0]) && !st0(fx).wdAsk);
    const [, b] = await fx.ask('5000');
    assert(/is ready/.test(b.sent[0]) && !sells(fx).length, b.sent.join());
    fx.bal.USDT -= 5000;
    assert(/complete/.test((await fx.tell()).sent.join()) && st0(fx).paused);
  });
  await test('/withdraw in check-only mode: shows what it would do, and sends and remembers nothing', async () => {
    const fx = big(FIFTY),
      { sent } = await fx.tell('/withdraw 50%', { env: { AUTOTRADE: 'check' } });
    assert(/\$25,000/.test(sent[0]) && /Nothing was sold or set aside/.test(sent[0]) && !/withdrawyes/.test(sent[0]), sent.join());
    assert(!st0(fx).wdAsk && !st0(fx).wd && !sells(fx).length);
  });
  await test('/withdraw: /status shows it, a reminder comes after a week, /sellall replaces it, and it never crosses from practice to live', async () => {
    const fx = big({ USDT: 50000 });
    await fx.ask('20000');
    assert(/\$20,000 is set aside/.test((await fx.tell('/status')).sent[0]));
    assert(!(await fx.tell(null, { now: LATER + 6 * 864e5 })).sent.length);
    const late = { now: LATER + 8 * 864e5 };
    assert(/⏰ .*still|⏰ .*set aside/.test((await fx.tell(null, late)).sent.join()) && !(await fx.tell(null, late)).sent.length, 'one reminder');
    const g = big({ USDT: 50000 });
    await g.ask('20000');
    await g.tell(null, { env: { AUTOTRADE: 'live' } });
    assert(!st0(g).wd);
    await fx.tell('/sellall');
    await fx.tell('/sellallyes');
    assert(!st0(fx).wd && st0(fx).paused);
  });
  await test('stop keeper: follows a fall down in steps, never below the rule, never up, and says nothing about it', async () => {
    const fx = held(60),
      seen = [];
    for (const p of [100, 99, 96, 90, 95, 105, 84, 78, 72, 70, 66]) {
      fx.px.SOL = p;
      const { r, sent } = await keep(fx);
      assert(r.done, r.reason);
      assert(!sent.length, sent.join());
      seen.push(at(fx)[0]);
    }
    assert.deepStrictEqual(seen, [81, 81, 77.76, 72.9, 72.9, 72.9, 68.04, 63.18, 60, 60, 60]);
  });
  await test('stop keeper: the morning run tells it what to keep, and an exited coin is dropped', async () => {
    const px = { BTC: 50000, SOL: 100 },
      fx = fakeAccount({ bal: { USDT: 2000 }, px });
    await run(WIDE(60), fx, {});
    const g = st0(fx).guard;
    assert(g.SOL.rule === 60 && Math.abs(g.SOL.qty - fx.bal.SOL) < 1e-9, JSON.stringify(g));
    fx.key = KEY;
    px.SOL = 90;
    const { r } = await keep(fx);
    assert(r.moved === 1, JSON.stringify(r));
    assert.deepStrictEqual(at(fx), [72.9]);
    await run(scanOf({ coins: [{ sym: 'SOL', status: 'sell' }] }), fx, {});
    assert.deepStrictEqual(st0(fx).guard, {});
  });
  await test('stop keeper: a missing stop is put back, and Telegram hears about it once', async () => {
    const fx = held(60);
    fx.stops.SOLUSDT = [];
    const a = await keep(fx),
      b = await keep(fx);
    assert.deepStrictEqual(at(fx), [81]);
    assert(/no full stop-loss.*Put back at \$81/.test(a.sent.join()), a.sent.join());
    assert(!b.sent.length);
    fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: '2' }];
    await keep(fx);
    assert.deepStrictEqual(
      fx.stops.SOLUSDT.map(x => +x.qty),
      [5],
      'half covered'
    );
  });
  await test('stop keeper: a coin its stop has sold is reported once and forgotten; nothing is bought back', async () => {
    const fx = held(60);
    fx.bal.SOL = 0;
    fx.stops.SOLUSDT = [];
    const a = await keep(fx),
      b = await keep(fx);
    assert(/SOL is no longer in the account/.test(a.sent.join()));
    assert(!b.sent.length && !Object.keys(st0(fx).guard).length);
    assert(!fx.calls.some(c => c.p === '/v5/order/create'));
  });
  await test('stop keeper: the price falls through the rule while there is no stop, so the coin is sold', async () => {
    const fx = held(60);
    fx.stops.SOLUSDT = [];
    fx.px.SOL = 58;
    const { r, sent } = await keep(fx);
    assert(r.done, r.reason);
    assert(fx.bal.SOL < 0.01, 'still held: ' + fx.bal.SOL);
    assert(/Sold SOL: the price fell through/.test(sent.join()), sent.join());
  });
  await test('stop keeper: it crashes to below the rule in the instant between taking the old stop off and putting the new one on', async () => {
    const fx = held(60);
    fx.px.SOL = 84;
    const { r, sent } = await keep(
      twist(fx, (u, b, j) => {
        if (j && u.pathname === '/v5/order/cancel-all') fx.px.SOL = 55;
        return j;
      })
    );
    assert(r.done, r.reason);
    assert(fx.bal.SOL < 0.01, 'still held');
    assert(/Sold SOL/.test(sent.join()), sent.join());
  });
  await test('stop keeper: a new stop is refused every time: the coin is reported at once, and covered again as soon as it can be', async () => {
    let on = true;
    const fx = held(60, { fail: b => on && b.orderFilter === 'tpslOrder' });
    fx.px.SOL = 90;
    const a = await keep(fx),
      b = await keep(fx);
    assert(!a.r.done && /🔴 CHECK: SOL may have NO stop-loss/.test(a.sent.join()), a.sent.join());
    assert(!b.sent.length, 'told twice');
    on = false;
    const c = await keep(fx);
    assert.deepStrictEqual(at(fx), [72.9]);
    assert(/Put back at \$72\.9/.test(c.sent.join()));
  });
  await test('stop keeper: Binance unreachable: the old stop stays, one message after 15 minutes, one a day', async () => {
    const fx = held(60);
    fx.px.SOL = 90;
    const down = async () => {
        throw new Error('network down');
      },
      n = [];
    for (let i = 0; i < 6; i++) n.push((await keep(fx, {}, { fetch: down })).sent.length);
    assert.deepStrictEqual(n, [0, 0, 1, 0, 0, 0]);
    assert.deepStrictEqual(at(fx), [81]);
    assert((await keep(fx)).r.done);
    assert.deepStrictEqual(at(fx), [72.9]);
  });
  await test('stop keeper: one coin in trouble does not stop the others', async () => {
    const fx = held(60);
    fx.bal.ZZZ = 5;
    const s = st0(fx);
    s.guard = { ZZZ: { rule: 1, qty: 5 }, SOL: s.guard.SOL };
    fs.writeFileSync(fx.stateFile, JSON.stringify(s));
    fx.px.SOL = 90;
    const { r } = await keep(fx);
    assert(!r.done);
    assert.deepStrictEqual(at(fx), [72.9]);
  });
  await test('stop keeper: /stop is read within 5 minutes and leaves the stops alone; check-only and off do nothing; a key that can withdraw is refused', async () => {
    const fx = held(60);
    fx.px.SOL = 90;
    const a = await keep(fx, {}, { updates: [msg(1, '/stop')] });
    assert(/Paused by your \/stop/.test(a.sent.join()));
    assert.deepStrictEqual(at(fx), [81]);
    assert(st0(fx).paused);
    await keep(fx, {}, { updates: [msg(2, '/resume')] });
    assert.deepStrictEqual(at(fx), [72.9]);
    for (const m of ['check', 'off']) {
      const f2 = held(60);
      f2.px.SOL = 90;
      await keep(f2, { AUTOTRADE: m });
      assert.deepStrictEqual(at(f2), [81]);
      assert(!f2.calls.length);
    }
    const f3 = held(60, {
      key: Object.assign({}, KEY, { permissions: Object.assign({}, KEY.permissions, { Wallet: ['Withdraw'] }) })
    });
    f3.px.SOL = 90;
    const c = await keep(f3);
    assert(!c.r.done && /can't be moved: .*must never have/.test(c.sent.join()), c.sent.join());
    assert.deepStrictEqual(at(f3), [81]);
  });
  // ---- alerts: Telegram itself in trouble ----
  // looks: what Telegram does at each 5-minute look: { down: can't send, deaf: can't read }
  const looks = async (fx, list, env = {}) => {
    const got = [],
      codes = [];
    let tries = 0;
    for (const [i, l] of list.entries()) {
      process.exitCode = 0;
      await require('./keeper').keeper({
        env: Object.assign({ AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' }, env),
        fetchFn: asBinance(fx),
        send: async t => {
          tries++;
          if (l.down) throw new Error('Telegram is down');
          got.push(t);
        },
        updates: async () => {
          if (l.deaf) throw new Error('Telegram Conflict');
          return l.says || [];
        },
        wait: async () => {},
        now: NOW + i * 300000,
        stateFile: fx.stateFile
      });
      codes.push(process.exitCode || 0);
    }
    process.exitCode = 0;
    return { got, codes, tries };
  };
  await test('alerts: a warning that Telegram could not take is sent, once, when Telegram is back', async () => {
    const fx = fakeAccount({ bal: { USDT: 20, SOL: 5 }, px: { BTC: 50000, SOL: 100 }, fail: b => b.orderFilter === 'tpslOrder' });
    fs.writeFileSync(fx.stateFile, JSON.stringify({ picks: ['SOL'], guard: { SOL: { rule: 85, low: 0.8, tick: 0.01, qty: 5 } } }));
    const { got } = await looks(fx, [{ down: 1 }, { down: 1 }, {}, {}, {}]);
    assert.strictEqual(got.length, 1, got.join('\n---\n'));
    assert(/Sent late: Telegram couldn't be reached at 2026-12-23 00:20 UTC/.test(got[0]) && /SOL may have NO stop-loss/.test(got[0]), got[0]);
    assert(!st0(fx).unsent, 'nothing is left waiting');
  });
  await test('alerts: the morning run keeps its message too, and an outage costs one try, not one for every message', async () => {
    const { reliable, parts } = require('./telegram');
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const go = async down => {
      const sent = [];
      fs.writeFileSync(file, JSON.stringify(scanOf()));
      await main({
        env: { AUTOTRADE: 'testnet', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' },
        fetchFn: asBinance(fx),
        send: async t => {
          if (down) throw new Error('down');
          sent.push(t);
        },
        wait: async () => {},
        updates: async () => [],
        now: NOW,
        scanFile: file,
        stateFile: fx.stateFile
      });
      return sent;
    };
    await go(true);
    const sent = await go(false);
    assert(sent.length === 1 && /Sent late/.test(sent[0]) && /Bought BTC/.test(sent[0]), sent.join('\n---\n'));
    let tries = 0;
    const st = {},
      bad = async () => {
        tries++;
        throw new Error('down');
      };
    const r = reliable(st, bad, NOW);
    for (let i = 0; i < 30; i++) await r.send('m' + i);
    assert.strictEqual(tries, 1);
    assert(st.unsent.length === 20 && st.unsent[19].text === 'm29', 'at most 20 are kept, the newest ones');
    await reliable(st, bad, NOW).late();
    assert(tries === 2 && st.unsent.length === 20, 'still down: one try, nothing lost');
    const out = [];
    await reliable(st, async t => out.push(t), NOW + 60000).late();
    assert(out.length === 20 && /m10$/.test(out[0]) && /m29$/.test(out[19]) && !st.unsent, 'all of them, in order');
    st.unsent = [{ at: NOW, text: 'old' }];
    await reliable(st, async t => out.push(t), NOW + 25 * 3600000).late();
    assert(out.length === 20 && !st.unsent, 'a day-old message is no use any more');
    const long = Array.from({ length: 300 }, (_, i) => `line ${i} of a very long report`).join('\n'),
      p = parts(long);
    assert(p.length > 1 && p.every(x => x.length <= 4000) && p.join('\n') === long, 'a long message goes out in parts, with nothing lost');
    assert.deepStrictEqual(parts('a\n\nb'), ['a\n\nb']);
  });
  await test("alerts: you are told when the bot can't read your /stop, and when it can again; no \"still here\" ping meanwhile", async () => {
    for (const AUTOTRADE of ['testnet', 'check']) {
      const fx = fakeAccount({ bal: { USDT: 100 }, px: { BTC: 50000 } });
      const deaf = { deaf: 1 },
        { got, codes } = await looks(fx, [deaf, deaf, {}, deaf, deaf, deaf, deaf, deaf, { says: [msg(1, '/stop')] }, {}], { AUTOTRADE });
      assert.strictEqual(got.length, 3, got.join('\n---\n'));
      assert(/can't read your Telegram messages, so \/stop, \/resume, \/sellall and \/withdraw don't work/.test(got[0]), got[0]);
      assert(/can read your Telegram messages again/.test(got[1]) && /Paused by your \/stop/.test(got[2]), got.join('\n---\n'));
      assert.deepStrictEqual(codes, [0, 0, 0, 0, 0, 1, 1, 1, 0, 0]);
      assert(st0(fx).paused && !st0(fx).deaf);
    }
  });
  await test('stop keeper: every look leaves a time stamp, also with nothing to keep and in check-only mode', async () => {
    for (const [o, g] of [
      [{}, null],
      [{ AUTOTRADE: 'check' }, 1]
    ]) {
      const fx = held(60);
      fs.writeFileSync(fx.stateFile, JSON.stringify({ keep: { at: 5 }, guard: {} }));
      await keep(fx, o, { now: NOW + 7 });
      assert.strictEqual(st0(fx).keep.at, NOW + 7, String(g));
    }
  });
  await test('stop keeper: the new stop goes on but the reply is lost: it is found on Binance, with no false alarm', async () => {
    const fx = held(60);
    fx.px.SOL = 90;
    const real = asBinance(fx),
      sentAll = [];
    const a = await keep(
      fx,
      {},
      {
        fetch: async (u, o) => {
          const r = await real(u, o);
          if (
            /order(\/create)?(\?|$)/.test(String(u).replace(/^https:\/\/[^/]+/, '')) &&
            o.method === 'POST' &&
            !/test/.test(u) &&
            !/cancel/.test(u)
          )
            throw new Error('reply lost');
          return r;
        }
      }
    );
    sentAll.push(...a.sent);
    assert.deepStrictEqual(at(fx), [72.9]);
    assert(!/NO stop-loss/.test(sentAll.join()), sentAll.join());
  });
  await test('stop keeper: if it stops running, the morning run says so', async () => {
    const fx = held(60),
      s = st0(fx);
    s.keep = { at: Date.now() - 3 * 36e5 };
    fs.writeFileSync(fx.stateFile, JSON.stringify(s));
    const { sent } = await run(WIDE(60, 'in'), fx, {});
    assert(/stop keeper hasn't run since/.test(sent.join()), sent.join());
  });
  await test('Binance far stops: a coin with a tighter limit of its own (10%)', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    fx.stopLow = 0.9;
    const { sent } = await run(WIDE(), fx);
    assert.deepStrictEqual(at(fx), [91.13]);
    assert(!alarm(sent), alarm(sent));
  });
  await test('Binance far stops: if a new stop is refused, the old one is still there, and Telegram says so', async () => {
    const fx = fakeAccount({ bal: { USDT: 0, BTC: 0.04, SOL: 5 }, px: { BTC: 50000, SOL: 100 } });
    fx.stops.SOLUSDT = [{ triggerPrice: '70', qty: '5' }];
    fx.avgOff = 1.2; // Binance's average is far above the last price
    const { sent } = await run(WIDE(60, 'in'), fx);
    assert.deepStrictEqual(at(fx), [70], 'the old stop was lost');
    assert(/Couldn't set the SOL stop-loss .*PERCENT_PRICE_BY_SIDE.*still there/.test(sent.join()), sent.join());
    assert(/should be near \$81/.test(alarm(sent)), alarm(sent));
  });
  await test('far stops: a coin whose price step is over 1% (WLFI, 30 Dec 2026): Binance takes the stop at every price, it stays put, and no false alarm', async () => {
    const { safetyStop, DEFAULTS } = require('./plan'),
      W = o =>
        scanOf({
          picks: o ? [] : [{ sym: 'WLFI', type: 'buy', entry: 0.0064, risk: 0.3, safety: 0.004 }],
          coins: [{ sym: 'WLFI', status: o || 'buy', safety: 0.004 }]
        });
    for (const p of [0.0061, 0.0062, 0.0063, 0.0064, 0.0065, 0.0066, 0.0067]) {
      const px = { BTC: 50000, WLFI: p },
        fx = fakeAccount({ bal: { USDT: 2000 }, px }),
        a = await run(W(), fx),
        st = () => +fx.stops.WLFIUSDT[0].triggerPrice;
      assert(a.r.done && !/❌/.test(a.sent.join()) && !alarm(a.sent), `${p}: ${a.sent}`);
      assert(st() >= 0.8 * p && st() < 0.83 * p, `${p}: stop at ${st()}`);
      const n = fx.calls.length,
        at0 = st();
      const b = await run(W('in'), fx, {}, NOW);
      assert(b.r.done && b.r.actions === 0, `${p}: ${b.sent}`);
      const k = await keep(fx);
      assert(k.r.done && k.r.moved === 0, `${p}: the stop keeper moved it for nothing`);
      assert.strictEqual(st(), at0);
      assert(!fx.calls.slice(n).some(c => c.body));
      const c = await run(W(), fakeAccount({ bal: {}, px, key: KEY }), CHECK);
      assert(
        !/WLFI/.test(
          c.sent[0]
            .split('\n')
            .filter(l => /❌/.test(l))
            .join()
        ),
        c.sent[0]
      );
    }
    let seed = 3;
    const R = () => (seed = (seed * 16807) % 2147483647) / 2147483647; // any price, any step up to 2.5%, any rule
    for (let i = 0; i < 20000; i++) {
      const tick = 10 ** -Math.floor(2 + R() * 6),
        p = Math.round(40 + R() * 5000) * tick,
        low = R() < 0.2 ? 0.9 : 0.8,
        rule = p * (0.3 + R() * 0.65),
        s = safetyStop(rule, p, DEFAULTS, low, tick);
      assert(
        s.at >= p * low && s.at < p && Math.abs(s.at / tick - Math.round(s.at / tick)) < 1e-3,
        JSON.stringify([p, tick, low, rule, s])
      );
      assert(s.at <= Math.max(rule, p * Math.max(0.81, low * 1.0125)) + tick * 1.001, 'more than one step too high');
    }
  });
  await test('Binance check-only: reports if Binance would refuse a far-away stop-loss', async () => {
    const good = await run(CS, mk({ key: KEY }), CHECK);
    assert(
      /✅ Test orders: Binance would accept a buy and a stop-loss for all 1 coins/.test(good.sent[0]),
      good.sent[0]
    );
    const fx = mk({ key: KEY });
    fx.avgOff = 1.2;
    const x = await run(CS, fx, CHECK);
    assert(!x.r.done && /❌ Test orders: .*PERCENT_PRICE_BY_SIDE/.test(x.sent[0]), x.sent[0]);
    assert.strictEqual(posts(fx), 0);
  });
  await test('Binance: a coin closed to this account is not bought, and the other buys still go ahead', async () => {
    const P = sym => ({
        sym,
        type: 'buy',
        entry: sym === 'SOL' ? 100 : 3000,
        risk: 0.2,
        safety: sym === 'SOL' ? 70 : 2100
      }),
      C = sym => ({ sym, status: 'buy', top50: true, listed: true });
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100, ETH: 3000 } });
    fx.closed = ['SOLUSDT'];
    const { r } = await run(scanOf({ picks: [P('SOL'), P('ETH')], coins: [C('SOL'), C('ETH')] }), fx);
    assert(r.done, r.reason);
    assert(!(fx.bal.SOL > 0) && fx.bal.ETH > 0, JSON.stringify(fx.bal));
  });

  // ---- typing mistakes in the settings, and a damaged memory file (run.js) ----
  await test('settings: typing mistakes are refused by name, and good values pass', () => {
    const bad = {
      AT_RISK: ['1', '1%', '0', '-0.01', 'abc'],
      AT_MAX_DROP: ['30', '30%', '0', '1'],
      AT_CAP_USD: ['$500', '1,000', '0', '-5', 'NaN', ' '],
      AT_MAX_BUYS: ['2.5', '-1', '99'],
      AT_MAX_ORDER_USD: ['0', '5k'],
      AT_MIN_TURNOVER: ['2', '2m'],
      AT_SCOPE: ['picks', 'CORE']
    };
    for (const [name, values] of Object.entries(bad))
      for (const value of values) {
        assert(String(settingsProblem({ [name]: value }, 'testnet')).includes(name), `${name}=${value} got through`);
        assert.deepStrictEqual(settings({ [name]: value }), { scope: 'core+picks' }, `${name}=${value} was used`);
      }
    const good = {
      AT_CAP_USD: '500',
      AT_RISK: '0.01',
      AT_MAX_DROP: '0.3',
      AT_MAX_BUYS: '3',
      AT_MAX_ORDER_USD: '5000',
      AT_MIN_TURNOVER: '2000000',
      AT_SCOPE: 'core'
    };
    assert.strictEqual(settingsProblem(good, 'live'), null);
    assert(/AT_CAP_USD is missing/.test(settingsProblem({}, 'live')));
    assert.strictEqual(settingsProblem({}, 'testnet'), null);
  });
  await test('settings: with a mistake, or no money cap in live mode, no order is placed and Telegram says why', async () => {
    for (const env of [{ AT_RISK: '1' }, { AT_MAX_DROP: '30' }, { AUTOTRADE: 'live', AT_CAP_USD: '' }]) {
      const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 }, key: KEY });
      const { r, sent } = await run(scanOf(), fx, env);
      assert(!r.done && fx.bal.USDT === 2000, JSON.stringify(env));
      assert(/AT_/.test(sent.join()), sent.join());
    }
  });
  await test('settings: the check-only report shows a mistake', async () => {
    const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 }, key: KEY });
    const { sent } = await run(scanOf(), fx, { AUTOTRADE: 'check', AT_CHECK_NOW: '1', AT_MAX_DROP: '30' });
    assert(/AT_MAX_DROP=30/.test(sent.join()), sent.join());
  });
  await test('memory file: damaged in any way, the bot stays paused, keeps what the copy knew, and starts again only on /resume', async () => {
    for (const damage of ['', '{"paused":"you se', 'null', '[]', null]) {
      const fx = fakeAccount({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
      writeState(fx.stateFile, { picks: ['SOL'], paused: 'you sent /stop' });
      writeState(fx.stateFile, { picks: ['SOL'], paused: 'you sent /stop', offset: 9 });
      if (damage === null) fs.unlinkSync(fx.stateFile);
      else fs.writeFileSync(fx.stateFile, damage);
      assert.deepStrictEqual(readState(fx.stateFile).picks, ['SOL'], 'the copy was not used');
      const a = await run(scanOf(), fx);
      assert(!a.r.done && fx.bal.USDT === 2000, 'it traded');
      assert(/memory file was damaged/.test(a.sent.join()), a.sent.join());
      const b = await run(scanOf(), fx);
      assert(!b.r.done && fx.bal.USDT === 2000, 'the second run traded');
      const c = await run(scanOf(), fx, {}, NOW, [msg(20, '/resume')]);
      assert(c.r.done && fx.bal.BTC > 0, 'it did not resume');
    }
  });
  await test('memory file: a first run starts normally, and a failed save keeps the old file', () => {
    const f = path.join(os.tmpdir(), `pz-state-save-${process.pid}.json`);
    for (const x of [f, f + '.bak', f + '.new']) fs.rmSync(x, { force: true });
    assert.deepStrictEqual(readState(f), {});
    writeState(f, { paused: 'you sent /stop' });
    const loop = {};
    loop.loop = loop;
    const say = console.log;
    console.log = () => {};
    try {
      writeState(f, loop);
    } finally {
      console.log = say;
    } // can't be written
    assert.strictEqual(readState(f).paused, 'you sent /stop');
    for (const x of [f, f + '.bak', f + '.new']) fs.rmSync(x, { force: true });
  });
  await test('memory file: the stop keeper says once that the bot is paused, and touches nothing', async () => {
    const fx = held();
    fs.writeFileSync(fx.stateFile, '{"gua');
    const a = await keep(fx),
      b = await keep(fx);
    assert(a.sent.length === 1 && /damaged/.test(a.sent[0]) && b.sent.length === 0, JSON.stringify([a.sent, b.sent]));
    assert.strictEqual(fx.stops.SOLUSDT.length, 1);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})();
