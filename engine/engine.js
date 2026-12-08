// Trend Rider crypto scanner engine. Runs in a browser page; returns compact JSON.
// Usage: run on a page at https://api.coinmarketcap.com (same-origin for CoinMarketCap); await TR_SCAN(50)
// v13: market list and fallback prices from CoinMarketCap (was CoinGecko)
// v17: pick-eligible coins = the 50 most-traded (30-day Binance volume) among those scanned, as in the backtest; adds the Live record
//   (model $1,000 replayed on v1.1 rules from 1 Oct 2026, with Bitcoin, Bitcoin-core and no-filter comparisons).
// v16 = PAY ZONE RULES v1.1 (4 Oct 2026): picks only from the 50 largest coins; buy only coins beating Bitcoin (coin/BTC above its 50-day average);
//   exit on the daily close below the trailing stop, with a Bybit safety stop-loss 2 x ATR below it. Backtest incl. delisted coins, 2019-2026: $1k -> $77k at 1.5% risk (v1.0: $32k).
// v18: optional opts {list, bybit, klines, noCmc} so the same engine runs standalone (Node / GitHub Actions). Browser use is unchanged.
window.TR_SCAN = async function (TOP, opts) {
  opts = opts || {};
  const P = { trendN: 200, entryN: 55, exitN: 0, atrN: 20, atrM: 3.5, cost: 0.002, paraX: 1, paraM: 2, gcFast: 50, gcSlow: 200, useGC: false, maxPicks: 8, rsN: 50, pickTop: 50, safetyK: 2 }; // PAY ZONE RULES v1.1 (4 Oct 2026; v1.0 frozen 1 Oct). useGC false: the golden-cross filter was removed after a head-to-head test (no consistent gain, worst fall 7-8 points deeper) // v12: up to 8 picks at the same 2% risk // exitN 0 = no 20-day-low exit (trailing stop only; better in backtests)
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const STABLE = new Set('USDT USDC DAI USDS USDE USD1 USDG PYUSD RLUSD USYC USDY BUIDL FDUSD TUSD USDP GUSD FRAX LUSD USDD USD0 USDX EURC EURT SUSDE SUSDS BFUSD USDF USDTB USR DEUSD CRVUSD GHO USDB USDL USTB OUSG USX'.split(' '));
  const BADNAME = /wrapped|staked|bridged|restaked|liquid stak|tokeni[sz]ed|treasur|heloc|gold|stable|\busd\b|dollar|euro|mapped|binance-peg|ondo us|\beur/i;
  const excluded = c => STABLE.has(c.symbol.toUpperCase()) || BADNAME.test(c.name) || (c.tags || []).includes('stablecoin') ||
    (Math.abs((c.current_price || 0) - 1) < 0.03 && Math.abs(c.price_change_percentage_24h || 0) < 1) ||
    /^(W|ST|WST|CB|WE|R|EZ|M|JITO|B|LS|OS)?(BTC|ETH|SOL)$/.test(c.symbol.toUpperCase()) && !['BTC','ETH','SOL'].includes(c.symbol.toUpperCase());

  // 1. universe from CoinMarketCap (market cap order)
  let list = opts.list ? await opts.list(TOP) : [];
  for (let page = 0; !opts.list && list.filter(c => !excluded(c)).length < TOP && page < 4; page++) {
    let r = null;
    for (let tries = 0; tries < 4; tries++) {
      r = await fetch(`https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing?start=${1 + page * 250}&limit=250&sortBy=market_cap&sortType=desc&convert=USD`);
      if (r.ok) break;
      await sleep(20000); // rate limited: wait and retry
    }
    if (!r.ok) throw new Error('CoinMarketCap ' + r.status);
    const j = await r.json();
    const got = ((j.data || {}).cryptoCurrencyList || []).map(x => { const q = (x.quotes || [])[0] || {};
      return { id: x.id, symbol: x.symbol, name: x.name, tags: x.tags || [], market_cap_rank: x.cmcRank, market_cap: q.marketCap, current_price: q.price,
        price_change_percentage_24h: q.percentChange24h, price_change_percentage_7d_in_currency: q.percentChange7d }; });
    if (!got.length) throw new Error('CoinMarketCap returned no coins');
    list = list.concat(got);
    await sleep(800);
  }
  const skipped = list.slice(0, 80).filter(excluded).map(c => c.symbol.toUpperCase());
  const uni = list.filter(c => !excluded(c)).slice(0, TOP);

  // coins George can buy: Bybit spot pairs against USDT (null if Bybit can't be reached)
  let bybit = opts.bybit ? new Set(opts.bybit) : null;
  if (!bybit) try { const j = await (await fetch('https://api.bybit.com/v5/market/instruments-info?category=spot&limit=1000')).json();
    bybit = new Set(j.result.list.filter(x => x.quoteCoin === 'USDT' && x.status === 'Trading').map(x => x.baseCoin)); } catch (e) {}


  // 3. price history: Binance daily candles (from 2017), else CoinMarketCap daily candles (about 800 days)
  async function history(c) {
    const sym = c.symbol.toUpperCase();
    {
      let k = null;
      // full Binance history (from 2017) so each coin's own record has enough trades to mean something
      if (opts.klines) { try { k = await opts.klines(sym); } catch (e) { k = null; } } else
      try { let st = Date.UTC(2017, 0, 1); k = [];
        for (let n = 0; n < 5; n++) { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}USDT&interval=1d&limit=1000&startTime=${st}`); if (!r.ok) break; const a = await r.json(); if (!a.length) break; k = k.concat(a); if (a.length < 1000) break; st = a[a.length - 1][0] + 864e5; }
        const seen = new Set(); k = k.filter(x => !seen.has(x[0]) && seen.add(x[0])).sort((x, y) => x[0] - y[0]);
      } catch (e) {}
      if (Array.isArray(k) && k.length) {
        const now = Date.now();
        const done = k.filter(x => x[6] < now); // completed candles only
        const last = +k[k.length - 1][4];
        // same ticker can be a different coin on Binance: require price within 10% of CoinMarketCap
        if (done.length >= 220 && Math.abs(last / c.current_price - 1) < 0.1) return { src: 'binance', t: done.map(x => x[0]), h: done.map(x => +x[2]), l: done.map(x => +x[3]), c: done.map(x => +x[4]), v: done.map(x => +x[7]) };
      }
    }
    // CoinMarketCap daily OHLC (UTC days, completed candles only), two pages of about 400 days
    if (opts.noCmc) return { src: 'none', t: [], h: [], l: [], c: [] };
    let q = [], end = Math.floor(Date.now() / 1000);
    for (let pg = 0; pg < 2; pg++) {
      let got = null;
      for (let tries = 0; tries < 3 && !got; tries++) {
        await sleep(tries ? 10000 : 400);
        try { const r = await fetch(`https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=${c.id}&convertId=2781&timeEnd=${end}&interval=daily&count=400`);
          if (r.ok) got = ((await r.json()).data || {}).quotes || []; } catch (e) {}
      }
      if (!got || !got.length) break;
      q = got.concat(q);
      const first = Date.parse(got[0].timeOpen) / 1000; if (got.length < 350 || !(first < end)) break; end = first - 1;
    }
    const now = Date.now(), seen = new Set();
    q = q.filter(x => x.quote && Date.parse(x.timeClose) < now && !seen.has(x.timeOpen) && seen.add(x.timeOpen)).sort((x, y) => Date.parse(x.timeOpen) - Date.parse(y.timeOpen));
    return { src: 'cmc', t: q.map(x => Date.parse(x.timeOpen)), h: q.map(x => +x.quote.high), l: q.map(x => +x.quote.low), c: q.map(x => +x.quote.close) };
  }

  // 4. run the Trend Rider rules on one coin
  const LIVE0 = Date.UTC(2026, 9, 1); // Live record start
  function run(d, btcMap, isBtc, noRS) {
    const N = d.c.length, C = d.c, H = d.h, L = d.l;
    if (N < P.trendN + 20) return null;
    // v16 relative strength: coin price in Bitcoin above its own 50-day average (Bitcoin itself is exempt)
    const rsOk = Array(N).fill(isBtc || !P.rsN || !!noRS), rsVs = Array(N).fill(null);
    if (!isBtc && P.rsN && btcMap && !noRS) { const q = []; let sum = 0;
      for (let i = 0; i < N; i++) { const b = btcMap.get(Math.floor(d.t[i] / 864e5)); if (!b) { q.length = 0; sum = 0; continue; }
        const r = C[i] / b; q.push(r); sum += r; if (q.length > P.rsN) sum -= q.shift();
        if (q.length === P.rsN) { rsVs[i] = r / (sum / P.rsN) - 1; rsOk[i] = rsVs[i] > 0; } } }
    const sma = Array(N).fill(null); let s = 0;
    for (let i = 0; i < N; i++) { s += C[i]; if (i >= P.trendN) s -= C[i - P.trendN]; if (i >= P.trendN - 1) sma[i] = s / P.trendN; }
    const sma150 = Array(N).fill(null); { let s2 = 0; for (let i = 0; i < N; i++) { s2 += C[i]; if (i >= 150) s2 -= C[i - 150]; if (i >= 149) sma150[i] = s2 / 150; } }
    // golden-cross filter (v11): only buy while the 50-day EMA is above the 200-day EMA
    const ema = n => { const o = Array(N).fill(null), k = 2 / (n + 1); let e = null; for (let i = 0; i < N; i++) { e = e == null ? C[i] : C[i] * k + e * (1 - k); if (i >= n - 1) o[i] = e; } return o; };
    const eF = ema(P.gcFast), eS = ema(P.gcSlow);
    const gcAt = i => eF[i] != null && eS[i] != null && eF[i] > eS[i];
    const tr = C.map((x, i) => i ? Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1])) : H[i] - L[i]);
    const atr = Array(N).fill(null); let a = null;
    for (let i = 0; i < N; i++) { if (i === P.atrN - 1) a = tr.slice(0, P.atrN).reduce((x, y) => x + y) / P.atrN; else if (i >= P.atrN) a = (a * (P.atrN - 1) + tr[i]) / P.atrN; atr[i] = a; }
    const S = P.trendN;
    let m = P.atrM, inPos = false, entry = 0, entryI = -1, peak = 0, stop = 0, risk = 0, eq = 1, pk = 1, mdd = 0, trades = 0, wins = 0, lastSig = null, lastSigI = -1, lastExitI = -1, lastExitRet = null;
    const trs = []; // every trade with dates and prices (for the Live record)
    const tl = []; // closed trades: entry time, initial risk, result, best close reached
    for (let i = S; i < N; i++) {
      if (inPos) eq *= C[i] / C[i - 1];
      let hh = -Infinity, ll = Infinity;
      for (let k = i - P.entryN; k < i; k++) hh = Math.max(hh, H[k]);
      if (P.exitN) for (let k = i - P.exitN; k < i; k++) ll = Math.min(ll, L[k]); else ll = -Infinity;
      if (inPos) {
        peak = Math.max(peak, C[i]);
        if (P.paraX && i >= 15 && C[i] / C[i - 15] >= 1 + P.paraX) m = P.paraM; // parabolic lock: tighten after +100% in 15 days
        stop = Math.max(stop, peak - m * atr[i]);
        if (C[i] < stop || C[i] < ll) {
          inPos = false; eq *= 1 - P.cost; trades++; if (C[i] > entry) wins++;
          trs[trs.length - 1].xt = d.t[i]; trs[trs.length - 1].xp = C[i];
          tl.push({ t: d.t[entryI], risk, ret: (C[i] / entry) * (1 - P.cost) * (1 - P.cost) - 1, mfe: peak / entry - 1 });
          lastSig = { type: 'sell', why: C[i] < stop ? 'stop' : 'low', ret: C[i] / entry - 1 }; lastSigI = i; lastExitI = i; lastExitRet = C[i] / entry - 1;
        }
      } else if (C[i] > sma[i] && C[i] > hh && (!P.useGC || gcAt(i)) && rsOk[i]) {
        inPos = true; m = P.atrM; entry = C[i]; entryI = i; peak = C[i]; stop = C[i] - P.atrM * atr[i]; risk = (entry - stop) / entry; eq *= 1 - P.cost;
        trs.push({ et: d.t[i], ep: C[i], risk, xt: null, xp: null });
        lastSig = { type: 'buy' }; lastSigI = i;
      }
      pk = Math.max(pk, eq); mdd = Math.min(mdd, eq / pk - 1);
    }
    const i = N - 1, px = C[i];
    let nextHH = -Infinity, nextLL = Infinity;
    for (let k = i - P.entryN + 1; k <= i; k++) nextHH = Math.max(nextHH, H[k]);
    if (P.exitN) for (let k = i - P.exitN + 1; k <= i; k++) nextLL = Math.min(nextLL, L[k]); else nextLL = null;
    const day = t => new Date(t).toISOString().slice(0, 10);
    const fresh = lastSigI === i;
    return {
      asOf: day(d.t[i]), px, days: N,
      trend: px > sma[i], vs200: px / sma[i] - 1, gc: P.useGC ? gcAt(i) : null,
      status: inPos ? (fresh ? 'buy' : 'in') : (fresh && lastSig && lastSig.type === 'sell' ? 'sell' : 'out'),
      sellWhy: fresh && lastSig && lastSig.type === 'sell' ? lastSig.why : null,
      sellRet: fresh && lastSig && lastSig.type === 'sell' ? lastSig.ret : null,
      entryDate: inPos ? day(d.t[entryI]) : null, entryPx: inPos ? entry : null,
      stop: inPos ? Math.max(stop, peak - m * atr[i]) : null, tight: inPos && m !== P.atrM,
      safety: inPos ? Math.max(stop, peak - m * atr[i]) - P.safetyK * atr[i] : null, // Bybit stop-loss: safety net below the close-based stop
      rs: rsOk[i], rsVs: rsVs[i], lastExit: lastExitI >= 0 ? day(d.t[lastExitI]) : null, lastExitRet,
      exitLow: inPos && nextLL != null ? nextLL : null,
      trigger: inPos ? null : nextHH,          // close above this (and above 200d, with golden cross) = buy
      sma200: sma[i], sma150: sma150[i],
      atrPct: atr[i] / px,
      mom90: N > 90 ? px / C[i - 90] - 1 : null,
      atrNow: atr[i], barsIn: inPos ? i - entryI : null, tl,
      trs: trs.filter(x => x.et >= LIVE0 - 864e5 * 400 && (x.xt == null || x.xt >= LIVE0)),
      qv30: d.v ? d.v.slice(-30).reduce((a, b) => a + b, 0) / Math.min(30, d.v.length) : null,
      rec: (() => { const o = { t: [], c: [], s150: [], s200: [], m90: [], v200: [] }; for (let k = 0; k < N; k++) if (d.t[k] >= LIVE0) { o.t.push(d.t[k]); o.c.push(C[k]); o.s150.push(sma150[k]); o.s200.push(sma[k]); o.m90.push(k >= 90 ? C[k] / C[k - 90] - 1 : null); o.v200.push(C[k] / sma[k] - 1); } return o; })(),
      momT: C.map((x, k) => k >= 90 ? [d.t[k], x / C[k - 90] - 1] : null).filter(Boolean),
      bt: { from: day(d.t[S]), sys: eq, hold: px / C[S], dd: mdd, trades, win: trades ? wins / trades : null }
    };
  }

  // 5. scan
  const rows = [], failed = [];
  const hist = [];
  for (const c of uni) {
    try { hist.push([c, await history(c)]); } catch (e) { failed.push({ sym: c.symbol.toUpperCase(), why: String(e).slice(0, 80) }); }
    await sleep(120);
  }
  const bh = hist.find(([c]) => c.symbol.toUpperCase() === 'BTC');
  const btcMap = bh ? new Map(bh[1].t.map((t, i) => [Math.floor(t / 864e5), bh[1].c[i]])) : null;
  hist.forEach(([c, d], ui) => {
    try {
      const isBtc = c.symbol.toUpperCase() === 'BTC';
      const r = run(d, btcMap, isBtc);
      if (!r) { failed.push({ sym: c.symbol.toUpperCase(), why: d.src === 'none' ? 'not on Binance' : 'less than 220 days of history' }); return; }
      rows.push(Object.assign({ sym: c.symbol.toUpperCase(), name: c.name, rank: c.market_cap_rank, mcap: c.market_cap, chg7d: (c.price_change_percentage_7d_in_currency || 0) / 100, src: d.src, uniIdx: uni.indexOf(c), _d: d }, r));
    } catch (e) { failed.push({ sym: c.symbol.toUpperCase(), why: String(e).slice(0, 80) }); }
  });
  // v17: pick-eligible = the 50 most-traded coins (30-day Binance volume), matching the backtest
  rows.filter(r => r.src === 'binance' && r.qv30 != null).sort((a, b) => b.qv30 - a.qv30).forEach((r, i) => r.volRank = i + 1);
  rows.forEach(r => { r.pickable = r.sym !== 'BTC' && r.volRank != null && r.volRank <= P.pickTop && (!bybit || bybit.has(r.sym)); });
  // momentum rank (1 = strongest 90-day move)
  [...rows].filter(r => r.mom90 != null).sort((a, b) => b.mom90 - a.mom90).forEach((r, i) => r.momRank = i + 1);
  const rd = (x, n = 4) => x == null ? null : +(+x).toPrecision(n);

  // 6. how past signals worked out, pooled across all coins, grouped by relative strength at entry
  const byT = new Map();
  rows.forEach(r => r.momT.forEach(([t, m]) => { if (!byT.has(t)) byT.set(t, []); byT.get(t).push(m); }));
  const pctAt = (t, m) => { const a = byT.get(t); if (!a || a.length < 10) return null; return a.filter(x => x < m).length / (a.length - 1 || 1); };
  const tier = p => p >= 0.8 ? 'top' : p >= 0.5 ? 'upper' : 'lower';
  const pool = { top: [], upper: [], lower: [], all: [] };
  rows.forEach(r => r.tl.forEach(tr => {
    const mt = r.momT.find(x => x[0] === tr.t); if (!mt) return;
    const p = pctAt(tr.t, mt[1]); if (p == null) return;
    pool[tier(p)].push(tr); pool.all.push(tr);
  }));
  const summarise = a => {
    if (!a.length) return { n: 0 };
    const w = a.filter(x => x.ret > 0), l = a.filter(x => x.ret <= 0);
    const avg = v => v.length ? v.reduce((s, x) => s + x.ret, 0) / v.length : null;
    const reach = k => a.filter(x => x.mfe >= k * x.risk).length / a.length;
    return { n: a.length, win: rd(w.length / a.length, 3), r1: rd(reach(1), 3), r2: rd(reach(2), 3), r3: rd(reach(3), 3),
      avgWin: rd(avg(w), 3), avgLoss: rd(avg(l), 3), avgRet: rd(avg(a), 3) };
  };
  const stats = { top: summarise(pool.top), upper: summarise(pool.upper), lower: summarise(pool.lower), all: summarise(pool.all) };
  // v14: "similar coins" = same volatility at entry. risk = 3.5 x ATR / price; tier cuts at ATR 5.7% and 7.3% a day (terciles of 1,062 backtest trades 2019-2026).
  // Backtest: low 52% winners, mid 36%, high 42%, stable across 2019-22 and 2023-26. A coin's own past record did NOT predict its next trade.
  const volTier = rk => rk == null || !(rk > 0) ? null : rk < 0.2 ? 'low' : rk < 0.255 ? 'mid' : 'high';
  const vpool = { low: [], mid: [], high: [] };
  rows.forEach(r => r.tl.forEach(tr => { const k = volTier(tr.risk); if (k) vpool[k].push(tr); }));
  stats.vol = { low: summarise(vpool.low), mid: summarise(vpool.mid), high: summarise(vpool.high) };
  // each coin's own record over its full history (low confidence under 10 trades)
  rows.forEach(r => { r.own = Object.assign(summarise(r.tl), { since: r.bt.from }); });

  // 7. top picks: fresh or near-trigger setups on coins with full daily candles, ranked by strength and closeness
  const pctNow = (arr, v) => arr.filter(x => x < v).length / Math.max(1, arr.length - 1);
  const moms = rows.filter(r => r.mom90 != null).map(r => r.mom90), trs = rows.map(r => r.vs200);
  const cands = [];
  rows.forEach(r => {
    if (r.src !== 'binance' || !r.trend || r.mom90 == null) return;
    if (bybit && !bybit.has(r.sym)) return; // only picks that can be bought on Bybit spot
    if (!r.pickable) return; // v1.1: picks only from the 50 most-traded coins (Bitcoin is the core, not a pick)
    let type = null, entry, stop, dist = 0;
    if (r.status === 'buy') { type = 'buy'; entry = r.px; stop = r.stop; }
    else if (r.status === 'in' && r.barsIn <= 5 && r.px / r.entryPx - 1 <= 0.05) { type = 'recent'; entry = r.px; stop = r.stop; }
    else if (r.status === 'out' && (!P.useGC || r.gc) && r.rs && r.trigger / r.px - 1 <= 0.08) { type = 'pending'; entry = r.trigger; stop = r.trigger - P.atrM * r.atrNow; dist = r.trigger / r.px - 1; }
    if (!type) return;
    const risk = (entry - stop) / entry; if (!(risk > 0 && risk <= 0.35)) return;
    const mp = pctNow(moms, r.mom90), tp = pctNow(trs, r.vs200), close = type === 'pending' ? 1 - dist / 0.08 : 1;
    const score = Math.round(100 * (0.6 * mp + 0.2 * tp + 0.2 * close));
    const coinT = r.tl.length, coinW = r.tl.filter(x => x.ret > 0).length;
    cands.push({ sym: r.sym, name: r.name, type, px: rd(r.px, 6), entry: rd(entry, 6), stop: rd(stop, 6), risk: rd(risk, 3), dist: rd(dist, 3),
      safety: rd(stop - P.safetyK * r.atrNow, 6), rsVs: rd(r.rsVs, 3), score, momPct: rd(mp, 2), mom90: rd(r.mom90, 3), vs200: rd(r.vs200, 3),
      tier: tier(mp), odds: stats[tier(mp)], vol: volTier(risk), peer: volTier(risk) ? stats.vol[volTier(risk)] : null, coin: { trades: coinT, wins: coinW }, own: r.own, entryDate: r.entryDate,
    });
  });
  // Bitcoin filter: no new picks while Bitcoin is below its own 200-day average (backtest: cut bear-market losses by about two thirds)
  const btcRow = rows.find(r => r.sym === 'BTC');
  // btcUp (200-day) gates new picks; coreUp (150-day) decides whether idle cash sits in Bitcoin — better in all three cycles tested since 2014
  const market = { btcUp: btcRow ? btcRow.trend : null, btcVs200: btcRow ? rd(btcRow.vs200, 3) : null, btcPx: btcRow ? rd(btcRow.px, 6) : null, sma200: btcRow ? rd(btcRow.sma200, 6) : null,
    coreUp: btcRow && btcRow.sma150 ? btcRow.px > btcRow.sma150 : null, sma150: btcRow ? rd(btcRow.sma150, 6) : null };
  const ranked = cands.sort((a, b) => b.score - a.score).slice(0, P.maxPicks);
  const picks = market.btcUp === false ? [] : ranked;
  const watch = market.btcUp === false ? ranked.map(k => k.sym) : [];
  // ---- Live record: model $1,000 on these rules from 1 Oct 2026, replayed from today's data ----
  const live = (() => { try {
    const btc = rows.find(r => r.sym === 'BTC'); if (!btc || !btc.rec.t.length) return null;
    const days = btc.rec.t, cost = P.cost, risk = 0.015, day = t => new Date(t).toISOString().slice(0, 10);
    const elig = rows.filter(r => r.pickable);
    elig.forEach(r => { try { const r2 = run(r._d, btcMap, false, true); r.trsNoRS = r2 ? r2.trs : []; } catch (e) { r.trsNoRS = []; } });
    const pxOn = (r, t) => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec.c[i] : null; };
    const pctArr = (arr, v) => arr.filter(x => x != null && x < v).length / Math.max(1, arr.filter(x => x != null).length - 1);
    function sim(key, withPicks) {
      const T = []; if (withPicks) elig.forEach(r => (r[key] || []).forEach(tr => { if (tr.et >= LIVE0) T.push(Object.assign({ sym: r.sym, row: r }, tr)); }));
      let idle = 1000, parked = false; const pos = [], eq = [], closed = [];
      days.forEach((t, di) => {
        const bc = btc.rec.c[di];
        if (parked && di) idle *= bc / btc.rec.c[di - 1];
        if (!parked) idle += idle * 0.04 / 365;
        const coreUp = bc > btc.rec.s150[di]; if (coreUp !== parked) { idle *= 1 - cost; parked = coreUp; }
        for (let k = pos.length - 1; k >= 0; k--) { const p = pos[k]; if (p.tr.xt === t) { let v = p.q * p.tr.xp * (1 - cost); if (parked) v *= 1 - cost; idle += v;
          closed.push({ sym: p.tr.sym, in: day(p.tr.et), out: day(t), ret: rd(p.tr.xp / p.tr.ep * (1 - cost) * (1 - cost) - 1, 3), usd: Math.round(v - p.cost) }); pos.splice(k, 1); } }
        let val = idle; pos.forEach(p => { const c = pxOn(p.tr.row, t); if (c != null) p.last = c; val += p.q * p.last; });
        if (bc > btc.rec.s200[di]) {
          const cand = T.filter(tr => tr.et === t); const ms = rows.map(r => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec.m90[i] : null; }), vs = rows.map(r => { const i = r.rec.t.indexOf(t); return i >= 0 ? r.rec.v200[i] : null; });
          cand.forEach(tr => { const i = tr.row.rec.t.indexOf(t); tr.sc = 0.6 * pctArr(ms, tr.row.rec.m90[i]) + 0.2 * pctArr(vs, tr.row.rec.v200[i]); });
          cand.sort((a, b) => b.sc - a.sc).forEach(tr => { if (pos.length >= P.maxPicks || pos.some(p => p.tr.sym === tr.sym)) return;
            const amt = Math.min(val * Math.min(0.4, risk / tr.risk), idle); if (amt < 1) return; idle -= amt; let net = amt * (1 - cost); if (parked) net *= 1 - cost;
            pos.push({ tr, q: net / tr.ep, last: tr.ep, cost: amt }); });
        }
        let v2 = idle; pos.forEach(p => v2 += p.q * p.last); eq.push(Math.round(v2 * 100) / 100);
      });
      return { eq, closed, open: pos.map(p => ({ sym: p.tr.sym, in: day(p.tr.et), entry: rd(p.tr.ep, 6), now: rd(p.last, 6), ret: rd(p.last / p.tr.ep - 1, 3), usd: Math.round(p.q * p.last - p.cost) })), inBtc: parked };
    }
    const main = sim('trs', true), noRS = sim('trsNoRS', true), core = sim('trs', false);
    return { start: day(LIVE0), rules: 'v1.1', days: days.map(day), eq: main.eq, btc: btc.rec.c.map(c => Math.round(1000 * c / btc.rec.c[0] * 100) / 100), core: core.eq, noRS: noRS.eq,
      closed: main.closed, open: main.open, inBtc: main.inBtc };
  } catch (e) { return { error: String(e).slice(0, 120) }; } })();
  const out = rows.map(r => ({
    sym: r.sym, name: r.name, rank: r.rank, mcap: Math.round(r.mcap), px: rd(r.px, 6), chg7d: rd(r.chg7d, 3), src: r.src, days: r.days, asOf: r.asOf,
    trend: r.trend, gc: r.gc, vs200: rd(r.vs200, 3), status: r.status, sellWhy: r.sellWhy, sellRet: rd(r.sellRet, 3),
    entryDate: r.entryDate, entryPx: rd(r.entryPx, 6), stop: rd(r.stop, 6), exitLow: rd(r.exitLow, 6), trigger: rd(r.trigger, 6),
    safety: rd(r.safety, 6), rs: r.rs, rsVs: rd(r.rsVs, 3), lastExit: r.lastExit, lastExitRet: rd(r.lastExitRet, 3), top50: !!(r.volRank && r.volRank <= P.pickTop), volRank: r.volRank || null,
    atrPct: rd(r.atrPct, 3), mom90: rd(r.mom90, 3), momRank: r.momRank || null, tight: r.tight || false,
    bybit: bybit ? bybit.has(r.sym) : null, trailPct: r.stop != null ? rd((r.px - r.stop) / r.px, 3) : null,
    bt: { from: r.bt.from, sys: rd(r.bt.sys, 3), hold: rd(r.bt.hold, 3), dd: rd(r.bt.dd, 3), trades: r.bt.trades, win: rd(r.bt.win, 2) },
    own: r.own
  }));
  return { ranAt: new Date().toISOString(), rules: 'Pay Zone v1.1', engine: 18, live, top: TOP, count: out.length, skipped, failed, market, picks, watch, stats, exchange: bybit ? 'Bybit spot' : null, coins: out };
};
'engine loaded';
