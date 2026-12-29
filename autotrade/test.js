// Tests for the auto-trader, against a pretend Bybit and a pretend Binance (no internet, no keys, no real orders).
//   node autotrade/test.js
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { client } = require('./bybit');
const { plan } = require('./plan');
const { main } = require('./run');
const { asBinance } = require('../dev/fakebinance');
const EX = process.env.EX || 'both', ON_BINANCE = EX === 'binance'; // the whole suite runs twice: on a pretend Bybit, then on a pretend Binance

if (EX === 'both') { // one command, both exchanges
  let bad = 0; for (const x of ['bybit', 'binance']) { console.log(`\n== On a pretend ${x === 'bybit' ? 'Bybit' : 'Binance'} ==`); bad += require('child_process').spawnSync(process.execPath, [__filename], { stdio: 'inherit', env: Object.assign({}, process.env, { EX: x }) }).status ? 1 : 0; }
  process.exit(bad ? 1 : 0);
}
let pass = 0, fail = 0;
const test = async (name, fn, only) => { if (only === 'bybit' && ON_BINANCE) return; // Earn is only built for Bybit
  try { await fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } };

const NOW = Date.UTC(2026, 11, 23, 0, 20);              // 10:20 am Brisbane, 15 minutes after the daily close
const scanOf = (o = {}) => Object.assign({ rules: 'Pay Zone v1.3', ranAt: new Date(NOW - 5 * 60000).toISOString(),
  market: Object.assign({ coreUp: true, btcUp: true, btcPx: 50000 }, o.market || {}), picks: o.picks || [], coins: [...(o.coins || []), ...FILLER] }, o.top || {});
const FILLER = Array.from({ length: 60 }, (_, i) => ({ sym: 'F' + i, status: 'out' })); // a scan covers ~100 coins
const { fakeBybit, TRADE_KEY, INST } = require('../dev/fakebybit'); // the pretend Bybit, shared with the weekly deep check

(async () => {
  console.log('Pay Zone auto-trader tests');

  await test('signing matches Bybit v5: HMAC-SHA256 of timestamp + key + recvWindow + body', async () => {
    const fx = fakeBybit({ bal: { USDT: 100 }, px: { BTC: 50000 } });
    const bx = client({ mode: 'testnet', key: 'K', secret: 'S', fetchFn: fx.fetch, now: () => 1700000000000 });
    await bx.buyUsdt('BTCUSDT', 50, 'id1');
    const c = fx.calls.at(-1), want = crypto.createHmac('sha256', 'S').update('1700000000000' + 'K' + '10000' + JSON.stringify(c.body)).digest('hex');
    assert.strictEqual(c.headers['X-BAPI-SIGN'], want); assert.strictEqual(c.headers['X-BAPI-API-KEY'], 'K');
  });
  await test('testnet and live go to different hosts', async () => {
    const seen = []; const f = async url => { seen.push(new URL(url).host); return { ok: true, json: async () => ({ retCode: 0, result: { list: [{ lastPrice: '1' }] } }) }; };
    await client({ mode: 'testnet', fetchFn: f }).ticker('BTCUSDT'); await client({ mode: 'live', fetchFn: f }).ticker('BTCUSDT');
    assert.deepStrictEqual(seen, ['api-testnet.bybit.com', 'api.bybit.com']);
  });

  await test('core: Bitcoin above its 150-day average and all in USDT → buy Bitcoin with it', () => {
    const p = plan({ scan: scanOf(), bal: { USDT: 2000 }, px: { BTC: 50000 }, inst: INST, now: NOW });
    assert(p.ok); assert.strictEqual(p.orders.length, 1); assert.strictEqual(p.orders[0].type, 'buy'); assert.strictEqual(p.orders[0].symbol, 'BTC'); assert.strictEqual(p.orders[0].usdt, 2000);
  });
  await test('core: Bitcoin below its 150-day average → sell all the Bitcoin, rounded down to the lot step', () => {
    const p = plan({ scan: scanOf({ market: { coreUp: false } }), bal: { BTC: 0.0412345678, USDT: 3 }, px: { BTC: 50000 }, inst: INST, now: NOW });
    assert.strictEqual(p.orders.length, 1); assert.strictEqual(p.orders[0].type, 'sell'); assert.strictEqual(p.orders[0].qty, 0.041234);
  });
  await test('core: already in line → no orders (a second run never double-trades)', () => {
    const p = plan({ scan: scanOf(), bal: { BTC: 0.04, USDT: 5 }, px: { BTC: 50000 }, inst: INST, now: NOW });
    assert(p.ok); assert.strictEqual(p.orders.length, 0);
  });
  await test('safety: refuses if today\'s scan has not run', () => {
    const p = plan({ scan: scanOf({ top: { ranAt: new Date(NOW - 86400000).toISOString() } }), bal: { USDT: 2000 }, px: { BTC: 50000 }, now: NOW });
    assert(!p.ok && /hasn't run/.test(p.reason));
  });
  await test('safety: refuses to trade late (more than 3 hours after the close)', () => {
    const late = NOW + 4 * 3600000;
    const p = plan({ scan: scanOf({ top: { ranAt: new Date(NOW).toISOString() } }), bal: { USDT: 2000 }, px: { BTC: 50000 }, now: late });
    assert(!p.ok && /too late/.test(p.reason));
  });
  await test('safety: refuses when Bybit\'s price and the scan disagree by more than 5%', () => {
    const p = plan({ scan: scanOf(), bal: { USDT: 2000 }, px: { BTC: 60000 }, now: NOW });
    assert(!p.ok && /more than 5%/.test(p.reason));
  });
  await test('safety: refuses a scan from a different rules version (new strategies need a fresh check)', () => {
    const p = plan({ scan: scanOf({ top: { rules: 'Pay Zone v2' } }), bal: { USDT: 2000 }, px: { BTC: 50000 }, now: NOW });
    assert(!p.ok && /set for/.test(p.reason));
  });
  await test('limits: cap on managed money and on each order', () => {
    const p = plan({ scan: scanOf(), bal: { USDT: 20000 }, px: { BTC: 50000 }, inst: INST, now: NOW, cfg: { capUsd: 3000, maxOrderUsd: 1000 } });
    assert.strictEqual(p.orders[0].usdt, 3000, 'the whole trade, not one order of it'); assert.strictEqual(p.orders[0].slice, 1000);
  });
  await test('picks: buy a fresh pick sized to 1% risk, with a stop-loss, and the rest into the core', () => {
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
    const p = plan({ scan, bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 101 }, inst: INST, now: NOW, cfg: { scope: 'core+picks' } });
    const sol = p.orders.find(o => o.symbol === 'SOL'), btc = p.orders.find(o => o.symbol === 'BTC');
    assert.strictEqual(sol.usdt, 200); assert.strictEqual(btc.usdt, 1800); assert.deepStrictEqual(p.stops.map(w => [w.symbol, w.trigger]), [['SOL', 85]]);
  });
  await test('picks: a small pick is still bought when the core holds all the Bitcoin (sells just enough Bitcoin to pay for it)', () => {
    // the 12 Oct 2026 NEAR case: $986 account all in Bitcoin, $1 USDT, a $33 pick (under the 5% core band)
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.3, safety: 52 }] });
    const p = plan({ scan, bal: { USDT: 1, BTC: 0.0197 }, px: { BTC: 50000, SOL: 100 }, inst: INST, now: NOW });
    const sol = p.orders.find(o => o.symbol === 'SOL' && o.type === 'buy'), btc = p.orders.find(o => o.symbol === 'BTC');
    assert.ok(sol, 'the pick was skipped: ' + JSON.stringify(p.orders));
    assert.ok(Math.abs(sol.usdt - 0.01 / 0.3 * 986) < 0.02, 'pick size ' + sol.usdt);
    assert.ok(btc && btc.type === 'sell' && btc.qty * 50000 >= sol.usdt - 1 && btc.qty * 50000 < sol.usdt * 1.02, 'Bitcoin sale should just cover the pick: ' + JSON.stringify(btc));
    assert.ok(p.orders.indexOf(btc) < p.orders.indexOf(sol), 'sell first, then buy');
  });
  await test('picks: sell a coin the model has exited; no new picks while Bitcoin is below its 200-day', () => {
    const scan = scanOf({ market: { btcUp: false }, coins: [{ sym: 'ETH', status: 'sell' }], picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
    const p = plan({ scan, bal: { USDT: 10, BTC: 0.03, ETH: 0.2 }, px: { BTC: 50000, ETH: 3000, SOL: 100 }, inst: INST, now: NOW, cfg: { scope: 'core+picks' } });
    assert(p.orders.some(o => o.type === 'sell' && o.symbol === 'ETH')); assert(!p.orders.some(o => o.symbol === 'SOL'));
  });
  await test('core only (AT_SCOPE=core): pick coins in the account are left alone', () => {
    const p = plan({ scan: scanOf({ coins: [{ sym: 'ETH', status: 'sell' }] }), bal: { BTC: 0.04, ETH: 1 }, px: { BTC: 50000, ETH: 3000 }, inst: INST, now: NOW, cfg: { scope: 'core' } });
    assert.strictEqual(p.orders.length, 0);
  });
  await test('default scope is core+picks: an exited pick in the account is sold', () => { assert.strictEqual(require('./plan').DEFAULTS.scope, 'core+picks'); const p = plan({ scan: scanOf({ coins: [{ sym: 'ETH', status: 'sell' }] }), bal: { BTC: 0.04, ETH: 1 }, px: { BTC: 50000, ETH: 3000 }, inst: INST, now: NOW }); assert.ok(p.orders.some(o => o.symbol === 'ETH' && o.type === 'sell'), JSON.stringify(p.orders)); });

  // end to end, against the pretend Bybit
  const fs = require('fs'), os = require('os'), path = require('path');
  const file = path.join(os.tmpdir(), 'pz-autotrade-scan.json');
  const run = async (scan, fx, env = {}, now = NOW, tgIn = []) => { fs.writeFileSync(file, JSON.stringify(scan)); const sent = [];
    if (env.AT_EARN === 'off' && fx.key === TRADE_KEY) fx.key = Object.assign({}, TRADE_KEY, { permissions: Object.assign({}, TRADE_KEY.permissions, { Earn: [] }) }); // Earn off needs a key without it
    const r = await main({ env: Object.assign({ AUTOTRADE: 'testnet', AT_EXCHANGE: ON_BINANCE ? 'binance' : 'bybit', BYBIT_KEY: 'k', BYBIT_SECRET: 's', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42' }, env), fetchFn: ON_BINANCE ? asBinance(fx) : fx.fetch, send: async t => sent.push(t), wait: async () => {},
      updates: async off => tgIn.filter(u => u.update_id >= off), now, scanFile: file, stateFile: fx.stateFile }); return { r, sent }; };
  const msg = (id, text, chat = 42, from = chat) => ({ update_id: id, message: { chat: { id: chat }, from: { id: from }, text } });

  await test('off by default: nothing happens without AUTOTRADE', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const { r } = await run(scanOf(), fx, { AUTOTRADE: '' }); assert.strictEqual(r.reason, 'off'); assert.strictEqual(fx.calls.length, 0);
  });
  await test('end to end: buys Bitcoin, reports to Telegram, and a second run does nothing', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const a = await run(scanOf(), fx); assert(a.r.done && a.r.actions === 1); assert(/TESTNET/.test(a.sent[0]) && /Bought BTC/.test(a.sent[0]));
    const b = await run(scanOf(), fx); assert(b.r.done && b.r.actions === 0);
  });
  await test('end to end: picks with a stop-loss placed on the coins actually bought', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
    const { r, sent } = await run(scan, fx, { AT_SCOPE: 'core+picks' });
    assert(r.done); assert(/Stop-loss for SOL at \$85/.test(sent[0])); assert.strictEqual(fx.stops.SOLUSDT.length, 1); assert(+fx.stops.SOLUSDT[0].qty > 0);
  });
  await test('a held pick under its own stop-loss (coins locked) is still seen: the stop trails up, then it is sold on the exit', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, { AT_SCOPE: 'core+picks' });
    const solHeld = fx.bal.SOL; assert(solHeld > 0 && fx.stops.SOLUSDT.length === 1);
    const day2 = scanOf({ coins: [{ sym: 'SOL', status: 'in', safety: 92 }], top: { ranAt: new Date(NOW + 86400000).toISOString() } });
    const b = await run(day2, fx, { AT_SCOPE: 'core+picks' }, NOW + 86400000);
    assert(b.r.done, b.r.reason); assert(!b.r.plan.orders.some(o => o.symbol === 'SOL'), 'should keep holding SOL');
    assert.deepStrictEqual(fx.stops.SOLUSDT.map(x => +x.triggerPrice), [92], 'stop should move up to 92');
    const day3 = scanOf({ coins: [{ sym: 'SOL', status: 'sell' }], top: { ranAt: new Date(NOW + 2 * 86400000).toISOString() } });
    const c = await run(day3, fx, { AT_SCOPE: 'core+picks' }, NOW + 2 * 86400000);
    assert(c.r.done, c.r.reason); assert(c.sent[0].includes('Sold') && c.sent[0].includes('SOL'), c.sent[0]); assert(!(fx.bal.SOL > 1e-6), 'SOL should be sold');
  });
  await test('circuit breaker: a held coin dropping out of the scan is not mistaken for a loss', async () => {
    const fx = fakeBybit({ bal: { USDT: 1000, SOL: 10 }, px: { BTC: 50000, SOL: 100 } });
    await run(scanOf({ coins: [{ sym: 'SOL', status: 'in', safety: 80 }] }), fx, { AT_SCOPE: 'core+picks' });
    const b = await run(scanOf(), fx, { AT_SCOPE: 'core+picks' }); assert(b.r.done, b.r.reason);
  });
  await test('coins the scan does not cover (a stablecoin, a reward token) are left alone and reported', async () => {
    const fx = fakeBybit({ bal: { USDT: 1000, USDC: 500 }, px: { BTC: 50000, USDC: 1 } });
    const { r, sent } = await run(scanOf(), fx, { AT_SCOPE: 'core+picks' });
    assert(r.done); assert(!r.plan.orders.some(o => o.symbol === 'USDC')); assert.strictEqual(fx.bal.USDC, 500); assert(/USDC is in the account but not in today's scan/.test(sent[0]));
    assert.strictEqual(r.plan.value, 1000, 'USDC must not count as managed money');
  });
  await test('buys are cut to the USDT actually free after the sells (fees make proceeds smaller than planned)', async () => {
    const fx = fakeBybit({ bal: { USDT: 0, ETH: 1, BTC: 0 }, px: { BTC: 50000, ETH: 3000 } });
    const { r, sent } = await run(scanOf({ coins: [{ sym: 'ETH', status: 'sell' }] }), fx, { AT_SCOPE: 'core+picks' });
    assert(r.done, r.reason + ' ' + sent.join(' | ')); assert(fx.bal.BTC > 0, 'the core buy should still go through'); assert(fx.bal.USDT >= 0);
  });
  await test('each request is signed with the clock at that moment (Bybit refuses signatures older than 10 seconds)', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx); // the plan's clock is fixed at NOW (a past date); the signatures must still use the real time
    const ts = ON_BINANCE ? fx.binance.filter(c => c.q.timestamp).map(c => +c.q.timestamp) : fx.calls.filter(c => c.headers['X-BAPI-TIMESTAMP']).map(c => +c.headers['X-BAPI-TIMESTAMP']);
    assert(ts.length > 1 && ts.every(t => Math.abs(t - Date.now()) < 60000), 'timestamps should be the real time, not the plan time');
  });
  await test('the bot is self-contained: it loads nothing from outside the autotrade folder (the server installs only these files)', () => {
    const files = ['binance.js', 'bybit.js', 'plan.js', 'run.js', 'guard.js', 'check.js', 'checkonly.js', 'telegram.js'];
    for (const f of files) for (const [, m] of fs.readFileSync(path.join(__dirname, f), 'utf8').matchAll(/require\('([^']+)'\)/g))
      assert(['fs', 'path', 'crypto'].includes(m) || files.includes(m.replace('./', '') + '.js'), f + ' needs ' + m);
    const up = fs.readFileSync(path.join(__dirname, 'server', 'update.sh'), 'utf8');
    files.forEach(f => assert(up.includes('autotrade/' + f), 'server/update.sh does not install ' + f));
  });
  // ---- safety guards (autotrade/guard.js) ----
  const { keyCheck, tripCheck, coreCheck, commands } = require('./guard');
  const withPerm = (o, top = {}) => Object.assign({}, TRADE_KEY, top, { permissions: Object.assign({}, TRADE_KEY.permissions, o) });
  await test('key guard: refuses a key that can withdraw, transfer, trade derivatives or convert', () => {
    for (const k of [{ Wallet: ['Withdraw'] }, { Wallet: ['AccountTransfer'] }, { Wallet: ['SubMemberTransfer'] }, { ContractTrade: ['Order'] }, { Derivatives: ['DerivativesTrade'] }, { Options: ['OptionsTrade'] }, { Exchange: ['ExchangeHistory'] }, { NewThing: ['Anything'] }])
      assert(/must never have/.test(keyCheck(withPerm(k), { mode: 'testnet', earn: true }) || ''), JSON.stringify(k));
    assert.strictEqual(keyCheck(TRADE_KEY, { mode: 'live', earn: true }), null, 'a trade-only, IP-locked sub-account key is fine');
  });
  await test('key guard (live): refuses a key not locked to an IP, or from the main account; Earn only when allowed', () => {
    assert(/isn't locked/.test(keyCheck(withPerm({}, { ips: ['*'] }), { mode: 'live', earn: true })));
    assert(/main Binance account/.test(keyCheck(withPerm({}, { isMaster: true }), { mode: 'live', earn: true })));
    assert.strictEqual(keyCheck(withPerm({}, { ips: ['*'] }), { mode: 'testnet', earn: true }), null, 'testnet may run unlocked');
    assert(/Earn: Earn/.test(keyCheck(TRADE_KEY, { mode: 'live', earn: false })), 'Earn permission must be off when the bot does not use Earn');
    assert(/read-only/.test(keyCheck(withPerm({}, { readOnly: 1 }), { mode: 'live', earn: true })));
  });
  await test('key guard end to end: a key with withdrawal permission places no orders at all', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 }, key: withPerm({ Wallet: ['Withdraw'] }, { ips: ['1.2.3.4'], isMaster: false }) });
    const { r, sent } = await run(scanOf(), fx, { AUTOTRADE: 'live' }); assert(!r.done && /must never have/.test(r.reason)); assert(!fx.calls.some(c => c.p === '/v5/order/create')); assert(/Stopped/.test(sent[0]));
  });
  await test('Telegram /stop pauses the bot (only from your own chat), /resume restarts it', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const a = await run(scanOf(), fx, {}, NOW, [msg(1, '/stop', 999)]); assert(a.r.done, 'a stranger\'s /stop must be ignored');
    const fx2 = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const b = await run(scanOf(), fx2, {}, NOW, [msg(1, '/stop')]); assert(!b.r.done && /paused/.test(b.r.reason)); assert(!fx2.calls.some(c => c.p === '/v5/order/create'));
    const c = await run(scanOf(), fx2, {}, NOW, [msg(1, '/stop')]); assert(!c.r.done, 'still paused on the next run (the old /stop is not re-read)');
    const d = await run(scanOf(), fx2, {}, NOW, [msg(1, '/stop'), msg(2, '/resume')]); assert(d.r.done && fx2.bal.BTC > 0, 'resumed and traded');
    assert.deepStrictEqual(commands([msg(5, '/STATUS'), msg(6, 'hello'), msg(7, '/resume', 1)], '42'), ['status']);
    // a group chat: anyone in it may /stop (always safe); only you (TG_OWNER) may /resume
    assert.deepStrictEqual(commands([msg(8, '/stop', -100, 555), msg(9, '/resume', -100, 555), msg(10, '/resume', -100, 7)], '-100', '7'), ['stop', 'resume']);
  });
  await test('circuit breaker: a sudden fall in managed value pauses trading until /resume', async () => {
    assert(/fell 40%/.test(tripCheck({ lastValue: 1000 }, 600, 0.3))); assert.strictEqual(tripCheck({ lastValue: 1000 }, 800, 0.3), null);
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx); fx.bal.BTC /= 2; // half the money gone overnight
    const b = await run(scanOf(), fx, {}, NOW + 86400000 * 0, []); assert(!b.r.done && /fell/.test(b.r.reason) && /\/resume/.test(b.sent.join(' ')));
    const c = await run(scanOf(), fx); assert(!c.r.done && /paused/.test(c.r.reason), 'stays paused');
  });
  await test('tamper checks: no more than 3 new picks in one run; a pick with a bad stop or off the top 50 is refused', () => {
    const many = ['A', 'B', 'C', 'D', 'E'].map(sym => ({ sym, type: 'buy', entry: 10, risk: 0.1, safety: 8.5 }));
    const pxs = { BTC: 50000, A: 10, B: 10, C: 10, D: 10, E: 10 };
    const p = plan({ scan: scanOf({ picks: many }), bal: { USDT: 5000 }, px: pxs, inst: INST, now: NOW });
    assert.strictEqual(p.orders.filter(o => o.symbol !== 'BTC').length, 3);
    const bad = [{ sym: 'A', type: 'buy', entry: 10, risk: 0.1, safety: 12 }, { sym: 'B', type: 'buy', entry: 10, risk: 0.9, safety: 1 }, { sym: 'C', type: 'buy', entry: 10, risk: 0.1, safety: 8.5 }];
    const q = plan({ scan: scanOf({ picks: bad, coins: [{ sym: 'C', status: 'out', top50: false }] }), bal: { USDT: 5000 }, px: pxs, inst: INST, now: NOW });
    assert.strictEqual(q.orders.filter(o => o.symbol !== 'BTC').length, 0, JSON.stringify(q.orders));
  });
  await test('tamper checks: a scan with too few coins or too many picks is refused', () => {
    const s1 = scanOf(); s1.coins = s1.coins.slice(0, 10);
    assert(/looks broken/.test(plan({ scan: s1, bal: { USDT: 2000 }, px: { BTC: 50000 }, now: NOW }).reason));
    const s2 = scanOf({ picks: Array.from({ length: 12 }, (_, i) => ({ sym: 'X' + i, type: 'buy', entry: 1, risk: 0.1, safety: 0.8 })) });
    assert(/too many picks/.test(plan({ scan: s2, bal: { USDT: 2000 }, px: { BTC: 50000 }, now: NOW }).reason));
  });
  await test('pump-and-dump guard: a pick barely traded on Bybit itself is not bought, whatever the scan says', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }); fx.turnover = { SOL: 150000 };
    const { r } = await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, { AT_SCOPE: 'core+picks' });
    assert(r.done); assert(!r.plan.orders.some(o => o.symbol === 'SOL'), 'SOL has only $150k a day on Bybit');
  });
  await test('key guard never fails open: a permission sent as a single word (not a list) still counts', () => {
    assert(/Wallet: Withdraw/.test(keyCheck(withPerm({ Wallet: 'Withdraw' }), { mode: 'testnet', earn: true }) || ''));
  });
  await test('circuit breaker watches the whole account, so a loss above the money cap cannot hide', async () => {
    const fx = fakeBybit({ bal: { USDT: 10000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx, { AT_CAP_USD: '500' }); fx.bal.USDT /= 2; // half of the account gone; the capped $500 still looks fine
    const b = await run(scanOf(), fx, { AT_CAP_USD: '500' }); assert(!b.r.done && /fell 4[5-9]%/.test(b.r.reason), b.r.reason);
  });
  await test('new-pick limit is per day: later runs the same morning cannot buy 3 more each time', async () => {
    const many = ['A', 'B', 'C', 'D', 'E', 'G'].map(sym => ({ sym, type: 'buy', entry: 10, risk: 0.1, safety: 8.5 }));
    const pxs = { BTC: 50000, A: 10, B: 10, C: 10, D: 10, E: 10, G: 10 };
    const fx = fakeBybit({ bal: { USDT: 20000 }, px: pxs });
    await run(scanOf({ picks: many }), fx, { AT_SCOPE: 'core+picks' });
    const second = await run(scanOf({ picks: many }), fx, { AT_SCOPE: 'core+picks' });
    const held = ['A', 'B', 'C', 'D', 'E', 'G'].filter(c => fx.bal[c] > 0).length;
    assert.strictEqual(held, 3, 'only 3 picks bought across the whole morning, got ' + held); assert(second.r.done);
    const nextDay = scanOf({ picks: many, top: { ranAt: new Date(NOW + 86400000).toISOString() } });
    await run(nextDay, fx, { AT_SCOPE: 'core+picks' }, NOW + 86400000);
    assert(['A', 'B', 'C', 'D', 'E', 'G'].filter(c => fx.bal[c] > 0).length > 3, 'a new day allows new picks');
  });
  await test('core check: a scan that disagrees with Bybit\'s own Bitcoin prices is refused (live)', async () => {
    const up = Array.from({ length: 200 }, (_, i) => 40000 + i * 50), down = up.slice().reverse();
    assert.strictEqual(coreCheck(up, true), null); assert(/tampered/.test(coreCheck(up, false)));
    assert(/tampered/.test(coreCheck(down, true))); assert(/couldn't confirm/.test(coreCheck(up.slice(0, 50), true)));
    const flat = Array.from({ length: 200 }, () => 50000); flat[199] = 50200; assert.strictEqual(coreCheck(flat, false), null, 'right at the average the sources may disagree');
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }); fx.klines = down.map(c => c);
    const { r } = await run(scanOf(), fx, { AUTOTRADE: 'live' }); assert(!r.done && /tampered/.test(r.reason), r.reason); assert(!fx.calls.some(c => c.p === '/v5/order/create'));
  });
  await test('every Bybit call has a time limit, so a stuck connection cannot freeze the bot', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    await run(scanOf(), fx); assert(fx.calls.length && fx.calls.every(c => c.signal), 'missing timeout');
  });
  await test('a stop that repeats each morning goes to Telegram once a day, not every run', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const old = scanOf({ top: { ranAt: new Date(NOW - 86400000).toISOString() } });
    const a = await run(old, fx), b = await run(old, fx); assert.strictEqual(a.sent.length + b.sent.length, 1);
  });
  // ---- large accounts, and orders that go wrong ----
  for (const size of [10000, 80000, 330000, 2000000]) await test(`large account ($${size.toLocaleString('en-US')}): out of Bitcoin, and back in, within one run`, async () => {
    const fx = fakeBybit({ bal: { USDT: 0, BTC: size / 50000 }, px: { BTC: 50000 } });
    const a = await run(scanOf({ market: { coreUp: false } }), fx, { AT_EARN: 'off' });
    assert(a.r.done, a.r.reason); assert(fx.bal.BTC * 50000 < 10, `still holds $${Math.round(fx.bal.BTC * 50000)} of Bitcoin after the sell signal`);
    const sold = Object.values(fx.orders); assert(sold.length <= 47 && sold.every(o => +o.cumExecValue <= Math.max(5000, size / 40) + 20), 'order sizes');
    const b = await run(scanOf(), fx, { AT_EARN: 'off' }); assert(b.r.done, b.r.reason); assert(fx.bal.BTC * 50000 > size * 0.99, `only $${Math.round(fx.bal.BTC * 50000)} back in Bitcoin`);
    assert(a.sent[0].split('\n').length < 8, 'one line per trade in Telegram, not one per order');
  });
  await test('large account: an exited pick worth $12,000 is sold completely in one run, and no stop-loss is left behind', async () => {
    const fx = fakeBybit({ bal: { USDT: 0, SOL: 120, BTC: 1 }, px: { BTC: 50000, SOL: 100 } }); fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: '120' }];
    const { r } = await run(scanOf({ coins: [{ sym: 'SOL', status: 'sell' }] }), fx, { AT_EARN: 'off' });
    assert(r.done, r.reason); assert(fx.bal.SOL < 1e-6, 'SOL left: ' + fx.bal.SOL); assert.strictEqual(fx.stops.SOLUSDT.length, 0);
  });
  await test('a small largest-order setting ($250) splits the trade, it does not slow it down', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }); await run(scanOf(), fx, { AT_MAX_ORDER_USD: '250', AT_EARN: 'off' });
    assert(fx.bal.BTC * 50000 > 1980, 'only $' + Math.round(fx.bal.BTC * 50000)); assert.strictEqual(Object.keys(fx.orders).length, 8);
  });
  await test('a new pick is at most 1% of the coin\'s own trading on Bybit; its exit is never limited', async () => {
    const fx = fakeBybit({ bal: { USDT: 200000 }, px: { BTC: 50000, SOL: 100 } }); fx.turnover = { SOL: 3e6 };
    await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.02, safety: 85 }] }), fx, { AT_EARN: 'off' });
    assert(Math.abs(fx.bal.SOL * 100 - 30000 * 0.999) < 5, 'bought $' + fx.bal.SOL * 100); assert(fx.bal.BTC * 50000 > 168000, 'the rest should be in the core');
    assert.strictEqual(+fx.stops.SOLUSDT[0].qty, Math.floor(fx.bal.SOL * 1000 + 1e-6) / 1000, 'one stop-loss covering every slice');
  });
  await test('part-filled orders: the rest is sent again until the trade is complete', async () => {
    const fx = fakeBybit({ bal: { BTC: 0.4 }, px: { BTC: 50000 }, partial: (b, n) => n % 2 ? 1 : 0.5 });
    const { r } = await run(scanOf({ market: { coreUp: false } }), fx, { AT_EARN: 'off' }); assert(r.done, r.reason); assert(fx.bal.BTC * 50000 < 10, 'left $' + fx.bal.BTC * 50000);
  });
  await test('a lost reply: the order is looked up on Bybit and not sent twice', async () => {
    const fx = fakeBybit({ bal: { USDT: 100000, BTC: 0 }, px: { BTC: 50000 }, lost: (b, n) => n === 1 });
    const { r } = await run(scanOf(), fx, { AT_EARN: 'off', AT_CAP_USD: '20000' }); assert(r.done, r.reason); const spent = 100000 - fx.bal.USDT; assert(Math.abs(spent - 20000) < 1, 'spent $' + spent);
  });
  await test('no confirmation at all: stops sending, alerts, and the next run finishes from the real balance', async () => {
    const fx = fakeBybit({ bal: { BTC: 0.4 }, px: { BTC: 50000 }, lost: (b, n) => n === 1 && 'silent' });
    const a = await run(scanOf({ market: { coreUp: false } }), fx, { AT_EARN: 'off' }); process.exitCode = 0;
    assert(!a.r.done && Object.keys(fx.orders).length === 2, 'should stop after the unconfirmed order'); assert(/didn't confirm/.test(a.sent[0]));
    const b = await run(scanOf({ market: { coreUp: false } }), fx, { AT_EARN: 'off' }); assert(b.r.done, b.r.reason); assert(fx.bal.BTC * 50000 < 10);
  });
  await test('one coin that can\'t be sold does not stop the others, and it gets its stop-loss back', async () => {
    const fx = fakeBybit({ bal: { BTC: 0.4, SOL: 50, ETH: 1 }, px: { BTC: 50000, SOL: 100, ETH: 3000 }, fail: b => b.symbol === 'SOLUSDT' && b.side === 'Sell' && !b.orderFilter }); fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: '50' }];
    const { r, sent } = await run(scanOf({ market: { coreUp: false, btcUp: false }, coins: [{ sym: 'SOL', status: 'sell' }, { sym: 'ETH', status: 'sell' }] }), fx, { AT_EARN: 'off' }); process.exitCode = 0;
    assert(!r.done && /Order failed: sell SOL/.test(sent[0]), sent[0]); assert(fx.bal.BTC < 1e-3 && fx.bal.ETH < 1e-3, 'the other sells should go through');
    assert.deepStrictEqual(fx.stops.SOLUSDT.map(x => [x.triggerPrice, x.qty]), [['81', '50']], 'back on, as far down as Binance takes');
  });
  await test('a failed core buy still leaves the new pick with its stop-loss', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, fail: b => b.symbol === 'BTCUSDT' });
    const { r } = await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, { AT_EARN: 'off' }); process.exitCode = 0;
    assert(!r.done && fx.bal.SOL > 0); assert.strictEqual((fx.stops.SOLUSDT || []).length, 1, 'SOL was bought but has no stop-loss');
  });
  await test('a stop-loss moved twice in one day is replaced, never lost; one covering too few coins is replaced too', async () => {
    const fx = fakeBybit({ bal: { USDT: 0, BTC: 0.04, SOL: 10 }, px: { BTC: 50000, SOL: 100 } }); const held = safety => scanOf({ coins: [{ sym: 'SOL', status: 'in', safety }] });
    await run(held(80), fx, { AT_EARN: 'off' }); await run(held(85), fx, { AT_EARN: 'off' }); assert.deepStrictEqual((fx.stops.SOLUSDT || []).map(x => x.triggerPrice), ['85'], 'second stop of the day');
    fx.stops.SOLUSDT = [{ triggerPrice: '85', qty: '4' }]; await run(held(85), fx, { AT_EARN: 'off' }); assert.deepStrictEqual(fx.stops.SOLUSDT.map(x => +x.qty), [10]);
  });
  await test('money on its way back from Earn is not mistaken for a loss, and is spent once it arrives', async () => {
    const fx = fakeBybit({ bal: { USDT: 200 }, px: { BTC: 50000 }, earn: 1800 }), up = scanOf({ market: { earn: { stage: 'up', share: 0, why: 'up' } } });
    const a = await run(up, fx); assert(a.r.done, a.r.reason); assert.strictEqual(fx.earn, 0);
    const b = await run(up, fx); assert(b.r.done, 'second run: ' + b.r.reason); assert.strictEqual(Math.round(b.r.plan.value), 2000);
    fx.bal.USDT += fx.redeeming; Object.keys(fx.redeems).forEach(k => fx.redeems[k] = 'Success');
    const c = await run(up, fx); assert(c.r.done, c.r.reason); assert(fx.bal.BTC * 50000 > 1980, 'in Bitcoin: $' + fx.bal.BTC * 50000);
  }, 'bybit');
  await test('a pick followed outside the scan\'s list: its stop trails and its exit is sold', async () => {
    const fx = fakeBybit({ bal: { USDT: 0, BTC: 0.04, SOL: 10 }, px: { BTC: 50000, SOL: 100 } }); fx.stops.SOLUSDT = [{ triggerPrice: '80', qty: '10' }];
    const f = c => scanOf({ top: { followed: [Object.assign({ sym: 'SOL', top50: false }, c)] } });
    const a = await run(f({ status: 'in', safety: 85 }), fx, { AT_EARN: 'off' }); assert(a.r.done, a.r.reason); assert.deepStrictEqual(fx.stops.SOLUSDT.map(x => x.triggerPrice), ['85']); assert.strictEqual(Math.round(a.r.plan.value), 3000);
    await run(f({ status: 'sell' }), fx, { AT_EARN: 'off' }); assert(fx.bal.SOL < 1e-6, 'not sold');
  });
  await test('the bot\'s own pick with no data in the scan: kept, counted, its stop left in place, one clear warning a day', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } });
    await run(scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] }), fx, { AT_EARN: 'off' }); const sol = fx.bal.SOL; assert(sol > 0);
    const day2 = scanOf({ top: { ranAt: new Date(NOW + 864e5).toISOString() } });
    const b = await run(day2, fx, { AT_EARN: 'off' }, NOW + 864e5); assert(b.r.done, b.r.reason); assert(/🔴 CHECK SOL/.test(b.sent[0]) && /stays at \$85/.test(b.sent[0]), b.sent[0]);
    assert.strictEqual(fx.bal.SOL, sol); assert.strictEqual(fx.stops.SOLUSDT.length, 1); assert(b.r.plan.value > 1990, 'SOL must still count: ' + b.r.plan.value);
    const c = await run(day2, fx, { AT_EARN: 'off' }, NOW + 864e5); assert.strictEqual(c.sent.length, 0, 'the same warning should not repeat every run');
  });
  await test('a failed order stops the buying and alerts', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 }, fail: b => b.side === 'Buy' });
    const { r, sent } = await run(scanOf(), fx); process.exitCode = 0;
    assert(!r.done && /order failed/.test(r.reason)); assert(sent.some(t => /Order failed/.test(t)));
  });
  await test('the public log never shows amounts', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }); const lines = [], orig = console.log;
    console.log = (...a) => lines.push(a.join(' ')); try { await run(scanOf(), fx); } finally { console.log = orig; }
    assert(!lines.some(l => /\$\d|2000|USDT \d/.test(l)), 'log shows an amount: ' + lines.join(' | '));
  });

  await test('sizing by strength: a pick with size 1.5 gets 1.5x the money', () => {
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85, size: 1.5 }] });
    const p = plan({ scan, bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, inst: INST, now: NOW });
    assert.strictEqual(p.orders.find(o => o.symbol === 'SOL').usdt, 300);
  });
  await test('breadth filter: no new picks when the scan says breadth is too low', () => {
    const scan = scanOf({ market: { breadthOk: false }, picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
    const p = plan({ scan, bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, inst: INST, now: NOW });
    assert(!p.orders.some(o => o.symbol === 'SOL'), JSON.stringify(p.orders));
  });
  await test('stop-loss prices are rounded down to the coin\'s price step', () => {
    const scan = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85.4567 }] });
    const p = plan({ scan, bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 }, inst: Object.assign({}, INST, { SOL: Object.assign({}, INST.SOL, { tick: 0.01 }) }), now: NOW });
    assert.deepStrictEqual(p.stops.map(w => [w.symbol, w.trigger]), [['SOL', 85.45]]);
  });
  // Bybit Earn: the recall rule from engine/earn.js decides how much waiting cash sits in Flexible Savings
  const PROD = { productId: '428', min: 1, max: Infinity, precision: 4 };
  const bear = { stage: 'bear', share: 0.9, why: 'bear' }, flip = { stage: 'flip', share: 0, why: 'flip' }, turning = { stage: 'turning', share: 0.45, why: 'turning' };
  const cash = earnStage => scanOf({ market: { coreUp: false, btcUp: false, earn: earnStage } });
  await test('Earn: bear market → 90% of the waiting cash into Earn, 10% kept ready', () => {
    const p = plan({ scan: cash(bear), bal: { USDT: 2000 }, px: { BTC: 50000 }, inst: INST, now: NOW, earn: { bal: 0, product: PROD } });
    assert.deepStrictEqual(p.earn.map(m => [m.type, m.usdt]), [['stake', 1800]]); assert.strictEqual(p.orders.length, 0);
  });
  await test('Earn: turning → half comes back out', () => {
    const p = plan({ scan: cash(turning), bal: { USDT: 200 }, px: { BTC: 50000 }, inst: INST, now: NOW, earn: { bal: 1800, product: PROD } });
    assert.deepStrictEqual(p.earn.map(m => [m.type, m.usdt]), [['redeem', 900]]);
  });
  await test('Earn: within 2% of the 150-day, or no reading in the scan → everything out', () => {
    for (const st of [flip, undefined]) {
      const p = plan({ scan: cash(st), bal: { USDT: 200 }, px: { BTC: 50000 }, inst: INST, now: NOW, earn: { bal: 1800, product: PROD } });
      assert.deepStrictEqual(p.earn.map(m => [m.type, m.usdt]), [['redeem', 1800]]);
    }
  });
  await test('Earn: buy signal with cash still in Earn → buys with what is free, redeems the rest for the next run', () => {
    const p = plan({ scan: scanOf({ market: { earn: { stage: 'up', share: 0, why: 'up' } } }), bal: { USDT: 500 }, px: { BTC: 50000 }, inst: INST, now: NOW, earn: { bal: 1500, product: PROD } });
    assert.deepStrictEqual(p.orders.map(o => [o.type, o.symbol, o.usdt]), [['buy', 'BTC', 500]]);
    assert.deepStrictEqual(p.earn.map(m => [m.type, m.usdt]), [['redeem', 1500]]); assert.strictEqual(p.value, 2000);
  });
  await test('Earn: small differences are left alone (no churn)', () => {
    const p = plan({ scan: cash(bear), bal: { USDT: 210 }, px: { BTC: 50000 }, inst: INST, now: NOW, earn: { bal: 1790, product: PROD } });
    assert.strictEqual(p.earn.length, 0);
  });
  await test('end to end: Earn deposit after the trades, reported in Telegram; a second run does nothing', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const a = await run(cash(bear), fx); assert(a.r.done); assert(/Moved \$1,800 into Bybit Earn/.test(a.sent[0]), a.sent[0]); assert.strictEqual(fx.earn, 1800);
    const b = await run(cash(bear), fx); assert.strictEqual(b.r.actions, 0);
  }, 'bybit');
  await test('end to end: a redeem goes in before the buy', async () => {
    const fx = fakeBybit({ bal: { USDT: 500 }, px: { BTC: 50000 }, earn: 1500 });
    const { r } = await run(scanOf({ market: { earn: { stage: 'up', share: 0, why: 'up' } } }), fx); assert(r.done);
    const order = fx.calls.filter(c => /place-order|order\/create/.test(c.p)).map(c => c.body.side || c.body.orderType);
    assert.deepStrictEqual(order, ['Redeem', 'Buy']);
  }, 'bybit');
  await test('end to end: key without Earn permission → still trades, warns once in Telegram', async () => {
    const fx = fakeBybit({ bal: { USDT: 100, BTC: 0.04 }, px: { BTC: 50000 }, earnOn: false });
    const { r, sent } = await run(cash(bear), fx); assert(r.done); assert(/Sold/.test(sent[0]) && /Earn not used today/.test(sent[0]), sent[0]);
  }, 'bybit');
  await test('AT_EARN=off: the bot never touches Earn', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } });
    const { r } = await run(cash(bear), fx, { AT_EARN: 'off' }); assert(r.done, r.reason); assert(!fx.calls.some(c => /earn/.test(c.p)));
  });

  const st0 = fx => JSON.parse(fs.readFileSync(fx.stateFile, 'utf8'));
  // ---- the check after trading (autotrade/check.js): Bybit misbehaves on purpose, every fault must be caught ----
  const { dryRunCheck } = require('./check');
  const alarm = sent => sent.join('\n').split('\n').filter(l => /🔴 CHECK:/.test(l)).join('\n');
  // edit: changes Bybit's answers. After trading = from the first time the bot asks for all open orders or balances again
  const twist = (fx, edit) => { const real = fx.fetch; fx.fetch = async (url, opt) => { const u = new URL(url), body = opt.body ? JSON.parse(opt.body) : null, quick = edit(u, body); if (quick) return quick; const r = await real(url, opt), j = await r.json(); return { ok: true, json: async () => edit(u, body, j) || j }; }; return fx; };
  const OK = result => ({ ok: true, json: async () => ({ retCode: 0, retMsg: 'OK', result }) });
  const PICK = scanOf({ picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }], coins: [{ sym: 'SOL', status: 'buy', safety: 85 }] });
  const isStop = b => b && b.orderFilter === 'tpslOrder' && b.triggerPrice;
  const BOT_FAULTS = [
    ['Bybit accepts a stop-loss but loses it', () => twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), (u, b, j) => !j && isStop(b) ? OK({ orderId: 'x' }) : null), PICK, /SOL .* has NO stop-loss/],
    ['the stop-loss lands at the wrong price', () => twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), (u, b, j) => { if (j && u.pathname === '/v5/order/realtime' && u.searchParams.get('orderFilter')) j.result.list = j.result.list.map(o => Object.assign({}, o, { triggerPrice: '70' })); return j; }), PICK, /stop-loss for SOL is at \$70/],
    ['the stop-loss covers half the coins', () => twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), (u, b, j) => { if (j && u.pathname === '/v5/order/realtime' && u.searchParams.get('orderFilter')) j.result.list = j.result.list.map(o => Object.assign({}, o, { qty: String(o.qty / 2) })); return j; }), PICK, /covers only 50%/],
    ['a sale is reported as done but the coins are still there', () => { const fx = fakeBybit({ bal: { USDT: 100, BTC: 0.04, SOL: 5 }, px: { BTC: 50000, SOL: 100 } }); return twist(fx, (u, b, j) => { if (j && u.pathname === '/v5/account/wallet-balance') j.result.list[0].coin.find(c => c.coin === 'SOL').walletBalance = '5'; return j; }); }, scanOf({ coins: [{ sym: 'SOL', status: 'sell' }] }), /SOL should have been sold/],
    ['Bitcoin is still there after the core sale', () => twist(fakeBybit({ bal: { USDT: 100, BTC: 0.04 }, px: { BTC: 50000 } }), (u, b, j) => { if (j && u.pathname === '/v5/account/wallet-balance') j.result.list[0].coin.find(c => c.coin === 'BTC').walletBalance = '0.04'; return j; }), scanOf({ market: { coreUp: false } }), /Bitcoin should all be sold/],
    ['an order nobody asked for is open', () => twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => { if (j && u.pathname === '/v5/order/realtime' && !u.searchParams.get('symbol')) j.result.list = [{ symbol: 'ETHUSDT', orderId: 'q', orderStatus: 'New' }]; return j; }), scanOf(), /1 order is still open.*ETHUSDT/],
    ['the account loses 20% while trading', () => { let sold = false; return twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => { if (b && b.side === 'Buy') sold = true; if (j && sold && u.pathname === '/v5/account/wallet-balance') j.result.list[0].coin.forEach(c => { c.walletBalance = String(c.walletBalance * 0.8); }); return j; }); }, scanOf(), /lost 2\d\.\d% during trading|lost 20\.\d% during trading/],
    ['something was borrowed', () => twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => { if (j && u.pathname === '/v5/account/wallet-balance') j.result.list[0].coin.push({ coin: 'ETH', walletBalance: '-0.5', locked: '0' }); return j; }), scanOf(), /ETH balance is negative/],
    ['the account can\'t be read after trading', () => { let traded = false; return twist(fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), (u, b, j) => { if (b && b.side === 'Buy') traded = true; if (!j && traded && u.pathname === '/v5/account/wallet-balance') throw new Error('network down'); return j; }); }, scanOf(), /couldn't be read again after trading/]
  ];
  await test(`check after trading: all ${BOT_FAULTS.length} planted Bybit faults are caught and sent to Telegram`, async () => {
    const missed = [];
    for (const [name, make, scan, want] of BOT_FAULTS) { const { sent } = await run(scan, make(), { AT_EARN: 'off' }); if (!want.test(alarm(sent))) missed.push(`${name}: ${alarm(sent) || 'silence'}`); }
    assert(!missed.length, 'not caught:\n' + missed.join('\n'));
  });
  await test('check after trading: the same problem is sent once a day, and /status shows it', async () => {
    const fx = BOT_FAULTS[5][1](), a = await run(scanOf(), fx, { AT_EARN: 'off' }), b = await run(scanOf(), fx, { AT_EARN: 'off' }), c = await run(scanOf(), fx, { AT_EARN: 'off' }, NOW, [msg(1, '/status')]);
    assert(alarm(a.sent)); assert(!alarm(b.sent), 'sent twice'); assert(c.sent.some(t => /Last check .*🔴 1 order is still open/s.test(t)), c.sent.join());
  });
  await test('check after trading: normal days are quiet (buy, hold with Earn, core sale), and /status says so', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }); let r = await run(PICK, fx); assert(r.r.done && !alarm(r.sent), alarm(r.sent));
    const down = scanOf({ market: { coreUp: false, btcUp: false, earn: { stage: 'bear', share: 0.9, why: 'x' } }, coins: [{ sym: 'SOL', status: 'in', safety: 85 }] }); r = await run(down, fx); assert(r.r.done && !alarm(r.sent), alarm(r.sent));
    r = await run(down, fx, {}, NOW, [msg(1, '/status')]); assert(r.sent.some(t => /🟢 the account matches the plan/.test(t)), r.sent.join());
  });
  await test('check after trading: differences from the dry run are noticed', () => {
    const scan = { live: { days: ['2026-12-21', '2026-12-22'], bot: { fills: [{ date: '2026-12-22', order: 'Buy SOL' }, { date: '2026-12-22', order: 'Sell ADA' }, { date: '2026-12-22', order: 'Buy BTC (core)' }] } } };
    assert.deepStrictEqual(dryRunCheck(scan, { '2026-12-22': ['Buy SOL', 'Buy BTC'] }), []);
    const d = dryRunCheck(scan, { '2026-12-22': ['Buy XRP'] }, ['ADA']); assert(d.length === 3 && /dry run did "Buy SOL"/.test(d[0]) && /"Sell ADA"/.test(d[1]) && /bot did "Buy XRP"/.test(d[2]), d.join());
  });
  await test('a crash is never silent: it is reported to Telegram', () => {
    const src = fs.readFileSync(path.join(__dirname, 'run.js'), 'utf8'); assert(/main\(\)\.catch\(async e => \{[\s\S]*BOT CRASHED/.test(src), 'the crash message is gone');
  });

  // ---- the check-only run (autotrade/checkonly.js): live Bybit, reading only ----
  const CHECK = { AUTOTRADE: 'check', AT_CHECK_NOW: '1', AT_EARN: 'off' }, LIVEKEY = Object.assign({}, TRADE_KEY, { permissions: Object.assign({}, TRADE_KEY.permissions, { Earn: [] }) });
  const real = o => Object.assign({ sym: 'SOL', status: 'out', top50: true, bybit: true, px: 100 }, o), CS = scanOf({ coins: [real(), { sym: 'BTC', status: 'out', px: 50000 }], picks: [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.1, safety: 85 }] });
  const mk = (o = {}) => fakeBybit(Object.assign({ bal: { USDT: 100, BTC: 0.04, SOL: 5 }, px: { BTC: 50000, SOL: 100 }, key: LIVEKEY }, o)), posts = fx => fx.calls.filter(c => c.body).length;
  await test('check-only: Bybit is only read, never written to, even with trades waiting', async () => {
    const fx = mk(), before = JSON.stringify(fx.bal), { r, sent } = await run(CS, fx, CHECK); assert(r.done, r.reason); assert.strictEqual(posts(fx), 0); assert.strictEqual(JSON.stringify(fx.bal), before);
    assert(sent.length === 1 && /no orders placed/.test(sent[0]) && /✅ Key/.test(sent[0]) && /2 of 2 ready/.test(sent[0]) && /A live run now would: sell 5 SOL/.test(sent[0]), sent[0]);
    assert(!st0(fx).buys && !st0(fx).lastValue && !st0(fx).picks, 'it left trading notes behind');
  });
  await test('check-only: the client itself refuses every order, stop, cancel and Earn move', async () => {
    const fx = mk(), bx = client({ mode: 'check', key: 'k', secret: 's', fetchFn: fx.fetch });
    for (const f of [() => bx.buyUsdt('BTCUSDT', 50, 'a'), () => bx.sellQty('BTCUSDT', 1, 'b'), () => bx.stopLoss('SOLUSDT', 1, 80, 'c'), () => bx.cancelStops('SOLUSDT'), () => bx.earnOrder('Stake', 'USDT', 5, '1', 'd')]) await assert.rejects(f, /check-only/);
    assert.strictEqual(fx.calls.length, 0);
    const src = fs.readFileSync(path.join(__dirname, 'bybit.js'), 'utf8'); assert.strictEqual((src.match(/fetchFn\(/g) || []).length, 1, 'every request must go through the one locked door');
  });
  await test('check-only: an empty account is planned with a pretend $500, and it works at any time of day', async () => {
    const { r, sent } = await run(CS, mk({ bal: {} }), CHECK, NOW + 8 * 36e5); assert(r.done, r.reason); assert(/pretend \$500/.test(sent[0]) && /buy SOL with \$50 · buy BTC with \$450 · set the SOL stop-loss at \$85/.test(sent[0]), sent[0]);
  });
  await test('check-only: finds a bad key, a wrong clock, a trend that differs, a missing coin, odd prices, an Earn problem', async () => {
    const see = async (o, env, s, edit) => { const fx = mk(o); if (edit) edit(fx); const x = await run(s || CS, fx, Object.assign({}, CHECK, env)); assert.strictEqual(posts(fx), 0); return x; };
    let x = await see({ key: Object.assign({}, LIVEKEY, { ips: ['*'] }) }); assert(!x.r.done && /❌ Key: .*IP address/.test(x.sent[0]), x.sent[0]);
    x = await see({ key: Object.assign({}, LIVEKEY, { permissions: Object.assign({}, LIVEKEY.permissions, { Wallet: ['Withdraw'] }) }) }); assert(!x.r.done && /❌ Key/.test(x.sent[0]));
    x = await see({ key: Object.assign({}, LIVEKEY, { readOnly: 1 }) }); assert(x.r.done && /🟡 the key is read-only/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, null, fx => { fx.skew = 9000; }); assert(!x.r.done && /❌ Clock/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, Object.assign({}, CS, { market: Object.assign({}, CS.market, { coreUp: false }) })); assert(!x.r.done && /❌ Bitcoin's trend/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, Object.assign({}, CS, { coins: [...CS.coins, real({ sym: 'GONE' })] })); assert(/could be read|skipped: GONE/.test(x.sent[0]), x.sent[0]);
    x = await see({}, {}, Object.assign({}, CS, { coins: [real({ px: 50 }), ...CS.coins.slice(1)] })); assert(/SOL \((Bybit|Binance) 100, scan 50\)/.test(x.sent[0]), x.sent[0]);
    if (!ON_BINANCE) { x = await see({ earnOn: false, key: TRADE_KEY }, { AT_EARN: 'on' }); assert(/Earn can't be used/.test(x.sent[0]), x.sent[0]); }
    x = await see({}, {}, Object.assign({}, CS, { ranAt: new Date(NOW - 864e5).toISOString() })); assert(/would stop here: today's scan hasn't run/.test(x.sent[0]), x.sent[0]);
  });
  await test('check-only: says so when Telegram is not set up', async () => {
    const fx = mk(), log = console.log, lines = []; fs.writeFileSync(file, JSON.stringify(CS)); console.log = (...a) => lines.push(a.join(' '));
    try { await main({ env: Object.assign({ BYBIT_KEY: 'k', BYBIT_SECRET: 's' }, CHECK), fetchFn: fx.fetch, wait: async () => {}, now: NOW, scanFile: file, stateFile: fx.stateFile }); } finally { console.log = log; }
    assert(/could NOT be sent/.test(lines.join()), lines.join());
  });
  await test('check-only on the daily schedule waits for today\'s scan, then reports', async () => {
    const fx = mk(), E = { AUTOTRADE: 'check', AT_EARN: 'off' }, a = await run(Object.assign({}, CS, { ranAt: new Date(NOW - 864e5).toISOString() }), fx, E), b = await run(CS, fx, E);
    assert(/hasn't run yet/.test(a.sent[0]) && /CHECK-ONLY RUN/.test(b.sent[0]), a.sent + b.sent);
  });
  await test('check-only on the daily schedule: one report a day; /stop still works; the log shows no amounts', async () => {
    const fx = mk(), E = { AUTOTRADE: 'check', AT_EARN: 'off' }, log = console.log, lines = []; console.log = (...a) => lines.push(a.join(' ')); let a, b, c;
    try { a = await run(CS, fx, E); b = await run(CS, fx, E); c = await run(CS, fx, E, NOW, [msg(1, '/stop')]); } finally { console.log = log; }
    assert(a.sent.length === 1 && b.sent.length === 0 && c.sent.some(t => /Paused by your/.test(t))); assert(!/\$|100|2,6/.test(lines.join('\n').replace(/\d\d:\d\d:\d\d/g, '')), lines.join('\n'));
  });

  // ---- Binance only (autotrade/binance.js) ----
  const BN = require('./binance').client;
  const speak = (body, status = 200) => { const seen = []; return { seen, f: async (url, o) => { seen.push({ url, o }); return { ok: status < 400, status, json: async () => typeof body === 'function' ? body(url, o) : body }; } }; };
  await test('Binance: signing matches the example in Binance\'s own documentation; the key travels in the header, never the address', async () => {
    const secret = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j', q = 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
    assert.strictEqual(BN({ mode: 'live', key: 'K', secret }).sign(q), 'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
    const x = speak({}); await BN({ mode: 'live', key: 'KEY1', secret, fetchFn: x.f, now: () => 1700000000000 }).buyUsdt('BTCUSDT', 50, 'id1');
    const [body, sig] = new URL(x.seen[0].url).search.slice(1).split('&signature='); assert.strictEqual(sig, crypto.createHmac('sha256', secret).update(body).digest('hex'));
    assert(!x.seen[0].url.includes('KEY1') && x.seen[0].o.headers['X-MBX-APIKEY'] === 'KEY1' && x.seen[0].o.signal);
    assert(/side=BUY&type=MARKET/.test(body) && /quoteOrderQty=50&/.test(body) && /newClientOrderId=id1/.test(body), body);
  });
  await test('Binance: practice and live go to different addresses; check-only reads live; amounts are never written as 3e-7', async () => {
    for (const [mode, host] of [['testnet', 'testnet.binance.vision'], ['live', 'api.binance.com'], ['check', 'api.binance.com']]) { const x = speak({ price: '1' }); await BN({ mode, fetchFn: x.f }).ticker('BTCUSDT'); assert.strictEqual(new URL(x.seen[0].url).host, host); }
    const x = speak({}); await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: x.f }).stopLoss('PEPEUSDT', 123456789, 0.00000032, 'a'); const q = new URL(x.seen[0].url).searchParams;
    assert.deepStrictEqual([q.get('quantity'), q.get('stopPrice'), q.get('type'), q.get('side')], ['123456789', '0.00000032', 'STOP_LOSS', 'SELL']);
  });
  await test('Binance check-only: every order, stop and cancel is refused before it leaves; only Binance\'s own "would you accept this?" test goes out', async () => {
    const x = speak([]), c = BN({ mode: 'check', key: 'k', secret: 's', fetchFn: x.f });
    for (const f of [() => c.buyUsdt('BTCUSDT', 50, 'a'), () => c.sellQty('BTCUSDT', 1, 'a'), () => c.stopLoss('BTCUSDT', 1, 1, 'a')]) await assert.rejects(async () => f(), /check-only/);
    const y = speak(u => /openOrders/.test(u) ? [{ symbol: 'BTCUSDT', orderId: 7, type: 'STOP_LOSS', side: 'SELL', stopPrice: '1', origQty: '1', executedQty: '0' }] : {}); await assert.rejects(BN({ mode: 'check', key: 'k', secret: 's', fetchFn: y.f }).cancelStops('BTCUSDT'), /check-only/);
    assert.strictEqual(x.seen.length, 0); assert(y.seen.every(s => s.o.method === 'GET')); await c.testStop('BTCUSDT', 1, 1); assert(/\/order\/test\?/.test(x.seen[0].url));
  });
  await test('Binance errors: "busy" is retried, "nobody knows" is looked up and never sent twice, a plain no is a no', async () => {
    const code = async (body, status) => { try { await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: speak(body, status).f }).buyUsdt('BTCUSDT', 50, 'a'); return 'ok'; } catch (e) { return e.code; } };
    assert.strictEqual(await code({ code: -1003, msg: '' }, 429), 10006); assert.strictEqual(await code(null, 429), 10006); assert.strictEqual(await code({ code: -1015, msg: '' }, 400), 10006);
    for (const c of [-1000, -1001, -1006, -1007]) assert.strictEqual(await code({ code: c, msg: '' }, 400), undefined);
    assert.strictEqual(await code(null, 502), undefined); assert.strictEqual(await code({ code: -2010, msg: '' }, 503), undefined); assert.strictEqual(await code(null, 200), undefined);
    assert.strictEqual(await code({ code: -2010, msg: '' }, 400), -2010); assert.strictEqual(await code(null, 403), 403);
  });
  await test('Binance orders: every status is read correctly, a part-filled one keeps its fill, a lost one is "not found"', async () => {
    const st = async (status, qty = '0') => (await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: speak({ status, executedQty: qty, cummulativeQuoteQty: String(qty * 10) }).f }).order('BTCUSDT', 'a')).status;
    assert.deepStrictEqual([await st('FILLED', '1'), await st('EXPIRED'), await st('EXPIRED', '0.4'), await st('CANCELED', '0.4'), await st('REJECTED'), await st('NEW'), await st('PARTIALLY_FILLED', '0.2')], ['Filled', 'Cancelled', 'PartiallyFilledCanceled', 'PartiallyFilledCanceled', 'Rejected', 'NEW', 'PARTIALLY_FILLED']);
    assert.strictEqual(await BN({ mode: 'live', key: 'k', secret: 's', fetchFn: speak({ code: -2013, msg: '' }, 400).f }).order('BTCUSDT', 'a'), null);
  });
  await test('Binance: only our own stop-losses are cancelled, one by one; an order you placed yourself is left alone', async () => {
    const O = (orderId, type, side) => ({ symbol: 'SOLUSDT', orderId, type, side, stopPrice: '90', origQty: '2', executedQty: '0' });
    const x = speak((u, o) => o.method === 'DELETE' ? {} : [O(1, 'STOP_LOSS', 'SELL'), O(2, 'LIMIT', 'SELL'), O(3, 'STOP_LOSS', 'BUY'), O(4, 'STOP_LOSS_LIMIT', 'SELL')]), c = BN({ mode: 'live', key: 'k', secret: 's', fetchFn: x.f });
    await c.cancelStops('SOLUSDT'); assert.deepStrictEqual(x.seen.filter(s => s.o.method === 'DELETE').map(s => new URL(s.url).searchParams.get('orderId')), ['1', '4']);
    assert.deepStrictEqual((await c.openStops('SOLUSDT')).map(o => [+o.triggerPrice, +o.qty]), [[90, 2], [90, 2]]);
  });
  await test('Binance key guard: refuses withdrawals, transfers, margin, futures, no IP lock, or any switch it doesn\'t know', () => {
    const ok = { exchange: 'binance', ipRestrict: true, createTime: 1, enableReading: true, enableSpotAndMarginTrading: true, enableWithdrawals: false, enableInternalTransfer: false, permitsUniversalTransfer: false, enableMargin: false, enableFutures: false, enableVanillaOptions: false, enablePortfolioMarginTrading: false }, L = { mode: 'live', earn: false };
    assert.strictEqual(keyCheck(ok, L), null);
    for (const k of ['enableWithdrawals', 'enableInternalTransfer', 'permitsUniversalTransfer', 'enableMargin', 'enableFutures', 'enableVanillaOptions', 'enablePortfolioMarginTrading', 'somethingNew']) assert(new RegExp('must never have.*' + k).test(keyCheck(Object.assign({}, ok, { [k]: true }), L)), k);
    assert(/IP address/.test(keyCheck(Object.assign({}, ok, { ipRestrict: false }), L))); assert(/read-only/.test(keyCheck(Object.assign({}, ok, { enableSpotAndMarginTrading: false }), L)));
    assert(/couldn't read/.test(keyCheck({ exchange: 'binance' }, L))); assert(/couldn't read/.test(keyCheck({ exchange: 'binance', testnet: true }, L)), 'the practice shortcut must never work in live mode');
  });
  // ---- Binance refuses a stop-loss more than 20% below the price ----
  const WIDE = (safety = 60, status = 'buy') => scanOf({ picks: status === 'buy' ? [{ sym: 'SOL', type: 'buy', entry: 100, risk: 0.3, safety }] : [], coins: [{ sym: 'SOL', status, safety }] }), at = fx => (fx.stops.SOLUSDT || []).map(x => +x.triggerPrice);
  await test('far stops: a safety stop too far away goes to 19% below the price, and the check after trading agrees', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }), a = await run(WIDE(), fx, { AT_EARN: 'off' }); assert(a.r.done && fx.bal.SOL > 0, a.r.reason); assert.deepStrictEqual(at(fx), [81]); assert(!alarm(a.sent), alarm(a.sent)); assert(/Stop-loss for SOL at \$81/.test(a.sent.join()), a.sent.join());
  });
  await test('far stops: at the limit it follows the price, not on every small move, and gives way to the rule once that is closer', async () => {
    const px = { BTC: 50000, SOL: 100 }, fx = fakeBybit({ bal: { USDT: 0, BTC: 0.04, SOL: 5 }, px }), go = async (p, safety) => { px.SOL = p; const x = await run(WIDE(safety, 'in'), fx, { AT_EARN: 'off' }); assert(x.r.done && !alarm(x.sent), x.r.reason + alarm(x.sent)); return at(fx); };
    assert.deepStrictEqual(await go(100, 60), [81]); assert.deepStrictEqual(await go(102, 60), [81], 'moved for 2%'); assert.deepStrictEqual(await go(110, 60), [89.1]); assert.deepStrictEqual(await go(100, 60), [81]); assert.deepStrictEqual(await go(100, 88), [88], 'the rule is closer'); assert.deepStrictEqual(await go(104, 89), [89]);
  });
  await test('far stops: the price jumps between the plan and the order', async () => {
    const px = { BTC: 50000, SOL: 100 }, fx = twist(fakeBybit({ bal: { USDT: 2000 }, px }), (u, b, j) => { if (b && b.side === 'Buy' && b.symbol === 'SOLUSDT' && j) px.SOL = 109; return j; }), { sent } = await run(WIDE(), fx, { AT_EARN: 'off' }); assert.deepStrictEqual(at(fx), [88.29]); assert(!/Couldn't set/.test(sent.join()), sent.join());
    const p2 = { BTC: 50000, SOL: 100 }, f2 = twist(fakeBybit({ bal: { USDT: 2000 }, px: p2 }), (u, b, j) => { if (b && b.side === 'Buy' && b.symbol === 'SOLUSDT' && j) p2.SOL = 96; return j; }); await run(WIDE(), f2, { AT_EARN: 'off' }); assert.deepStrictEqual(at(f2), [77.76], 'a fall lowers it too');
  });
  // ---- the stop keeper (autotrade/keeper.js), every 5 minutes ----
  const { keeper } = require('./keeper');
  const keep = async (fx, env = {}, o = {}) => { const sent = [], code = process.exitCode, r = await keeper({ env: Object.assign({ AUTOTRADE: 'live', AT_EXCHANGE: EX, BYBIT_KEY: 'k', BYBIT_SECRET: 's', BINANCE_KEY: 'k', BINANCE_SECRET: 's', TG_CHAT: '42', AT_EARN: 'off' }, env), fetchFn: o.fetch || (ON_BINANCE ? asBinance(fx) : fx.fetch), send: async t => sent.push(t), updates: async () => o.updates || [], wait: async () => {}, now: o.now || NOW + 36e5, stateFile: fx.stateFile }); process.exitCode = code; return { r, sent }; };
  const KEY = Object.assign({}, TRADE_KEY, { permissions: Object.assign({}, TRADE_KEY.permissions, { Earn: [] }) });
  const held = (rule = 60, o = {}) => { const px = { BTC: 50000, SOL: 100 }, fx = fakeBybit(Object.assign({ bal: { USDT: 0, BTC: 0.04, SOL: 5 }, px, key: KEY }, o)); fx.px = px; fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: '5' }]; fs.writeFileSync(fx.stateFile, JSON.stringify({ guard: { SOL: { rule, low: ON_BINANCE ? 0.8 : 0, qty: 5 } } })); return fx; };
  await test('stop keeper: follows a fall down in steps, never below the rule, never up, and says nothing about it', async () => {
    const fx = held(60), seen = []; for (const p of [100, 99, 96, 90, 95, 105, 84, 78, 72, 70, 66]) { fx.px.SOL = p; const { r, sent } = await keep(fx); assert(r.done, r.reason); assert(!sent.length, sent.join()); seen.push(at(fx)[0]); }
    assert.deepStrictEqual(seen, [81, 81, 77.76, 72.9, 72.9, 72.9, 68.04, 63.18, 60, 60, 60]);
  });
  await test('stop keeper: the morning run tells it what to keep, and an exited coin is dropped', async () => {
    const px = { BTC: 50000, SOL: 100 }, fx = fakeBybit({ bal: { USDT: 2000 }, px }); await run(WIDE(60), fx, { AT_EARN: 'off' }); const g = st0(fx).guard; assert(g.SOL.rule === 60 && Math.abs(g.SOL.qty - fx.bal.SOL) < 1e-9, JSON.stringify(g));
    fx.key = KEY; px.SOL = 90; const { r } = await keep(fx); assert(r.moved === 1, JSON.stringify(r)); assert.deepStrictEqual(at(fx), [72.9]);
    await run(scanOf({ coins: [{ sym: 'SOL', status: 'sell' }] }), fx, { AT_EARN: 'off' }); assert.deepStrictEqual(st0(fx).guard, {});
  });
  await test('stop keeper: a missing stop is put back, and Telegram hears about it once', async () => {
    const fx = held(60); fx.stops.SOLUSDT = []; const a = await keep(fx), b = await keep(fx); assert.deepStrictEqual(at(fx), [81]); assert(/no full stop-loss.*Put back at \$81/.test(a.sent.join()), a.sent.join()); assert(!b.sent.length);
    fx.stops.SOLUSDT = [{ triggerPrice: '81', qty: '2' }]; await keep(fx); assert.deepStrictEqual(fx.stops.SOLUSDT.map(x => +x.qty), [5], 'half covered');
  });
  await test('stop keeper: a coin its stop has sold is reported once and forgotten; nothing is bought back', async () => {
    const fx = held(60); fx.bal.SOL = 0; fx.stops.SOLUSDT = []; const a = await keep(fx), b = await keep(fx); assert(/SOL is no longer in the account/.test(a.sent.join())); assert(!b.sent.length && !Object.keys(st0(fx).guard).length); assert(!fx.calls.some(c => c.p === '/v5/order/create'));
  });
  await test('stop keeper: the price falls through the rule while there is no stop, so the coin is sold', async () => {
    const fx = held(60); fx.stops.SOLUSDT = []; fx.px.SOL = 58; const { r, sent } = await keep(fx); assert(r.done, r.reason); assert(fx.bal.SOL < 0.01, 'still held: ' + fx.bal.SOL); assert(/Sold SOL: the price fell through/.test(sent.join()), sent.join());
  });
  await test('stop keeper: it crashes to below the rule in the instant between taking the old stop off and putting the new one on', async () => {
    if (!ON_BINANCE) return; const fx = held(60); fx.px.SOL = 84; const { r, sent } = await keep(twist(fx, (u, b, j) => { if (j && u.pathname === '/v5/order/cancel-all') fx.px.SOL = 55; return j; })); assert(r.done, r.reason); assert(fx.bal.SOL < 0.01, 'still held'); assert(/Sold SOL/.test(sent.join()), sent.join());
  });
  await test('stop keeper: a new stop is refused every time: the coin is reported at once, and covered again as soon as it can be', async () => {
    let on = true; const fx = held(60, { fail: b => on && b.orderFilter === 'tpslOrder' }); fx.px.SOL = 90; const a = await keep(fx), b = await keep(fx); assert(!a.r.done && /🔴 CHECK: SOL may have NO stop-loss/.test(a.sent.join()), a.sent.join()); assert(!b.sent.length, 'told twice'); on = false; const c = await keep(fx); assert.deepStrictEqual(at(fx), [72.9]); assert(/Put back at \$72\.9/.test(c.sent.join()));
  });
  await test('stop keeper: Binance unreachable: the old stop stays, one message after 15 minutes, one a day', async () => {
    const fx = held(60); fx.px.SOL = 90; const down = async () => { throw new Error('network down'); }, n = []; for (let i = 0; i < 6; i++) n.push((await keep(fx, {}, { fetch: down })).sent.length); assert.deepStrictEqual(n, [0, 0, 1, 0, 0, 0]); assert.deepStrictEqual(at(fx), [81]); assert((await keep(fx)).r.done); assert.deepStrictEqual(at(fx), [72.9]);
  });
  await test('stop keeper: one coin in trouble does not stop the others', async () => {
    const fx = held(60); fx.bal.ZZZ = 5; const s = st0(fx); s.guard = { ZZZ: { rule: 1, qty: 5 }, SOL: s.guard.SOL }; fs.writeFileSync(fx.stateFile, JSON.stringify(s)); fx.px.SOL = 90; const { r } = await keep(fx); assert(!r.done); assert.deepStrictEqual(at(fx), [72.9]);
  });
  await test('stop keeper: /stop is read within 5 minutes and leaves the stops alone; check-only and off do nothing; a key that can withdraw is refused', async () => {
    const fx = held(60); fx.px.SOL = 90; const a = await keep(fx, {}, { updates: [msg(1, '/stop')] }); assert(/Paused by your \/stop/.test(a.sent.join())); assert.deepStrictEqual(at(fx), [81]); assert(st0(fx).paused); await keep(fx, {}, { updates: [msg(2, '/resume')] }); assert.deepStrictEqual(at(fx), [72.9]);
    for (const m of ['check', 'off']) { const f2 = held(60); f2.px.SOL = 90; await keep(f2, { AUTOTRADE: m }); assert.deepStrictEqual(at(f2), [81]); assert(!f2.calls.length); }
    const f3 = held(60, { key: Object.assign({}, KEY, { permissions: Object.assign({}, KEY.permissions, { Wallet: ['Withdraw'] }) }) }); f3.px.SOL = 90; const c = await keep(f3); assert(!c.r.done && /can't be moved: .*must never have/.test(c.sent.join()), c.sent.join()); assert.deepStrictEqual(at(f3), [81]);
  });
  await test('stop keeper: every look leaves a time stamp, also with nothing to keep and in check-only mode', async () => {
    for (const [o, g] of [[{}, null], [{ AUTOTRADE: 'check' }, 1]]) { const fx = held(60); fs.writeFileSync(fx.stateFile, JSON.stringify({ keep: { at: 5 }, guard: {} })); await keep(fx, o, { now: NOW + 7 }); assert.strictEqual(st0(fx).keep.at, NOW + 7, String(g)); }
  });
  await test('stop keeper: the new stop goes on but the reply is lost: it is found on Binance, with no false alarm', async () => {
    const fx = held(60); fx.px.SOL = 90; const real = ON_BINANCE ? asBinance(fx) : fx.fetch, sentAll = []; const a = await keep(fx, {}, { fetch: async (u, o) => { const r = await real(u, o); if (/order(\/create)?(\?|$)/.test(String(u).replace(/^https:\/\/[^/]+/, '')) && o.method === 'POST' && !/test/.test(u) && !/cancel/.test(u)) throw new Error('reply lost'); return r; } }); sentAll.push(...a.sent);
    assert.deepStrictEqual(at(fx), [72.9]); assert(!/NO stop-loss/.test(sentAll.join()), sentAll.join());
  });
  await test('stop keeper: if it stops running, the morning run says so', async () => {
    const fx = held(60), s = st0(fx); s.keep = { at: Date.now() - 3 * 36e5 }; fs.writeFileSync(fx.stateFile, JSON.stringify(s)); const { sent } = await run(WIDE(60, 'in'), fx, { AT_EARN: 'off' }); assert(/stop keeper hasn't run since/.test(sent.join()), sent.join());
  });
  await test('Binance far stops: a coin with a tighter limit of its own (10%)', async () => {
    if (!ON_BINANCE) return; const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100 } }); fx.stopLow = 0.9; const { sent } = await run(WIDE(), fx); assert.deepStrictEqual(at(fx), [91.12]); assert(!alarm(sent), alarm(sent));
  });
  await test('Binance far stops: if a new stop is refused, the old one is still there, and Telegram says so', async () => {
    if (!ON_BINANCE) return; const fx = fakeBybit({ bal: { USDT: 0, BTC: 0.04, SOL: 5 }, px: { BTC: 50000, SOL: 100 } }); fx.stops.SOLUSDT = [{ triggerPrice: '70', qty: '5' }]; fx.avgOff = 1.2; // Binance's average is far above the last price
    const { sent } = await run(WIDE(60, 'in'), fx); assert.deepStrictEqual(at(fx), [70], 'the old stop was lost'); assert(/Couldn't set the SOL stop-loss .*PERCENT_PRICE_BY_SIDE.*still there/.test(sent.join()), sent.join()); assert(/should be near \$81/.test(alarm(sent)), alarm(sent));
  });
  await test('Binance check-only: reports if Binance would refuse a far-away stop-loss', async () => {
    if (!ON_BINANCE) return; const good = await run(CS, mk({ key: LIVEKEY }), CHECK); assert(/✅ Test orders: Binance would accept a buy and a stop-loss for all 1 coins/.test(good.sent[0]), good.sent[0]);
    const fx = mk({ key: LIVEKEY }); fx.avgOff = 1.2; const x = await run(CS, fx, CHECK); assert(!x.r.done && /❌ Test orders: .*PERCENT_PRICE_BY_SIDE/.test(x.sent[0]), x.sent[0]); assert.strictEqual(posts(fx), 0);
  });
  await test('Binance: a coin closed to this account is not bought, and the other buys still go ahead', async () => {
    if (!ON_BINANCE) return; const P = sym => ({ sym, type: 'buy', entry: sym === 'SOL' ? 100 : 3000, risk: 0.2, safety: sym === 'SOL' ? 70 : 2100 }), C = sym => ({ sym, status: 'buy', top50: true, listed: true });
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000, SOL: 100, ETH: 3000 } }); fx.closed = ['SOLUSDT']; const { r } = await run(scanOf({ picks: [P('SOL'), P('ETH')], coins: [C('SOL'), C('ETH')] }), fx);
    assert(r.done, r.reason); assert(!(fx.bal.SOL > 0) && fx.bal.ETH > 0, JSON.stringify(fx.bal));
  });
  await test('the exchange setting: Binance unless told otherwise; a typo stops the bot; messages name the right exchange', async () => {
    const fx = fakeBybit({ bal: { USDT: 2000 }, px: { BTC: 50000 } }), code = process.exitCode, a = await run(scanOf(), fx, { AT_EXCHANGE: 'binence' }); process.exitCode = code; assert(!a.r.done && a.r.reason === 'unknown exchange' && !fx.calls.length);
    assert.strictEqual(require('./run').settings({}).earn, false); const b = await run(scanOf({ top: { ranAt: new Date(NOW - 864e5).toISOString() } }), fx); assert(b.sent[0].includes(ON_BINANCE ? 'Check Binance.' : 'Check Bybit.'), b.sent[0]);
  });

  console.log(`\n${pass} passed, ${fail} failed`); process.exitCode = fail ? 1 : 0;
})();
