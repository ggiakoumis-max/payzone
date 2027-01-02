// Pay Zone auto-trader: places the plan's orders on Binance (spot). Switched OFF: it does nothing unless AUTOTRADE is
// 'testnet' or 'live'. It runs on your own server (autotrade/server/), never on GitHub: Binance blocks GitHub's US
// servers, and this way your exchange key is never stored on GitHub. The settings live in the server's env file:
//   AUTOTRADE         off (default) · check (live Binance, reading only: checkonly.js) · testnet (Binance's practice exchange, fake
//                     money) · live
//   BINANCE_KEY       API key: Spot trading only. The bot REFUSES to trade with a key that can withdraw or transfer, and in
//   BINANCE_SECRET    live mode with a key not locked to the server's IP
//   TG_TOKEN, TG_CHAT Telegram: reports, and your commands /stop, /resume, /status, /sellall, /withdraw (only from your own chat)
//   TG_OWNER          your own Telegram user id: only needed if TG_CHAT is a group (then only you can /resume)
//   AT_SCOPE          core+picks (default: Bitcoin core and coin picks) · core (Bitcoin core only)
//   AT_CAP_USD        most money the bot may manage (required in live mode) · AT_MAX_ORDER_USD largest single
//                     order (default 5000); a bigger trade is split into several orders, never cut short
//   AT_RISK           risk per pick (default 0.01) · AT_MAX_BUYS most new picks in one day (default 3)
//   AT_MIN_TURNOVER   new picks need at least this much traded on Binance in 24 hours, in USDT (default 2,000,000)
//   AT_MAX_DROP       circuit breaker: pause if the managed value fell more than this since the last run (default 0.3)
//   AT_SCAN_FILE      today's scan (the server downloads it from GitHub) · AT_STATE where the bot keeps its state
'use strict';
const fs = require('fs'),
  path = require('path');
const { client } = require('./binance');
const { plan, applyLimits, safetyStop, DEFAULTS } = require('./plan');
const { telegram, reliable } = require('./telegram');
const { keyCheck, tripCheck, coreCheck, commands } = require('./guard');
const { accountCheck, dryRunCheck } = require('./check');
const { checkOnly } = require('./checkonly');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const usd = v => '$' + (Math.round(v * 100) / 100).toLocaleString('en-US');
const pair = s => s + 'USDT';
const tagOf = mode =>
  mode === 'live'
    ? '🤖 AUTO-TRADE (LIVE)'
    : mode === 'check'
      ? '🔎 CHECK ONLY (no trading)'
      : '🧪 AUTO-TRADE (TESTNET, fake money)';

const connect = (env, mode, fetchFn) => client({ mode, key: env.BINANCE_KEY, secret: env.BINANCE_SECRET, fetchFn }); // signs with the real clock on every call
// Every number that can be set, and the range that makes sense. Anything else is a typing mistake: 30 instead of 0.3 would switch the
// circuit breaker off, and a risk of 1 instead of 0.01 would make every pick far too big.
const LIMITS = {
  AT_CAP_USD: { key: 'capUsd', min: 10, max: 1e9, example: '500' },
  AT_MAX_ORDER_USD: { key: 'maxOrderUsd', min: 10, max: 1e6, example: '5000' },
  AT_RISK: { key: 'risk', min: 0.001, max: 0.02, example: '0.01 for 1%' },
  AT_MAX_BUYS: { key: 'maxBuys', min: 0, max: DEFAULTS.maxPicks, whole: true, example: '3' },
  AT_MAX_DROP: { key: 'maxDrop', min: 0.05, max: 0.5, example: '0.3 for 30%' },
  AT_MIN_TURNOVER: { key: 'minTurnover', min: 1e5, max: 1e12, example: '2000000' }
};
const SCOPES = ['core', 'core+picks'];
const validSetting = (text, rule) => {
  const value = Number(text);
  return (
    String(text).trim() !== '' && value >= rule.min && value <= rule.max && (!rule.whole || Number.isInteger(value))
  );
};

// The settings as the bot uses them. A bad one is left at its safe default, so the stop keeper and /sellall always work.
function settings(env) {
  const cfg = { scope: SCOPES.includes(env.AT_SCOPE) ? env.AT_SCOPE : 'core+picks' };
  for (const [name, rule] of Object.entries(LIMITS))
    if (env[name] && validSetting(env[name], rule)) cfg[rule.key] = Number(env[name]);
  return cfg;
}

// What is wrong with the settings, or null. The morning run places no orders until it is fixed.
function settingsProblem(env, mode) {
  for (const [name, rule] of Object.entries(LIMITS)) {
    if (env[name] && !validSetting(env[name], rule))
      return `the setting ${name}=${env[name]} doesn't make sense (it should look like ${rule.example})`;
  }
  if (env.AT_SCOPE && !SCOPES.includes(env.AT_SCOPE))
    return `the setting AT_SCOPE=${env.AT_SCOPE} doesn't make sense (use core or core+picks)`;
  if (mode === 'live' && !env.AT_CAP_USD)
    return 'AT_CAP_USD is missing. Set the most money the bot may manage (for example 500) before trading for real';
  return null;
}

// Everything the plan needs from Binance: balances, prices, lot rules and resting stop-losses.
// A lookup that fails is tried again. If a coin the account holds still can't be read, nothing is planned: left out, it would look like a loss.
// anyway: carry on without it (/sellall: getting out must not wait for one coin).
async function gather(bx, scan, cfg, { wait = pause, anyway = false } = {}) {
  const bal = await bx.balances();
  const syms = new Set(['BTC']);
  if (/picks/.test(cfg.scope)) {
    Object.keys(bal).forEach(s => s !== 'USDT' && syms.add(s));
    (scan.picks || []).forEach(k => syms.add(k.sym));
  }
  const px = {},
    inst = {},
    stops = {},
    turnover = {};
  for (const s of syms) {
    for (let k = 0; ; k++) {
      try {
        px[s] = await bx.ticker(pair(s));
        inst[s] = await bx.instrument(pair(s));
        if (s !== 'BTC' && !((bal[s] || 0) * px[s] >= DEFAULTS.minUsd)) turnover[s] = await bx.turnover(pair(s)); // for new buys (a crumb left from an earlier sale is no holding): Binance's own volume check
        if (s !== 'BTC' && bal[s] > 0) stops[s] = await bx.openStops(pair(s));
        break;
      } catch (e) {
        const passing = e.code == null || e.code === 10006; // no answer, or too busy. Anything else: not tradable on Binance, left out of the plan
        if (passing && k < 2) {
          await wait(1000);
          continue;
        }
        if (passing && bal[s] > 0 && !anyway) throw new Error(`${s} couldn't be read (${e.message})`);
        break;
      }
    }
  }
  return { bal, px, inst, stops, turnover };
}

// Every order gets an id that is never used twice, so a later run can always finish what an earlier one couldn't. Double trades
// are prevented by checking: each order's result is read back from Binance, and each run plans from what the account holds.
let idSeq = 0;
const newId = (day, what) =>
  `pz${day}${Date.now().toString(36)}${(idSeq = (idSeq + 1) % 46656).toString(36).padStart(3, '0')}${what}`.slice(
    0,
    36
  );
const pause = ms => new Promise(r => setTimeout(r, ms));

const FINAL = /^(Filled|Cancelled|PartiallyFilledCanceled|Rejected|Deactivated)$/;
const UNSURE = new Set([10000, 10016, 170007]); // Binance's own timeouts and server errors: the order may still have gone through
// Sends one order and waits for Binance to confirm what was filled. refused = Binance said no (nothing traded).
// unknown = no answer: the order may or may not have gone through, so the caller must not send another.
async function sendOne(bx, symbol, id, send, wait) {
  for (let busy = 0; ; busy++) {
    try {
      await send(id);
      break;
    } catch (e) {
      if (e.code === 10006 && busy < 3) {
        await wait(1000);
        continue;
      } // too many requests: not placed, try again
      if (e.code != null && !UNSURE.has(e.code)) return { refused: e.message };
      break; // no clear answer: look the order up
    }
  }
  for (let k = 0; k < 10; k++) {
    try {
      const s = await bx.order(symbol, id);
      if (s && FINAL.test(s.status)) return s;
    } catch {
      /* ask again */
    }
    await wait(k < 4 ? 250 : 1000);
  }
  return { unknown: true };
}

// One trade, start to finish: split into orders of at most o.slice, each confirmed before the next, and anything Binance left
// unfilled is sent again. Returns what was really traded, and what went wrong if it couldn't be completed.
async function trade(bx, o, total, day, wait) {
  const sell = o.type === 'sell',
    sym = pair(o.symbol),
    tidy = v => +(Math.floor(v / o.step + 1e-6) * o.step).toFixed(10);
  const most = Math.ceil(total / o.slice) + 6;
  let left = total,
    qty = 0,
    spent = 0,
    orders = 0,
    fails = 0,
    unsure = false,
    problem = null;
  while (left >= o.least - 1e-9) {
    if (orders + fails >= most) {
      problem = 'Binance kept filling only part of the orders';
      break;
    }
    const amt = tidy(left - o.slice < o.least ? Math.min(left, o.slice + o.least) : o.slice); // no crumb left over for the last order
    const r = await sendOne(
      bx,
      sym,
      newId(day, (sell ? 'S' : 'B') + o.symbol),
      id => (sell ? bx.sellQty(sym, amt, id) : bx.buyUsdt(sym, amt, id)),
      wait
    );
    if (r.unknown) {
      unsure = true;
      problem =
        "Binance didn't confirm an order. Check it on Binance; the next run continues from what the account really holds";
      break;
    }
    if (r.refused || !(r.qty > 0)) {
      problem = r.refused || 'Binance cancelled the order unfilled';
      if (++fails >= 3) break;
      await wait(700);
      continue;
    } // e.g. coins still locked for a moment after their stop-loss is cancelled
    problem = null;
    orders++;
    qty += r.qty;
    spent += r.usd;
    left -= r.status === 'Filled' ? amt : Math.min(amt, sell ? r.qty : r.usd);
  }
  return { qty: +qty.toFixed(10), usd: spent, orders, problem, unsure };
}

// Carries out the plan: all the sells, then the buys from the USDT really free. A sell that fails never stops the other sells;
// a buy Binance refused doesn't stop the others, but after one it didn't confirm there are no more buys. `done` can be handed in, so the
// caller knows what was traded even if this stops halfway. `restore`: picks that should have been sold but weren't, which need their stop-loss back.
// reserve: USDT that is set aside for a withdrawal and never spent, even if a sale failed.
async function execute(bx, orders, px, day, { stops = {}, wait = pause, done = [], reserve = 0 } = {}) {
  const failed = [],
    restore = [];
  const bought = [],
    traded = [];
  let free = null;
  for (const o of orders) {
    let total = o.qty;
    if (o.type === 'buy') {
      if (failed.some(f => f.buy && f.unsure)) {
        done.push(`⚠️ Skipped buying ${o.symbol} after an order Binance didn't confirm`);
        continue;
      }
      if (free == null) free = Math.max(0, ((await bx.freeBalances()).USDT || 0) - reserve);
      total = Math.min(o.usdt, Math.floor(free * 0.999 * 100) / 100);
      // Paid for by a sale that failed: buying with what little is there would leave a tiny pick that is never topped up. The next run does both
      if (o.symbol !== 'BTC' && total < o.usdt * 0.9 && failed.some(f => !f.buy)) {
        done.push(`⚠️ Skipped buying ${o.symbol} for now: the sale that pays for it didn't go through`);
        continue;
      }
      if (total < o.least) {
        done.push(`⚠️ Skipped buying ${o.symbol}: not enough USDT free right now`);
        continue;
      }
    } else if (o.symbol !== 'BTC') await bx.cancelStops(pair(o.symbol)).catch(() => {});
    const r = await trade(bx, o, total, day, wait),
      n = r.orders > 1 ? ` in ${r.orders} orders` : '';
    if (r.qty > 0)
      done.push(
        o.type === 'sell'
          ? `🔴 Sold ${r.qty} ${o.symbol} (≈${usd(r.usd || r.qty * (px[o.symbol] || 0))})${n} · ${o.why}`
          : `🟢 Bought ${o.symbol} with ${usd(r.usd || total)}${n} · ${o.why}`
      );
    if (o.type === 'buy') {
      free -= r.usd || (r.qty > 0 ? total : 0);
      if (r.qty > 0 && o.symbol !== 'BTC') bought.push(o.symbol);
    }
    if (r.qty > 0) traded.push(`${o.type === 'sell' ? 'Sell' : 'Buy'} ${o.symbol}`);
    if (r.problem) {
      failed.push({
        buy: o.type === 'buy',
        unsure: r.unsure,
        text: `${o.type} ${o.symbol}${r.qty > 0 ? ' (only partly done)' : ''}: ${r.problem}`
      });
      const old = (stops[o.symbol] || [])[0];
      if (o.type === 'sell' && old) restore.push({ symbol: o.symbol, trigger: +old.triggerPrice });
    }
  }
  return { done, bought, traded, failed, restore };
}

// Puts one stop-loss in place of whatever stop the coin has. Used by the morning run and by the stop keeper (keeper.js).
// Returns { at: its price, err, off: the old stop has been cancelled }.
async function setStop(bx, s, rule, qty, i, { px, cfg, day, wait = pause }) {
  let err = null,
    at = rule,
    off = false;
  for (let k = 0; k < 3; k++) {
    // the coins can stay locked for a moment after the old stop is cancelled
    try {
      const now = (await bx.ticker(pair(s)).catch(() => null)) || px,
        avg = await bx.avgPrice(pair(s)).catch(() => 0); // Binance measures its limit from its 5-minute average, right now
      at = safetyStop(rule, Math.max(now, avg || 0), cfg, i.stopLow, i.tick).at;
      await bx.testStop(pair(s), qty, at); // would Binance take it? Asked before the old one is cancelled, so a refusal never leaves the coin bare
      await bx.cancelStops(pair(s)).catch(() => {});
      off = true;
      await bx.stopLoss(pair(s), qty, at, newId(day, 's' + s));
      return { at, err: null, off };
    } catch (e) {
      err = e;
      await wait(700);
    }
  }
  if (off && (await bx.openStops(pair(s)).catch(() => [])).length) off = false; // it did go on, or was never really cancelled
  return { at, err, off };
}

// Stop-losses go on after the trades, sized to the coins actually held now.
async function placeStops(bx, wanted, inst, day, px, wait = pause, cfg = {}) {
  if (!wanted.length) return [];
  const done = [];
  let bal;
  for (let k = 0; !bal; k++) {
    try {
      bal = await bx.balances();
    } catch (e) {
      if (k >= 2) throw e; // the stop keeper takes over: it already knows these coins
      await wait(1000);
    }
  }
  for (const w of wanted) {
    const i = inst[w.symbol] || {},
      step = i.basePrecision > 0 ? i.basePrecision : 1e-8;
    const qty = +(Math.floor((bal[w.symbol] || 0) / step + 1e-9) * step).toFixed(10);
    if (!(qty > 0) || qty < (i.minQty || 0) || qty * (px[w.symbol] || 0) < (i.minAmt || 0)) continue; // nothing bought, or dust Binance won't take
    const { err, at, off } = await setStop(bx, w.symbol, w.rule || w.trigger, qty, i, {
      px: px[w.symbol],
      cfg: Object.assign({}, DEFAULTS, cfg),
      day,
      wait
    });
    done.push(
      err
        ? `❌ Couldn't set the ${w.symbol} stop-loss (${err.message}). ${!off && (await bx.openStops(pair(w.symbol)).catch(() => [])).length ? 'The one already on Binance is still there' : `Set it by hand at $${at}`}.`
        : `🛡️ Stop-loss for ${w.symbol} at $${at}`
    );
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
      const bal = await bx.balances(),
        stops = {};
      for (const s of Object.keys(bal))
        if (s !== 'USDT' && s !== 'BTC' && bal[s] * (x.px[s] || 0) >= 12) stops[s] = await bx.openStops(pair(s));
      r = accountCheck(Object.assign({}, x, { after: { bal, stops }, open: await bx.openOrders() }));
    } catch (e) {
      r = {
        red: [
          `the account couldn't be read again after trading (${e.message}), so today's result isn't confirmed. Check Binance`
        ],
        minor: []
      };
    }
    if (!r.red.length) break;
  }
  return r;
}

// State kept between runs (on the server): Telegram position, paused flag, last managed value, notices already sent today.
// It is written to a new file and swapped in, so a crash or a full disk can't leave half a file. The one before is kept as a copy.
// If the file is ever damaged, the bot goes on from the copy but stays PAUSED: a forgotten /stop must never start it again.
const DAMAGED = "the bot's memory file was damaged, so it may have forgotten a /stop. Check Binance first";
const parseState = f => {
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!st || typeof st !== 'object' || Array.isArray(st)) throw new Error('not a state file');
  return st;
};
function readState(f) {
  const copy = f + '.bak';
  if (!fs.existsSync(f) && !fs.existsSync(copy)) return {}; // the very first run
  try {
    return parseState(f);
  } catch {
    /* missing or damaged: use the copy */
  }
  let st = {};
  try {
    st = parseState(copy);
  } catch {
    /* no usable copy either */
  }
  return Object.assign(st, { paused: DAMAGED, damaged: true });
}
function writeState(f, st) {
  const next = f + '.new';
  try {
    const file = fs.openSync(next, 'w', 0o600);
    try {
      fs.writeFileSync(file, JSON.stringify(st));
      fs.fsyncSync(file);
    } finally {
      fs.closeSync(file);
    }
    let good = true;
    try {
      parseState(f);
    } catch {
      good = false;
    }
    if (good) fs.copyFileSync(f, f + '.bak'); // only a readable file may become the copy
    fs.renameSync(next, f);
    return true;
  } catch (e) {
    log("Couldn't save the state file:", e.message);
    // A /stop must survive even a full disk. Renaming needs no space, and a missing file with a copy beside it means "stay paused" (readState)
    if (st.paused)
      try {
        fs.renameSync(f, f + '.bak');
      } catch {
        /* already renamed, or nothing was ever saved */
      }
    return false;
  }
}

// Your Telegram commands, read by the morning run and by the stop keeper (so they work within 5 minutes, all day).
const SELLALL = `🛑 ARE YOU SURE? This sells all the Bitcoin in the account, and every coin the bot holds, to USDT and stops the bot.
Use it for: trouble at Binance, the bot misbehaving, or needing the money out.
Not for: a price drop. After the 12 worst days it held Bitcoin since 2018, Bitcoin was higher a month later 10 times.
If USDT itself is in trouble, don't use it.

To go ahead, tap /sellallyes within 30 minutes. The bot reads messages every 5 minutes, so it can take that long to act.
To leave everything as it is, do nothing.`;
const UNKNOWN = `I didn't understand that message, so nothing was done. Every command starts with / and these are the ones I know:
/status: how the bot is doing
/stop: pause all trading
/resume: start again
/withdraw 500 or /withdraw 50%: get money ready to take out
/withdrawcancel: call that off
/sellall: sell everything and stop (it asks first)`;
const DEAF = 3; // this many failed tries in a row (15 minutes) before saying that messages can't be read
async function readCommands({ st, env, send, updates, tag, now }) {
  try {
    const cmds = commands(
      await updates(st.offset || 0).then(u => {
        if (u.length) st.offset = u[u.length - 1].update_id + 1;
        return u;
      }),
      env.TG_CHAT,
      env.TG_OWNER,
      now
    );
    if (st.deaf && st.deaf.told) await send(`${tag}\n🟢 The bot can read your Telegram messages again.`).catch(() => {});
    delete st.deaf;
    for (const c of cmds) {
      if (c === 'stop') {
        st.paused = 'you sent /stop';
        await send(
          `${tag}\n⏸️ Paused by your /stop. No trades until you send /resume. Stop-losses already on Binance stay in place, and one that goes missing is put back.`
        ).catch(() => {});
      }
      const sure = c === 'sellall yes' && now - st.asked < 30 * 60000; // two steps: /sellall first, then /sellallyes within 30 minutes
      if (c === 'sellall' || (c === 'sellall yes' && !sure)) {
        st.asked = now;
        await send(SELLALL).catch(() => {});
      }
      if (c === 'sellall late')
        await send(
          `${tag}\nYour confirmation was more than 30 minutes old when it arrived, so nothing was sold. Send /sellall to start again.`
        ).catch(() => {});
      if (sure) {
        st.paused = 'you sent /sellall';
        st.sellAll = true;
        st.asked = null;
        delete st.wd; // everything turns into cash and the bot stops, so nothing needs to be set aside
        delete st.wdAsk;
      }
      if (c === 'resume') {
        st.paused = null;
        delete st.damaged;
        st.lastValue = null;
        st.sellAll = false;
        st.asked = null;
        await send(`${tag}\n▶️ Resumed. The bot carries on as normal from the next morning run.`).catch(() => {});
      }
      if (c === 'unknown') await send(`${tag}\n${UNKNOWN}`).catch(() => {});
      if (c.startsWith('withdraw')) await withdrawCommand(c, { st, send, tag, now });
      if (c === 'status')
        await send(
          `${tag}\n${st.paused ? `⏸️ Paused (${st.paused}). Send /resume to restart.` : '▶️ Running.'}${st.lastValue ? ` Last managed value ≈ ${usd(st.lastValue)}.` : ''}${st.check ? `\nLast check (${st.check.day}): ${st.check.red.length ? '🔴 ' + st.check.red.join('\n🔴 ') : '🟢 the account matches the plan'}${st.check.minor.length ? '\n🟡 ' + st.check.minor.join('\n🟡 ') : ''}` : ''}${st.wd && !st.wd.cancel ? `\n💵 ${setAside(st.wd)}` : ''}`
        ).catch(() => {});
    }
  } catch (e) {
    log("Couldn't read Telegram commands:", e.message);
    st.deaf = Object.assign({ n: 0 }, st.deaf);
    st.deaf.n++;
    if (st.deaf.n >= DEAF && !st.deaf.told) {
      st.deaf.told = true;
      await send(
        `${tag}\n🔴 The bot can't read your Telegram messages, so /stop, /resume, /sellall and /withdraw don't work right now. It keeps trying, and says so when they work again. To stop it before then, delete its API key on Binance.`
      ).catch(() => {});
    }
  }
}
// true: your messages haven't been readable for 15 minutes or more
const isDeaf = st => !!st.deaf && st.deaf.n >= DEAF;

// /sellall, confirmed: sells Bitcoin and every coin the bot manages. Run by whichever comes first, the stop keeper or the morning run, and tried
// again on each run until nothing is left (st.sellAll). It needs no fresh scan and doesn't look at the key's permissions: getting out must
// never wait for either. In check-only mode it only says what it would sell. A coin the bot doesn't manage is left alone, as always.
async function sellAll({ st, env, mode, fetchFn, send, tag, day, wait, save, scanFile }) {
  save(); // the command is remembered before anything is sold, so a crash halfway can't lose it
  const once = t => {
    if (st.notified.said.includes(t)) return;
    st.notified.said.push(t);
    return send(`${tag}\n${t}`).catch(() => {});
  };
  try {
    let scan = {};
    try {
      scan = JSON.parse(fs.readFileSync(scanFile, 'utf8')) || {};
    } catch {
      /* the bot's own list still covers what it bought */
    }
    const bx = connect(env, mode, fetchFn),
      cfg = Object.assign({}, DEFAULTS, settings(env)),
      own = ['BTC', ...(st.picks || []), ...Object.keys(st.guard || {})];
    const ours = new Set([...own, ...[...(scan.coins || []), ...(scan.followed || [])].map(c => c.sym)]);
    const { bal, px, inst, stops } = await gather(bx, {}, DEFAULTS, { wait, anyway: true }),
      held = Object.keys(bal).filter(s => ours.has(s) && bal[s] > 0);
    const orders = held
      .filter(s => px[s] > 0 && inst[s])
      .map(s => applyLimits({ type: 'sell', symbol: s, qty: bal[s], why: 'your /sellall' }, inst, px, cfg))
      .filter(Boolean);
    if (mode === 'check') {
      st.sellAll = false;
      await send(
        `${tag}\n🛑 /sellall: check-only, so nothing was sold. It would sell: ${orders.map(o => `${o.qty} ${o.symbol}`).join(', ') || 'nothing, the account holds no coins'}.\nThe bot is stopped. Send /resume to restart it.`
      ).catch(() => {});
      return { done: true, orders };
    }
    const ex = await execute(bx, orders, px, day, { stops, wait }),
      again = await placeStops(bx, ex.restore, inst, day, px, wait, cfg);
    const left = [
      ...ex.failed.map(f => f.text),
      ...held.filter(s => own.includes(s) && !(px[s] > 0 && inst[s])).map(s => `${s}: Binance gave no price`)
    ];
    if (ex.done.length) await send(`${tag}\n🛑 /sellall\n${[...ex.done, ...again].join('\n')}`).catch(() => {});
    if (left.length) throw new Error(left.join(' · '));
    st.sellAll = false;
    st.picks = [];
    st.guard = {};
    st.btc = 0;
    st.lastValue = null;
    log('Sell all: finished.');
    await send(
      `${tag}\n🛑 /sellall is finished: ${ex.done.length || orders.length ? 'everything the bot held is in USDT' : 'there was nothing left to sell'}. The bot is stopped and buys nothing until you send /resume. If the market light is green then, it buys back the next morning.`
    ).catch(() => {});
    return { done: true, orders };
  } catch (e) {
    log('Sell all: not finished (details in Telegram).');
    process.exitCode = 1;
    await once(
      `🔴 /sellall isn't finished: ${e.message}. The bot tries again every 5 minutes. If it's urgent, sell by hand on Binance.`
    );
    return { done: false, reason: e.message };
  } finally {
    save();
  }
}

// /withdraw: gets money ready for you to take out. The bot can't send money anywhere (its key isn't allowed to): it only sells enough Bitcoin,
// keeps that USDT aside (st.wd, never spent by the morning run) and watches it leave, so the circuit breaker doesn't take it for a loss.
// Coin picks are never sold for it. Two steps: an amount first, which is answered with what would happen, then /withdrawyes.
//   st.wdAsk { want, quoted: time, amt }   the question   ·   st.wd { amt: still to go, of: asked for, at, mode, ready, seen: USDT at the last look }
// Run by the stop keeper and by the morning run, whichever comes first. It never throws: the stop-losses must not wait for it.
const ASK_MIN = 30 * 60000;
const WITHDRAW = `To take money out, send the amount in US dollars (USDT), for example /withdraw 500, or a share of the account, for example /withdraw 50%.
The bot first shows what it would do. Nothing is sold until you confirm. You make the withdrawal itself on Binance.`;
const setAside = w =>
  w.ready
    ? `${usd(w.amt)} is set aside for your withdrawal. Take it out on Binance, or send /withdrawcancel to give it back to the bot.`
    : `The bot is getting ${usd(w.amt)} ready for your withdrawal. Send /withdrawcancel to call it off.`;
async function withdrawCommand(c, { st, send, tag, now }) {
  const say = t => send(`${tag}\n${t}`).catch(() => {});
  const what = c.slice(9);
  if (what === 'cancel') {
    const had = st.wd || st.wdAsk;
    delete st.wdAsk;
    if (st.wd) st.wd.cancel = true; // let go of once withdrawal() has looked whether any of it already left
    return say(
      had
        ? '↩️ Withdrawal cancelled. Any money set aside goes back to the bot, which uses it from the next morning run.'
        : 'There is no withdrawal to cancel.'
    );
  }
  if (what === 'late')
    return say('Your confirmation was more than 30 minutes old when it arrived, so nothing was done. Send the amount again to start over.');
  if (what === 'yes') {
    const a = st.wdAsk;
    if (!a && st.wd && !st.wd.cancel) return say(setAside(st.wd)); // tapped twice
    if (!a) return say(`There is no withdrawal to confirm.\n${WITHDRAW}`);
    if (!a.quoted) return; // not answered yet: the question goes out first, and needs its own yes
    delete st.wdAsk;
    if (now - a.quoted >= ASK_MIN) return say('That was more than 30 minutes ago and prices move, so nothing was done. Send the amount again.');
    st.wd = { amt: a.amt, of: a.amt, at: now, mode: a.mode, ready: false };
    return;
  }
  if (st.wd && !st.wd.cancel) return say(setAside(st.wd)); // one at a time
  if (!what || what === '?') return say(`${what ? "I couldn't read that amount.\n" : ''}${WITHDRAW}`);
  st.wdAsk = { want: what };
}
async function withdrawal({ st, env, mode, fetchFn, send, tag, day, wait, save, now }) {
  if (st.wd && st.wd.mode !== mode) delete st.wd; // from the practice exchange: says nothing about the real account
  const ask = st.wdAsk && !st.wdAsk.quoted && !st.wd ? st.wdAsk : null; // a cancelled one is settled first
  if (!ask && !st.wd) return;
  const say = t => send(`${tag}\n${t}`).catch(() => {}),
    once = t => {
      if (st.notified.said.includes(t)) return;
      st.notified.said.push(t);
      return say(t);
    };
  const cents = v => Math.floor(v * 100 + 1e-6) / 100;
  try {
    const bx = connect(env, mode, fetchFn),
      cfg = Object.assign({}, DEFAULTS, settings(env)),
      bal = await bx.balances(),
      price = (bal.BTC || 0) > 0 || (st.wd && !st.wd.ready) ? await bx.ticker(pair('BTC')) : 0;
    const cash = bal.USDT || 0,
      btc = (bal.BTC || 0) * price;
    if ((bal.BTC || 0) > 0 && !(price > 0)) throw new Error('Binance gave no Bitcoin price');

    if (ask) {
      let coins = 0;
      for (const s of new Set([...(st.picks || []), ...Object.keys(st.guard || {})]))
        if (s !== 'BTC' && bal[s] > 0) coins += bal[s] * ((await bx.ticker(pair(s))) || 0);
      const total = cash + btc + coins,
        most = cents(cash + btc * 0.99), // 1% spare for the fee and the price moving
        amt = cents(/%$/.test(ask.want) ? (total * parseFloat(ask.want)) / 100 : +ask.want),
        short = amt - cash;
      delete st.wdAsk;
      if (amt < DEFAULTS.minUsd) return await say(`${usd(amt)} is too small: the least is ${usd(DEFAULTS.minUsd)}.`);
      if (amt > most)
        return await say(
          `${usd(amt)} is more than the bot can get ready. The most right now is ${usd(most)}.${coins >= DEFAULTS.minUsd ? ` Another ${usd(coins)} is in coin picks, which the bot doesn't sell early. To take everything out, use /sellall.` : ''}`
        );
      if (st.paused && short > 0)
        return await say(
          `The bot is paused (${st.paused}), so it can't sell Bitcoin for this. Ready without selling: ${usd(cents(cash))}. Send /resume first if you need more.`
        );
      const left = total - amt;
      const text = [
        `💵 WITHDRAW ${usd(amt)} (US dollars, in USDT)`,
        short > 0
          ? `The bot would sell about ${usd(Math.max(short, DEFAULTS.minUsd))} of Bitcoin now, and maybe a little more at the next morning run.`
          : 'The cash is already there, so nothing needs to be sold now. If it holds Bitcoin, the bot may sell some at the next morning run to fit the smaller account.',
        `It keeps the ${usd(amt)} aside and carries on with about ${usd(left)}.`,
        ...(left < 100 ? ['⚠️ That is very little to trade with.'] : []),
        ...(coins >= DEFAULTS.minUsd ? [`Your coin picks (${usd(coins)}) and their stop-losses stay as they are.`] : [])
      ];
      if (mode === 'check') return await say([...text, 'Check-only: this is what it would do. Nothing was sold or set aside.'].join('\n'));
      const shown = await send(`${tag}\n${[...text, '', 'To go ahead, tap /withdrawyes within 30 minutes. To leave everything as it is, do nothing.'].join('\n')}`).then(
        x => x !== 'kept for later',
        () => false
      );
      if (shown) st.wdAsk = { want: ask.want, quoted: now, amt, mode }; // only an answer you could see can be confirmed
      return;
    }

    // has money left since the last look? Only the planned amount is excused to the circuit breaker, never more.
    // seen is missing after a morning run that traded: then only cash below the amount set aside proves anything, because the bot never spends it
    const w = st.wd,
      out = w.seen != null ? w.seen - cash : w.ready ? w.amt - cash : 0;
    w.seen = cash;
    if (out >= 1) {
      const counted = Math.min(out, w.amt);
      w.amt = cents(w.amt - counted);
      if (st.lastValue > 0) st.lastValue = st.lastValue - counted > 0 ? st.lastValue - counted : null;
      if (!w.cancel && w.amt <= Math.max(DEFAULTS.minUsd, w.of * 0.02)) {
        delete st.wd;
        save();
        return await say(
          `✅ ${usd(out)} has left the bot's USDT, so your withdrawal is complete.${out > counted + 1 ? ` That is ${usd(out - counted)} more than planned.` : ''} The bot carries on with what is left. Nothing else to do.`
        );
      }
      if (!w.cancel) save();
      if (!w.cancel) await say(`💵 ${usd(out)} has left the bot's USDT. ${usd(w.amt)} is still set aside. Send /withdrawcancel if you don't need the rest.`);
    }

    if (w.cancel) {
      delete st.wd;
      save();
      return await withdrawal({ st, env, mode, fetchFn, send, tag, day, wait, save, now }); // and now a new question, if there is one
    }
    if (!w.ready) {
      save(); // the command is remembered before anything is sold
      let free = (await bx.freeBalances()).USDT || 0,
        have = bal.BTC || 0,
        sold = [];
      for (let k = 0; k < 3 && free < w.amt - 0.01; k++) {
        if (st.paused) return await once(`The bot is paused (${st.paused}), so it can't sell Bitcoin for your withdrawal. Send /resume, or /withdrawcancel.`);
        if (!k) {
          const bad = keyCheck(await bx.apiKeyInfo(), mode);
          if (bad) throw new Error(bad);
        }
        const inst = await bx.instrument(pair('BTC')),
          usdt = Math.max((w.amt - free) * 1.003, cfg.minUsd * 1.02, (inst.minAmt || 0) * 1.02), // 0.3% extra for the fee and the price moving
          qty = have * price - usdt < cfg.minUsd ? have : Math.ceil(usdt / price / (inst.basePrecision || 1e-8)) * (inst.basePrecision || 1e-8);
        const o = applyLimits(
          { type: 'sell', symbol: 'BTC', qty: Math.min(have, qty), why: 'for your withdrawal' },
          { BTC: inst },
          { BTC: price },
          cfg
        );
        if (!o) break; // no Bitcoin left to sell
        const ex = await execute(bx, [o], { BTC: price }, day, { wait });
        sold.push(...ex.done);
        const after = await bx.balances();
        have = after.BTC || 0;
        w.seen = after.USDT || 0;
        free = (await bx.freeBalances()).USDT || 0;
        save();
        if (ex.failed.length) {
          if (sold.length) await say(sold.join('\n'));
          throw new Error(ex.failed[0].text);
        }
      }
      const less = free < w.amt - 0.01;
      if (less && have * price >= cfg.minUsd * 2) {
        if (sold.length) await say(sold.join('\n'));
        throw new Error('not enough Bitcoin is sold so far'); // the next run goes on from here
      }
      if (less) w.amt = cents(Math.min(w.amt, free));
      if (!(w.amt >= DEFAULTS.minUsd)) {
        delete st.wd;
        save();
        return await say('⚠️ There is no cash or Bitcoin left to withdraw, so the withdrawal is cancelled.');
      }
      w.ready = true;
      w.told = now;
      save();
      await say(
        [
          ...sold,
          `✅ ${usd(w.amt)} is ready to withdraw.${less ? ` That is less than you asked for, because Bitcoin's price fell.` : ''}`,
          'Make the withdrawal yourself on Binance. The bot leaves this money alone, and tells you when it has seen it go. No /stop or /resume needed.',
          'Changed your mind? Send /withdrawcancel.'
        ].join('\n')
      );
    } else if (now - w.told > 7 * 864e5) {
      w.told = now;
      await say(`⏰ ${setAside(w)}`);
    }
    save();
  } catch (e) {
    log('Withdrawal: not finished (details in Telegram).');
    process.exitCode = 1;
    if (ask || !(st.wd.ready || st.wd.cancel)) await once( // once it is ready there is nothing to warn about: it looks again in 5 minutes
      ask
        ? `🟡 Your /withdraw can't be answered yet: ${e.message}. The bot tries again every 5 minutes.`
        : `🔴 Your withdrawal isn't ready yet: ${e.message}. The bot tries again every 5 minutes. Send /withdrawcancel to call it off.`
    );
    save();
  }
}

const MODES = ['testnet', 'live', 'check'];
const modeOf = env => (env.AUTOTRADE || 'off').trim().toLowerCase();
// AUTOTRADE is off, or not a word the bot knows. A typing mistake must not switch everything off in silence: Telegram once a day, and an
// exit code that keeps the "still here" ping from going out.
async function switchedOff({ env, send, stateFile, now }) {
  if (modeOf(env) === 'off') {
    log('Auto-trade is off.');
    return { done: false, reason: 'off' };
  }
  const reason = `the setting AUTOTRADE=${env.AUTOTRADE} doesn't make sense (use off, check, testnet or live)`,
    day = new Date(now).toISOString().slice(0, 10).replace(/-/g, ''),
    st = readState(stateFile),
    post = reliable(st, send, now);
  log('Auto-trade stopped:', reason);
  st.notified = st.notified && st.notified.day === day ? st.notified : { day, said: [] };
  if (!st.notified.said.includes(reason)) {
    st.notified.said.push(reason);
    await post.send(
      `🤖 PAY ZONE BOT\n🔴 Not running: ${reason}. Nothing is traded and no stop-loss is looked after until it is fixed. Stop-losses already on Binance stay in place.`
    ).catch(() => {});
    writeState(stateFile, st);
  } else if (st.unsent) {
    await post.late();
    writeState(stateFile, st);
  }
  process.exitCode = 1;
  return { done: false, reason };
}

// The money cap can't tell your own Bitcoin from the bot's: above the cap it would simply sell it. So Bitcoin that appeared since the last
// run (or was there before the first) and takes the total over the cap makes the bot refuse. Bitcoin the bot bought itself may grow past it.
function capProblem(st, bal, px, cap, mode) {
  const have = bal.BTC || 0,
    // st.btc: what the bot held after its last finished run. Missing although it has traded (st.guard): that run was cut short, or the memory
    // is from before this check, so the Bitcoin counts as the bot's. What it held on the practice exchange says nothing about the real account.
    known = st.mode && st.mode !== mode ? 0 : (st.btc ?? (st.guard ? have : 0));
  if (!(have * px.BTC > cap * 1.05) || !((have - known) * px.BTC > Math.max(DEFAULTS.minUsd, cap * 0.02))) return null;
  return `the account holds ${usd(have * px.BTC)} of Bitcoin, more than the bot may manage (AT_CAP_USD, ${usd(cap)}), and the bot didn't buy it. It would sell your Bitcoin. Move that Bitcoin out of this account, or raise AT_CAP_USD`;
}

async function main({
  env = process.env,
  fetchFn = fetch,
  send,
  updates,
  now = Date.now(),
  wait = pause,
  scanFile = env.AT_SCAN_FILE || path.join(__dirname, '..', 'site', 'data', 'scan.json'),
  stateFile = env.AT_STATE || path.join(__dirname, 'state.json')
} = {}) {
  const mode = modeOf(env),
    tg = telegram(env);
  send = send || tg.send;
  if (!MODES.includes(mode)) return switchedOff({ env, send, stateFile, now });
  updates = updates || tg.updates;
  const tag = tagOf(mode);
  const day = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const st = readState(stateFile);
  st.notified = st.notified && st.notified.day === day ? st.notified : { day, said: [] };
  const save = () => writeState(stateFile, st);
  const direct = send, // the check-only report: if it fails, the next run makes a new one
    post = reliable(st, send, now);
  send = post.send;
  await post.late();
  let trading = null; // once orders may have gone out: what was done so far
  // stops for today; the same notice goes to Telegram at most once a day (the server checks several times each morning)
  const halt = async (reason, failed) => {
    log('Auto-trade stopped:', failed ? 'an error (details in Telegram)' : reason);
    if (failed || !st.notified.said.includes(reason)) {
      st.notified.said.push(reason);
      const so = trading
        ? [
            ...trading,
            'The bot stopped partway, so orders may have gone through. The stop keeper puts any missing stop-loss on within 5 minutes. Check Binance.'
          ].join('\n')
        : 'No orders placed. Check Binance.';
      await send(`${tag}\n⚠️ Stopped: ${reason}\n${so}`).catch(() => {});
    }
    save();
    if (failed) process.exitCode = 1;
    return { done: false, reason };
  };

  // 1. your Telegram commands: /stop pauses everything, /resume restarts it (also after the circuit breaker), /status replies, /sellall then /sellallyes sells everything, /withdraw gets money ready to take out
  await readCommands({ st, env, send, updates, tag, now });
  if (st.sellAll) return sellAll({ st, env, mode, fetchFn, send, tag, day, wait, save, scanFile });
  await withdrawal({ st, env, mode, fetchFn, send, tag, day, wait, save, now });
  if (st.paused) return halt(`paused (${st.paused}). Send /resume in Telegram to restart`);

  let scan;
  try {
    scan = JSON.parse(fs.readFileSync(scanFile, 'utf8'));
  } catch {
    return halt("couldn't read today's scan");
  }
  const cfg = settings(env),
    bx = connect(env, mode, fetchFn),
    wrong = settingsProblem(env, mode);
  if (mode === 'check') {
    // one report a day, or one each time you ask with `payzone-check`
    if (!env.AT_CHECK_NOW && st.checkedOn === day) {
      log('Check-only run: already done today.');
      save();
      return { done: true, reason: 'already checked today' };
    }
    if (
      !env.AT_CHECK_NOW &&
      !(Date.parse(scan.ranAt) >= Date.UTC(+day.slice(0, 4), day.slice(4, 6) - 1, +day.slice(6), 0, 5))
    )
      return halt("today's scan hasn't run yet"); // the next run this morning looks again
    let c;
    try {
      c = await checkOnly({
        bx,
        scan,
        cfg,
        wrong: settingsProblem(env, 'live'),
        gather,
        now,
        keptAt: st.keep && st.keep.at
      });
    } catch (e) {
      return halt(`the check-only run failed: ${e.message}`, true);
    }
    const sent = await direct(c.text).then(
      x => !/skipped/.test(x),
      () => false
    );
    if (sent) st.checkedOn = day;
    save(); // amounts go to Telegram only, never to the log
    log(
      `Check-only run: ${c.ok ? 'passed' : c.bad.length + ' problem(s)'}, ${c.warn.length} note(s). ${sent ? 'Report sent to Telegram.' : 'The report could NOT be sent to Telegram: check TG_TOKEN and TG_CHAT.'}`
    );
    if (!c.ok || !sent) process.exitCode = 1;
    return { done: c.ok, reason: c.ok ? 'checked' : c.bad[0], check: c };
  }
  if (wrong) return halt(wrong);
  try {
    // 2. the key itself: refuse a key that could withdraw, transfer or trade anything but spot (autotrade/guard.js)
    const bad = keyCheck(await bx.apiKeyInfo(), mode);
    if (bad) return halt(bad);
    // 3. the core's direction, recomputed from Binance's own prices: a faked scan can't flip Bitcoin in or out (live only:
    // testnet prices often wander far from the real market)
    if (mode === 'live') {
      const off = coreCheck(await bx.dailyCloses('BTCUSDT'), scan.market);
      if (off) return halt(off);
    }
    st.buys = st.buys && st.buys.day === day ? st.buys : { day, n: 0 };
    cfg.maxBuys = Math.max(0, (cfg.maxBuys ?? DEFAULTS.maxBuys) - st.buys.n); // the limit is per day, across all of the morning's runs
    // switched to Bitcoin only while still holding picks: those are looked after until the scan exits them, and no new ones are bought
    const leaving = cfg.scope === 'core' && (st.picks || []).length > 0;
    if (leaving) Object.assign(cfg, { scope: 'core+picks', onlyOwn: true, maxBuys: 0 });
    const { bal, px, inst, stops, turnover } = await gather(bx, scan, cfg, { wait });
    const notMine = capProblem(st, bal, px, cfg.capUsd ?? Infinity, mode);
    if (notMine) return halt(notMine);
    // the picks this bot bought and still holds, so one the scan loses sight of is never mistaken for someone else's coin
    st.picks = (st.picks || []).filter(s => (bal[s] || 0) * (px[s] ?? Infinity) >= 1);
    cfg.reserve = st.wd && !st.wd.cancel ? st.wd.amt : 0;
    const p = plan({ scan, bal, px, inst, stops, turnover, own: st.picks, cfg, now });
    if (!p.ok) return halt(p.reason);
    if (leaving && st.picks.length)
      p.notes.push(`ℹ️ AT_SCOPE is core, so no new picks. Still looking after ${st.picks.join(', ')} until the exit`);
    // 4. circuit breaker: a sudden fall in the account's value pauses the bot until you check and send /resume
    // (the whole account, not just the capped amount the bot manages, so a loss above the cap can't hide; and coins the
    // scan doesn't cover still count, so one dropping out of the top 100 isn't mistaken for a loss)
    const trip = tripCheck(st, p.account, cfg.maxDrop ?? DEFAULTS.maxDrop);
    if (trip) {
      st.paused = 'circuit breaker';
      return halt(trip);
    }
    st.lastValue = p.account;
    log(`Plan: ${p.orders.length} order(s), ${p.stops.length} stop-loss change(s).`);
    // The stop keeper is told about every coin BEFORE it is bought. If anything goes wrong between the order and its stop-loss (a crash, a
    // lost connection), the keeper puts the stop-loss on within 5 minutes. A buy that never happens leaves it nothing to do.
    const heldBefore = st.picks.slice(),
      buying = p.orders.filter(o => o.type === 'buy' && o.symbol !== 'BTC').map(o => o.symbol);
    st.picks = [...new Set([...st.picks, ...buying])];
    st.guard = Object.assign({}, st.guard);
    st.mode = mode;
    if (st.wd && p.orders.length) delete st.wd.seen; // trades change the cash: a run cut short must not look like money that left
    delete st.btc; // known again once this run has finished (capProblem)
    Object.keys(p.guard).forEach(s => {
      st.guard[s] = Object.assign({}, p.guard[s], bal[s] > 0 ? { qty: bal[s] } : {});
    });
    if (!save() && (p.orders.length || p.stops.length))
      return halt("the bot's memory file can't be saved (is the server's disk full?), so it won't trade");
    trading = [];
    const ex = await execute(bx, p.orders, px, day, { stops, wait, done: trading, reserve: cfg.reserve });
    st.buys.n += ex.bought.length;
    save(); // saved at once, so a crash later in the run can't lose the day's count
    // stop-losses always go on, even after a failed order: coins just bought must never be left without one
    const done = [...ex.done, ...(await placeStops(bx, [...p.stops, ...ex.restore], inst, day, px, wait, cfg))];
    {
      const after = await bx.balances().catch(() => null); // unreadable: the stop keeper goes on with what was saved before the orders
      if (after) {
        st.guard = {};
        st.btc = after.BTC || 0;
        if (st.wd && (after.USDT || 0) >= st.wd.amt - 1) st.wd.seen = after.USDT || 0; // lower: some of it left during this run, and the keeper says so
      }
      ex.restore.forEach(w => {
        st.guard[w.symbol] = {
          rule: w.trigger,
          low: (inst[w.symbol] || {}).stopLow || 0,
          tick: (inst[w.symbol] || {}).tick || 0
        };
      });
      Object.assign(st.guard, p.guard); // what the stop keeper looks after until tomorrow
      Object.keys(after ? st.guard : {}).forEach(s => {
        if ((after[s] || 0) * (px[s] || 0) >= 1) st.guard[s].qty = after[s];
        else delete st.guard[s];
      });
      save();
    }
    if (Object.keys(st.guard).length && st.keep && Date.now() - st.keep.at > 45 * 60000)
      p.notes.push(
        "🔴 CHECK: the 5-minute stop keeper hasn't run since " +
          new Date(st.keep.at).toISOString().slice(0, 16).replace('T', ' ') +
          ' UTC. Stop-losses stay on Binance but are not being moved. Ask Claude to look.'
      );
    // 5. look again: does the account now match the scan? (check.js)
    const date = new Date(now).toISOString().slice(0, 10);
    st.trades = Object.fromEntries(
      Object.entries(Object.assign({ [date]: [] }, st.trades))
        .sort()
        .slice(-5)
    );
    st.trades[date] = [...new Set([...st.trades[date], ...ex.traded])];
    const chk = await recheck(
      bx,
      {
        scan,
        px,
        inst,
        own: st.picks,
        value: p.value,
        cfg: Object.assign({}, DEFAULTS, cfg),
        buys: st.buys.n,
        maxBuys: settings(env).maxBuys ?? DEFAULTS.maxBuys,
        before: { bal, stops }
      },
      wait
    );
    chk.minor.push(
      ...dryRunCheck(scan, Object.fromEntries(Object.entries(st.trades).filter(([d]) => d < date)), heldBefore)
    );
    st.check = { day: date, red: chk.red, minor: chk.minor };
    log(
      `Check after trading: ${chk.red.length ? chk.red.length + ' problem(s), details in Telegram' : 'the account matches the plan'}.`
    );
    const alarms = chk.red
      .filter(x => !(ex.failed.length && /should/.test(x) && !/stop-loss/.test(x)))
      .map(x => `🔴 CHECK: ${x}`)
      .filter(x => !st.notified.said.includes(x));
    st.notified.said.push(...alarms);
    done.push(...alarms); // a failed order already has its own line
    const fresh = p.notes.filter(n => !st.notified.said.includes(n));
    st.notified.said.push(...fresh);
    done.push(...fresh); // each notice once a day, not every run
    if (ex.failed.length) {
      await send(
        `${tag}\n${[...done, ...ex.failed.map(f => `❌ Order failed: ${f.text}`)].join('\n')}\nThe bot tries again on its next run this morning. If this is the last message today, check Binance.`
      ).catch(() => {});
      save();
      log('Auto-trade: an order failed (details in Telegram).');
      process.exitCode = 1;
      return { done: false, reason: 'an order failed', plan: p };
    }
    if (done.length)
      await send(
        `${tag}\n${done.join('\n')}\nManaged value ≈ ${usd(p.value)} · core ${p.coreUp ? `${Math.round(p.coreShare * 100)}% in Bitcoin` : 'in USDT'}${cfg.reserve ? ` · ${usd(st.wd.amt)} set aside for your withdrawal` : ''}\nSend /stop to pause the bot.`
      ).catch(() => {});
    save();
    log(done.length ? `Auto-trade done: ${done.length} action(s).` : 'Auto-trade: already in line with the model.');
    return { done: true, actions: done.length, plan: p };
  } catch (e) {
    return halt(`Binance error: ${e.message}`, true);
  }
}

module.exports = {
  main,
  MODES,
  modeOf,
  switchedOff,
  isDeaf,
  tagOf,
  settings,
  settingsProblem,
  connect,
  readState,
  writeState,
  readCommands,
  sellAll,
  withdrawal,
  setStop,
  trade,
  log
};
if (require.main === module)
  main().catch(async e => {
    console.error(e);
    process.exitCode = 1; // a crash must never be silent
    await telegram(process.env)
      .send(
        `🤖 PAY ZONE BOT CRASHED\n${String((e && e.message) || e).slice(0, 200)}\nStop-losses already on Binance stay in place. It tries again on its next run. If this message keeps coming, check Binance and ask Claude to look.`
      )
      .catch(() => {});
  });
