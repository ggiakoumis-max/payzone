// Pay Zone auto-trader: the check-only run. Real key, real Binance, no orders: in this mode the exchange client (binance.js) refuses
// every request that isn't a plain read, so nothing here, or in anything it calls, can trade, cancel or move money.
// It goes through everything a live morning needs and sends one report. Run it with `payzone-check`, or set AUTOTRADE=check.
'use strict';
const { plan, safetyStop, DEFAULTS } = require('./plan');
const { keyCheck, coreCheck } = require('./guard');

const usd = v => '$' + (Math.round(v * 100) / 100).toLocaleString('en-US');
const pretendUsd = 500; // an empty account is planned as if it held this much, so the orders can still be looked at

// gather: run.js's own reader, so the real thing is tested · returns { ok, text, plan }
async function checkOnly({ bx, scan, cfg, wrong = null, gather, keptAt, now = Date.now() }) {
  const good = [],
    warn = [],
    bad = [];
  const step = async (name, fn) => {
    try {
      const r = await fn();
      if (r !== false) good.push(name + (r ? `: ${r}` : ''));
    } catch (e) {
      bad.push(`${name}: ${String(e.message || e).slice(0, 160)}`);
    }
  };
  const must = (c, why) => {
    if (!c) throw new Error(why);
  };

  await step('Settings', async () => {
    must(!wrong, wrong);
    return 'all make sense';
  });
  await step('Clock', async () => {
    const off = Math.abs((await bx.time()) - Date.now()) / 1000;
    must(isFinite(off), 'Binance gave no time');
    must(off < 3, `this server's clock is ${off.toFixed(1)} seconds off Binance's, so orders could be refused`);
    return 'in step with Binance';
  });
  await step('Key', async () => {
    const info = await bx.apiKeyInfo(),
      why = keyCheck(info, 'live');
    if (why && /read-only/.test(why)) {
      warn.push(
        "the key is read-only: fine for this check, but it can't trade. Going live needs a key with Spot trading"
      );
      return false;
    }
    must(!why, why);
    warn.push("Binance doesn't say whether this is a sub-account. Keep only the bot's money in it");
    return `Spot only, no withdrawals, locked to this server`;
  });
  await step("Bitcoin's trend", async () => {
    const why = coreCheck(await bx.dailyCloses('BTCUSDT'), scan.market);
    must(!why, why);
    return `Binance agrees with the scan (${{ up: `uptrend, ${Math.round(scan.market.coreShare * 100)}% in Bitcoin`, choppy: 'choppy, so USDT', down: 'downtrend, so USDT' }[scan.market.light] || 'USDT'})`;
  });
  await step('Orders and stop-losses', async () => {
    const o = await bx.openOrders(),
      s = await bx.openStops('BTCUSDT');
    must(Array.isArray(o) && Array.isArray(s), 'Binance sent something unexpected');
    await bx.freeBalances();
    return `can be read (${o.length} open now)`;
  });

  // every coin the bot could buy: price, trading rules and volume, in the shape the bot needs
  const list = [...(scan.coins || []), ...(scan.followed || [])].filter(
    c => c.sym === 'BTC' || ((c.top50 || c.status === 'in') && c.listed !== false)
  );
  let fine = 0;
  const gone = [],
    odd = [],
    large = [];
  for (const c of list) {
    try {
      const px = await bx.ticker(c.sym + 'USDT'),
        i = await bx.instrument(c.sym + 'USDT'),
        t = await bx.turnover(c.sym + 'USDT');
      if (!(px > 0) || !i || i.status !== 'Trading') {
        gone.push(c.sym);
        continue;
      }
      if (![i.basePrecision, i.minAmt, i.tick].every(x => x > 0) || !(i.minQty >= 0) || !(t >= 0)) {
        odd.push(`${c.sym} (trading rules incomplete)`);
        continue;
      }
      if (Math.abs(px / c.px - 1) > 0.25) {
        odd.push(`${c.sym} (Binance ${px}, scan ${c.px})`);
        continue;
      }
      if (Math.max(i.minAmt, i.minQty * px) > DEFAULTS.minUsd)
        large.push(`${c.sym} ${usd(Math.max(i.minAmt, i.minQty * px))}`);
      fine++;
    } catch (e) {
      odd.push(`${c.sym} (${String(e.message || e).slice(0, 60)})`);
    }
  }
  if (fine >= Math.max(1, list.length * 0.8)) good.push(`Coins: ${fine} of ${list.length} ready to trade`);
  else bad.push(`Coins: only ${fine} of ${list.length} could be read properly`);
  if (gone.length) warn.push(`not trading on Binance right now, so they would be skipped: ${gone.join(', ')}`);
  if (odd.length)
    warn.push(
      `don't look right, have Claude check: ${odd.slice(0, 6).join(', ')}${odd.length > 6 ? ` and ${odd.length - 6} more` : ''}`
    );
  if (large.length) warn.push(`smallest order is above ${usd(DEFAULTS.minUsd)}: ${large.slice(0, 6).join(', ')}`);

  // Binance can say whether it would accept an order without creating it. The one that matters: every coin's safety stop, as far below
  // the price as the bot would ever ask for
  await step('Test orders', async () => {
    const refused = [];
    let n = 0;
    for (const c of list.filter(x => x.sym !== 'BTC' && !gone.includes(x.sym))) {
      const S = c.sym + 'USDT';
      try {
        const px = await bx.ticker(S),
          i = await bx.instrument(S),
          qty = +(Math.ceil(30 / px / i.basePrecision) * i.basePrecision).toFixed(10),
          s = safetyStop(
            0,
            Math.max(px, (await bx.avgPrice(S)) || 0),
            Object.assign({}, DEFAULTS, cfg),
            i.stopLow,
            i.tick
          );
        await bx.testBuy(S, 20);
        await bx.testStop(S, qty, s.at);
        n++;
      } catch (e) {
        if (e.code === -2015) {
          warn.push('test orders need a key with Spot trading');
          return false;
        }
        refused.push(`${c.sym} (${String(e.message || e).replace(/^.*test: /, '')})`);
      }
    }
    must(
      !refused.length,
      `Binance would refuse ${refused.slice(0, 4).join(', ')}${refused.length > 4 ? ` and ${refused.length - 4} more` : ''}`
    );
    return `Binance would accept a buy and a stop-loss for all ${n} coins (nothing was created)`;
  });

  if (keptAt && now - keptAt < 20 * 60000) good.push('Stop keeper: running every 5 minutes');
  else
    warn.push(
      `the 5-minute stop keeper ${keptAt ? 'last ran ' + new Date(keptAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : "hasn't run yet"}. Normal in the first 10 minutes after installing; otherwise have Claude look`
    );

  // what a live run would do now, planned by the bot's own code from the real account
  let p = null;
  const would = [];
  await step('Account', async () => {
    const g = await gather(bx, scan, cfg);
    must(g.px.BTC > 0, 'no Bitcoin price');
    if ((g.bal.BTC || 0) * g.px.BTC > (cfg.capUsd || Infinity) * 1.05)
      warn.push(
        `the account holds ${usd(g.bal.BTC * g.px.BTC)} of Bitcoin, more than AT_CAP_USD (${usd(cfg.capUsd)}). A live run refuses to start with Bitcoin it didn't buy above the cap: move it out, or raise the cap`
      );
    const run = bal =>
      plan(Object.assign({}, g, { scan, bal, now, cfg: Object.assign({}, cfg, { maxLateMin: Infinity }) })); // any time of day: nothing is traded
    p = run(g.bal);
    const empty = !p.ok && /account is empty/.test(p.reason);
    if (empty) p = run({ USDT: Math.min(cfg.capUsd || pretendUsd, pretendUsd) });
    if (!p.ok) {
      warn.push(`a live run would stop here: ${p.reason}`);
      return 'readable';
    }
    p.orders.forEach(o =>
      would.push(o.type === 'buy' ? `buy ${o.symbol} with ${usd(o.usdt)}` : `sell ${o.qty} ${o.symbol}`)
    );
    p.stops.forEach(s => would.push(`set the ${s.symbol} stop-loss at $${s.trigger}`));
    p.notes.forEach(n => warn.push(n.replace(/^\S+ /, '')));
    return empty
      ? `empty, so planned with a pretend ${usd(p.value)}`
      : `≈ ${usd(p.account)}, of which the bot manages ${usd(p.value)}`;
  });
  const text = [
    '🔎 PAY ZONE CHECK-ONLY RUN (live Binance, no orders placed)',
    bad.length
      ? `🔴 ${bad.length} thing${bad.length === 1 ? '' : 's'} to fix before going live`
      : warn.length
        ? '🟡 Works, with notes'
        : '🟢 Everything a live run needs works',
    ...bad.map(x => '❌ ' + x),
    ...good.map(x => '✅ ' + x),
    ...warn.map(x => '🟡 ' + x),
    ...(p && p.ok ? [`A live run now would: ${would.length ? would.join(' · ') : 'do nothing, already in line'}`] : [])
  ].join('\n');
  return { ok: !bad.length, text, plan: p, bad, warn };
}
module.exports = { checkOnly };
