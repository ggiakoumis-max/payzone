// Pay Zone auto-trader: places the plan's orders on Binance (spot). Switched OFF: it does nothing unless AUTOTRADE is
// 'testnet' or 'live'. It runs on your own server (autotrade/server/), never on GitHub: Binance and Bybit block GitHub's US
// servers, and this way your exchange key is never stored on GitHub. The settings live in the server's env file:
//   AUTOTRADE         off (default) · check (live Binance, reading only: checkonly.js) · testnet (Binance's practice exchange, fake
//                     money) · live
//   AT_EXCHANGE       binance (default) · bybit (its terms exclude Australia since Sept 2026)
//   BINANCE_KEY       API key: Spot trading only. The bot REFUSES to trade with a key that can withdraw or transfer, and in
//   BINANCE_SECRET    live mode with a key not locked to the server's IP. (BYBIT_KEY and BYBIT_SECRET when on Bybit)
//   TG_TOKEN, TG_CHAT Telegram: reports, and your commands /stop, /resume, /status (only from your own chat)
//   TG_OWNER          your own Telegram user id: only needed if TG_CHAT is a group (then only you can /resume)
//   AT_SCOPE          core+picks (default: Bitcoin core and coin picks) · core (Bitcoin core only)
//   AT_CAP_USD        most money the bot may manage (default: no cap) · AT_MAX_ORDER_USD largest single
//                     order (default 5000); a bigger trade is split into several orders, never cut short
//   AT_RISK           risk per pick (default 0.01) · AT_MAX_BUYS most new picks in one day (default 3)
//   AT_MIN_TURNOVER   new picks need at least this much traded on Binance in 24 hours, in USDT (default 2,000,000)
//   AT_MAX_DROP       circuit breaker: pause if the managed value fell more than this since the last run (default 0.3)
//   AT_EARN           Bybit only. on (default): park waiting USDT in Bybit Earn by the recall rule (key needs Earn permission) · off
//   AT_SCAN_FILE      today's scan (the server downloads it from GitHub) · AT_STATE where the bot keeps its state
'use strict';
const fs = require('fs'), path = require('path');
const EXCHANGES = { binance: { name: 'Binance', client: require('./binance').client, key: 'BINANCE' }, bybit: { name: 'Bybit', client: require('./bybit').client, key: 'BYBIT' } };
const { plan, safetyStop, DEFAULTS } = require('./plan');
const { telegram } = require('./telegram');
const { keyCheck, tripCheck, coreCheck, commands } = require('./guard');
const { accountCheck, dryRunCheck } = require('./check');
const { checkOnly } = require('./checkonly');

let onName = 'Binance'; // the exchange in use. The bot's texts say Binance; on Bybit they are put right here, on their way out, in one place
const named = t => String(t).replace(/Binance/g, onName);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a.map(named));
const usd = v => '$' + (Math.round(v * 100) / 100).toLocaleString('en-US');
const pair = s => s + 'USDT';

const exchangeOf = env => (env.AT_EXCHANGE || 'binance').toLowerCase();
const exchange = env => { const X = EXCHANGES[exchangeOf(env)]; if (!X) return null; onName = X.name; return Object.assign({ named }, X); };
function settings(env) {
  const cfg = { scope: env.AT_SCOPE || 'core+picks' };
  if (env.AT_CAP_USD) cfg.capUsd = +env.AT_CAP_USD;
  if (env.AT_MAX_ORDER_USD) cfg.maxOrderUsd = +env.AT_MAX_ORDER_USD;
  if (env.AT_RISK) cfg.risk = +env.AT_RISK;
  if (/^off$/i.test(env.AT_EARN || '') || exchangeOf(env) === 'binance') cfg.earn = false; // Earn is only built for Bybit
  if (env.AT_MAX_BUYS) cfg.maxBuys = +env.AT_MAX_BUYS;
  if (env.AT_MAX_DROP) cfg.maxDrop = +env.AT_MAX_DROP;
  if (env.AT_MIN_TURNOVER) cfg.minTurnover = +env.AT_MIN_TURNOVER;
  return cfg;
}

// Everything the plan needs from Binance: balances, prices, lot rules and resting stop-losses.
async function gather(bx, scan, cfg) {
  const bal = await bx.balances();
  const syms = new Set(['BTC']);
  if (/picks/.test(cfg.scope)) { Object.keys(bal).forEach(s => s !== 'USDT' && syms.add(s)); (scan.picks || []).forEach(k => syms.add(k.sym)); }
  const px = {}, inst = {}, stops = {}, turnover = {};
  for (const s of syms) {
    try {
      px[s] = await bx.ticker(pair(s)); inst[s] = await bx.instrument(pair(s));
      if (s !== 'BTC' && !(bal[s] > 0)) turnover[s] = await bx.turnover(pair(s)); // for new buys: Binance's own volume check
      if (s !== 'BTC' && bal[s] > 0) stops[s] = await bx.openStops(pair(s));
    } catch { /* not tradable on Binance: left out of the plan */ }
  }
  return { bal, px, inst, stops, turnover, earn: cfg.earn === false ? null : await earnInfo(bx) };
}

// USDT in Binance Flexible Savings. If the key has no Earn permission (or Earn is down) the bot trades without it.
async function earnInfo(bx) {
  try { const product = await bx.earnProduct('USDT'); return product ? { product, bal: await bx.earnBalance('USDT') } : { error: 'no USDT Flexible Savings product' }; }
  catch (e) { return { error: e.message }; }
}

// Every order gets an id that is never used twice, so a later run can always finish what an earlier one couldn't. Double trades
// are prevented by checking: each order's result is read back from Binance, and each run plans from what the account holds.
let idSeq = 0;
const newId = (day, what) => `pz${day}${Date.now().toString(36)}${(idSeq = (idSeq + 1) % 46656).toString(36).padStart(3, '0')}${what}`.slice(0, 36);
const pause = ms => new Promise(r => setTimeout(r, ms));

// Earn moves: a redeem goes in before the trades (it can take up to 48 hours), a deposit after them.
async function moveEarn(bx, moves, product, day, st) {
  const done = [];
  for (const m of moves) {
    const id = newId(day, 'e');
    try {
      if (m.type === 'redeem') st.redeems = [...(st.redeems || []), { id, usdt: m.usdt, at: Date.now() }]; // remembered first, in case the reply is lost
      await bx.earnOrder(m.type === 'stake' ? 'Stake' : 'Redeem', 'USDT', m.usdt, product.productId, id);
      done.push(m.type === 'stake' ? `💰 Moved ${usd(m.usdt)} into Binance Earn · ${m.why}` : `💵 Redeeming ${usd(m.usdt)} from Binance Earn (can take up to 48 hours) · ${m.why}`);
    } catch (e) {
      if (e.code != null && st.redeems) st.redeems = st.redeems.filter(x => x.id !== id); // Binance said no
      done.push(`❌ Earn ${m.type} of ${usd(m.usdt)} failed (${e.message}). The next run tries again.`);
    }
  }
  return done;
}

// USDT redeemed from Earn that hasn't arrived. It has left Earn and isn't in the wallet, so without this it looks like a loss
// and could trip the circuit breaker just as the core is about to buy. sure = false: Binance couldn't say.
async function inTransit(bx, st) {
  let usdt = 0, sure = true; const still = [];
  for (const r of st.redeems || []) {
    if (Date.now() - r.at > 72 * 36e5) continue; // far past Binance's 48 hours: forget it
    let s; try { s = await bx.earnStatus(r.id); } catch { s = undefined; }
    if (/^pending$/i.test(s || '')) { usdt += r.usdt; still.push(r); }
    else if (!s) { sure = false; still.push(r); }
  }
  st.redeems = still;
  return { usdt, sure };
}

const FINAL = /^(Filled|Cancelled|PartiallyFilledCanceled|Rejected|Deactivated)$/;
const UNSURE = new Set([10000, 10016, 170007]); // Binance's own timeouts and server errors: the order may still have gone through
// Sends one order and waits for Binance to confirm what was filled. refused = Binance said no (nothing traded).
// unknown = no answer: the order may or may not have gone through, so the caller must not send another.
async function sendOne(bx, symbol, id, send, wait) {
  for (let busy = 0; ; busy++) {
    try { await send(id); break; } catch (e) {
      if (e.code === 10006 && busy < 3) { await wait(1000); continue; } // too many requests: not placed, try again
      if (e.code != null && !UNSURE.has(e.code)) return { refused: e.message };
      break; // no clear answer: look the order up
    }
  }
  for (let k = 0; k < 10; k++) {
    try { const s = await bx.order(symbol, id); if (s && FINAL.test(s.status)) return s; } catch { /* ask again */ }
    await wait(k < 4 ? 250 : 1000);
  }
  return { unknown: true };
}

// One trade, start to finish: split into orders of at most o.slice, each confirmed before the next, and anything Binance left
// unfilled is sent again. Returns what was really traded, and what went wrong if it couldn't be completed.
async function trade(bx, o, total, day, wait) {
  const sell = o.type === 'sell', sym = pair(o.symbol), tidy = v => +(Math.floor(v / o.step + 1e-6) * o.step).toFixed(10);
  const most = Math.ceil(total / o.slice) + 6;
  let left = total, qty = 0, spent = 0, orders = 0, fails = 0, problem = null;
  while (left >= o.least - 1e-9) {
    if (orders + fails >= most) { problem = 'Binance kept filling only part of the orders'; break; }
    const amt = tidy(left - o.slice < o.least ? Math.min(left, o.slice + o.least) : o.slice); // no crumb left over for the last order
    const r = await sendOne(bx, sym, newId(day, (sell ? 'S' : 'B') + o.symbol), id => sell ? bx.sellQty(sym, amt, id) : bx.buyUsdt(sym, amt, id), wait);
    if (r.unknown) { problem = "Binance didn't confirm an order. Check it on Binance; the next run continues from what the account really holds"; break; }
    if (r.refused || !(r.qty > 0)) { problem = r.refused || 'Binance cancelled the order unfilled'; if (++fails >= 3) break; await wait(700); continue; } // e.g. coins still locked for a moment after their stop-loss is cancelled
    problem = null; orders++; qty += r.qty; spent += r.usd;
    left -= r.status === 'Filled' ? amt : Math.min(amt, sell ? r.qty : r.usd);
  }
  return { qty: +qty.toFixed(10), usd: spent, orders, problem };
}

// Carries out the plan: all the sells, then the buys from the USDT really free. A sell that fails never stops the other sells;
// after a failed buy, no more buys. `restore`: picks that should have been sold but weren't, which need their stop-loss back.
async function execute(bx, orders, px, day, { stops = {}, wait = pause } = {}) {
  const done = [], failed = [], restore = [];
  const bought = [], traded = []; let free = null;
  for (const o of orders) {
    let total = o.qty;
    if (o.type === 'buy') {
      if (failed.some(f => f.buy)) { done.push(`⚠️ Skipped buying ${o.symbol} after the failed order`); continue; }
      if (free == null) free = (await bx.freeBalances()).USDT || 0;
      total = Math.min(o.usdt, Math.floor(free * 0.999 * 100) / 100);
      if (total < o.least) { done.push(`⚠️ Skipped buying ${o.symbol}: not enough USDT free right now`); continue; }
    } else if (o.symbol !== 'BTC') await bx.cancelStops(pair(o.symbol)).catch(() => {});
    const r = await trade(bx, o, total, day, wait), n = r.orders > 1 ? ` in ${r.orders} orders` : '';
    if (r.qty > 0) done.push(o.type === 'sell' ? `🔴 Sold ${r.qty} ${o.symbol} (≈${usd(r.usd || r.qty * (px[o.symbol] || 0))})${n} · ${o.why}` : `🟢 Bought ${o.symbol} with ${usd(r.usd || total)}${n} · ${o.why}`);
    if (o.type === 'buy') { free -= r.usd || (r.qty > 0 ? total : 0); if (r.qty > 0 && o.symbol !== 'BTC') bought.push(o.symbol); }
    if (r.qty > 0) traded.push(`${o.type === 'sell' ? 'Sell' : 'Buy'} ${o.symbol}`);
    if (r.problem) {
      failed.push({ buy: o.type === 'buy', text: `${o.type} ${o.symbol}${r.qty > 0 ? ' (only partly done)' : ''}: ${r.problem}` });
      const old = (stops[o.symbol] || [])[0]; if (o.type === 'sell' && old) restore.push({ symbol: o.symbol, trigger: +old.triggerPrice });
    }
  }
  return { done, bought, traded, failed, restore };
}

// Puts one stop-loss in place of whatever stop the coin has. Used by the morning run and by the stop keeper (keeper.js).
// Returns { at: its price, err, off: the old stop has been cancelled }.
async function setStop(bx, s, rule, qty, i, { px, cfg, day, wait = pause }) {
  let err = null, at = rule, off = false;
  for (let k = 0; k < 3; k++) { // the coins can stay locked for a moment after the old stop is cancelled
    try {
      const now = await bx.ticker(pair(s)).catch(() => null) || px, avg = bx.avgPrice ? await bx.avgPrice(pair(s)).catch(() => 0) : 0; // Binance measures its limit from its 5-minute average, right now
      at = safetyStop(rule, Math.max(now, avg || 0), cfg, i.stopLow).at; if (i.tick > 0) at = +(Math.floor(at / i.tick + 1e-9) * i.tick).toFixed(10);
      if (bx.testStop) await bx.testStop(pair(s), qty, at); // would Binance take it? Asked before the old one is cancelled, so a refusal never leaves the coin bare
      await bx.cancelStops(pair(s)).catch(() => {}); off = true; await bx.stopLoss(pair(s), qty, at, newId(day, 's' + s)); return { at, err: null, off };
    } catch (e) { err = e; await wait(700); }
  }
  if (off && (await bx.openStops(pair(s)).catch(() => [])).length) off = false; // it did go on, or was never really cancelled
  return { at, err, off };
}

// Stop-losses go on after the trades, sized to the coins actually held now.
async function placeStops(bx, wanted, inst, day, px, wait = pause, cfg = {}) {
  if (!wanted.length) return [];
  const bal = await bx.balances(), done = [];
  for (const w of wanted) {
    const i = inst[w.symbol] || {}, step = i.basePrecision > 0 ? i.basePrecision : 1e-8;
    const qty = +(Math.floor((bal[w.symbol] || 0) / step + 1e-9) * step).toFixed(10);
    if (!(qty > 0) || qty < (i.minQty || 0) || qty * (px[w.symbol] || 0) < (i.minAmt || 0)) continue; // nothing bought, or dust Binance won't take
    const { err, at, off } = await setStop(bx, w.symbol, w.rule || w.trigger, qty, i, { px: px[w.symbol], cfg: Object.assign({}, DEFAULTS, cfg), day, wait });
    done.push(err ? `❌ Couldn't set the ${w.symbol} stop-loss (${err.message}). ${!off && (await bx.openStops(pair(w.symbol)).catch(() => [])).length ? 'The one already on Binance is still there' : `Set it by hand at $${at}`}.` : `🛡️ Stop-loss for ${w.symbol} at $${at}`);
  }
  return done;
}

// The check after trading (check.js): reads the account again and compares it with what it should be. Binance can need a moment to
// show a trade everywhere, so a fault only counts if it is still there on the third look.
async function recheck(bx, x, wait) {
  let r = { red: [], minor: [] };
  for (let k = 0; k < 3; k++) {
    if (k) await wait(4000);
    try {
      const bal = await bx.balances(), stops = {};
      for (const s of Object.keys(bal)) if (s !== 'USDT' && s !== 'BTC' && bal[s] * (x.px[s] || 0) >= 12) stops[s] = await bx.openStops(pair(s));
      let other = x.moved(); if (x.earnOn) other += await bx.earnBalance('USDT');
      r = accountCheck(Object.assign({}, x, { after: { bal, stops }, open: await bx.openOrders(), other }));
    } catch (e) { r = { red: [`the account couldn't be read again after trading (${e.message}), so today's result isn't confirmed. Check Binance`], minor: [] }; }
    if (!r.red.length) break;
  }
  return r;
}

// State kept between runs (on the server): Telegram position, paused flag, last managed value, notices already sent today.
const readState = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
const writeState = (f, st) => { try { fs.writeFileSync(f, JSON.stringify(st), { mode: 0o600 }); } catch (e) { log("Couldn't save the state file:", e.message); } };

// Your Telegram commands, read by the morning run and by the stop keeper (so they work within 5 minutes, all day).
async function readCommands({ st, env, send, updates, tag }) {
  try {
    const cmds = commands(await updates(st.offset || 0).then(u => { if (u.length) st.offset = u[u.length - 1].update_id + 1; return u; }), env.TG_CHAT, env.TG_OWNER);
    for (const c of cmds) {
      if (c === 'stop') { st.paused = 'you sent /stop'; await send(`${tag}\n⏸️ Paused by your /stop. No trades until you send /resume. Stop-losses already on Binance stay in place.`).catch(() => {}); }
      if (c === 'resume') { st.paused = null; st.lastValue = null; await send(`${tag}\n▶️ Resumed. Trading restarts on the next run.`).catch(() => {}); }
      if (c === 'status') await send(`${tag}\n${st.paused ? `⏸️ Paused (${st.paused}). Send /resume to restart.` : '▶️ Running.'}${st.lastValue ? ` Last managed value ≈ ${usd(st.lastValue)}.` : ''}${st.check ? `\nLast check (${st.check.day}): ${st.check.red.length ? '🔴 ' + st.check.red.join('\n🔴 ') : '🟢 the account matches the plan'}${st.check.minor.length ? '\n🟡 ' + st.check.minor.join('\n🟡 ') : ''}` : ''}`).catch(() => {});
    }
  } catch (e) { log("Couldn't read Telegram commands:", e.message); }
}

async function main({ env = process.env, fetchFn = fetch, send, updates, now = Date.now(), wait = pause,
  scanFile = env.AT_SCAN_FILE || path.join(__dirname, '..', 'site', 'data', 'scan.json'),
  stateFile = env.AT_STATE || path.join(__dirname, 'state.json') } = {}) {
  const mode = (env.AUTOTRADE || 'off').toLowerCase();
  if (!['testnet', 'live', 'check'].includes(mode)) { log('Auto-trade is off.'); return { done: false, reason: 'off' }; }
  const X = exchange(env); if (!X) { log(`AT_EXCHANGE must be binance or bybit, not "${env.AT_EXCHANGE}".`); process.exitCode = 1; return { done: false, reason: 'unknown exchange' }; }
  const tg = telegram(env), raw = send || tg.send; send = t => raw(named(t)); updates = updates || tg.updates;
  const tag = mode === 'live' ? '🤖 AUTO-TRADE (LIVE)' : mode === 'check' ? '🔎 CHECK ONLY (no trading)' : '🧪 AUTO-TRADE (TESTNET, fake money)';
  const day = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const st = readState(stateFile); st.notified = st.notified && st.notified.day === day ? st.notified : { day, said: [] };
  const save = () => writeState(stateFile, st);
  // stops for today; the same notice goes to Telegram at most once a day (the server checks several times each morning)
  const halt = async (reason, failed) => {
    log('Auto-trade stopped:', failed ? 'an error (details in Telegram)' : reason);
    if (failed || !st.notified.said.includes(reason)) { st.notified.said.push(reason); await send(`${tag}\n⚠️ Stopped: ${reason}\nNo orders placed. Check Binance.`).catch(() => {}); }
    save(); if (failed) process.exitCode = 1;
    return { done: false, reason };
  };

  // 1. your Telegram commands: /stop pauses everything, /resume restarts it (also after the circuit breaker), /status replies
  await readCommands({ st, env, send, updates, tag });
  if (st.paused) return halt(`paused (${st.paused}). Send /resume in Telegram to restart`);

  let scan;
  try { scan = JSON.parse(fs.readFileSync(scanFile, 'utf8')); } catch { return halt("couldn't read today's scan"); }
  const cfg = settings(env);
  const bx = X.client({ mode, key: env[X.key + '_KEY'], secret: env[X.key + '_SECRET'], fetchFn }); // signs with the real clock on every call
  if (mode === 'check') { // one report a day, or one each time you ask with `payzone-check`
    if (!env.AT_CHECK_NOW && st.checkedOn === day) { log('Check-only run: already done today.'); save(); return { done: true, reason: 'already checked today' }; }
    if (!env.AT_CHECK_NOW && !(Date.parse(scan.ranAt) >= Date.UTC(+day.slice(0, 4), day.slice(4, 6) - 1, +day.slice(6), 0, 5))) return halt("today's scan hasn't run yet"); // the next run this morning looks again
    let c; try { c = await checkOnly({ bx, scan, cfg, gather, now, keptAt: st.keep && st.keep.at }); } catch (e) { return halt(`the check-only run failed: ${e.message}`, true); }
    const sent = await send(c.text).then(x => !/skipped/.test(x), () => false); if (sent) st.checkedOn = day; save(); // amounts go to Telegram only, never to the log
    log(`Check-only run: ${c.ok ? 'passed' : c.bad.length + ' problem(s)'}, ${c.warn.length} note(s). ${sent ? 'Report sent to Telegram.' : "The report could NOT be sent to Telegram: check TG_TOKEN and TG_CHAT."}`);
    if (!c.ok || !sent) process.exitCode = 1; return { done: c.ok, reason: c.ok ? 'checked' : c.bad[0], check: c };
  }
  try {
    // 2. the key itself: refuse a key that could withdraw, transfer or trade anything but spot (autotrade/guard.js)
    const bad = keyCheck(await bx.apiKeyInfo(), { mode, earn: cfg.earn !== false });
    if (bad) return halt(bad);
    // 3. the core's direction, recomputed from Binance's own prices: a faked scan can't flip Bitcoin in or out (live only:
    // testnet prices often wander far from the real market)
    if (mode === 'live') { const off = coreCheck(await bx.dailyCloses('BTCUSDT'), scan.market && scan.market.coreUp); if (off) return halt(off); }
    st.buys = st.buys && st.buys.day === day ? st.buys : { day, n: 0 };
    cfg.maxBuys = Math.max(0, (cfg.maxBuys ?? DEFAULTS.maxBuys) - st.buys.n); // the limit is per day, across all of the morning's runs
    const { bal, px, inst, stops, turnover, earn } = await gather(bx, scan, cfg);
    const earnOk = earn && !earn.error ? earn : null;
    const moving = await inTransit(bx, st);
    // the picks this bot bought and still holds, so one the scan loses sight of is never mistaken for someone else's coin
    st.picks = (st.picks || []).filter(s => (bal[s] || 0) * (px[s] ?? Infinity) >= 1);
    const p = plan({ scan, bal, px, inst, stops, turnover, earn: earnOk, transit: moving.usdt, own: st.picks, cfg, now });
    if (!p.ok) return halt(p.reason);
    // 4. circuit breaker: a sudden fall in the account's value pauses the bot until you check and send /resume
    // (the whole account, not just the capped amount the bot manages, so a loss above the cap can't hide; and coins the
    // scan doesn't cover still count, so one dropping out of the top 100 isn't mistaken for a loss)
    const known = moving.sure && !(earn && earn.error && cfg.earn !== false && st.hadEarn); // with money in Earn that Binance can't report right now, the value isn't known
    const trip = known ? tripCheck(st, p.account, cfg.maxDrop ?? DEFAULTS.maxDrop) : null;
    if (trip) { st.paused = 'circuit breaker'; return halt(trip); }
    if (known) { st.lastValue = p.account; st.hadEarn = !!(earnOk && earnOk.bal > 0); }
    log(`Plan: ${p.orders.length} order(s), ${p.stops.length} stop-loss change(s), ${p.earn.length} Earn move(s).`);
    const redeem = await moveEarn(bx, p.earn.filter(m => m.type === 'redeem'), earnOk && earnOk.product, day, st); save();
    const heldBefore = st.picks.slice(), ex = await execute(bx, p.orders, px, day, { stops, wait });
    st.buys.n += ex.bought.length; st.picks = [...new Set([...st.picks, ...ex.bought])]; save(); // saved at once, so a crash later in the run can't lose the day's count
    // stop-losses always go on, even after a failed order: coins just bought must never be left without one
    const done = [...redeem, ...ex.done, ...await placeStops(bx, [...p.stops, ...ex.restore], inst, day, px, wait, cfg)];
    { const after = await bx.balances().catch(() => bal); st.guard = {}; ex.restore.forEach(w => { st.guard[w.symbol] = { rule: w.trigger, low: (inst[w.symbol] || {}).stopLow || 0 }; }); Object.assign(st.guard, p.guard); // what the stop keeper looks after until tomorrow
      Object.keys(st.guard).forEach(s => { if ((after[s] || 0) * (px[s] || 0) >= 1) st.guard[s].qty = after[s]; else delete st.guard[s]; }); save(); }
    if (Object.keys(st.guard).length && st.keep && Date.now() - st.keep.at > 45 * 60000) p.notes.push("🔴 CHECK: the 5-minute stop keeper hasn't run since " + new Date(st.keep.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC. Stop-losses stay on Binance but are not being moved. Ask Claude to look.');
    if (!ex.failed.length) done.push(...await moveEarn(bx, p.earn.filter(m => m.type === 'stake'), earnOk && earnOk.product, day, st));
    // 5. look again: does the account now match the scan? (check.js)
    const date = new Date(now).toISOString().slice(0, 10); st.trades = Object.fromEntries(Object.entries(Object.assign({ [date]: [] }, st.trades)).sort().slice(-5));
    st.trades[date] = [...new Set([...st.trades[date], ...ex.traded])];
    const chk = await recheck(bx, { scan, px, inst, own: st.picks, value: p.value, cfg: Object.assign({}, DEFAULTS, cfg), buys: st.buys.n, maxBuys: settings(env).maxBuys ?? DEFAULTS.maxBuys, earnOn: !!earnOk,
      before: { bal, stops, other: moving.usdt + (earnOk ? earnOk.bal : 0) }, moved: () => (st.redeems || []).reduce((a, r) => a + r.usdt, 0) }, wait);
    chk.minor.push(...dryRunCheck(scan, Object.fromEntries(Object.entries(st.trades).filter(([d]) => d < date)), heldBefore));
    st.check = { day: date, red: chk.red, minor: chk.minor }; log(`Check after trading: ${chk.red.length ? chk.red.length + ' problem(s), details in Telegram' : 'the account matches the plan'}.`);
    const alarms = chk.red.filter(x => !(ex.failed.length && /should/.test(x) && !/stop-loss/.test(x))).map(x => `🔴 CHECK: ${x}`).filter(x => !st.notified.said.includes(x)); st.notified.said.push(...alarms); done.push(...alarms); // a failed order already has its own line
    const fresh = p.notes.filter(n => !st.notified.said.includes(n)); st.notified.said.push(...fresh); done.push(...fresh); // each notice once a day, not every run
    if (ex.failed.length) { await send(`${tag}\n${[...done, ...ex.failed.map(f => `❌ Order failed: ${f.text}`)].join('\n')}\nThe bot tries again on its next run this morning. If this is the last message today, check Binance.`).catch(() => {}); save();
      log('Auto-trade: an order failed (details in Telegram).'); process.exitCode = 1; return { done: false, reason: 'an order failed', plan: p }; }
    if (earn && earn.error && cfg.earn !== false && !scan.market.coreUp) done.push(`⚠️ Binance Earn not used today (${earn.error}). Check the key has Earn permission, or set AT_EARN to off.`);
    const inEarn = earnOk ? `${moving.usdt ? ` · ${usd(moving.usdt)} on its way back from Earn` : ''} · in Earn ≈ ${usd(earnOk.bal)}` : '';
    if (done.length) await send(`${tag}\n${done.join('\n')}\nManaged value ≈ ${usd(p.value)} · core ${p.coreUp ? 'in Bitcoin' : 'in USDT'}${inEarn}\nSend /stop to pause the bot.`).catch(() => {});
    save();
    log(done.length ? `Auto-trade done: ${done.length} action(s).` : 'Auto-trade: already in line with the model.');
    return { done: true, actions: done.length, plan: p };
  } catch (e) { return halt(`Binance error: ${e.message}`, true); }
}

module.exports = { main, settings, exchange, readState, writeState, readCommands, setStop, trade, log };
if (require.main === module) main().catch(async e => { console.error(e); process.exitCode = 1; // a crash must never be silent
  await telegram(process.env).send(`🤖 PAY ZONE BOT CRASHED\n${String(e && e.message || e).slice(0, 200)}\nStop-losses already on Binance stay in place. It tries again on its next run. If this message keeps coming, check Binance and ask Claude to look.`).catch(() => {}); });
