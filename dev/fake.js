// A made-up crypto market for testing Pay Zone without internet: random-walk prices with trends,
// crashes and delistings, from a fixed seed so every run gives the same numbers.
'use strict';
const DAY = 864e5,
  G0 = Date.UTC(2017, 0, 1) / DAY;

// coins: [{ sym, live, d: { t: [day numbers], h, l, c, v } }]; last = the last day number (default: yesterday)
function fakeMarket({ last = Math.floor(Date.now() / DAY) - 1, count = 140 } = {}) {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const coins = [],
    btcRet = [];
  for (let g = G0; g <= last; g++) btcRet.push(0.0012 * Math.sin((g - G0) / 300) + 0.035 * gauss());
  for (let n = 0; n < count; n++) {
    const sym = n === 0 ? 'BTC' : 'C' + n,
      start = n === 0 ? G0 : G0 + Math.floor(rnd() * 2200);
    const end = n > 0 && rnd() < 0.3 ? start + 300 + Math.floor(rnd() * 1500) : last;
    const beta = 0.6 + rnd() * 1.2,
      vol = n === 0 ? 0 : 0.03 + rnd() * 0.05,
      drift = (rnd() - 0.5) * 0.004;
    let p = n === 0 ? 1000 : 1 + rnd() * 50;
    const d = { t: [], h: [], l: [], c: [], v: [] };
    for (let g = start; g <= Math.min(end, last); g++) {
      const r =
        n === 0
          ? btcRet[g - G0]
          : beta * btcRet[g - G0] + drift + vol * gauss() - (end < last && g > end - 60 ? 0.03 : 0);
      const o = p;
      p = Math.max(1e-6, p * Math.exp(r));
      d.t.push(g);
      d.c.push(p);
      d.h.push(Math.max(o, p) * (1 + Math.abs(gauss()) * 0.01));
      d.l.push(Math.min(o, p) * (1 - Math.abs(gauss()) * 0.01));
      d.v.push(((n === 0 ? 5e8 : 1e6 * (1 + rnd() * 50)) * p) / (p + 1));
    }
    if (d.t.length) coins.push({ sym, live: end >= last, d });
  }
  return coins;
}

// The same market shaped as the daily scan's inputs: a market-cap list and Binance-format candles.
// Every 7th coin is "not on Binance" (no candles), to exercise that path.
function scanInputs(coins) {
  const live = coins.filter(c => c.live);
  const list = live.map((c, i) => ({
    id: c.sym.toLowerCase(),
    symbol: c.sym.toLowerCase(),
    name: c.sym === 'BTC' ? 'Bitcoin' : 'Coin ' + c.sym,
    tags: [],
    market_cap_rank: i + 1,
    market_cap: 1e9 / (i + 1),
    current_price: c.d.c[c.d.c.length - 1],
    price_change_percentage_24h: 2,
    price_change_percentage_7d_in_currency: 5
  }));
  const bySym = new Map(live.map((c, i) => [c.sym, i % 7 === 6 ? null : c]));
  const klines = async sym => {
    const c = bySym.get(sym);
    if (!c) return null;
    return c.d.t.map((g, i) => [g * DAY, c.d.c[i], c.d.h[i], c.d.l[i], c.d.c[i], 1, g * DAY + DAY - 1, c.d.v[i]]);
  };
  return { list: async () => list, klines, listed: live.map(c => c.sym).filter((s, i) => i % 11 !== 10) };
}

module.exports = { fakeMarket, scanInputs, DAY, G0 };
