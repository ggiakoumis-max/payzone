// Pay Zone automatic tests. No internet needed: everything runs on the made-up market in dev/fake.js.
//   node dev/test.js            run all tests (GitHub runs this on every upload: .github/workflows/test.yml)
//   node dev/test.js --update   accept the current results as the new reference (only after a deliberate rule change)
// The "reference results" check catches any accidental change to what the scan or stress test produces:
// the same made-up market must give exactly the same picks, stops and stress-test numbers as before.
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const { RULES, indicators, walk } = require('../engine/rules');
const { scan } = require('../engine/scan');
const { fakeMarket, scanInputs, DAY } = require('./fake');
const { buildAlert, tradeLines } = require('../scan/alert');
const { main } = require('../scan/run');
const { build } = require('./build-claude');

const UPDATE = process.argv.includes('--update');
const GOLDEN = path.join(__dirname, 'golden.json');
const golden = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
const LAST = Date.UTC(2026, 11, 1) / DAY;           // the made-up market ends on 1 Dec 2026 in every test
const digest = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n').join('\n       ')); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function same(name, value) {
  const d = digest(value);
  if (UPDATE) { golden[name] = d; return; }
  ok(golden[name], `no reference for "${name}" yet: run node dev/test.js --update`);
  ok(golden[name] === d, `"${name}" changed (reference ${golden[name]}, now ${d}). If the rules were changed on purpose, run node dev/test.js --update`);
}
const quietLog = async fn => { const orig = console.log, lines = []; console.log = (...a) => lines.push(a.join(' ')); try { await fn(); } finally { console.log = orig; } return lines; };

(async () => {
  console.log('Pay Zone tests');
  const market = fakeMarket({ last: LAST });
  const inputs = scanInputs(market);
  let result;

  // ---- the rules ----
  await test('rules: buys a 55-day breakout above the 200-day average, sells on the trailing stop', () => {
    // 260 quiet days, a breakout, a run up, then a fall through the stop
    const c = []; for (let i = 0; i < 260; i++) c.push(100 + Math.sin(i / 5));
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
    const c = []; for (let i = 0; i < 260; i++) c.push(100 + Math.sin(i / 5)); for (let i = 0; i < 30; i++) c.push(c[c.length - 1] * 1.02);
    const d = { t: c.map((_, i) => i * DAY), c, h: c.map(x => x * 1.005), l: c.map(x => x * 0.995) };
    const btc = new Map(d.t.map((t, i) => [t, c[i] * Math.pow(1.03, Math.max(0, i - 250))])); // Bitcoin rising faster
    const { trades } = walk(d, indicators(d, t => btc.get(t), false));
    ok(trades.length === 0, 'bought a coin that was lagging Bitcoin');
  });

  // ---- the daily scan ----
  await test('scan: runs on the made-up market', async () => {
    result = await scan(100, Object.assign({}, inputs, { pause: 0 }));
    ok(result.coins.some(c => c.sym === 'BTC'), 'no Bitcoin row');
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
    if (result.market.btcUp === false) ok(result.picks.length === 0, 'picks shown while Bitcoin is below its 200-day average');
  });
  await test('scan: skipped coins say why', () => {
    const why = new Set(result.failed.map(f => f.why));
    ok(result.failed.length > 0 && [...why].every(w => ['not on Binance', 'different coin on Binance', 'less than 220 days of history'].includes(w)), 'unexpected reasons: ' + [...why]);
  });
  await test('scan: same results as the reference', () => {
    const r = JSON.parse(JSON.stringify(result)); delete r.ranAt; if (r.live) delete r.live.bot; if (r.market) delete r.market.earn;
    same('scan', r);
  });
  await test('scan: picks on a day with buy signals (made-up market cut 1,200 days earlier)', async () => {
    const cut = LAST - 1200;
    const early = market.map(c => { const k = c.d.t.findIndex(g => g > cut); if (k === 0) return null; const n = k < 0 ? c.d.t.length : k;
      return { sym: c.sym, live: c.live || c.d.t[c.d.t.length - 1] > cut, d: { t: c.d.t.slice(0, n), h: c.d.h.slice(0, n), l: c.d.l.slice(0, n), c: c.d.c.slice(0, n), v: c.d.v.slice(0, n) } }; }).filter(Boolean);
    const r = await scan(100, Object.assign({}, scanInputs(early), { pause: 0 }));
    ok(r.picks.length > 0, 'expected picks on that day');
    r.picks.forEach(k => ok(k.stop < k.entry, k.sym + ' stop above entry'));
    const x = JSON.parse(JSON.stringify(r)); delete x.ranAt; if (x.live) delete x.live.bot; if (x.market) delete x.market.earn;
    same('scan-with-picks', x);
  });

  // ---- the stress test ----
  await test('stress test: runs and gives the same results as the reference', () => {
    const out = path.join(os.tmpdir(), 'payzone-robust-test.json');
    execFileSync(process.execPath, [path.join(ROOT, 'scan', 'backtest.js')], { env: Object.assign({}, process.env, { BT_FAKE: '1', BT_FAKE_LAST: String(LAST), BT_OUT: out }), stdio: 'pipe' });
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    ok(r.verdict && r.years.length >= 7 && r.grid.cells.length === 9 && r.sizing.length === 6, 'incomplete result');
    ok(isFinite(r.main.s2019.v11.final) && isFinite(r.main.s2022.core.final), 'missing totals');
    ok(Array.isArray(r.gate) && r.gate.length === 8 && r.gate.every(x => isFinite(x.s2019.final)), 'missing the when-to-buy (gate) comparison');
    const g200 = r.gate.find(x => x.gate === '200' && x.risk === 0.015);
    ok(g200.s2019.final === r.main.s2019.v11.final, 'the 200-day gate should match v1.1 exactly');
    ok(Array.isArray(r.stops) && r.stops.length === 8, 'missing the tighter-stop comparison');
    ok(Array.isArray(r.tp) && r.tp.length === 14 && r.tp[7].s2019 === r.main.s2019.v11.final, 'take-profit comparison missing, or its "none" row differs from v1.1');
    ok(Array.isArray(r.early) && r.early.length === 5 && r.early.every(x => isFinite(x.s2019)), 'early-momentum comparison missing');
    ok(r.funding && r.funding.after.length === 5 && r.funding.core.length === 7 && r.funding.picks.length === 3, 'funding test missing');
    ok(r.exec && r.exec.picks.length === 6 && r.exec.core.length === 3 && r.exec.picks[0].s2019 === r.tp[0].s2019, 'harsh-execution test missing, or its first row differs from the backtest');
    ok(Array.isArray(r.coreTests) && r.coreTests.length >= 12 && r.coreTests[0].s2019 === r.main.s2019.core.final && r.coreTests[0].s2022 === r.main.s2022.core.final, 'the core comparison should match the Bitcoin core exactly');
    ok(Array.isArray(r.tilt) && r.tilt.length === 6 && r.tilt[3].s2019 === r.exec.picks[1].s2019, 'sizing-by-strength test missing, or its v1.2 row differs from next-open fills');
    ok(r.earn && r.earn.runs.length === 3 && r.earn.runs[0].s2019 === r.tilt[3].s2019 && r.earn.runs[1].s2019 <= r.earn.runs[0].s2019 && r.earn.runs[2].s2019 <= r.earn.runs[1].s2019 && r.earn.buys > 0, 'Earn test missing or out of order');
    ok(Array.isArray(r.krown) && r.krown.length === 4 && r.krown[0].s2019 === r.tilt[3].s2019 && r.krown[2].s2019 === r.main.s2019.v11.final && r.krown[1].core2019 === r.coreTests.find(x => /^Krown: 150/.test(x.label)).s2019, 'Krown test missing, or its "now" rows differ from v1.2');
    ok(r.liquidity && r.liquidity.rows.length === 7 && r.liquidity.rows[0].s2019 === r.tilt[3].s2019 && r.liquidity.rows.every(x => isFinite(x.s2019)) && r.liquidity.netFlips > 0, 'liquidity test missing');
    ok(['ethbtc', 'reclaim'].every(k => Array.isArray(r[k]) && r[k][0].s2019 === r.tilt[3].s2019 && r[k].every(x => isFinite(x.s2019))) && r.ethbtc[0].core2019 === r.main.s2019.core.final && r.dca && isFinite(r.dca.s2019), 'ETH/BTC, reclaim or DCA test missing');
    ok(['breadth', 'volCore', 'pyramid'].every(k => Array.isArray(r[k]) && r[k][0].s2019 === r.tilt[3].s2019 && r[k].every(x => isFinite(x.s2019))) && r.volCore[0].core2019 === r.main.s2019.core.final, 'breadth / volatility / pyramiding tests missing, or their "now" rows differ from v1.2');
    delete r.ranAt; delete r.seconds; delete r.gate; delete r.stops; delete r.coreTests; delete r.tp; delete r.early; delete r.funding; delete r.exec; delete r.tilt; delete r.earn; delete r.krown; delete r.breadth; delete r.volCore; delete r.pyramid; delete r.ethbtc; delete r.reclaim; delete r.dca; delete r.liquidity;
    same('stress-test', r);
  });

  // ---- the Telegram alert ----
  const coreUpScan = JSON.parse(JSON.stringify(result)); coreUpScan.market.coreUp = true; coreUpScan.market.btcUp = true; coreUpScan.market.breadthOk = true;
  await test('cycle clock: alert and page use the same dates', () => {
    const { cycle, HALVINGS, NEXT } = require('../engine/cycle');
    const app = fs.readFileSync(path.join(ROOT, 'site', 'app.js'), 'utf8');
    ok(app.includes(`halvings: ['${HALVINGS.join("', '")}'], next: '${NEXT}'`), 'site/app.js CYC dates differ from engine/cycle.js');
    const c = cycle('2026-12-23');
    ok(c.d === 977 && c.toNext === 479 && c.m500 === -21 && /recoveries/.test(c.phase), 'unexpected cycle numbers ' + JSON.stringify(c));
  });
  await test('market heat: alert and page use the same levels', () => {
    const { heat, heatLine, LEVELS } = require('../engine/heat');
    const app = fs.readFileSync(path.join(ROOT, 'site', 'app.js'), 'utf8');
    ok(app.includes(`const HEAT = [${LEVELS.join(', ')}];`), 'site/app.js HEAT levels differ from engine/heat.js');
    ok(heat(-0.01).label === 'negative' && heat(0.06).label === 'normal' && heat(0.35).label === 'hot' && heatLine({ fund7: 0.06 }).includes('6% a year'), 'heat levels wrong');
  });
  await test('Earn recall: cash comes out of Earn before the 150-day buy, and goes back only after 5 deep days', () => {
    const { earnStages, earnLine } = require('../engine/earn');
    const C = []; for (let i = 0; i < 200; i++) C.push(100 + i * 0.1);   // uptrend
    for (let i = 0; i < 60; i++) C.push(80);                             // crash
    for (let i = 0; i < 3; i++) C.push(84);                              // rally above the 50-day
    for (let i = 0; i < 129; i++) C.push(78);                            // back down, long base
    C.push(77.5, 78.5);                                                  // creeps up to the 150-day, then crosses it
    const s = earnStages(C), at = i => s[i].stage;
    ok(at(199) === 'up' && s[199].share === 0, 'uptrend should be up');
    ok(at(200) === 'flip' && at(203) === 'flip' && at(204) === 'bear' && s[204].share === 0.9, 'after the sell, cash waits 5 deep days before going into Earn');
    ok(at(260) === 'turning' && s[260].share === 0.45, 'a close above the 50-day recalls half');
    ok(at(263) === 'turning' && at(266) === 'turning' && at(267) === 'bear', 'false alarm: back into Earn only after 5 deep days in a row');
    ok(at(C.length - 2) === 'flip' && s[C.length - 2].share === 0 && at(C.length - 1) === 'up', 'within 2% of the 150-day: all out, before the buy');
    ok(/Earn: 90%/.test(earnLine(Object.assign({ why: 'x' }, s[204]))), 'Telegram line wrong');
  });
  await test('account: one shared implementation for the live record and the stress test', () => {
    const { runAccount } = require('../engine/account');
    const uses = f => fs.readFileSync(path.join(ROOT, f), 'utf8').includes("require('") && /runAccount\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    ok(uses('engine/scan.js') && uses('scan/backtest.js'), 'live record or stress test no longer uses engine/account.js');
    // a year in cash: 4% a year, compounded daily; a Bitcoin switch costs one trade
    const cash = runAccount(365, { btcClose: () => 100, coreUp: () => false, exitPrice: () => null, markPrice: () => null, candidates: () => [], record: () => ({}) }, { cost: 0.002, cashYield: 0.04, risk: 0.01, maxPicks: 8, maxWeight: 0.4 });
    ok(Math.abs(cash.eq[364] - 1000 * Math.pow(1 + 0.04 / 365, 365)) < 1e-6, 'cash interest wrong');
    const core = runAccount(2, { btcClose: i => [100, 110][i], coreUp: () => true, exitPrice: () => null, markPrice: () => null, candidates: () => [], record: () => ({}) }, { cost: 0.002, cashYield: 0, risk: 0.01, maxPicks: 8, maxWeight: 0.4 });
    ok(Math.abs(core.eq[1] - 1000 * 0.998 * 1.1) < 1e-9, 'core switch or Bitcoin move wrong');
  });
  await test('bot dry run: runs alongside the live record', () => {
    const b = result.live && result.live.bot;
    ok(b && !b.error && b.eq.length === result.live.eq.length && Array.isArray(b.orders) && Array.isArray(b.fills), 'bot dry run missing or broken');
  });
  await test('alert: quiet day sends one short message', () => {
    const a = buildAlert(result, result, 'https://x/', null, {});
    ok(a.quiet && a.text.includes('no action today') && a.text.includes('Cycle clock') && a.text.split('\n').length <= 8, 'not a short quiet message');
    ok(result.market.earn && a.text.includes('Earn: '), 'Earn line missing: ' + JSON.stringify(result.market.earn));
  });
  await test('alert: a Bitcoin core switch sends the full summary with THE PLAN first', () => {
    const a = buildAlert(coreUpScan, result, '', null, {});
    ok(!a.quiet && a.text.includes('ACTION: Bitcoin closed back above its 150-day average') && a.text.includes('THE PLAN'), 'missing action or plan line');
  });
  await test('alert: pick sizes follow the account size and plan', () => {
    const s = JSON.parse(JSON.stringify(coreUpScan));
    s.picks = [{ sym: 'AAA', type: 'buy', entry: 10, stop: 8, risk: 0.2, safety: 7, peer: { win: 0.5, n: 40, r1: 0.5, r2: 0.3, r3: 0.2 } }];
    const core = buildAlert(s, s, '', null, { account: 2000, full: true }).text, picks = buildAlert(s, s, '', null, { account: 2000, plan: 'picks', full: true }).text;
    ok(core.includes('$100') && core.includes('OPTIONAL PICKS'), 'core plan: expected $100 (1% of $2,000 / 20% risk)');
    ok(picks.includes('$150') && picks.includes('TOP PICKS'), 'picks plan: expected $150 (1.5% of $2,000 / 20% risk)');
    ok(core.includes('+1R $12') && core.includes('+3R $16'), 'milestones missing');
  });
  await test('breadth filter: picks pause when too few top-50 coins are in uptrends, and the alert says why', () => {
    ok(result.market.breadth != null && result.market.breadthMin === RULES.breadthMin && typeof result.market.breadthOk === 'boolean', 'scan has no breadth reading');
    ok(result.market.breadthOk !== false || result.picks.length === 0, 'picks shown while breadth is below the minimum');
    const s = JSON.parse(JSON.stringify(coreUpScan)); s.market.breadthOk = false; s.market.breadth = 0.3; s.picks = [{ sym: 'AAA', type: 'buy', entry: 10, stop: 8, risk: 0.2, safety: 7 }];
    const t = buildAlert(s, s, '', null, { account: 2000, full: true }).text;
    ok(/only 30% of the top-50 coins/.test(t) && !/AAA: buy/.test(t), 'alert should pause picks and give the breadth reason');
  });
  await test('alert: your trades get SELL / NEAR STOP / RAISE STOP / HOLD / WAITING / CHECK', () => {
    const s = JSON.parse(JSON.stringify(result));
    const mk = (sym, o) => Object.assign(s.coins.find(c => c.sym === sym) || (s.coins.push({ sym }), s.coins[s.coins.length - 1]), o);
    mk('C1', { px: 10, status: 'sell', asOf: '2026-11-30', sellRet: -0.1 });
    mk('C2', { px: 10, status: 'in', stop: 9.8, safety: 9 });
    mk('C3', { px: 10, status: 'in', stop: 8, safety: 7 });
    mk('C4', { px: 10, status: 'in', stop: 8, safety: 7 });
    mk('C5', { px: 10, status: 'out', lastExit: null, trigger: 12 });
    const L = tradeLines(s, s, [{ s: 'C1', d: '2026-11-01', p: 11 }, { s: 'C2', d: '2026-11-01', p: 9 }, { s: 'C3', d: '2026-11-01', p: 9, st: 6 }, { s: 'C4', d: '2026-11-01', p: 9, st: 7 }, { s: 'C5', d: '2026-11-01', p: 9 }, { s: 'ZZZ9', d: '2026-11-01', p: 1 }]);
    const want = ['SELL C1', 'NEAR STOP C2', 'RAISE STOP C3', 'WAITING C5', 'ZZZ9: not in', 'HOLD C4'];
    want.forEach((w, i) => ok(L[i] && L[i].includes(w), `line ${i + 1}: expected "${w}", got "${L[i]}"`));
  });

  // ---- the daily runner, end to end ----
  await test('daily run: writes the scan and history, sends one message, keeps trades out of the public log', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payzone-run-'));
    const sent = [];
    const sources = { coinList: inputs.list, klines: inputs.klines, bybitCoins: async () => inputs.bybit, state: { binanceOK: true } };
    const send = { sendTelegram: async t => { sent.push(t); return 'sent'; }, sendEmail: async () => 'skipped' };
    const env = { FORCE: '1', MY_TRADES: JSON.stringify([{ s: 'C3', d: '2026-11-01', p: 9 }]), ACCOUNT: '2000', SITE_URL: 'https://example.test/' };
    const log = await quietLog(() => main({ env, sources, send, dataDir: dir, pause: 0 }));
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'scan.json'), 'utf8')), h = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
    ok(s.coins.length > 50 && s.plan === 'core', 'scan.json not written properly');
    ok(h.length === 1 && h[0].date === s.coins.find(c => c.sym === 'BTC').asOf, 'history.json not written properly');
    ok(sent.length === 1 && sent[0].includes('YOUR TRADES'), 'expected one Telegram message with your trades');
    ok(!log.join('\n').includes('YOUR TRADES') && !log.join('\n').includes('2,000'), 'your trades or account size appeared in the public log');
    const again = await quietLog(() => main({ env: { }, sources, send, dataDir: dir, pause: 0 }));
    ok(again.join(' ').includes('Already scanned today') && sent.length === 1, 'a second run on the same day should do nothing');
  });

  // ---- the page ----
  await test('page: scripts are valid', () => {
    for (const f of ['app.js', 'data-github.js']) execFileSync(process.execPath, ['--check', path.join(ROOT, 'site', f)]);
  });
  await test('page: GitHub page loads its parts', () => {
    const html = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');
    ['payzone.css', 'data-github.js', 'app.js', '<!-- PAGE START', '<!-- PAGE END -->'].forEach(x => ok(html.includes(x), 'index.html is missing ' + x));
  });
  await test('page: the claude.ai copy builds from the same parts', () => {
    const doc = build();
    ok(doc.startsWith('<!doctype html><html><head><meta charset=utf8>'), 'wrong document head');
    ok(!doc.includes('<script src="data-github.js') && !doc.includes("window.PZ_ENV = 'github'") && doc.includes('id="mirrorNote"'), 'copy is missing parts or includes the GitHub data layer');
    ok(doc.includes(fs.readFileSync(path.join(ROOT, 'site', 'app.js'), 'utf8')), 'copy does not contain the same app code');
  });

  if (UPDATE) { fs.writeFileSync(GOLDEN, JSON.stringify(golden, null, 2) + '\n'); console.log('Reference results updated in dev/golden.json'); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
