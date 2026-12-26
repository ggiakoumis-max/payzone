// Pay Zone auto-trader: places the plan's orders on Bybit (spot). Switched OFF: it does nothing unless AUTOTRADE is
// 'testnet' or 'live' and the key secrets are set. Meant to run right after the daily scan, in the same workflow.
// Settings (GitHub Secrets for keys, Variables for the rest):
//   AUTOTRADE         off (default) · testnet (Bybit's practice exchange, fake money) · live
//   BYBIT_KEY         API key. Trade permission ONLY, never withdrawal. Use a sub-account holding only the money to automate.
//   BYBIT_SECRET      its secret
//   AT_SCOPE          core+picks (default: Bitcoin core and coin picks) · core (Bitcoin core only)
//   AT_CAP_USD        most money the bot may manage (default: no cap) · AT_MAX_ORDER_USD largest single order (default 5000)
//   AT_RISK           risk per pick (default 0.01)
//   AT_EARN           on (default): park waiting USDT in Bybit Earn by the recall rule (key needs Earn permission) · off
// The repository is public, so its Actions log is too: amounts and balances go only to Telegram, never to the log.
'use strict';
const fs = require('fs'), path = require('path');
const { client } = require('./bybit');
const { plan } = require('./plan');
const { sendTelegram } = require('../scan/alert');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const usd = v => '$' + (Math.round(v * 100) / 100).toLocaleString('en-US');
const pair = s => s + 'USDT';

function settings(env) {
  const cfg = { scope: env.AT_SCOPE || 'core+picks' };
  if (env.AT_CAP_USD) cfg.capUsd = +env.AT_CAP_USD;
  if (env.AT_MAX_ORDER_USD) cfg.maxOrderUsd = +env.AT_MAX_ORDER_USD;
  if (env.AT_RISK) cfg.risk = +env.AT_RISK;
  if (/^off$/i.test(env.AT_EARN || '')) cfg.earn = false;
  return cfg;
}

// Everything the plan needs from Bybit: balances, prices, lot rules and resting stop-losses.
async function gather(bx, scan, cfg) {
  const bal = await bx.balances();
  const syms = new Set(['BTC']);
  if (/picks/.test(cfg.scope)) { Object.keys(bal).forEach(s => s !== 'USDT' && syms.add(s)); (scan.picks || []).forEach(k => syms.add(k.sym)); }
  const px = {}, inst = {}, stops = {};
  for (const s of syms) {
    try {
      px[s] = await bx.ticker(pair(s)); inst[s] = await bx.instrument(pair(s));
      if (s !== 'BTC' && bal[s] > 0) stops[s] = await bx.openStops(pair(s));
    } catch (e) { /* not tradable on Bybit: left out of the plan */ }
  }
  return { bal, px, inst, stops, earn: cfg.earn === false ? null : await earnInfo(bx) };
}

// USDT in Bybit Flexible Savings. If the key has no Earn permission (or Earn is down) the bot trades without it.
async function earnInfo(bx) {
  try { const product = await bx.earnProduct('USDT'); return product ? { product, bal: await bx.earnBalance('USDT') } : { error: 'no USDT Flexible Savings product' }; }
  catch (e) { return { error: e.message }; }
}

// Earn moves: a redeem goes in before the trades (it can take up to 48 hours), a deposit after them.
async function moveEarn(bx, moves, product, day) {
  const done = [];
  for (const m of moves) {
    try {
      await bx.earnOrder(m.type === 'stake' ? 'Stake' : 'Redeem', 'USDT', m.usdt, product.productId, `pz${day}e${m.type}`.slice(0, 36));
      done.push(m.type === 'stake' ? `💰 Moved ${usd(m.usdt)} into Bybit Earn · ${m.why}` : `💵 Redeeming ${usd(m.usdt)} from Bybit Earn (can take up to 48 hours) · ${m.why}`);
    } catch (e) { done.push(`❌ Earn ${m.type} of ${usd(m.usdt)} failed (${e.message}). Move it by hand on Bybit.`); }
  }
  return done;
}

// Places the orders one by one (sells first). Each has an id unique to the day: Bybit refuses a repeat, so a re-run can't
// double up. Before the first buy it reads the USDT actually free, because the sells' fees make the proceeds a little
// less than planned, and each buy is cut to what is there (an order for more than the balance would be refused).
async function execute(bx, orders, px, day, minUsd = 10) {
  const done = [];
  let free = null;
  for (const [i, o] of orders.entries()) {
    if (o.type === 'buy') {
      if (free == null) free = (await bx.freeBalances()).USDT || 0;
      const u = Math.min(o.usdt, Math.floor(free * 0.999 * 100) / 100);
      if (u < minUsd) { done.push(`⚠️ Skipped buying ${o.symbol}: not enough USDT free right now`); continue; }
      if (u < o.usdt) o.usdt = u;
      free -= u;
    }
    const id = `pz${day}${i}${o.symbol}`.slice(0, 36), cap = o.capped ? ' · capped at the max order size' : '';
    try {
      if (o.type === 'sell') {
        if (o.symbol !== 'BTC') await bx.cancelStops(pair(o.symbol)).catch(() => {});
        await bx.sellQty(pair(o.symbol), o.qty, id);
        done.push(`🔴 Sold ${o.qty} ${o.symbol} (≈${usd(o.qty * (px[o.symbol] || 0))}) · ${o.why}${cap}`);
      } else {
        await bx.buyUsdt(pair(o.symbol), o.usdt, id);
        done.push(`🟢 Bought ${o.symbol} with ${usd(o.usdt)} · ${o.why}${cap}`);
      }
    } catch (e) { return { done, failed: `${o.type} ${o.symbol}: ${e.message}` }; }
  }
  return { done };
}

// Stop-losses go on after the trades, sized to the coins actually held now.
async function placeStops(bx, wanted, inst, day) {
  if (!wanted.length) return [];
  const bal = await bx.balances(), done = [];
  for (const w of wanted) {
    const step = (inst[w.symbol] || {}).basePrecision > 0 ? inst[w.symbol].basePrecision : 1e-8;
    const qty = +(Math.floor((bal[w.symbol] || 0) / step + 1e-9) * step).toFixed(10);
    if (!(qty > 0)) continue;
    try {
      await bx.cancelStops(pair(w.symbol)).catch(() => {});
      await bx.stopLoss(pair(w.symbol), qty, w.trigger, `pz${day}s${w.symbol}`.slice(0, 36));
      done.push(`🛡️ Stop-loss for ${w.symbol} at $${w.trigger}`);
    } catch (e) { done.push(`❌ Couldn't set the ${w.symbol} stop-loss (${e.message}). Set it by hand at $${w.trigger}.`); }
  }
  return done;
}

async function main({ env = process.env, fetchFn = fetch, send = sendTelegram, now = Date.now(),
  scanFile = path.join(__dirname, '..', 'site', 'data', 'scan.json') } = {}) {
  const mode = (env.AUTOTRADE || 'off').toLowerCase();
  if (mode !== 'testnet' && mode !== 'live') { log('Auto-trade is off.'); return { done: false, reason: 'off' }; }
  const tag = mode === 'live' ? '🤖 AUTO-TRADE (LIVE)' : '🧪 AUTO-TRADE (TESTNET, fake money)';
  const halt = async (reason, failed) => {
    log('Auto-trade stopped:', failed ? 'an error (details in Telegram)' : reason);
    await send(`${tag}\n⚠️ Stopped: ${reason}\nNo further orders today. Check Bybit.`).catch(() => {});
    if (failed) process.exitCode = 1;
    return { done: false, reason };
  };

  let scan;
  try { scan = JSON.parse(fs.readFileSync(scanFile, 'utf8')); } catch (e) { return halt("couldn't read today's scan"); }
  const cfg = settings(env);
  const bx = client({ mode, key: env.BYBIT_KEY, secret: env.BYBIT_SECRET, fetchFn }); // signs with the real clock on every call
  try {
    const { bal, px, inst, stops, earn } = await gather(bx, scan, cfg);
    const earnOk = earn && !earn.error ? earn : null;
    const p = plan({ scan, bal, px, inst, stops, earn: earnOk, cfg, now });
    if (!p.ok) return halt(p.reason);
    log(`Plan: ${p.orders.length} order(s), ${p.stops.length} stop-loss change(s), ${p.earn.length} Earn move(s).`);
    const day = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
    const redeem = await moveEarn(bx, p.earn.filter(m => m.type === 'redeem'), earnOk && earnOk.product, day);
    const ex = await execute(bx, p.orders, px, day);
    ex.done.push(...p.notes.map(n => `ℹ️ ${n}`));
    if (ex.failed) { await send(`${tag}\n${[...redeem, ...ex.done, `❌ Order failed: ${ex.failed}`].join('\n')}`).catch(() => {}); return halt('an order failed', true); }
    const done = [...redeem, ...ex.done, ...await placeStops(bx, p.stops, inst, day), ...await moveEarn(bx, p.earn.filter(m => m.type === 'stake'), earnOk && earnOk.product, day)];
    if (earn && earn.error && cfg.earn !== false && !scan.market.coreUp) done.push(`⚠️ Bybit Earn not used today (${earn.error}). Check the key has Earn permission, or set AT_EARN to off.`);
    const inEarn = earnOk ? ` · in Earn ≈ ${usd(earnOk.bal)}` : '';
    if (done.length) await send(`${tag}\n${done.join('\n')}\nManaged value ≈ ${usd(p.value)} · core ${p.coreUp ? 'in Bitcoin' : 'in USDT'}${inEarn}`).catch(() => {});
    log(done.length ? `Auto-trade done: ${done.length} action(s).` : 'Auto-trade: already in line with the model.');
    return { done: true, actions: done.length, plan: p };
  } catch (e) { return halt(`Bybit error: ${e.message}`, true); }
}

module.exports = { main, settings, gather, earnInfo, moveEarn, execute, placeStops };
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
