// Pay Zone auto-trader: the stop keeper. Runs every 5 minutes, all day (autotrade/server/daily.sh keep).
// Binance refuses a stop-loss more than 20% below the price, but the rules often want the safety stop further away. So it starts at
// the furthest Binance takes, and as the price falls this moves it down in small steps, never below the rule's own price (saved by the morning
// run in the state file, `guard`). Only a crash faster than that sells early. If this server dies, the last stop stays on Binance.
//   It only ever: lowers a stop · puts back one that is missing · sells a coin that is already below the rule's price and has no stop.
//   While the bot is paused (/stop, circuit breaker) it only puts back a missing stop.
//   It never buys, never raises a stop (the morning run does), and never touches Bitcoin or a coin the bot doesn't hold.
// It also reads your Telegram commands, so /stop, /sellall and /withdraw work within 5 minutes, all day. Those two are the only times it sells Bitcoin.
'use strict';
const {
  MODES,
  modeOf,
  switchedOff,
  tagOf,
  settings,
  connect,
  readState,
  writeState,
  readCommands,
  isDeaf,
  sellAll,
  withdrawal,
  setStop,
  trade,
  log
} = require('./run');
const { safetyStop, DEFAULTS } = require('./plan');
const { telegram, reliable } = require('./telegram');
const { keyCheck } = require('./guard');
const pair = s => s + 'USDT',
  pause = ms => new Promise(r => setTimeout(r, ms));

async function keeper({
  env = process.env,
  fetchFn = fetch,
  send,
  updates,
  now = Date.now(),
  wait = pause,
  stateFile = env.AT_STATE || require('path').join(__dirname, 'state.json'),
  scanFile = env.AT_SCAN_FILE
} = {}) {
  const mode = modeOf(env),
    tg = telegram(env);
  send = send || tg.send;
  if (!MODES.includes(mode)) return switchedOff({ env, send, stateFile, now });
  updates = updates || tg.updates;
  const day = new Date(now).toISOString().slice(0, 10).replace(/-/g, ''),
    tag = tagOf(mode);
  const st = readState(stateFile),
    k = (st.keep = Object.assign({ fails: 0 }, st.keep, { at: now })); // at: proof for the morning run that this is still running
  st.notified = st.notified && st.notified.day === day ? st.notified : { day, said: [] };
  const post = reliable(st, send, now);
  send = post.send;
  await post.late();
  const out = [],
    once = t => {
      if (!st.notified.said.includes(t)) {
        st.notified.said.push(t);
        out.push(t);
      }
    },
    end = async r => {
      if (out.length) await send(`${tag}\n${out.join('\n')}`).catch(() => {});
      writeState(stateFile, st);
      return r;
    };
  await readCommands({ st, env, send, updates, tag, now });
  if (isDeaf(st)) process.exitCode = 1; // no "still here" ping: Healthchecks.io is then the only one that can still tell you
  if (st.sellAll)
    return sellAll({ st, env, mode, fetchFn, send, tag, day, wait, save: () => writeState(stateFile, st), scanFile });
  await withdrawal({ st, env, mode, fetchFn, send, tag, day, wait, save: () => writeState(stateFile, st), now });
  if (mode === 'check') return end({ done: true, reason: 'check-only: nothing to keep' });
  if (st.damaged)
    once(`🔴 The bot is paused: ${st.paused}, then send /resume. Stop-losses already on Binance stay in place.`);
  const paused = !!st.paused; // paused: only a missing stop-loss is put back. Nothing is sold and no stop is moved
  const guard = st.guard || {},
    coins = Object.keys(guard);
  if (!coins.length) return end(paused ? { done: false, reason: 'paused' } : { done: true, moved: 0 });
  const cfg = Object.assign({}, DEFAULTS, settings(env)),
    bx = connect(env, mode, fetchFn),
    bare = [],
    faults = [];
  let moved = 0,
    badKey = null;
  try {
    const stops = {};
    for (const s of coins) stops[s] = await bx.openStops(pair(s));
    const bal = await bx.balances(); // read after the stops: a stop that sells in between shows as "no coins", never as "no stop"
    for (const s of coins)
      try {
        const g = guard[s],
          sold = q => q < g.qty * 0.02,
          gone = () => {
            delete guard[s];
            out.push(`🛡️ ${s} is no longer in the account: its safety stop-loss sold it (or you did).`);
          },
          held = bal[s] || 0;
        if (!(g.qty > 0) && held > 0) g.qty = held; // the morning run was cut short after buying it
        if (g.qty > 0 && sold(held)) {
          gone();
          continue;
        }
        const read = async () => bx.ticker(pair(s)),
          px = await read();
        if (!(px > 0)) throw new Error(`no price for ${s}`);
        const cover = stops[s].reduce((a, x) => a + (+x.qty || 0), 0) >= held * 0.98,
          top = Math.max(0, ...stops[s].map(x => +x.triggerPrice)),
          ref = Math.max(px, (await bx.avgPrice(pair(s))) || 0);
        if (cover && (paused || held === 0)) continue;
        if (cover && top <= safetyStop(g.rule, ref, cfg, g.low, g.tick).at * (1 + cfg.stopKeep)) continue; // in place, and low enough
        if (badKey == null) badKey = keyCheck(await bx.apiKeyInfo(), mode) || '';
        if (badKey) {
          once(`🔴 CHECK: the stop-losses can't be moved: ${badKey}`);
          throw new Error('the key was refused');
        }
        const inst = await bx.instrument(pair(s)),
          step = inst.basePrecision > 0 ? inst.basePrecision : 1e-8,
          qty = +(Math.floor(held / step + 1e-9) * step).toFixed(10),
          least = Math.max(inst.minQty || 0, (inst.minAmt || 0) / px);
        if (!(qty > 0) || qty < least) continue; // too little left for Binance to take an order
        const r =
          px <= g.rule && !stops[s].length
            ? { err: new Error('the price is already below the stop'), off: true }
            : await setStop(bx, s, g.rule, qty, inst, { px, cfg, day, wait });
        if (!r.err) {
          moved++;
          if (!cover) out.push(`🛡️ ${s} had no full stop-loss on Binance. Put back at $${r.at}.`);
          continue;
        }
        if (g.qty > 0 && sold((await bx.balances())[s] || 0)) {
          gone();
          continue;
        } // it sold while we were moving it
        const now1 = await read();
        await wait(1000);
        if (!paused && r.off && now1 <= g.rule && (await read()) <= g.rule) {
          // no stop, and the price has gone through it: do what the stop would have done
          await bx.cancelStops(pair(s)).catch(() => {});
          const free = (await bx.freeBalances())[s] || 0,
            all = +(Math.floor(Math.min(free, held) / step + 1e-9) * step).toFixed(10);
          const t = await trade(
            bx,
            {
              type: 'sell',
              symbol: s,
              step,
              least,
              slice: Math.min(
                Math.max(cfg.maxOrderUsd / px, all / cfg.maxSlices, 2 * least),
                inst.maxQty > 0 ? Math.max(least, inst.maxQty - least) : Infinity
              )
            },
            all,
            day,
            wait
          );
          if (!t.problem) {
            delete guard[s];
            out.push(`🛡️ Sold ${s}: the price fell through its safety stop.`);
            continue;
          }
          r.err = new Error(t.problem);
        }
        if (r.off) {
          bare.push(s);
          once(
            `🔴 CHECK: ${s} may have NO stop-loss on Binance (${r.err.message}). The bot tries again every 5 minutes. If you don't see "Put back", set one by hand.`
          );
        } else throw new Error(`${s}: ${r.err.message}`); // the old stop is still there
      } catch (e) {
        faults.push(`${s}: ${e.message}`);
      } // one coin's trouble never stops the others from being looked after
    if (faults.length) throw new Error(faults.join(' · '));
    k.fails = 0;
  } catch (e) {
    k.fails++;
    log(`Stop keeper: failed ${k.fails} time(s) in a row: ${e.message}`);
    if (k.fails >= 3)
      once(
        `🟡 The bot hasn't been able to check its stop-losses for 15 minutes. The ones already on Binance stay in place. It keeps trying.`
      ); // one hiccup is not worth a message
    process.exitCode = 1;
    return end({ done: false, reason: e.message, moved });
  }
  if (moved) log(`Stop keeper: ${moved} stop-loss(es) moved.`);
  return end(paused ? { done: false, reason: 'paused', moved, bare } : { done: !bare.length, moved, bare });
}
module.exports = { keeper };
if (require.main === module)
  keeper().catch(e => {
    console.error(e);
    process.exitCode = 1;
  }); // the morning run notices if this stops working
