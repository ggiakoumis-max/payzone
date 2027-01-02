// Pay Zone auto-trader: the plan. A pure function with no network access. Given today's scan and the Binance balances,
// it works out the orders that bring the account in line with the model. It compares holdings with the target,
// so running it twice gives no new orders and a repeat run can't double-trade.
'use strict';

const DEFAULTS = {
  onlyOwn: false, // manage only the picks this bot bought (run.js sets it while AT_SCOPE=core still has old picks to look after)
  scope: 'core+picks', // 'core+picks' = Bitcoin core and coin picks (default) · 'core' = Bitcoin core only
  risk: 0.01, // risk per pick (share of the managed value lost if the exit stop is hit)
  maxPicks: 8,
  maxWeight: 0.4,
  maxBuys: 3, // most new picks bought in one day (a flood of buy signals is treated as bad data)
  maxDrop: 0.3, // circuit breaker: pause if the managed value fell more than this since the last run (guard.js)
  minTurnover: 2e6, // a new pick needs at least $2m traded on Binance in 24 hours (checked on Binance, not taken from the scan)
  minCoins: 50, // a scan with fewer coins than this is treated as broken
  maxOrderUsd: 5000, // largest single order: a bigger trade is SPLIT into several orders in the same run, never cut short
  maxSlices: 40, // most orders one trade is split into (above that the orders get bigger instead)
  maxTurnoverPct: 0.01, // a new pick is at most 1% of the coin's own 24-hour trading on Binance, so the order can't move its price much
  capUsd: Infinity, // most money the bot may manage
  reserve: 0, // USDT set aside for your /withdraw: never spent, not managed, and Bitcoin is sold if the cash isn't there (run.js sets it)
  maxLateMin: 180, // refuse to trade later than this after the 00:05 UTC close (late trades cost ~30% in testing)
  minUsd: 10, // ignore anything smaller (dust)
  driftPct: 0.05, // only rebalance the core when it is this far from target
  priceTol: 0.05, // Binance price must be within this of the scan's price, or the data is treated as wrong
  stopMove: 0.005, // move a resting stop-loss only when it is this far from where it should be
  stopFar: 0.19, // furthest a safety stop may sit below today's price: Binance refuses one more than 20% below. A rule that asks for further gets this
  stopFarMove: 0.03, // a stop held at that limit follows the price, so it is moved only when it is this far off (not on every run)
  stopKeep: 0.02, // during the day keeper.js lowers a stop that is this far above where it could be
  rules: 'Pay Zone v1.5' // the model version this auto-trader was built and tested for
};

const isHeld = c => c && (c.status === 'in' || c.status === 'buy');

// 1. Refuse to trade on stale, late or inconsistent data. Returns a reason, or null when it is safe.
function safetyCheck(scan, px, cfg, now) {
  if (!scan || !scan.market) return 'no scan data';
  if (cfg.rules && scan.rules !== cfg.rules)
    return `the scan uses "${scan.rules}" but the auto-trader is set for "${cfg.rules}"`;
  const d = new Date(now),
    close = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 5);
  if (!(Date.parse(scan.ranAt) >= close)) return "today's scan hasn't run yet";
  if ((now - close) / 60000 > cfg.maxLateMin)
    return `too late: more than ${cfg.maxLateMin} minutes after the daily close`;
  if (!Array.isArray(scan.coins) || scan.coins.length < cfg.minCoins)
    return `the scan looks broken (only ${(scan.coins || []).length} coins)`;
  if (!Array.isArray(scan.picks) || scan.picks.length > cfg.maxPicks) return 'the scan looks broken (too many picks)';
  const M = scan.market;
  if (
    typeof M.coreUp !== 'boolean' ||
    !(M.coreShare >= 0 && M.coreShare <= 1) ||
    M.coreUp !== M.coreShare > 0 ||
    !(M.btcPx > 0)
  )
    return 'Bitcoin data is missing from the scan';
  if (!(px.BTC > 0) || Math.abs(px.BTC / M.btcPx - 1) > cfg.priceTol)
    return `Binance's Bitcoin price (${px.BTC}) is more than ${cfg.priceTol * 100}% from the scan's (${M.btcPx})`;
  return null;
}

// 2. Picks (only with scope core+picks): sell what the model has exited, keep what it holds, buy fresh signals. One light for everything:
// when the core rule is out of Bitcoin, every pick is sold and none is bought.
// Only coins in today's scan are managed: anything else in the account (a stablecoin, a reward token, a coin that left the
// top 100) is left alone and not counted, and the Telegram report says so.
// own: picks this bot bought. If the scan ever has no data for one, it is kept, still counted, and a warning goes out.
function planPicks(scan, bal, px, value, V, cfg, coins, turnover, own, inst) {
  const held = Object.keys(bal).filter(
    s => s !== 'USDT' && s !== 'BTC' && ((coins.has(s) && !cfg.onlyOwn) || own.has(s)) && px[s] > 0 && value(s) >= cfg.minUsd
  );
  const sells = [],
    buys = [],
    stops = [],
    green = scan.market.coreUp;
  let used = 0;
  held.forEach(s => {
    const c = coins.get(s);
    if (!green) {
      sells.push({ type: 'sell', symbol: s, qty: bal[s], why: `the market light is no longer green: ${s} to USDT` });
      return;
    }
    if (!c) {
      used += value(s);
      return;
    } // the bot's own pick, no data today: hold it, its stop-loss on Binance stays
    if (!isHeld(c)) {
      sells.push({ type: 'sell', symbol: s, qty: bal[s], why: `Pay Zone has exited ${s}` });
      return;
    }
    used += value(s);
    if (c.safety > 0) stops.push({ symbol: s, trigger: c.safety });
  });
  if (green && scan.market.btcUp && scan.market.breadthOk !== false) {
    // new picks need the light green, Bitcoin above its 200-day and enough breadth
    const slots = cfg.maxPicks - held.filter(s => !coins.has(s) || isHeld(coins.get(s))).length;
    const fresh = (scan.picks || []).filter(k => k.type === 'buy' && px[k.sym] > 0 && value(k.sym) < cfg.minUsd);
    fresh.slice(0, Math.max(0, Math.min(slots, cfg.maxBuys))).forEach(k => {
      if (Math.abs(px[k.sym] / k.entry - 1) > cfg.priceTol) return; // moved too far since the signal
      // sanity checks, in case the scan data is wrong or has been tampered with
      const c = coins.get(k.sym);
      if (c && (c.top50 === false || c.listed === false)) return; // only the most-traded coins on Binance
      if (inst[k.sym] && inst[k.sym].status && inst[k.sym].status !== 'Trading') return; // paused, or not open to this account: an order would only be refused
      if (!(k.risk > 0 && k.risk <= 0.35) || !(k.safety > 0 && k.safety < px[k.sym])) return; // a real stop-loss below today's price
      if (turnover && !(turnover[k.sym] >= cfg.minTurnover)) return; // too thinly traded on Binance itself: could be a pump-and-dump
      let usd = Math.min(cfg.maxWeight, ((k.size >= 0 ? k.size : 1) * cfg.risk) / k.risk) * V; // size: strength multiplier from the scan (tilt rule)
      if (turnover) usd = Math.min(usd, cfg.maxTurnoverPct * turnover[k.sym]); // buys only: an exit is never limited
      if (usd < cfg.minUsd || used + usd > V) return;
      used += usd;
      buys.push({ type: 'buy', symbol: k.sym, usdt: usd, why: `new Pay Zone pick ${k.sym}` });
      stops.push({ symbol: k.sym, trigger: k.safety });
    });
  }
  return { sells, buys, stops, used };
}

// Where a coin's safety stop goes: the rule's price, or the furthest Binance accepts if that is further away.
// low: the lowest stop Binance takes for this coin, as a share of its price (0.8 for ordinary coins); 1.25% is kept spare
// because Binance measures from its own 5-minute average price. tick: the coin's price step. The stop is rounded down to it, unless
// that would take it past the limit: a cheap coin's step can be over 1%. Used by the plan, by run.js at the moment of placing, and by the dry run.
function safetyStop(rule, price, cfg, low, tick) {
  const far = price * Math.max(1 - cfg.stopFar, low > 0 ? low * 1.0125 : 0),
    limit = far > rule,
    at = limit ? far : rule;
  if (!(tick > 0)) return { at, limit };
  const down = Math.floor(at / tick + 1e-9) * tick;
  return { at: +(down >= far * (1 - 1e-9) ? down : Math.ceil(far / tick - 1e-9) * tick).toFixed(10), limit };
}

// 3. Bitcoin core: share (0 to 1, from the scan) of the money not in picks is held in Bitcoin, the rest in USDT. Returns a sell or buy, or null.
function planCore(share, btcNow, target, V, cfg, px, bal) {
  const want = target * share,
    diff = want - btcNow,
    drift = Math.max(cfg.minUsd, cfg.driftPct * V);
  if (!(share > 0))
    return btcNow >= cfg.minUsd
      ? {
          type: 'sell',
          symbol: 'BTC',
          qty: bal.BTC,
          why: 'Bitcoin is no longer above both its 50-day and 150-day averages: core to USDT'
        }
      : null; // out means all of it: the 5% band never leaves Bitcoin behind
  if (diff < -drift)
    return {
      type: 'sell',
      symbol: 'BTC',
      qty: Math.min(bal.BTC || 0, -diff / px.BTC),
      why: 'less Bitcoin: its price is swinging more, or picks need the cash'
    };
  if (diff > drift)
    return {
      type: 'buy',
      symbol: 'BTC',
      usdt: diff,
      why: `Bitcoin is in an uptrend: core ${Math.round(share * 100)}% in Bitcoin`
    };
  return null;
}

// 4. Exchange limits: round quantities down to the coin's step, drop dust, and set the size of each single order (`slice`).
// The whole trade always goes through: run.js sends it as as many orders as it takes. An earlier version cut the trade to one
// order a day instead, so a large account needed weeks to get out of Bitcoin.
function applyLimits(o, inst, px, cfg) {
  const i = inst[o.symbol] || {},
    step = i.basePrecision > 0 ? i.basePrecision : 1e-8;
  const down = q => +(Math.floor(q / step + 1e-9) * step).toFixed(10);
  if (o.type === 'sell') {
    const q = down(o.qty),
      least = Math.max(i.minQty || 0, Math.max(cfg.minUsd, i.minAmt || 0) / px[o.symbol]); // smallest order Binance (or the bot) accepts
    if (!(q > 0 && q >= least - 1e-12)) return null;
    const slice = Math.min(
      Math.max(cfg.maxOrderUsd / px[o.symbol], q / cfg.maxSlices, 2 * least),
      i.maxQty > 0 ? Math.max(least, i.maxQty - least) : Infinity // the last order may be `least` bigger
    );
    return Object.assign(o, { qty: q, slice: Math.max(step, down(slice + step * 0.999)), least, step });
  }
  const u = Math.floor(o.usdt * 100 + 1e-6) / 100,
    least = Math.max(cfg.minUsd, i.minAmt || 0); // whole cents, never rounded up
  const slice = Math.min(
    Math.max(cfg.maxOrderUsd, u / cfg.maxSlices, 2 * least),
    i.maxQty > 0 ? i.maxQty * px[o.symbol] * 0.95 : Infinity
  );
  return u >= least ? Object.assign(o, { usdt: u, slice: Math.ceil(slice * 100) / 100, least, step: 0.01 }) : null;
}

// scan: site/data/scan.json · bal: { USDT, BTC, ... } · px: live Binance prices by coin · inst: Binance lot rules by coin
// stops: resting stop-losses by coin [{ triggerPrice }] · cfg: overrides of DEFAULTS · now: time in ms
// turnover: Binance's 24-hour traded value by coin, for the new-pick check (optional; without it the check is skipped)
function plan({
  scan,
  bal,
  px,
  inst = {},
  stops = {},
  turnover = null,
  own = [],
  cfg: overrides = {},
  now = Date.now()
}) {
  const cfg = Object.assign({}, DEFAULTS, overrides);
  const refuse = reason => ({ ok: false, reason, orders: [], stops: [] });
  const bad = safetyCheck(scan, px, cfg, now);
  if (bad) return refuse(bad);

  const value = s => (bal[s] || 0) * (px[s] || 0);
  const picksOn = /picks/.test(cfg.scope);
  const coins = new Map([...(scan.followed || []), ...(scan.coins || [])].map(c => [c.sym, c])),
    mine = new Set(own); // followed: open positions the scan keeps watching outside its list
  const others = Object.keys(bal).filter(s => s !== 'USDT' && s !== 'BTC' && value(s) >= cfg.minUsd);
  const pickCoins = picksOn ? others.filter(s => ((coins.has(s) && !cfg.onlyOwn) || mine.has(s)) && px[s] > 0) : [];
  const notes = picksOn
    ? others
        .filter(s => !coins.has(s) && !mine.has(s))
        .map(s => `ℹ️ ${s} is in the account but not in today's scan: left alone (not sold, not counted)`)
    : [];
  if (picksOn && scan.market.coreUp)
    others
      .filter(s => !coins.has(s) && mine.has(s))
      .forEach(s =>
        notes.push(
          `🔴 CHECK ${s}: the bot holds it, but today's scan has no data for it. Its stop-loss on Binance ${(stops[s] || []).length ? `stays at $${stops[s][0].triggerPrice} and isn't trailing` : 'is MISSING'}, and an exit can't be signalled. If this message comes again tomorrow, look after it by hand.`
        )
      );
  const total = (bal.USDT || 0) + value('BTC') + pickCoins.reduce((a, s) => a + value(s), 0);
  const V = Math.min(Math.max(0, total - cfg.reserve), cfg.capUsd);
  // everything in the account that has a price, managed or not: what the circuit breaker watches
  // (not Australian dollars: that is money on its way out or in, and its leaving is no loss)
  const account =
    (bal.USDT || 0) +
    Object.keys(bal)
      .filter(s => s !== 'USDT' && s !== 'AUD' && px[s] > 0)
      .reduce((a, s) => a + value(s), 0);
  if (!(V >= cfg.minUsd)) return refuse('nothing to trade: the account is empty');

  const P = picksOn
    ? planPicks(scan, bal, px, value, V, cfg, coins, turnover, mine, inst)
    : { sells: [], buys: [], stops: [], used: 0 };
  let core = planCore(scan.market.coreShare, value('BTC'), Math.max(0, V - P.used), V, cfg, px, bal);
  // the 5% band is for rebalancing only: when today's picks need more USDT than is free (cash plus today's sales), sell just
  // enough Bitcoin to pay for them (0.5% extra for fees and price moves). Without this, a pick smaller than 5% of the account
  // was never bought while the core held Bitcoin.
  const pickNeed = P.buys.reduce((a, o) => a + o.usdt, 0) + cfg.reserve; // the money set aside for a withdrawal comes first
  const have =
    (bal.USDT || 0) +
    P.sells.reduce((a, o) => a + o.qty * (px[o.symbol] || 0), 0) +
    (core && core.type === 'sell' ? core.qty * px.BTC : 0);
  if (pickNeed > have && (bal.BTC || 0) > 0 && px.BTC > 0 && !(core && core.type === 'buy')) {
    const q = Math.min(
      bal.BTC,
      ((core && core.type === 'sell' ? core.qty * px.BTC : 0) +
        Math.max((pickNeed - have) * 1.005, cfg.minUsd * 1.01)) /
        px.BTC
    );
    core = {
      type: 'sell',
      symbol: 'BTC',
      qty: q,
      why: core && core.type === 'sell' ? core.why : P.buys.length ? "free cash for today's picks" : 'cash for your withdrawal'
    };
  }

  // sells first, then buys paid from USDT plus the sale proceeds
  const sells = [...(core && core.type === 'sell' ? [core] : []), ...P.sells];
  let usdt = Math.min(
    Math.max(0, (bal.USDT || 0) + sells.reduce((a, o) => a + o.qty * (px[o.symbol] || 0), 0) - cfg.reserve),
    V
  );
  const wanted = [...P.buys, ...(core && core.type === 'buy' ? [core] : [])];
  const buys = wanted.map(o => {
    const u = Math.min(o.usdt, usdt);
    usdt -= u;
    return Object.assign(o, { usdt: u });
  });

  const orders = [...sells, ...buys].map(o => applyLimits(o, inst, px, cfg)).filter(Boolean);
  // a resting stop close enough to where it should be is left alone
  const guard = {}; // every pick's rule price, for the stop keeper
  const stopChanges = P.stops
    .map(w => {
      const i = inst[w.symbol] || {},
        s = safetyStop(w.trigger, px[w.symbol], cfg, i.stopLow, i.tick);
      guard[w.symbol] = { rule: w.trigger, low: i.stopLow || 0, tick: i.tick || 0 };
      return { symbol: w.symbol, rule: w.trigger, trigger: s.at, limit: s.limit };
    })
    .filter(w => {
      const at = (stops[w.symbol] || []).filter(
        h => Math.abs(+h.triggerPrice / w.trigger - 1) <= (w.limit ? cfg.stopFarMove : cfg.stopMove)
      );
      const covered = at.reduce((a, h) => a + (+h.qty || 0), 0); // and it must cover the coins held, not just be at the right price
      return w.trigger > 0 && !(at.length && (!at.some(h => h.qty != null) || covered >= (bal[w.symbol] || 0) * 0.98));
    });
  return {
    ok: true,
    reason: orders.length
      ? `${orders.length} order${orders.length === 1 ? '' : 's'}`
      : 'already in line with the model',
    orders,
    stops: stopChanges,
    guard,
    notes,
    value: V,
    account,
    coreUp: scan.market.coreUp,
    coreShare: scan.market.coreShare
  };
}

module.exports = { plan, applyLimits, safetyStop, DEFAULTS };
