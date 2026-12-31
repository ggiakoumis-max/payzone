// Pay Zone auto-trader: the check after trading. Reads the account again and compares it with what it should look like.
// Pure function, no network (run.js reads the account). It looks only at the account and the scan, never at the plan's own
// working, so a mistake in the plan can't hide itself.
//   red    = Telegram, once a day each   ·   minor = shown when you send /status
'use strict';
const usd = v => '$' + (Math.round(v * 100) / 100).toLocaleString('en-US');

// before / after: { bal, stops } before and after trading · px: prices · open: every order still resting on Binance
// own: coins this bot bought · value: managed value before trading (after any cap)
function accountCheck({ scan, before, after, px, inst = {}, open = [], own = [], value, cfg, buys = 0, maxBuys = 3 }) {
  const red = [],
    minor = [],
    coins = new Map([...(scan.followed || []), ...(scan.coins || [])].map(c => [c.sym, c])),
    mine = new Set(own);
  const worth = (bal, s) => (bal[s] || 0) * (px[s] || 0),
    all = bal =>
      (bal.USDT || 0) +
      Object.keys(bal)
        .filter(s => s !== 'USDT')
        .reduce((a, s) => a + worth(bal, s), 0);
  const picksOn = /picks/.test(cfg.scope),
    held = c => scan.market.coreUp && c && (c.status === 'in' || c.status === 'buy');
  Object.keys(after.bal).forEach(s => {
    if (after.bal[s] < -1e-9)
      red.push(`the ${s} balance is negative: something was borrowed. Send /stop and check Binance`);
  });

  // coin picks: each one has a full stop-loss at the right price, and exited ones are gone
  let picks = 0;
  if (picksOn)
    new Set([...Object.keys(after.bal), ...own]).forEach(s => {
      if (s === 'USDT' || s === 'BTC' || !(after.bal[s] > 0) || !((coins.has(s) && !cfg.onlyOwn) || mine.has(s))) return;
      if (!(px[s] > 0)) {
        if (mine.has(s)) red.push(`Binance gave no price for ${s}, which the bot holds, so it couldn't be managed`);
        return;
      }
      const w = worth(after.bal, s),
        c = coins.get(s);
      if (w < 12) {
        picks += w;
        return;
      } // dust
      if (!scan.market.coreUp || (c && !held(c))) {
        red.push(`${s} should have been sold but ${usd(w)} is still held`);
      } else picks += w;
      const st = after.stops[s] || [],
        cover = st.reduce((a, x) => a + (+x.qty || 0), 0);
      if (!st.length) red.push(`${s} (${usd(w)}) has NO stop-loss on Binance`);
      else if (cover < after.bal[s] * 0.97)
        red.push(`the stop-loss for ${s} covers only ${Math.round((cover / after.bal[s]) * 100)}% of the coins`);
      else if (cover > after.bal[s] * 1.03) red.push(`${s} has more stop-loss orders than coins`);
      // the rule's price, or the furthest below today's price that Binance accepts (just under 20% for ordinary coins) when that is closer
      const far = px[s] * Math.max(0.81, ((inst[s] || {}).stopLow || 0) * 1.0125),
        want = held(c) && c.safety > 0 ? Math.max(c.safety, far) : 0;
      if (
        want &&
        st.some(
          x =>
            Math.abs(+x.triggerPrice / want - 1) >
            (want > c.safety ? 0.05 : 0.012) + ((inst[s] || {}).tick || 0) / px[s]
        )
      )
        red.push(`the stop-loss for ${s} is at $${st[0].triggerPrice}, but should be near $${+want.toPrecision(5)}`);
    });
  // a kept pick that shrank without a reason
  if (picksOn)
    Object.keys(before.bal).forEach(s => {
      const c = coins.get(s);
      if (
        s !== 'USDT' &&
        s !== 'BTC' &&
        held(c) &&
        (!cfg.onlyOwn || mine.has(s)) &&
        worth(before.bal, s) >= 12 &&
        (after.bal[s] || 0) < before.bal[s] * 0.9
      )
        red.push(
          `${s} went from ${before.bal[s]} to ${after.bal[s] || 0} coins although it should be kept (its stop-loss may have just been hit)`
        );
    });

  // Bitcoin core
  const btc = worth(after.bal, 'BTC'),
    total = Math.min(value, all(after.bal)),
    band = Math.max(cfg.minUsd || 10, (cfg.driftPct || 0.05) * total) + total * 0.015 + 10; // + 10: a leftover under the $10 minimum order can't be traded
  if (!scan.market.coreUp) {
    if (btc > 12) red.push(`Bitcoin should all be sold, but ${usd(btc)} is still held`);
  } else {
    const want = Math.max(0, total - picks) * scan.market.coreShare;
    if (btc < want - band) red.push(`Bitcoin should be about ${usd(want)}, but only ${usd(btc)} is held`);
    else if (btc > want + band) red.push(`Bitcoin should be about ${usd(want)}, but ${usd(btc)} is held`);
  }

  // orders and money
  const stray = open.filter(
    o => !/tpsl/i.test(o.orderFilter || '') && !/stop/i.test(o.stopOrderType || '') && !(+o.triggerPrice > 0)
  );
  if (stray.length)
    red.push(
      `${stray.length} order${stray.length === 1 ? ' is' : 's are'} still open on Binance that the bot doesn't use (${[...new Set(stray.map(o => o.symbol))].slice(0, 4).join(', ')})`
    );
  if (buys > maxBuys) red.push(`${buys} new coins were bought today, more than the limit of ${maxBuys}`);
  const was = all(before.bal),
    is = all(after.bal);
  if (was > 0 && is < was * 0.97)
    red.push(
      `the account lost ${((1 - is / was) * 100).toFixed(1)}% during trading (${usd(was)} to ${usd(is)}): far more than fees`
    );
  return { red, minor };
}

// Yesterday's coin trades next to the bot dry run's. The dry run follows the same rules, so a difference needs a reason
// (the bot was paused, a coin was too thinly traded that day, or it started later). days: { 'YYYY-MM-DD': ['Buy SOL', ...] }
function dryRunCheck(scan, days = {}, held = []) {
  const bot = scan.live && scan.live.bot,
    out = [];
  if (!bot || !Array.isArray(bot.fills)) return out;
  const last = Object.keys(days)
    .filter(d => d <= String((scan.live.days || []).slice(-1)[0] || ''))
    .sort()
    .pop();
  if (!last) return out; // the dry run learns each morning's trades a day later
  const paper = bot.fills.filter(f => f.date === last && /^(Buy|Sell) (?!BTC)\w+$/.test(f.order)).map(f => f.order),
    real = days[last].filter(x => !/ BTC$/.test(x));
  paper
    .filter(x => !real.includes(x) && (x.startsWith('Buy') || held.includes(x.slice(5))))
    .forEach(x => out.push(`${last}: the dry run did "${x}", the bot didn't`));
  real
    .filter(x => !paper.includes(x) && x.startsWith('Buy'))
    .forEach(x => out.push(`${last}: the bot did "${x}", the dry run didn't`));
  return out;
}
module.exports = { accountCheck, dryRunCheck };
