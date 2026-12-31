// Pay Zone page app. The same code runs on the GitHub page and on the claude.ai copy:
// it reads everything through claude.use('db') and claude.use('user') (supplied by claude.ai, or by data-github.js).
'use strict';
document.documentElement.classList.add('env-' + (window.PZ_ENV || 'claude'));

// shared by both halves of the page
const esc = s =>
  String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const pct = (v, d = 1) => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v * 100).toFixed(d) + '%');
const usd = v => (v == null ? '—' : '$' + Math.round(v).toLocaleString('en-US'));

(() => {
  const $ = id => document.getElementById(id);
  let scan = null,
    filter = 'all',
    sortKey = 'rank',
    sortDir = 1,
    query = '';
  const cls = v => (v == null ? '' : v > 0 ? 'pos' : v < 0 ? 'neg' : '');
  const price = v => {
    if (v == null || !isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1000) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (a >= 1) return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (a === 0) return '$0';
    return '$' + v.toLocaleString('en-US', { maximumSignificantDigits: 4, minimumSignificantDigits: 2 });
  };
  const date = s => {
    if (!s) return '—';
    const d = new Date(s + 'T00:00:00Z');
    return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  };
  const G = (v, cuts) => (v == null ? 0 : v >= cuts[0] ? 1 : v >= cuts[1] ? 2 : v >= cuts[2] ? 3 : 4); // 1 strong .. 4 weak
  const gWin = v => G(v, [0.5, 0.4, 0.3]),
    gAvg = v => G(v, [0.15, 0.05, 0]);
  const gRisk = r => (r == null ? 0 : r <= 0.12 ? 1 : r <= 0.18 ? 2 : r <= 0.25 ? 3 : 4);
  const gMom = v => G(v, [0.5, 0.2, 0]),
    gV200 = v => G(v, [0.3, 0.1, 0]);
  const STATUS = {
    buy: ['p-buy', 'New buy'],
    sell: ['p-sell', 'New sell'],
    in: ['p-in', 'Holding'],
    out: ['p-out', 'Cash']
  };
  const ST = r => STATUS[r && r.status] || ['p-out', '—'];

  const COLS = [
    ['rank', '#', r => r.rank],
    ['sym', 'Coin', r => r.sym, 'l'],
    ['px', 'Price', r => r.px],
    ['status', 'Signal', r => ({ buy: 0, sell: 1, in: 2, out: 3 })[r.status], 'l'],
    [
      'lvl',
      'Stop / trigger',
      r => (r.status === 'in' || r.status === 'buy' ? (r.px - r.stop) / r.px : (r.trigger - r.px) / r.px)
    ],
    ['vs200', 'vs 200d', r => r.vs200],
    ['mom90', '90-day', r => r.mom90],
    ['rsVs', 'vs BTC', r => r.rsVs],
    ['chg7d', '7-day', r => r.chg7d]
  ];

  function renderHead() {
    $('head').innerHTML = COLS.map(
      ([k, t, , a]) =>
        `<th class="${a || ''}" data-k="${k}" ${sortKey === k ? `aria-sort="${sortDir > 0 ? 'ascending' : 'descending'}"` : ''} tabindex="0">${t}${sortKey === k ? (sortDir > 0 ? ' ↑' : ' ↓') : ''}</th>`
    ).join('');
  }
  $('head').addEventListener('click', e => {
    const th = e.target.closest('th');
    if (!th) return;
    const k = th.dataset.k;
    if (sortKey === k) sortDir = -sortDir;
    else {
      sortKey = k;
      sortDir = ['rank', 'sym', 'status', 'lvl'].includes(k) ? 1 : -1;
    }
    render();
  });
  $('head').addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.target.click();
    }
  });
  $('q').addEventListener('input', e => {
    query = e.target.value.trim().toLowerCase();
    render();
  });

  function row(r) {
    const [pc, pl] = ST(r);
    const holding = r.status === 'in' || r.status === 'buy';
    let lvl;
    if (holding)
      lvl = `<div class="lvl"><span class="neg">${price(r.stop)}</span><small>${pct((r.stop - r.px) / r.px)} away${r.tight ? ' · locked' : ''}</small></div>`;
    else if (r.status === 'sell')
      lvl = `<div class="lvl"><span>sold ${pct(r.sellRet)}</span><small>trailing stop</small></div>`;
    else
      lvl = `<div class="lvl"><span>${price(r.trigger)}</span><small>${!r.trend ? 'needs trend up' : r.rs === false ? 'lagging Bitcoin' : pct((r.trigger - r.px) / r.px) + ' to go'}</small></div>`;
    return `<tr>
      <td>${r.rank ?? '—'}</td>
      <td class="coin l"><b>${esc(r.sym)}</b><span>${esc(r.name)}</span>${r.src === 'cmc' ? ' <span class="pill p-src" title="CoinMarketCap candles: not on Binance, so never a pick">CMC</span>' : ''}${r.listed === false ? ' <span class="pill p-out" title="No USDT spot pair on Binance">not on Binance</span>' : ''}${r.top50 === false ? ' <span class="pill p-out" title="Outside the 50 most-traded coins, so never a pick">51+</span>' : ''}</td>
      <td>${price(r.px)}</td>
      <td class="l"><span class="pill ${pc}">${pl}</span>${holding && r.entryDate ? `<div class="muted" style="font-size:11px;margin-top:3px">since ${date(r.entryDate)}</div>` : ''}</td>
      <td>${lvl}</td>
      <td class="${r.vs200 == null ? '' : 'h' + gV200(r.vs200)}">${pct(r.vs200, 0)}</td>
      <td class="${r.mom90 == null ? '' : 'h' + gMom(r.mom90)}">${pct(r.mom90, 0)}${r.momRank ? `<div class="muted" style="font-size:11px">#${r.momRank}</div>` : ''}</td>
      <td class="${cls(r.rsVs)}">${r.sym === 'BTC' ? '—' : pct(r.rsVs, 0)}</td>
      <td class="${cls(r.chg7d)}">${pct(r.chg7d)}</td>
    </tr>`;
  }

  function render() {
    renderHead();
    if (!scan) return;
    const coins = scan.coins || [];
    const counts = {
      all: coins.length,
      signals: coins.filter(c => c.status === 'buy' || c.status === 'sell').length,
      holding: coins.filter(c => c.status === 'in' || c.status === 'buy').length,
      uptrend: coins.filter(c => c.trend).length,
      near: coins.filter(c => c.status === 'out' && c.trend && c.rs !== false && (c.trigger - c.px) / c.px < 0.05)
        .length
    };
    const TABS = [
      ['all', 'All'],
      ['signals', 'New signals'],
      ['holding', 'Holding'],
      ['near', 'Near a buy'],
      ['uptrend', 'Uptrend']
    ];
    $('tabs').innerHTML = TABS.map(
      ([k, t]) =>
        `<button type="button" data-f="${k}" aria-pressed="${filter === k}">${t}<span class="n">${counts[k]}</span></button>`
    ).join('');
    let list = coins.filter(c =>
      filter === 'all'
        ? true
        : filter === 'signals'
          ? c.status === 'buy' || c.status === 'sell'
          : filter === 'holding'
            ? c.status === 'in' || c.status === 'buy'
            : filter === 'near'
              ? c.status === 'out' && c.trend && c.rs !== false && (c.trigger - c.px) / c.px < 0.05
              : c.trend
    );
    if (query)
      list = list.filter(
        c =>
          String(c.sym || '')
            .toLowerCase()
            .includes(query) ||
          String(c.name || '')
            .toLowerCase()
            .includes(query)
      );
    const col = COLS.find(c => c[0] === sortKey);
    list.sort((a, b) => {
      const x = col[2](a),
        y = col[2](b);
      if (x == null) return 1;
      if (y == null) return -1;
      return (x > y ? 1 : x < y ? -1 : 0) * sortDir;
    });
    $('rows').innerHTML = list.length
      ? list.map(row).join('')
      : `<tr><td colspan="${COLS.length}" class="l muted" style="padding:18px">No coins match this filter.</td></tr>`;
  }
  $('tabs').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    filter = b.dataset.f;
    render();
  });

  function renderSummary() {
    const c = scan.coins || [];
    const up = c.filter(x => x.trend).length;
    const btc = c.find(x => x.sym === 'BTC'),
      M = scan.market || {};
    const ran = new Date(scan.ranAt || 0),
      ageH = (Date.now() - ran) / 36e5,
      okDate = !isNaN(ran);
    $('asof').innerHTML =
      `<span class="dot ${ageH > 30 ? 'stale' : ''}"></span><span>${okDate ? `Scanned ${ran.toLocaleString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Australia/Brisbane' })} Brisbane` : 'Scan time unknown'}${ageH > 30 ? ' · <b>more than a day old</b>' : ''}</span><span class="chip">${esc(scan.rules || 'Pay Zone')}</span><span class="chip">${date(c[0]?.asOf)} daily close</span>`;
    const breadth = c.length ? up / c.length : 0;
    const P = scan.picks || [],
      nb = P.filter(k => k.type !== 'pending').length,
      np = P.length - nb;
    const coreUp = M.coreUp != null ? M.coreUp : null;
    $('strip').innerHTML = `
      <div><span class="label">Market breadth</span><span class="big">${up}<small> / ${c.length} in uptrend</small></span><div class="meter" aria-hidden="true"><i style="width:${(breadth * 100).toFixed(0)}%"></i></div><span class="sub">${breadth >= 0.6 ? 'Broad strength' : breadth >= 0.35 ? 'Mixed market' : 'Weak market'}</span></div>
      <div><span class="label">Bitcoin core</span><span class="big ${coreUp === false ? 'neg' : 'pos'}">${coreUp == null ? '—' : coreUp ? `HOLD<small> ${corePct(M)}%</small>` : 'USDT'}</span><span class="sub">${M.light ? `${LIGHT[M.light][0]} ${LIGHT[M.light][1]}` : ''}</span></div>
      <div><span class="label">${scan && scan.plan === 'picks' ? "Today's picks" : 'Optional picks'}</span><span class="big">${pausedM(M) ? '<span class="neg">Paused</span>' : P.length}<small>${pausedM(M) ? '' : P.length === 1 ? ' pick' : ' picks'}</small></span><span class="sub">${pausedM(M) ? pauseWhy(M) : `${nb} to buy now · ${np} waiting for a trigger`}</span></div>
      <div><span class="label">Bitcoin</span><span class="big">${btc ? price(btc.px) : '—'}</span><span class="sub">${btc ? `${btc.trend ? 'above' : 'below'} its 200-day average${M.btcVs200 != null ? ' (' + pct(M.btcVs200, 0) + ')' : ''}` : ''}</span></div>`;
    // missed-scan warning: compare the scanned close with the latest completed daily close (10:00 am Brisbane)
    const DAYMS = 864e5,
      expect = Math.floor((Date.now() - 6e5) / DAYMS) * DAYMS - DAYMS,
      got = Date.parse(((c[0] && c[0].asOf) || '') + 'T00:00:00Z');
    const lag = isNaN(got) ? 0 : Math.round((expect - got) / DAYMS),
      sb = $('staleBanner');
    if (lag >= 1) {
      sb.hidden = false;
      sb.className = 'stale' + (lag === 1 ? ' amber' : '');
      sb.innerHTML = `<div><b>${lag === 1 ? "Today's scan hasn't run yet" : `Last scan is ${lag} days old`}</b>This page shows the ${date(c[0].asOf)} close. ${lag === 1 ? 'The scan runs after the 10:00 am daily close; if it fails, it tries again at 10:45 am and then every hour.' : `Exits on the ${lag} missed days may not be shown, so check any coins you hold on Binance and keep your safety stop-losses in place.`}</div>`;
    } else sb.hidden = true;
    const tn = scan.failed || [];
    const offBn = tn.filter(f => f.why === 'not on Binance'),
      tooNewL = tn.filter(f => f.why !== 'not on Binance');
    $('toonew').textContent = [
      tooNewL.length ? 'Too new or no data this scan: ' + tooNewL.map(f => f.sym).join(', ') + '.' : '',
      offBn.length
        ? `Not on Binance, so never a pick: ${offBn.length} coins (${offBn
            .slice(0, 8)
            .map(f => f.sym)
            .join(', ')}${offBn.length > 8 ? '…' : ''}).`
        : ''
    ]
      .filter(Boolean)
      .join(' ');
  }

  // health check line (scan/check.js after every scan, dev/deep.js every Sunday). GitHub page: data/health.json. claude.ai copy: what the scan carries.
  let healthDoc = null;
  function renderHealth() {
    const H = healthDoc || {},
      s = H.scan || (scan && scan.health),
      w = H.weekly,
      el = $('health');
    if (!s && !w) {
      el.hidden = true;
      return;
    }
    const items = [
      ...((s && s.items) || []),
      ...((w && w.items) || []).map(i => ({ level: i.level, text: 'Weekly check: ' + i.text }))
    ]
      .slice()
      .sort((a, b) => (a.level === 'red' ? 0 : 1) - (b.level === 'red' ? 0 : 1));
    const lv = items.some(i => i.level === 'red') ? 'r' : items.length ? 'y' : 'g';
    el.className = 'health ' + lv;
    el.hidden = false;
    if (lv === 'r' && s && s.blocked) el.open = true;
    el.innerHTML = `<summary>${lv === 'g' ? '🟢 <b>Health check: all fine</b>' : lv === 'y' ? `🟡 <b>Health check: ${items.length} small thing${items.length === 1 ? '' : 's'} to know</b>` : `🔴 <b>Health check: ${s && s.blocked ? "today's scan was blocked" : 'needs a look'}</b>`}${s ? ` · ${+s.checked || 0} coins calculated twice, ${esc(date(String(s.day || '')))}` : ''}${w ? ` · weekly check ${w.level === 'red' ? '🔴' : w.level === 'yellow' ? '🟡' : '🟢'} ${esc(date(String(w.day || '')))}` : ''}</summary>
      ${items.length ? `<ul>${items.map(i => `<li>${i.level === 'red' ? '🔴' : '🟡'} ${esc(i.text)}</li>`).join('')}</ul>` : '<p class="fine">Every coin’s signal and stop was worked out twice, by separate code, from the raw prices. Both agree.</p>'}`;
  }

  let acct = 1000,
    riskP = 1,
    mode = 'full';
  try {
    const v = JSON.parse(localStorage.getItem('tr-size3') || 'null');
    if (v) {
      acct = +v.acct || 1000;
      riskP = +v.riskP || 1;
      mode = v.mode || 'full';
    }
  } catch {}
  $('acct').value = acct;
  $('riskp').value = riskP;
  $('mode').value = mode;
  const saveSize = () => {
    try {
      localStorage.setItem('tr-size3', JSON.stringify({ acct, riskP, mode }));
    } catch {}
  };
  $('mode').addEventListener('change', e => {
    mode = e.target.value;
    saveSize();
    if (scan) renderPicks();
    renderTrades();
  });
  $('acct').addEventListener('input', e => {
    acct = Math.max(0, +e.target.value || 0);
    saveSize();
    if (scan) renderPicks();
    renderTrades();
  });
  $('riskp').addEventListener('input', e => {
    riskP = Math.min(5, Math.max(0.5, +e.target.value || 1));
    saveSize();
    if (scan) renderPicks();
    renderTrades();
  });
  // new picks pause unless the market light is green, Bitcoin is above its 200-day average and breadth is over the minimum
  const pausedM = M => !!M && (M.coreUp === false || M.btcUp === false || M.breadthOk === false);
  const pauseWhy = M =>
    M.coreUp === false
      ? "The market light isn't green"
      : M.btcUp === false
        ? 'Bitcoin below its 200-day average'
        : `Breadth ${Math.round((M.breadth || 0) * 100)}%: picks need ${Math.round((M.breadthMin || 0) * 100)}% of top-50 coins in uptrends`;
  const fracOf = k => Math.min(0.4, ((k.size ?? 1) * (riskP / 100)) / k.risk); // size: strength multiplier (rules v1.2+)
  // the market light: Bitcoin against its 50-day and 150-day averages (rules v1.4), and since v1.5 it decides the coin picks too
  const LIGHT = {
    up: ['🟢', 'Uptrend', 'Bitcoin is above both averages, so the plan holds it and coin picks are allowed.'],
    choppy: [
      '🟡',
      'Choppy',
      'Bitcoin is above only one of the two averages, so everything waits in USDT, coin picks too.'
    ],
    down: ['🔴', 'Downtrend', 'Bitcoin is below both averages, so everything waits in USDT, coin picks too.']
  };
  const corePct = M => Math.round((M.coreShare != null ? M.coreShare : 1) * 100);
  function lightBox(M) {
    if (!M || !M.light) return '';
    const top = Math.max(M.sma50, M.sma150),
      low = M.btcPx <= top,
      need = top / M.btcPx - 1;
    const line = (n, v) =>
      `<span class="${M.btcPx > v ? 'ok' : 'no'}">${M.btcPx > v ? '✓ above' : '✗ below'} the ${n}-day average <b>${price(v)}</b></span>`;
    return `<div class="light ${M.light}"><div class="lamps" aria-hidden="true">${['down', 'choppy', 'up'].map(k => `<i class="${k}${M.light === k ? ' on' : ''}"></i>`).join('')}</div>
      <div class="say"><b>${LIGHT[M.light][1]}</b><span>${LIGHT[M.light][2]}${M.coreUp ? ` It holds ${corePct(M)}% of the core in Bitcoin${corePct(M) < 100 ? ', not all of it, because the price is swinging a lot' : ''}.` : ''}</span></div>
      <div class="lines"><span>Bitcoin <b>${price(M.btcPx)}</b></span>${line(50, M.sma50)}${line(150, M.sma150)}</div>
      <div class="next">${low ? `Turns green when a daily close is above <b>${price(top)}</b>, ${pct(need, 0)} from here. That level moves a little every day.` : `Turns off when a daily close is below <b>${price(top)}</b>, ${pct(need, 0)} from here.`}</div></div>`;
  }
  function renderCore(M, P) {
    const up = !M || M.btcUp !== false;
    const coreUp = M && M.coreUp != null ? M.coreUp : up,
      line = M && M.sma150 ? Math.max(M.sma150, M.sma50 || 0) : null,
      share = coreUp && M ? corePct(M) : 100;
    const openT = mtReady ? trades.filter(t => t.status !== 'closed') : [];
    const held = openT.reduce((s, t) => {
      const c = coinOf(t.sym);
      return s + (c ? qtyOf(t) * c.px : t.cost);
    }, 0);
    const coreMode = !scan || scan.plan !== 'picks';
    const used = openT.length
      ? Math.min(1, held / (acct || 1))
      : coreMode
        ? 0
        : Math.min(
            1,
            fracsFor(up ? P || [] : []).reduce((s, f) => s + f, 0)
          );
    const rest = acct * (1 - used);
    const inBtc = mode === 'full' && coreUp;
    $('light').innerHTML = lightBox(M);
    $('core').className = 'core' + (inBtc ? '' : ' cash');
    $('core').innerHTML =
      `<span class="t">${inBtc ? `Bitcoin: HOLD${share < 100 ? ` ${share}%` : ''}` : 'Hold USDT'}</span>
      <span class="d">${
        inBtc
          ? `${share < 100 ? `Hold ${share}% of the money not in picks in Bitcoin and the rest in USDT` : 'Money not in picks sits in Bitcoin'} while Bitcoin stays above both its 50-day and 150-day averages. Sell it all to USDT on a daily close below ${line ? price(line) : 'either one'}. When a new pick fires, pay for it from USDT first, then by selling Bitcoin.`
          : mode === 'low'
            ? 'Lower-risk mode: money not in picks sits as USDT in Binance Simple Earn (Flexible) earning interest. Redeem what you need when a pick fires.'
            : `Money not in picks waits as USDT until Bitcoin closes above both its 50-day and 150-day averages${line ? `, today ${price(line)}` : ''}.`
      }</span>
      <span class="v">${usd(rest)}<small>${Math.round((1 - used) * 100)}% of account · ${openT.length ? `your ${openT.length} open trade${openT.length === 1 ? '' : 's'} hold ${usd(acct * used)}` : coreMode ? 'the whole account follows the plan' : `today's picks use ${usd(acct * used)}`}</small></span>`;
  }
  // v35: Bitcoin cycle clock. Context only: where Bitcoin is in its ~4-year halving cycle and where past tops and
  // bottoms fell. Never changes a signal; the plan still follows the market light. Dates of past halvings are fixed;
  // the next halving date is an estimate (it happens at block 1,050,000, so it can move by a few weeks).
  const CYC = {
    halvings: ['2012-11-28', '2016-07-09', '2020-05-11', '2024-04-20'],
    next: '2028-04-15',
    past: [
      // [halving, top date, top price, bottom date, bottom price]; bottom = the low before the NEXT halving
      ['2012-11-28', '2013-12-04', 1150, '2015-01-14', 170],
      ['2016-07-09', '2017-12-17', 19700, '2018-12-15', 3200],
      ['2020-05-11', '2021-11-10', 69000, '2022-11-21', 15500],
      ['2024-04-20', '2025-10-06', 126000, null, null]
    ]
  };
  const dayN = s => Date.parse(s + 'T00:00:00Z') / 864e5;
  const dShort = n =>
    new Date(n * 864e5).toLocaleDateString('en-AU', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC'
    });
  function renderCycle(M) {
    const el = $('cyc');
    if (!el) return;
    const now = new Date(),
      today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 864e5;
    const H = CYC.halvings.map(dayN),
      last = H.filter(h => h <= today).pop(),
      next = dayN(CYC.next),
      T = next - last,
      d = today - last,
      toNext = next - today;
    // where past tops/bottoms fell (last 3 cycles; 2013's top came early, at 371 days)
    const tops = CYC.past.slice(1).map(c => dayN(c[1]) - dayN(c[0])),
      bots = CYC.past.filter(c => c[3]).map(c => H[CYC.halvings.indexOf(c[0]) + 1] - dayN(c[3]));
    const tLo = Math.min(...tops),
      tHi = Math.max(...tops),
      bLo = Math.min(...bots, 500),
      bHi = Math.max(...bots);
    const Z = [
      [0, tLo - 15, 'z2', 'Past bull runs'],
      [tLo - 15, tHi + 15, 'z4', 'Past tops'],
      [tHi + 15, T - bHi, 'z3', 'Past bear markets'],
      [T - bHi, T - bLo, 'z1', 'Past bottoms (the “500-day” area)'],
      [T - bLo, T, 'z2', 'Past recoveries into the halving']
    ];
    const zone = Z.find(z => d >= z[0] && d < z[1]) || Z[Z.length - 1];
    const PH = {
      z2:
        d < T / 2
          ? `In past cycles Bitcoin climbed in this stretch after the halving. Past tops came ${tLo}–${tHi} days after it.`
          : `In past cycles Bitcoin recovered from its low into the halving. Past bottoms came ${Math.min(...bots)}–${bHi} days before the halving, and the “500-day” mark was ${dShort(next - 500)}.`,
      z4: `Past tops came ${tLo}–${tHi} days after the halving. Historically a time for caution, not buying.`,
      z3: `In past cycles Bitcoin fell or drifted in this stretch. Past bottoms came ${Math.min(...bots)}–${bHi} days before the next halving (about ${dShort(next - bHi)} – ${dShort(next - Math.min(...bots))} this cycle).`,
      z1: `Past bottoms fell ${Math.min(...bots)}–${bHi} days before a halving. The “500-day rule” says around ${dShort(next - 500)} this cycle.`
    };
    const mark500 = next - 500,
      m500 = mark500 - today;
    const pos = v => ((Math.max(0, Math.min(T, v)) / T) * 100).toFixed(2) + '%';
    const trend =
      M && M.coreUp != null
        ? M.coreUp
          ? `<div class="trend on">🟢 <b>Pay Zone's market light: uptrend, HOLD Bitcoin.</b> The price trend is up, so the plan holds Bitcoin whatever the clock says.</div>`
          : `<div class="trend off">${M.light === 'down' ? '🔴' : '🟡'} <b>Pay Zone's market light: ${M.light === 'down' ? 'downtrend' : 'choppy'}, hold USDT.</b> ${zone[2] === 'z1' || (zone[2] === 'z2' && d > T / 2) ? 'The clock says a bottom may be near or past, but the price has not confirmed it. ' : ''}The plan buys Bitcoin back only when it closes above both its 50-day and 150-day averages${M.sma150 ? ` (today ${price(Math.max(M.sma50 || 0, M.sma150))})` : ''}.</div>`
        : '';
    const fmt = v => (v == null ? '—' : '$' + v.toLocaleString('en-US'));
    const rows = CYC.past
      .map((c, i) => {
        const h = dayN(c[0]),
          nh = H[i + 1];
        return `<tr><td class="l">${dShort(h)}</td><td>${dShort(dayN(c[1]))}</td><td>${dayN(c[1]) - h} days after</td><td>≈ ${fmt(c[2])}</td><td>${c[3] ? dShort(dayN(c[3])) : '<span class="muted">not yet known</span>'}</td><td>${c[3] ? nh - dayN(c[3]) + ' days before' : '—'}</td><td>${c[3] ? '≈ ' + fmt(c[4]) : '—'}</td></tr>`;
      })
      .join('');
    el.innerHTML = `
      <div class="purpose"><b>What this is:</b> a calendar showing where Bitcoin sits in its roughly 4-year “halving” cycle, and where past tops and bottoms fell. <b>What it is not:</b> a buy or sell signal. Pay Zone's plan still follows only the market light. The pattern comes from just 3–4 past cycles, and the next one can be different.</div>
      <div class="phase"><i class="${zone[2]}k"></i>${zone[3]}<em>${PH[zone[2]]}</em></div>
      <div class="now">
        <div><small>Since last halving</small><b>${d} days</b><span>${dShort(last)}</span></div>
        <div><small>To next halving</small><b>${toNext} days</b><span>est. ${dShort(next)} (can move a few weeks)</span></div>
        <div><small>“500-day” mark</small><b>${m500 > 0 ? 'in ' + m500 + ' days' : -m500 + ' days ago'}</b><span>${dShort(mark500)}, 500 days before the halving</span></div>
      </div>
      <div><div class="scale" style="position:relative;height:16px;margin:0 0 2px"><span class="tday" style="left:${pos(d)}">today ▼</span></div><div class="track" role="img" aria-label="Halving cycle from ${dShort(last)} to ${dShort(next)}; today is day ${d} of about ${T}">${Z.map(z => `<span class="${z[2]}" style="width:${(((z[1] - z[0]) / T) * 100).toFixed(2)}%" title="${z[3]}"></span>`).join('')}<b class="you" style="left:${pos(d)}" title="Today"></b></div>
      <div class="scale" style="margin-top:4px"><span>Halving ${dShort(last).replace(/^\d+ /, '')}</span><span>Next halving ~${dShort(next).replace(/^\d+ /, '')}</span></div></div>
      <div class="key">${[
        ['z2', 'Past bull runs / recoveries'],
        ['z4', 'Past tops'],
        ['z3', 'Past bear markets'],
        ['z1', 'Past bottoms']
      ]
        .map(([k, l]) => `<span><i class="${k}k"></i>${l}</span>`)
        .join('')}</div>
      ${trend}
      <details><summary>Past cycles</summary><div class="tbl" style="margin-top:8px"><table><thead><tr><th class="l nosort">Halving</th><th class="nosort">Top</th><th class="nosort">Days</th><th class="nosort">Top price</th><th class="nosort">Next bottom</th><th class="nosort">Days to next halving</th><th class="nosort">Bottom price</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="fine" style="margin:6px 0 0">Approximate daily-close highs and lows. Only 3–4 cycles, so treat the windows as rough. Big funds and ETFs now move Bitcoin more than before, which may change the pattern.</p></details>`;
  }
  renderCycle(null);
  // v36: market heat. Bitcoin's 7-day funding rate (yearly), from the daily scan. Same levels as engine/heat.js.
  const HEAT = [0, 0.1, 0.3, 0.5];
  function renderHeat(h) {
    const el = $('heat');
    if (!el) return;
    if (!h || h.fund7 == null || !isFinite(h.fund7)) {
      el.hidden = true;
      return;
    }
    const f = h.fund7,
      lv = f < HEAT[0] ? 0 : f < HEAT[1] ? 1 : f < HEAT[2] ? 2 : f < HEAT[3] ? 3 : 4;
    const L = [
      [
        'k1',
        'Negative',
        'Bets on a fall are crowded. In the past this was often near rebounds: Bitcoin rose 8.6% on average over the next 30 days.'
      ],
      ['k2', 'Normal', 'No sign of overheating.'],
      ['k3', 'Warm', 'Leverage building, usually still fine.'],
      ['k4', 'Hot', 'Liquidation risk high. In the past Bitcoin fell 10% or more within a month about 1 time in 3.'],
      ['k5', 'Very hot', 'Euphoric. Sharp swings both ways.']
    ][lv];
    // gauge from -20% to +80% a year
    const lo = -0.2,
      hi = 0.8,
      w = v => ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * 100;
    const segs = [
      [lo, 0, 'k1'],
      [0, 0.1, 'k2'],
      [0.1, 0.3, 'k3'],
      [0.3, 0.5, 'k4'],
      [0.5, hi, 'k5']
    ];
    el.hidden = false;
    el.innerHTML = `<div class="hd"><b><span class="dot ${L[0]}"></span>Market heat: ${L[1]}</b><span>Bitcoin funding ${(f * 100).toFixed(1)}% a year (7-day average, ${esc(h.src || '')})</span></div>
      <div class="gauge" role="img" aria-label="Funding ${(f * 100).toFixed(1)}% a year, ${L[1]}">${segs.map(z => `<span class="${z[2]}" style="width:${(w(z[1]) - w(z[0])).toFixed(1)}%"></span>`).join('')}<b class="you" style="left:${w(f).toFixed(1)}%"></b></div>
      <div class="ticks">${[
        [0, '0'],
        [0.1, '10%'],
        [0.3, '30%'],
        [0.5, '50%']
      ]
        .map(([v, l]) => `<span style="left:${w(v).toFixed(1)}%">${l}</span>`)
        .join('')}</div>
      <span class="fine">${L[2]} Funding is the fee traders using borrowed money pay each other; very high means many leveraged buyers who can be forced to sell. Tested as a buy/sell rule in Dec 2026: it helped in 2020–21 and hurt since 2022, so it is context only.</span>`;
  }
  const fracsFor = P => {
    let left = 1;
    return P.map(k => {
      const f = Math.max(0, Math.min(fracOf(k), left));
      left -= f;
      return f;
    });
  };
  function alloc(k, i, fr) {
    const f = fr == null ? fracOf(k) : fr;
    if (f <= 0)
      return `<div class="alloc"><span>Put in<small>account already used by higher picks</small></span><span style="text-align:right"><b>$0</b><small>skip, or buy if a higher pick exits</small></span></div>`;
    const amt = acct * f,
      lose = amt * k.risk;
    return `<div class="alloc"><span>Put in<small>${Math.round(f * 100)}% of account</small></span><span style="text-align:right"><b>${usd(amt)}</b><small>lose ≈ ${usd(lose)} if stopped</small></span></div>`;
  }
  // v33: price milestones at 1, 2 and 3 times the risk (R = entry to exit stop), with how often past trades reached each.
  // A guide, not sell orders: in testing, selling at targets cut returns by 20-45%. As the price rises, the trailing stop
  // follows about 1R behind the best close, so reaching +1R puts the stop near break-even, +2R locks about +1R, and so on.
  function milestones(k, pr, o) {
    if (!(k.risk > 0) || !(k.entry > 0)) return '';
    const src = pr && pr.n >= 30 && pr.r1 != null ? pr : o && o.r1 != null ? o : null;
    const lock = n => (n === 1 ? 'stop ≈ break-even' : `stop locks ≈ ${pct((n - 1) * k.risk, 0)}`);
    const g = v => (v == null ? 0 : v >= 0.45 ? 1 : v >= 0.3 ? 2 : v >= 0.2 ? 3 : 4);
    const rows = [1, 2, 3]
      .map(n => {
        const odds = src ? src['r' + n] : null;
        return `<div class="ms"><span class="r">+${n}R</span><b>${price(k.entry * (1 + n * k.risk))}</b><em class="g1">${pct(n * k.risk, 0)}</em>
        <span class="bar" title="Past trades that reached this price"><i class="k${g(odds)}" style="width:${odds != null ? Math.round(odds * 100) : 0}%"></i></span><span class="p">${odds != null ? Math.round(odds * 100) + '% got here' : '—'}</span><small>${lock(n)}</small></div>`;
      })
      .join('');
    return `<div class="miles"><div class="mh"><span>Price milestones</span><small>guide, not sell orders</small></div>${rows}</div>`;
  }
  // The stop-loss to set on Binance: the rule's safety price, or the furthest Binance accepts (it refuses one more than 20% below the price)
  const stopFor = k => k.binanceStop ?? k.safety ?? null;
  const atLimit = k => stopFor(k) > k.safety * 1.0001;
  function renderPicks() {
    const M = scan.market;
    if (M && M.btcUp != null) {
      $('mkt').className = 'mkt' + (M.btcUp ? '' : ' off');
      $('mkt').innerHTML =
        `<i></i>Bitcoin filter: ${M.btcUp ? 'on, Bitcoin ' + pct(M.btcVs200, 0) + ' above its 200-day average' : 'no new picks, Bitcoin ' + pct(M.btcVs200, 0) + ' vs its 200-day average'}${M.breadth != null ? ` · breadth ${Math.round(M.breadth * 100)}% (needs ${Math.round(M.breadthMin * 100)}%)` : ''}`;
    }
    const P = scan.picks;
    const picksPlan = scan.plan === 'picks';
    $('picksTitle').textContent = picksPlan ? 'Top 8 picks' : 'Optional coin picks';
    $('optNote').hidden = picksPlan;
    $('planTitle').textContent = picksPlan ? 'Bitcoin core' : 'The plan: Bitcoin core';
    $('planNote').hidden = picksPlan;
    renderCore(M, P);
    renderCycle(M);
    renderHeat(scan.heat);
    if (pausedM(M)) {
      $('picks').innerHTML =
        `<div class="filteron"><b>No picks: ${M.coreUp === false ? "the market light isn't green" : M.btcUp === false ? 'Bitcoin is below its 200-day average' : 'too few coins are in uptrends'}</b><span>${M.coreUp === false ? `New coin buys stop, and any pick still held is sold to USDT. Picks return once Bitcoin closes above ${price(Math.max(M.sma50, M.sma150))}, if enough coins are in uptrends too.` : `New coin buys pause in weak markets like this. Coins you already hold keep following their own stops. ${M.btcUp === false ? `Picks return once Bitcoin closes back above ${price(M.sma200)}.` : `Picks return once ${Math.round(M.breadthMin * 100)}% of the top-50 coins are above their 200-day average (now ${Math.round(M.breadth * 100)}%).`}`}</span>${(scan.watch || []).length ? `<span class="fine">Would-be picks to watch: ${scan.watch.map(esc).join(', ')}</span>` : ''}</div>`;
      return;
    }
    if (!P) {
      $('picks').innerHTML = '<div class="empty">Top picks appear after the next daily scan (10:20 am Brisbane).</div>';
      return;
    }
    if (!P.length) {
      $('picks').innerHTML =
        '<div class="empty">No coins qualify today. A pick needs a fresh buy signal, a signal in the last 5 days that is still near its entry, or an uptrending coin within 8% of its buy trigger.</div>';
      return;
    }
    const FR = fracsFor(P);
    $('picks').innerHTML = P.map((k, i) => {
      const o = scan.stats && scan.stats.all && scan.stats.all.n ? scan.stats.all : { n: 0 };
      const pend = k.type === 'pending';
      const safety = stopFor(k);
      const how =
        k.type === 'buy'
          ? `<b>Buy signal on today's close.</b> Enter near ${price(k.entry)}.`
          : k.type === 'recent'
            ? `<b>Signalled ${date(k.entryDate)},</b> still within 5% of that entry. Enter near ${price(k.entry)}.`
            : `<b>Don't buy yet.</b> It becomes a buy if a daily close is above ${price(k.entry)} (${pct(k.dist)} above today's close).`;
      const pr = k.peer || { n: 0 };
      const VOL = {
        low: 'steady coins, daily swing under 5.7%',
        mid: 'medium-swing coins, 5.7–7.3% a day',
        high: 'high-swing coins, over 7.3% a day'
      };
      const cell = (x, v, f, grade) =>
        `<td class="${x.n && v != null && grade ? 'c' + grade(v) : ''}">${x.n && v != null ? f(v) : '—'}</td>`;
      const P0 = v => Math.round(v * 100) + '%',
        PC = v => pct(v, 0);
      const orow = (lab, key, f, grade) =>
        `<tr><td>${lab}</td>${[pr, o].map(x => cell(x, x[key], f, grade)).join('')}</tr>`;
      return `<article class="pick ${k.type}">
        <div class="hd"><div class="who"><span class="rk">#${i + 1} · <b>${pend ? 'setup, wait' : k.type === 'buy' ? 'buy today' : 'active signal'}</b></span><span class="sym">${esc(k.sym)}</span><span class="nm">${esc(k.name)}</span></div>
          <div class="score" title="Ranking against today's other setups: 60% momentum, 20% trend strength, 20% closeness to entry. Not a win chance."><small>Score</small><b>${k.score ?? '—'}</b></div></div>
        <div class="how">${how}</div>
        <div class="levels">
          <div><span>${pend ? 'Buy above' : 'Entry'}</span><b>${price(k.entry)}</b></div>
          <div><span>Exit stop (daily close)</span><b class="neg">${price(k.stop)}</b><em class="neg">${pct(-k.risk)}<span class="riskchip grade g${gRisk(k.risk)}">${['', 'tight', 'normal', 'wide', 'very wide'][gRisk(k.risk)]}</span></em></div>
          <div><span>Binance safety stop</span><b>${safety != null ? price(safety) : '—'}</b>${safety != null ? `<em class="muted">${pct(safety / k.entry - 1, 0)}</em>` : ''}</div>
          <div><span>vs Bitcoin</span><b class="${cls(k.rsVs)}">${k.rsVs != null ? pct(k.rsVs, 0) : '—'}</b><em class="muted">vs its 50-day avg</em></div>
        </div>
        ${milestones(k, pr, o)}
        <details class="odds oddsd"><summary>Past results${(pr.n ? pr : o).win != null ? `: <b class="g${gWin((pr.n ? pr : o).win)}">${Math.round((pr.n ? pr : o).win * 100)}% won</b>, avg trade <b class="g${gAvg((pr.n ? pr : o).avgRet)}">${pct((pr.n ? pr : o).avgRet, 0)}</b>` : ''}</summary>
          <table class="oddst"><colgroup><col><col class="n"><col class="n"></colgroup><thead><tr><th></th><th>Similar</th><th>All</th></tr></thead><tbody>
            ${orow('Win rate', 'win', P0, gWin)}${orow('Avg trade', 'avgRet', PC, gAvg)}${orow('Avg win', 'avgWin', PC)}${orow('Avg loss', 'avgLoss', PC)}
            <tr><td>Past trades</td><td>${pr.n || '—'}</td><td>${o.n || '—'}</td></tr>
          </tbody></table>
          <span class="fine">${pr.n ? `<b>Similar:</b> ${VOL[k.vol] || 'similar daily swing'}.` : 'Past signals across all coins scanned.'}</span>
        </details>
        ${pend ? '' : `<div class="safety"><b>Exit:</b> sell if a daily close (10 am Brisbane) is below ${price(k.stop)}; the stop rises as the price does. <b>On Binance:</b> set a stop-loss at ${safety != null ? price(safety) : 'the safety price'} as a safety net.${atLimit(k) ? " That is the furthest below today's price that Binance accepts: leave it there if the price falls, raise it when the page says so. A sharp dip can sell the coin there before the exit stop is reached." : ''}</div>`}
        ${alloc(k, i, FR[i])}
        ${pend ? '' : `<button type="button" class="btn sm track" data-sym="${esc(k.sym)}" data-px="${k.entry}" data-amt="${Math.round(acct * (FR[i] || 0))}">I bought this · track it</button>`}
      </article>`;
    }).join('');
  }

  // ---------- My trades ----------
  const FEE = 0.001; // Binance spot fee per side
  const qtyOf = t => (t.qty > 0 ? t.qty : (t.cost * (1 - FEE)) / t.entryPx); // exact coins if entered, else estimated after the buy fee
  let trades = [],
    tradesRef = null,
    mtReady = false,
    closing = null,
    confirmDel = null;
  const coinOf = sym =>
    ((scan && scan.coins) || []).find(c => c.sym === sym) || ((scan && scan.followed) || []).find(c => c.sym === sym); // followed: open positions outside the scan's list
  const gPL = v => (v >= 0.2 ? 1 : v >= 0 ? 2 : v >= -0.1 ? 3 : 4);
  const todayISO = () => {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
  }; // local date, not UTC
  const ACT_ORDER = { SELL: 0, 'NEAR STOP': 1, 'SET STOP': 2, 'RAISE STOP': 2, WAITING: 3, CHECK: 4, HOLD: 5 };
  function tradeStatus(t) {
    const c = coinOf(t.sym);
    if (!c)
      return {
        g: 0,
        label: 'CHECK',
        line: `${esc(t.sym)} is not in the latest scan, so Pay Zone has no stop for it. Use your own stop.`
      };
    const px = c.px,
      pl = px / t.entryPx - 1;
    if (c.status === 'sell')
      return {
        g: 4,
        label: 'SELL',
        line: `Sell on Binance. Pay Zone's exit stop was hit on the ${date(c.asOf)} close.`,
        px,
        pl
      };
    if (c.status === 'out') {
      if (c.lastExit && c.lastExit >= t.entryDate)
        return {
          g: 4,
          label: 'SELL',
          line: `Sell on Binance. Pay Zone exited ${esc(t.sym)} on the ${date(c.lastExit)} close${c.lastExitRet != null ? ` (its trade: ${pct(c.lastExitRet)})` : ''}.`,
          px,
          pl
        };
      const pk = (scan.picks || []).find(k => k.sym === t.sym && k.type === 'pending');
      if (pk)
        return {
          g: 3,
          label: 'WAITING',
          line: `Bought before the signal. It fires on a daily close above ${price(pk.entry)}. Keep your own stop near ${price(stopFor(pk) ?? pk.stop)}.`,
          px,
          pl,
          stop: pk.stop,
          own: true
        };
      return {
        g: 3,
        label: 'WAITING',
        line: `Pay Zone hasn't bought ${esc(t.sym)}${c.trigger ? `; its buy trigger is a daily close above ${price(c.trigger)}` : ''}. Manage it with your own stop.`,
        px,
        pl
      };
    }
    if (scan.market && scan.market.coreUp === false)
      return {
        g: 4,
        label: 'SELL',
        line: `Sell on Binance. The market light isn't green, so coin picks go to USDT.`,
        px,
        pl
      };
    const stop = c.stop,
      safe = stopFor(c),
      dist = stop ? (px - stop) / px : null,
      lock = c.tight ? ' Parabolic lock is on.' : '';
    const needSet = safe && !(t.myStop > 0),
      needRaise = safe && t.myStop > 0 && safe > t.myStop * (atLimit(c) ? 1.03 : 1.005); // at Binance's limit the stop follows the price, so small moves aren't worth a change
    if (dist != null && dist < 0.05)
      return {
        g: 3,
        label: 'NEAR STOP',
        line: `Only ${pct(dist, 1).replace('+', '')} above the exit stop of ${price(stop)}. If the next daily close is below it, sell.${needSet || needRaise ? ` Binance safety stop: ${price(safe)}.` : ''}${lock}`,
        px,
        pl,
        stop,
        safe,
        dist,
        setBtn: needSet || needRaise
      };
    if (needSet)
      return {
        g: 3,
        label: 'SET STOP',
        line: `Set your Binance stop-loss (safety net) at ${price(safe)}.${lock}`,
        px,
        pl,
        stop,
        safe,
        dist,
        setBtn: true
      };
    if (needRaise)
      return {
        g: 3,
        label: 'RAISE STOP',
        line: `Raise your Binance stop-loss from ${price(t.myStop)} to ${price(safe)}.${lock}`,
        px,
        pl,
        stop,
        safe,
        dist,
        setBtn: true
      };
    return { g: 1, label: 'HOLD', line: '', px, pl, stop, safe, dist };
  }
  const cushionG = d => (d == null ? 0 : d >= 0.15 ? 1 : d >= 0.08 ? 2 : d >= 0.05 ? 3 : 4);
  function renderTrades() {
    if (!mtReady) return;
    const closed = trades.filter(t => t.status === 'closed').sort((a, b) => (a.exitDate < b.exitDate ? 1 : -1));
    const dl = ((scan && scan.coins) || []).map(c => `<option value="${esc(c.sym)}">${esc(c.name)}</option>`).join('');
    if ($('mtCoins').innerHTML !== dl) $('mtCoins').innerHTML = dl;
    if (scan && scan.coins && scan.coins[0])
      $('mtAsOf').textContent = `Prices: ${date(scan.coins[0].asOf)} daily close · sorted by what needs doing`;
    let spent = 0,
      value = 0,
      riskSum = 0,
      anyStop = false;
    const counts = {};
    const open = trades
      .filter(t => t.status !== 'closed')
      .map(t => ({ t, st: tradeStatus(t) }))
      .sort((a, b) => ACT_ORDER[a.st.label] - ACT_ORDER[b.st.label] || (a.t.entryDate < b.t.entryDate ? 1 : -1));
    const rows = open.map(({ t, st }) => {
      const qty = qtyOf(t);
      const cur = st.px != null ? qty * st.px * (1 - FEE) : null;
      spent += t.cost;
      value += cur != null ? cur : t.cost;
      counts[st.label] = (counts[st.label] || 0) + 1;
      const days = Math.max(0, Math.round((Date.parse(todayISO()) - Date.parse(t.entryDate)) / 864e5));
      const r = cur != null ? cur / t.cost - 1 : null;
      const atStop = st.stop ? qty * st.stop * (1 - FEE) - t.cost : null;
      if (atStop != null) {
        riskSum += atStop;
        anyStop = true;
      }
      const cg = cushionG(st.dist);
      const closer =
        closing === t.id
          ? `<div class="closer">
          <label class="fld" for="cx-${t.id}">Sell price ($)<input id="cx-${t.id}" type="number" step="any" min="0" value="${st.px != null ? st.px : ''}"></label>
          <label class="fld" for="cd-${t.id}">Date sold<input id="cd-${t.id}" type="date" value="${todayISO()}"></label>
          <button type="button" class="btn pri sm" data-act="saveclose" data-id="${t.id}">Save as closed</button>
          <button type="button" class="btn sm" data-act="cancel">Cancel</button>
          <button type="button" class="btn sm warn" data-act="del" data-id="${t.id}">${confirmDel === t.id ? 'Confirm delete' : 'Delete trade'}</button></div>`
          : '';
      return `<div class="tr s${st.g}">
        <div class="act a${st.g}">${st.label}</div>
        <div class="c who" title="${esc(t.note || '')}"><span class="sym">${esc(t.sym)}</span><small>${date(t.entryDate).replace(/ \d{4}$/, '')} · ${days}d · ${usd(t.cost)}${t.qty > 0 ? '' : ' · est.'}</small></div>
        <div class="c"><small>Profit / loss</small><b class="big2 ${r == null ? '' : 'g' + gPL(r)}">${r == null ? '—' : pct(r)}</b><small class="${r == null ? '' : 'g' + gPL(r)}">${cur == null ? '' : (cur - t.cost >= 0 ? '+' : '−') + usd(Math.abs(cur - t.cost))}</small></div>
        <div class="c"><small>${st.own ? 'Your stop' : 'Exit stop'}</small><b>${st.stop ? price(st.stop) : '—'}</b>${st.dist != null ? `<span class="cush" title="Room above the stop"><i class="k${cg}" style="width:${Math.max(4, Math.min(100, (st.dist / 0.25) * 100)).toFixed(0)}%"></i></span><small class="g${cg}">${pct(st.dist, 0).replace('+', '')} room</small>` : ''}</div>
        <div class="c"><small>If stopped</small><b class="${atStop == null ? '' : atStop >= 0 ? 'g1' : 'g4'}">${atStop == null ? '—' : (atStop >= 0 ? '+' : '−') + usd(Math.abs(atStop))}</b>${
          atStop == null
            ? ''
            : atStop >= 0
              ? '<small class="g1">no risk left</small>'
              : (() => {
                  const ra = -atStop / (acct || 1),
                    g = ra <= (riskP / 100) * 1.1 ? 1 : ra <= (riskP / 100) * 1.5 ? 3 : 4;
                  return `<small class="g${g}" title="Your rule: ${riskP}% of the account per trade">${(ra * 100).toFixed(1)}% of account${g === 4 ? ' · too big' : g === 3 ? ' · a bit big' : ''}</small>`;
                })()
        }</div>
        <div class="acts">${/^[A-Z0-9]{1,15}$/.test(t.sym) && (coinOf(t.sym) || {}).listed !== false ? `<a class="btn sm" href="https://www.binance.com/en/trade/${encodeURIComponent(t.sym)}_USDT" target="_blank" rel="noopener" title="Live price on Binance">Binance ↗</a>` : ''}<button type="button" class="btn sm" data-act="close" data-id="${t.id}">Close</button></div>
        ${st.line ? `<div class="todo g${st.g || 3}">${st.line}${st.setBtn ? ` <button type="button" class="btn sm" data-act="stopset" data-id="${t.id}" data-stop="${st.safe}">Done, stop-loss set at ${price(st.safe)}</button>` : ''}</div>` : ''}
        ${closer}
      </div>`;
    });
    if (scan) renderCore(scan.market, scan.picks);
    $('mtOpen').innerHTML = rows.length
      ? rows.join('')
      : '<div class="empty">No open trades yet. When you buy a pick on Binance, tap “I bought this · track it” on its card, or fill in the form below. Each trade is then checked against every daily scan.</div>';
    const openPL = value - spent;
    const netOut = t => qtyOf(t) * t.exitPx * (1 - FEE);
    const realised = closed.reduce((s, t) => s + netOut(t) - t.cost, 0);
    const wins = closed.filter(t => netOut(t) > t.cost).length;
    const todo = open.length - (counts.HOLD || 0);
    const needCls = counts.SELL ? 'g4' : todo ? 'g3' : 'g1';
    const needTxt = counts.SELL
      ? `${counts.SELL} to sell${todo - counts.SELL ? ` · ${todo - counts.SELL} other` : ''}`
      : todo
        ? Object.entries(counts)
            .filter(([k]) => k !== 'HOLD')
            .map(([k, n]) => `${n} ${k.toLowerCase()}`)
            .join(' · ')
        : open.length
          ? 'all trades on hold'
          : 'no open trades';
    $('mtTiles').innerHTML = `
      <div class="t-${needCls}"><span>Action needed</span><b class="${needCls}">${todo}</b><span>${needTxt}</span></div>
      <div><span>Open profit / loss</span><b class="${spent ? 'g' + gPL(openPL / spent) : ''}">${spent ? (openPL >= 0 ? '+' : '−') + usd(Math.abs(openPL)) : '—'}</b><span>${spent ? `${pct(openPL / spent)} · ${usd(spent)} → ${usd(value)}` : '—'}</span></div>
      <div title="Total result if every open trade hits its exit stop. Green: within your risk rule for this many trades."><span>If every stop is hit</span><b class="${anyStop ? (riskSum >= 0 ? 'g1' : 'g4') : ''}">${anyStop ? (riskSum >= 0 ? '+' : '−') + usd(Math.abs(riskSum)) : '—'}</b><span>${
        anyStop
          ? riskSum >= 0
            ? 'profit locked in'
            : (() => {
                const ra = -riskSum / (acct || 1),
                  nOpen = open.filter(x => x.st.stop).length || 1,
                  g = ra <= (riskP / 100) * nOpen * 1.1 ? 1 : ra <= (riskP / 100) * nOpen * 1.5 ? 3 : 4;
                return `<b class="g${g}" style="font-size:13px;font-family:var(--sans)">${(ra * 100).toFixed(1)}% of your ${usd(acct)} account</b>`;
              })()
          : '—'
      }</span></div>
      <div><span>Closed trades</span><b class="${closed.length ? (realised >= 0 ? 'g1' : 'g4') : ''}">${closed.length ? (realised >= 0 ? '+' : '−') + usd(Math.abs(realised)) : '—'}</b><span>${closed.length ? `${closed.length} trade${closed.length === 1 ? '' : 's'} · ${Math.round((wins / closed.length) * 100)}% winners` : 'none yet'}</span></div>`;
    $('mtNudge').hidden = !!trades.length;
    const mc = scan && scan.live && scan.live.closed ? scan.live.closed : [];
    if (closed.length && mc.length) {
      const el = $('mtTiles').lastElementChild;
      if (el)
        el.insertAdjacentHTML(
          'beforeend',
          `<span class="muted" style="font-size:12px">model: ${Math.round((mc.filter(t => t.ret > 0).length / mc.length) * 100)}% winners over ${mc.length}</span>`
        );
    }
    $('mtClosedWrap').hidden = !closed.length;
    $('mtClosed').innerHTML = closed
      .map(t => {
        const r = netOut(t) / t.cost - 1,
          d = Math.max(0, Math.round((Date.parse(t.exitDate) - Date.parse(t.entryDate)) / 864e5)),
          pnl = netOut(t) - t.cost;
        return `<tr><td class="coin l"><b>${esc(t.sym)}</b><span>${date(t.entryDate)} → ${date(t.exitDate)}</span></td><td>${d}d</td><td>${price(t.entryPx)}</td><td>${price(t.exitPx)}</td><td>${usd(t.cost)}</td><td class="h${gPL(r)}">${pct(r)} · ${pnl >= 0 ? '+' : '−'}${usd(Math.abs(pnl))}</td><td><button type="button" class="btn sm warn" data-act="del" data-id="${t.id}">${confirmDel === t.id ? 'Confirm' : 'Delete'}</button></td></tr>`;
      })
      .join('');
  }
  async function initTrades(db, user) {
    const uid = user ? await user.id() : null;
    if (!uid) {
      $('mtOpen').innerHTML = '<div class="empty">Sign in to Claude to track your own trades here.</div>';
      $('mtForm').hidden = true;
      $('mtTiles').hidden = true;
      return;
    }
    tradesRef = db.doc('data/users/' + uid + '/trades').collection('items');
    $('mtDate').value = todayISO();
    tradesRef.onSnapshot(
      q => {
        trades = q.docs.map(d => Object.assign({ id: d.id }, d.data()));
        mtReady = true;
        renderTrades();
      },
      () => {
        $('mtOpen').innerHTML = '<div class="empty">Your trades couldn\'t load. Reload the page to try again.</div>';
      }
    );
    $('mtForm').addEventListener('submit', async e => {
      e.preventDefault();
      const sym = $('mtSym').value.trim().toUpperCase(),
        px = +$('mtPx').value,
        amt = +$('mtAmt').value,
        d = $('mtDate').value;
      if (!sym || !(px > 0) || !(amt > 0) || !d) {
        $('mtMsg').textContent = 'Fill in the coin, date, buy price and amount.';
        return;
      }
      $('mtAdd').disabled = true;
      try {
        const id = 't' + Date.now().toString(36);
        const q = +$('mtQty').value;
        await tradesRef.doc(id).set({
          sym,
          entryDate: d,
          entryPx: px,
          cost: amt,
          qty: q > 0 ? q : null,
          note: $('mtNote').value.trim().slice(0, 120),
          status: 'open',
          createdAt: new Date().toISOString()
        });
        $('mtMsg').textContent = `Added ${sym}.`;
        $('mtSym').value = '';
        $('mtPx').value = '';
        $('mtAmt').value = '';
        $('mtQty').value = '';
        $('mtNote').value = '';
      } catch {
        $('mtMsg').textContent = "Couldn't save the trade. Try again.";
      }
      $('mtAdd').disabled = false;
    });
    document.addEventListener('click', async e => {
      const b = e.target.closest('[data-act]');
      if (!b || !tradesRef) return;
      const id = b.dataset.id,
        act = b.dataset.act;
      if (act === 'stopset') {
        b.disabled = true;
        try {
          await tradesRef.doc(id).update({ myStop: +b.dataset.stop });
        } catch {
          b.disabled = false;
          b.textContent = "Couldn't save, try again";
        }
        return;
      }
      if (act === 'close') {
        closing = closing === id ? null : id;
        confirmDel = null;
        renderTrades();
      } else if (act === 'cancel') {
        closing = null;
        renderTrades();
      } else if (act === 'saveclose') {
        const x = +$('cx-' + id).value,
          d = $('cd-' + id).value;
        if (!(x > 0) || !d) {
          b.textContent = 'Enter the sell price and date';
          return;
        }
        b.disabled = true;
        try {
          await tradesRef.doc(id).update({ status: 'closed', exitPx: x, exitDate: d });
          closing = null;
        } catch {
          b.disabled = false;
          b.textContent = "Couldn't save, try again";
        }
      } else if (act === 'del') {
        if (confirmDel !== id) {
          confirmDel = id;
          renderTrades();
          return;
        }
        try {
          await tradesRef.doc(id).delete();
        } catch {
          $('mtMsg').textContent = "Couldn't delete the trade. Try again.";
        }
        confirmDel = null;
      }
    });
    $('picks').addEventListener('click', e => {
      const b = e.target.closest('.track');
      if (!b) return;
      $('mtSym').value = b.dataset.sym;
      $('mtPx').value = b.dataset.px;
      $('mtAmt').value = b.dataset.amt > 0 ? b.dataset.amt : '';
      $('mtDate').value = todayISO();
      $('mtMsg').textContent =
        'Check the price and amount match what you actually paid on Binance, then tap Add trade.';
      $('mtForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('mtPx').focus();
    });
  }

  function renderST(z) {
    const big = v => (v >= 1e6 ? '$' + (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M' : usd(v));
    if (!z || !z.starts || !z.rows) {
      $('stBody').innerHTML = '<div class="empty">No backtest yet.</div>';
      return;
    }
    const cell = v =>
      v ? `<td>${big(v[0])}<div class="muted" style="font-size:11px">worst fall ${v[1]}%</div></td>` : '<td>—</td>';
    $('stBody').innerHTML = `<div class="tbl"><table>
      <thead><tr><th class="l nosort">$1,000 started in…</th>${z.starts.map(x => `<th class="nosort">${esc(x.label)}</th>`).join('')}</tr></thead>
      <tbody>${z.rows.map(r => `<tr${r.inUse ? ' class="hl"' : ''}><td class="ph l">${esc(r.label)}<small>${esc(r.desc || '')}</small></td>${z.starts.map(x => cell(r[x.key])).join('')}</tr>`).join('')}</tbody></table></div>
      ${(z.tested || []).length ? `<div class="card" style="margin-top:12px"><h2 style="font-size:17px">What was tested</h2><div class="tested">${z.tested.map(t => `<div><span class="pill ${t.result === 'kept' ? 'p-buy' : 'p-out'}">${t.result === 'kept' ? 'Kept' : 'Dropped'}</span><span>${esc(t.name)}</span><span class="why">${esc(t.why)}</span></div>`).join('')}</div></div>` : ''}`;
    $('stNote').textContent = z.note || '';
  }

  // Bot dry run: the auto-trader's exact protocol on paper, compared with the model at the bot's settings (1% risk, Earn stages).
  function renderBot(B, L) {
    const el = $('bot');
    if (!el) return;
    if (!B || B.error || !B.eq || !B.eq.length) {
      el.hidden = true;
      return;
    }
    const worst = a => {
      let p = 0,
        d = 0;
      a.forEach(v => {
        p = Math.max(p, v);
        d = Math.min(d, v / p - 1);
      });
      return d;
    };
    const last = a => a[a.length - 1],
      ref = L.botModel && L.botModel.length ? L.botModel : L.eq,
      gap = last(B.eq) / last(ref) - 1,
      g = Math.abs(gap) <= 0.01 ? 1 : Math.abs(gap) <= 0.03 ? 3 : 4;
    const ord = (B.orders || []).length
      ? `<ul>${B.orders.map(o => `<li>${esc(o.order)} · ${Math.round((o.share || 0) * 100)}% of the account${o.stop ? ` · then a stop-loss at ${price(o.stop)}` : ''}</li>`).join('')}</ul>`
      : '<span class="fine">No orders: it would do nothing at tomorrow\'s open.</span>';
    const fills = (B.fills || []).slice(-8).reverse();
    el.hidden = false;
    el.innerHTML = `<div class="hd"><b>🤖 Bot dry run</b><span>Paper only: no real orders. Starts with ${usd(B.start || 1000)} on 1 Oct and trades by the Binance bot's rules and settings: ${Math.round((B.risk || 0.01) * 100)}% risk per pick, at most 3 buys a day, fills at the next open, the 5% core band, and the Binance safety stop-loss. Waiting USDT earns no interest.</span></div>
      <div class="row"><div><small>Dry-run account</small><b class="g${g}">${usd(last(B.eq))}</b><span class="fine">model at bot settings ${usd(last(ref))} (${pct(gap, 1)})</span></div>
        ${(L.botOld || []).length ? `<div><small>Same bot, old v1.4 rules</small><b>${usd(last(L.botOld))}</b><span class="fine">worst fall ${pct(worst(L.botOld), 0)} · new rules ${pct(worst(B.eq), 0)}</span></div>` : ''}
        <div><small>Orders filled</small><b>${(B.fills || []).length}</b><span class="fine">last 30 kept</span></div>
        <div><small>Avg slippage</small><b>${B.avgSlip == null ? '—' : (B.avgSlip * 100).toFixed(2) + '%'}</b><span class="fine">open vs signal close</span></div></div>
      ${B.cash ? `<span class="fine">Where the money sits: ${usd(B.cash.btc)} Bitcoin core · ${usd(B.cash.usdt)} USDT ready${(B.open || []).length ? ` · ${B.open.length} pick${B.open.length === 1 ? '' : 's'}` : ''}</span>` : ''}
      <div><b style="font-size:14px">At tomorrow's open it would:</b>${ord}</div>
      ${fills.length ? `<div class="tbl"><table><thead><tr><th class="l nosort">Recent fills</th><th class="nosort">Date</th><th class="nosort">Signal price</th><th class="nosort">Filled</th><th class="nosort">Slippage</th></tr></thead><tbody>${fills.map(f => `<tr><td class="l">${esc(f.order)}</td><td>${date(f.date)}</td><td>${price(f.ref)}</td><td>${price(f.fill)}</td><td class="${Math.abs(f.slip || 0) <= 0.005 ? 'g1' : Math.abs(f.slip || 0) <= 0.02 ? 'g3' : 'g4'}">${pct(f.slip, 2)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <span class="fine">Green = the dry run keeps within 1% of the model at the bot's settings. After 2–3 months this shows whether a bot trading for real would match the results, before any money is automated.</span>`;
  }
  function renderLive(L) {
    if (!L || L.error || !L.eq || !L.eq.length) {
      $('lvCheck').hidden = true;
      $('lvMonthsWrap').hidden = true;
      $('lvTiles').innerHTML =
        `<div><span class="k">${L && L.error ? "The live record couldn't be worked out in this scan." : 'The live record starts with the next scan.'}</span></div>`;
      $('lvChart').hidden = true;
      $('lvTradesWrap').hidden = true;
      return;
    }
    const last = a => a[a.length - 1],
      f = v => usd(v),
      r = v => v / 1000 - 1;
    const pz = last(L.eq),
      bh = last(L.btc),
      co = last(L.core),
      nr = last(L.noRS);
    const gR = v => (v >= 0.05 ? 1 : v >= 0 ? 2 : v >= -0.05 ? 3 : 4);
    const tile = (lab, col, v, note) =>
      `<div><span class="k">${col ? `<i style="background:var(${col})"></i>` : ''}${lab}</span><b class="g${gR(r(v))}">${f(v)}</b><span class="s g${gR(r(v))}">${pct(r(v))}${note ? ` <span class="muted">· ${note}</span>` : ''}</span></div>`;
    renderBot(L.bot, L);
    $('lvSub').textContent =
      `A model $1,000 following the rules from ${date(L.start)} · ${L.days.length} day${L.days.length === 1 ? '' : 's'} so far · now ${L.inBtc ? 'idle money in Bitcoin' : 'idle money in cash'}`;
    $('lvTiles').innerHTML =
      tile(
        'Pay Zone v1.5',
        '--lv1',
        pz,
        (L.open || []).length ? `${L.open.length} open pick${L.open.length === 1 ? '' : 's'}` : 'no open picks'
      ) +
      tile('Bitcoin core only', '--lv2', co, 'no coin picks') +
      tile('Buy and hold Bitcoin', '--lv3', bh, '') +
      tile('Without beat-Bitcoin filter', '', nr, 'shadow test');
    // chart
    const n = L.eq.length;
    $('lvChart').hidden = n < 2;
    if (n >= 2) {
      const svg = $('lvSvg'),
        W = svg.clientWidth || 600,
        H = 220,
        pl = 52,
        pr = 64,
        pt = 10,
        pb = 26;
      const ser = [
        ['Pay Zone', '--lv1', L.eq],
        ['Bitcoin core', '--lv2', L.core],
        ['Bitcoin', '--lv3', L.btc]
      ];
      let lo = 1000,
        hi = 1000;
      ser.forEach(([, , a]) =>
        a.forEach(v => {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        })
      );
      const padv = (hi - lo) * 0.12 || 20;
      lo -= padv;
      hi += padv;
      const X = i => pl + (W - pl - pr) * (i / (n - 1)),
        Y = v => pt + (H - pt - pb) * (1 - (v - lo) / (hi - lo));
      const ticks = [lo + (hi - lo) * 0.1, (lo + hi) / 2, hi - (hi - lo) * 0.1]
        .filter(v => Math.abs(v - 1000) > (hi - lo) * 0.12)
        .concat([1000])
        .sort((a, b) => a - b);
      const lab = i => date(L.days[i]).replace(/ \d{4}$/, '');
      let g = ticks
        .map(
          v =>
            `<line x1="${pl}" x2="${W - pr}" y1="${Y(v)}" y2="${Y(v)}" ${v === 1000 ? 'stroke-dasharray="4 4" stroke="var(--rule)"' : 'stroke="var(--grid)"'}/><text x="${pl - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="var(--ink-3)" font-family="var(--mono)">${usd(v)}</text>`
        )
        .join('');
      g += [0, Math.floor((n - 1) / 2), n - 1]
        .filter((v, i, a) => a.indexOf(v) === i)
        .map(
          i =>
            `<text x="${X(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}" font-size="11" fill="var(--ink-3)">${lab(i)}</text>`
        )
        .join('');
      const ends = ser.map(([nm, c, a]) => ({ nm, c, y: Y(last(a)) })).sort((a, b) => a.y - b.y);
      for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 14) ends[k].y = ends[k - 1].y + 14;
      g += ser
        .slice()
        .reverse()
        .map(
          ([nm, c, a]) =>
            `<path d="${a.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ')}" fill="none" stroke="var(${c})" stroke-width="${nm === 'Pay Zone' ? 2.5 : 2}" stroke-linejoin="round" stroke-linecap="round"/>`
        )
        .join('');
      g += ends
        .map(e => `<text x="${W - pr + 8}" y="${e.y + 4}" font-size="11.5" fill="var(--ink-2)">${e.nm}</text>`)
        .join('');
      g +=
        `<line id="lvX" y1="${pt}" y2="${H - pb}" stroke="var(--ink-3)" stroke-width="1" visibility="hidden"/>` +
        ser
          .map(
            ([, c], k) =>
              `<circle id="lvD${k}" r="4" fill="var(${c})" stroke="var(--surface)" stroke-width="2" visibility="hidden"/>`
          )
          .join('');
      g += `<rect x="${pl}" y="${pt}" width="${W - pl - pr}" height="${H - pt - pb}" fill="transparent" id="lvHit"/>`;
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      svg.innerHTML = g;
      const hit = $('lvHit'),
        tip = $('lvTip');
      const show = ev => {
        const b = svg.getBoundingClientRect(),
          px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - b.left,
          i = Math.max(0, Math.min(n - 1, Math.round((((px * W) / b.width - pl) / (W - pl - pr)) * (n - 1))));
        $('lvX').setAttribute('x1', X(i));
        $('lvX').setAttribute('x2', X(i));
        $('lvX').setAttribute('visibility', 'visible');
        ser.forEach(([, , a], k) => {
          const d = $('lvD' + k);
          d.setAttribute('cx', X(i));
          d.setAttribute('cy', Y(a[i]));
          d.setAttribute('visibility', 'visible');
        });
        tip.innerHTML =
          `<div class="muted" style="margin-bottom:3px">${date(L.days[i])}</div>` +
          ser.map(([nm, c, a]) => `<div><i style="background:var(${c})"></i>${nm} <b>${usd(a[i])}</b></div>`).join('');
        tip.style.display = 'block';
        const tx = (X(i) * b.width) / W;
        tip.style.left = Math.min(b.width - tip.offsetWidth, Math.max(0, tx + 14)) + 'px';
        tip.style.top = '8px';
      };
      const hide = () => {
        tip.style.display = 'none';
        $('lvX').setAttribute('visibility', 'hidden');
        ser.forEach((_, k) => $('lvD' + k).setAttribute('visibility', 'hidden'));
      };
      hit.addEventListener('mousemove', show);
      hit.addEventListener('touchstart', show, { passive: true });
      hit.addEventListener('touchmove', show, { passive: true });
      hit.addEventListener('mouseleave', hide);
    }
    // live vs backtest check
    const cl = L.closed || [],
      nC = cl.length,
      bt = (scan.stats && scan.stats.all) || {};
    const lw = nC ? cl.filter(t => t.ret > 0).length / nC : null,
      la = nC ? cl.reduce((s, t) => s + t.ret, 0) / nC : null;
    const early = nC < 10,
      cmp = (v, ref, tol) => (v == null || ref == null ? 0 : v >= ref - tol ? 1 : v >= ref - 2 * tol ? 3 : 4);
    const gw = early ? 0 : cmp(lw, bt.win, 0.1),
      ga = early ? 0 : cmp(la, bt.avgRet, 0.05);
    $('lvCheck').hidden = false;
    $('lvCheck').innerHTML =
      `<div class="hd"><b>Live vs backtest.</b> ${early ? `Too early to judge: ${nC} closed model trade${nC === 1 ? '' : 's'} so far; this check becomes meaningful after about 10.` : gw >= 4 || ga >= 4 ? 'Live results are well below the backtest. Time to review the rules.' : gw === 3 || ga === 3 ? 'Live results are a little below the backtest. Keep watching.' : 'Live results are in line with the backtest.'}</div>
      <div><span class="k">Closed model trades</span><b>${nC}</b><small>${(L.open || []).length} still open</small></div>
      <div><span class="k">Win rate</span><b class="${gw ? 'g' + gw : ''}">${lw == null ? '—' : Math.round(lw * 100) + '%'}</b><small>backtest ${bt.win != null ? Math.round(bt.win * 100) + '%' : '—'}</small></div>
      <div><span class="k">Average trade</span><b class="${ga ? 'g' + ga : ''}">${la == null ? '—' : pct(la)}</b><small>backtest ${bt.avgRet != null ? pct(bt.avgRet) : '—'}</small></div>`;
    const months = [];
    let base = { eq: 1000, core: 1000, btc: 1000 };
    L.days.forEach((d, i) => {
      const m = d.slice(0, 7);
      let r = months[months.length - 1];
      if (!r || r.m !== m) {
        if (r) base = { eq: r.eq, core: r.core, btc: r.btc };
        r = { m, b: base };
        months.push(r);
      }
      r.eq = L.eq[i];
      r.core = L.core[i];
      r.btc = L.btc[i];
    });
    $('lvMonthsWrap').hidden = !months.length;
    $('lvMonths').innerHTML = months
      .slice()
      .reverse()
      .map(r => {
        const pz = r.eq / r.b.eq - 1,
          co = r.core / r.b.core - 1,
          bc = r.btc / r.b.btc - 1,
          add = pz - co;
        const ga2 = Math.abs(add) < 0.0025 ? 0 : add > 0 ? 1 : 4,
          nm = new Date(r.m + '-01T00:00:00Z').toLocaleDateString('en-AU', {
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC'
          });
        return `<tr><td class="l">${nm}${r.m === L.days[L.days.length - 1].slice(0, 7) ? ' <span class="muted">(so far)</span>' : ''}</td><td class="${cls(pz)}">${pct(pz)}</td><td class="${cls(co)}">${pct(co)}</td><td class="${cls(bc)}">${pct(bc)}</td><td class="${ga2 ? 'h' + ga2 : ''}">${ga2 ? (add > 0 ? '+' : '−') + Math.abs(add * 100).toFixed(1) + ' pts' : 'none'}</td></tr>`;
      })
      .join('');
    const rowsT = [...(L.open || []).map(t => ({ ...t, open: true })), ...(L.closed || []).slice().reverse()].slice(
      0,
      12
    );
    $('lvTradesWrap').hidden = !rowsT.length;
    $('lvTrades').innerHTML = rowsT
      .map(
        t =>
          `<tr><td class="coin l"><b>${esc(t.sym)}</b>${t.open ? '<span class="pill p-in" style="margin-left:6px">open</span>' : ''}</td><td>${date(t.in)}</td><td>${t.open ? '—' : date(t.out)}</td><td class="h${gR(t.ret)}">${pct(t.ret)} · ${t.usd >= 0 ? '+' : '−'}${usd(Math.abs(t.usd))}</td></tr>`
      )
      .join('');
  }
  window.addEventListener('resize', () => {
    if (scan && scan.live) renderLive(scan.live);
  });

  function renderLog(docs) {
    if (!docs.length) {
      $('log').innerHTML = '<p class="muted">No history yet.</p>';
      return;
    }
    $('log').innerHTML = docs
      .map(
        d =>
          `<div><span class="d">${date(d.date)}</span><span>${(d.buys || []).length ? `<span class="b">Buy ${d.buys.map(esc).join(', ')}</span>` : ''}${(d.buys || []).length && (d.sells || []).length ? ' · ' : ''}${(d.sells || []).length ? `<span class="s">Sell ${d.sells.map(esc).join(', ')}</span>` : ''}${!(d.buys || []).length && !(d.sells || []).length ? '<span class="muted">No signals</span>' : ''}</span><span class="d">${d.up}/${d.n} up</span></div>`
      )
      .join('');
  }

  renderHead();
  (async () => {
    const db = await claude.use('db');
    if (!db) {
      $('picks').innerHTML =
        '<div class="empty">The scan data can\'t load in this view. Open the page on claude.ai while signed in.</div>';
      return;
    }
    db.doc('scan/latest').onSnapshot(
      s => {
        if (!s.exists) {
          $('picks').innerHTML = '<div class="empty">No scan yet. The first daily scan will fill this page.</div>';
          return;
        }
        scan = s.data();
        renderHealth();
        renderSummary();
        renderPicks();
        render();
        renderTrades();
        renderLive(scan.live);
      },
      () => {
        $('picks').innerHTML = '<div class="empty">The scan data couldn\'t load. Reload the page to try again.</div>';
      }
    );
    if (window.PZ_ENV === 'github')
      db.doc('health/latest').onSnapshot(
        s => {
          if (s.exists) {
            healthDoc = s.data();
            renderHealth();
          }
        },
        () => {}
      );
    db.doc('backtest/strategy').onSnapshot(
      s => {
        if (s.exists) renderST(s.data());
        else $('stBody').innerHTML = '<div class="empty">No backtest yet.</div>';
      },
      () => {}
    );
    db.collection('history')
      .orderBy('date', 'desc')
      .limit(30)
      .onSnapshot(
        s => renderLog(s.docs.map(d => d.data())),
        () => {}
      );
    const user = await claude.use('user');
    initTrades(db, user);
  })();
})();

// ===== Trade backup (download / restore / copy for Telegram alerts), tax export, and the stress test =====
(() => {
  const $ = id => document.getElementById(id);
  const dt = s =>
    s ? new Date(s).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const T = window.PZ_TRADES; // GitHub page only: trades kept in this browser
  if (T) {
    const ls = {
      get: k => {
        try {
          return localStorage.getItem(k);
        } catch {
          return null;
        }
      },
      set: (k, v) => {
        try {
          localStorage.setItem(k, v);
        } catch {}
      }
    };
    const msg = t => {
      $('bkMsg').textContent = t;
    };
    function status() {
      const o = T.load(),
        n = Object.keys(o).length,
        open = Object.values(o).filter(t => t.status !== 'closed').length;
      const bk = ls.get(T.KEY + '-backup'),
        ch = ls.get(T.KEY + '-changed'),
        tg = ls.get(T.KEY + '-tg');
      let k = '',
        txt;
      if (!n) txt = 'No trades on this device yet. Moving to a new phone or browser? Restore your backup file here.';
      else if (!bk) {
        k = 'k4';
        txt = `<b class="g4">Not backed up.</b> If this browser's data is cleared, ${n === 1 ? 'your trade is' : `your ${n} trades are`} gone. Download a backup.`;
      } else if (ch && ch > bk) {
        k = 'k3';
        txt = `<b class="g3">Changed since your last backup</b> (${dt(bk)}). Download a new one.`;
      } else {
        k = 'k1';
        txt = `<b class="g1">Backed up</b> ${dt(bk)}.`;
      }
      if (open && (!tg || (ch && ch > tg)))
        txt += ` <span class="g3">Telegram trade alerts are out of date: tap “Copy for Telegram alerts”.</span>`;
      $('bk').className = 'backup ' + k;
      $('bkStatus').innerHTML = txt;
      $('bk').hidden = false;
    }
    window.PZ_BACKUP = status;
    $('bkSave').addEventListener('click', () => {
      const o = T.load(),
        day = new Date().toISOString().slice(0, 10);
      const blob = new Blob(
        [JSON.stringify({ app: 'payzone', version: 1, saved: new Date().toISOString(), trades: o }, null, 1)],
        { type: 'application/json' }
      );
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `payzone-trades-${day}.json`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 1000);
      ls.set(T.KEY + '-backup', new Date().toISOString());
      status();
      msg(`Saved payzone-trades-${day}.json. Keep it somewhere safe, such as iCloud Drive or email it to yourself.`);
    });
    $('bkFile').addEventListener('change', async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const j = JSON.parse(await f.text()),
          inc = j && j.app === 'payzone' ? j.trades : j;
        if (!inc || typeof inc !== 'object' || Array.isArray(inc)) throw new Error('format');
        const o = T.load();
        let add = 0,
          same = 0;
        Object.entries(inc).forEach(([id, t]) => {
          if (
            !/^[\w-]{1,40}$/.test(id) ||
            !t ||
            typeof t.sym !== 'string' ||
            !(+t.entryPx > 0) ||
            !(+t.cost > 0) ||
            !/^\d{4}-\d\d-\d\d$/.test(t.entryDate || '')
          )
            return;
          if (o[id]) {
            same++;
            return;
          }
          o[id] = t;
          add++;
        });
        if (!T.save(o)) throw new Error('storage');
        T.emit();
        ls.set(T.KEY + '-backup', new Date().toISOString());
        status();
        msg(`Restored ${add} trade${add === 1 ? '' : 's'}${same ? ` (${same} already here, left as they were)` : ''}.`);
      } catch {
        msg("That file isn't a Pay Zone backup. Choose the payzone-trades-….json file you downloaded.");
      }
    });
    $('bkTg').addEventListener('click', async () => {
      const open = Object.values(T.load())
        .filter(t => t.status !== 'closed')
        .map(t => Object.assign({ s: t.sym, d: t.entryDate, p: +t.entryPx }, t.myStop > 0 ? { st: +t.myStop } : {}));
      const text = JSON.stringify(open);
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {}
      const old = $('bk').querySelector('textarea');
      if (old) old.remove();
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.readOnly = true;
        $('bk').appendChild(ta);
        ta.select();
      }
      ls.set(T.KEY + '-tg', new Date().toISOString());
      status();
      msg(
        `${ok ? 'Copied' : 'Copy the text below'} (${open.length} open trade${open.length === 1 ? '' : 's'}). On GitHub: Settings → Secrets and variables → Actions → MY_TRADES → update, paste, save. Do it after each buy, sell or stop change.`
      );
    });
    status();
    // closed trades as a spreadsheet for tax records (amounts in US dollars / USDT, after Binance's 0.1% fee each way)
    $('bkCsv').addEventListener('click', () => {
      const FEE = 0.001,
        q = v => {
          const x = String(v ?? '');
          return /[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
        };
      const rows = Object.values(T.load())
        .filter(t => t.status === 'closed' && t.exitPx > 0)
        .sort((a, b) => (a.exitDate < b.exitDate ? -1 : 1))
        .map(t => {
          const qty = t.qty > 0 ? t.qty : (t.cost * (1 - FEE)) / t.entryPx,
            proceeds = qty * t.exitPx * (1 - FEE);
          const days = Math.round((Date.parse(t.exitDate) - Date.parse(t.entryDate)) / 864e5);
          const year = new Date(Date.parse(t.entryDate));
          year.setUTCFullYear(year.getUTCFullYear() + 1);
          return [
            t.sym,
            t.entryDate,
            t.entryPx,
            (+t.cost).toFixed(2),
            +qty.toPrecision(8),
            t.qty > 0 ? 'yes' : 'estimated',
            t.exitDate,
            t.exitPx,
            proceeds.toFixed(2),
            (proceeds - t.cost).toFixed(2),
            days,
            Date.parse(t.exitDate) > year.getTime() ? 'yes' : 'no',
            t.note || ''
          ];
        });
      const head = [
        'Coin',
        'Date bought',
        'Buy price (USD)',
        'Amount spent (USD)',
        'Coins',
        'Coins exact',
        'Date sold',
        'Sell price (USD)',
        'Proceeds after fees (USD)',
        'Profit or loss (USD)',
        'Days held',
        'Held over 12 months',
        'Note'
      ];
      const csv = [head, ...rows].map(r => r.map(q).join(',')).join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      a.download = `payzone-closed-trades-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 1000);
    });
  }

  // ---------- stress test ----------
  const pc = (v, d = 0) => pct(v, d);
  const hRet = v => (v == null ? '' : v >= 0.5 ? 'h1' : v >= 0 ? 'h2' : v >= -0.2 ? 'h3' : 'h4');
  const hAdd = v => (v == null ? '' : v >= 0.1 ? 'h1' : v > 0 ? 'h2' : v > -0.1 ? 'h3' : 'h4');
  const hDD = v => (v == null ? '' : v > -0.35 ? 'h1' : v > -0.5 ? 'h3' : 'h4');
  function chart(cv, note = '$1,000 from Jan 2019, log scale', first = 'Pay Zone') {
    const S = [
      ['v11', 'var(--lv1)', first],
      ['core', 'var(--lv2)', 'Bitcoin core only'],
      ['btc', 'var(--lv3)', 'Bitcoin']
    ];
    const all = S.flatMap(([k]) => (cv[k] || []).map(x => x[1])).filter(v => v > 0);
    if (!all.length) return '';
    const lo = Math.log(Math.min(...all)),
      hi = Math.log(Math.max(...all)),
      n = cv.v11.length,
      W = 600,
      H = 200;
    const X = i => 40 + (i / Math.max(1, n - 1)) * (W - 50),
      Y = v => 10 + ((hi - Math.log(Math.max(v, 1))) / Math.max(1e-9, hi - lo)) * (H - 30);
    const ticks = [100, 300, 1000, 3000, 10000, 30000, 100000, 300000].filter(
      v => Math.log(v) >= lo - 0.2 && Math.log(v) <= hi + 0.2
    );
    const yrs = cv.v11.map((x, i) => [x[0], i]).filter(([d]) => d.endsWith('-01-01'));
    return `<div class="lv-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(first)}: ${esc(note)}">
      ${ticks.map(v => `<line x1="40" x2="${W - 10}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="36" y="${Y(v) + 4}" text-anchor="end" font-size="10" fill="var(--ink-3)">${v >= 1000 ? '$' + v / 1000 + 'k' : '$' + v}</text>`).join('')}
      ${yrs.map(([d, i]) => `<text x="${X(i)}" y="${H - 4}" text-anchor="middle" font-size="10" fill="var(--ink-3)">${d.slice(0, 4)}</text>`).join('')}
      ${S.map(([k, col]) => `<polyline fill="none" stroke="${col}" stroke-width="${k === 'v11' ? 2.4 : 1.6}" points="${(cv[k] || []).map((x, i) => X(i).toFixed(1) + ',' + Y(x[1]).toFixed(1)).join(' ')}"/>`).join('')}
    </svg><div class="key" style="padding:2px 0 6px">${S.map(([, col, l]) => `<span class="sw"><i style="background:${col}"></i>${l}</span>`).join('')}<span class="fine">${esc(note)}</span></div></div>`;
  }
  function render(r) {
    const v = r.verdict,
      m19 = r.main.s2019,
      m22 = r.main.s2022,
      wf = r.wf;
    const t = (cls, k, b, s) => `<div class="${cls}"><span class="k">${k}</span><b>${b}</b><small>${s}</small></div>`;
    const yr = v.fullYears ? v.picksWon / v.fullYears : 0;
    const wfCls = wf.v11.b > wf.core.b ? 't1' : wf.v11.b > wf.core.b * 0.9 ? 't3' : 't4';
    const tiles = `<div class="rb-tiles">
      ${t(yr >= 0.6 ? 't1' : yr >= 0.4 ? 't3' : 't4', 'Coin picks added value', `${v.picksWon} of ${v.fullYears} years`, 'Full years where Pay Zone beat “Bitcoin core only”')}
      ${t(v.beatBoth >= 7 ? 't1' : v.beatBoth >= 4 ? 't3' : 't4', 'Nearby settings that also work', `${v.beatBoth} of ${v.cells}`, 'Beat the Bitcoin core from both 2019 and 2022. Many = robust, few = lucky tuning')}
      ${t(wfCls, 'Untouched years (2023 → now)', usd(wf.v11.b), `Pay Zone vs ${usd(wf.core.b)} Bitcoin core only. Best setting chosen on 2019–22 (${wf.tuned.entryN}-day breakout, ${wf.tuned.atrM}× stop) made ${usd(wf.tuned.b)}`)}
      ${t(hDD(m19.v11.dd).replace('h', 't'), 'Worst fall since 2019', pc(m19.v11.dd), `Bitcoin core only ${pc(m19.core.dd)} · Bitcoin ${pc(m19.btc.dd)}`)}
    </div>`;
    const row = (l, a, b, ref) =>
      `<tr><td class="l ph">${l}</td><td>${usd(a.final)}</td><td class="${hDD(a.dd)}">${pc(a.dd)}</td><td>${usd(b.final)}</td><td class="${hDD(b.dd)}">${pc(b.dd)}</td><td>${a.trades ? `${a.trades} · ${Math.round(a.win * 100)}% won` : '—'}</td><td class="muted">${ref ? usd(ref.s2019) + ' / ' + usd(ref.s2022) : ''}</td></tr>`;
    const main = `<div class="tbl"><table><thead><tr><th class="l nosort">$1,000 invested</th><th class="nosort">From 2019</th><th class="nosort">Worst fall</th><th class="nosort">From 2022</th><th class="nosort">Worst fall</th><th class="nosort">Trades since 2019</th><th class="nosort">Oct 2026 table</th></tr></thead><tbody>
      ${row(esc(r.rules || 'Pay Zone'), m19.v11, m22.v11, r.ref && r.ref.v11)}${row('Bitcoin core only', m19.core, m22.core, r.ref && r.ref.core)}${row('Without the beat-Bitcoin filter', m19.noRS, m22.noRS)}${row('Buy and hold Bitcoin', m19.btc, m22.btc)}</tbody></table></div>`;
    const years = `<div class="tbl"><table><thead><tr><th class="l nosort">Year</th><th class="nosort">Pay Zone</th><th class="nosort">Bitcoin core only</th><th class="nosort">Bitcoin</th><th class="nosort">Picks added</th></tr></thead><tbody>
      ${r.years.map(y => `<tr><td class="l">${y.y}${y.partial ? ' <span class="muted">to date</span>' : ''}</td><td class="${hRet(y.v11)}">${pc(y.v11)}</td><td class="${hRet(y.core)}">${pc(y.core)}</td><td class="${hRet(y.btc)}">${pc(y.btc)}</td><td class="${hAdd(y.added)}">${pc(y.added)}</td></tr>`).join('')}</tbody></table></div>`;
    const g = r.grid,
      cell = (e, s) => g.cells.find(c => c.entryN === e && c.atrM === s);
    const gc = c => {
      const q = Math.min(c.s2019 / g.core.s2019, c.s2022 / g.core.s2022);
      return q >= 1.5 ? 'h1' : q >= 1 ? 'h2' : q >= 0.8 ? 'h3' : 'h4';
    };
    const grid = `<div class="tbl rb-grid"><table><thead><tr><th class="l nosort">Trailing stop ↓ · Breakout →</th>${g.entry.map(e => `<th class="nosort">${e}-day</th>`).join('')}</tr></thead><tbody>
      ${g.stop
        .map(
          s =>
            `<tr><td class="l">${s} × ATR</td>${g.entry
              .map(e => {
                const c = cell(e, s);
                return `<td class="${gc(c)}${c.v11 ? ' on' : ''}">${usd(c.s2019)} / ${usd(c.s2022)}<small>worst fall ${pc(c.dd2019)}${c.v11 ? ' · our rules' : ''}</small></td>`;
              })
              .join('')}</tr>`
        )
        .join('')}
      <tr><td class="l muted">Bitcoin core only</td><td colspan="${g.entry.length}" class="muted">${usd(g.core.s2019)} / ${usd(g.core.s2022)}</td></tr></tbody></table></div>`;
    const sizing = `<div class="tbl"><table><thead><tr><th class="l nosort">Risk per trade · max picks</th><th class="nosort">From 2019</th><th class="nosort">Worst fall</th><th class="nosort">From 2022</th><th class="nosort">Worst fall</th></tr></thead><tbody>
      ${r.sizing.map(x => `<tr class="${x.v11 ? 'hl' : ''}"><td class="l">${(x.risk * 100).toFixed(1)}% · ${x.maxPicks} picks${x.v11 ? ' (our rules)' : ''}</td><td>${usd(x.s2019)}</td><td class="${hDD(x.dd2019)}">${pc(x.dd2019)}</td><td>${usd(x.s2022)}</td><td class="${hDD(x.dd2022)}">${pc(x.dd2022)}</td></tr>`).join('')}</tbody></table></div>`;
    // the bot dry run over history: the exact Binance bot rules (engine/botsim.js) from four start dates
    const bh = r.botHist || [],
      vsCore = x => {
        const q = x.bot.final / x.core.final;
        return q >= 1.1 ? 'h1' : q >= 1 ? 'h2' : q >= 0.9 ? 'h3' : 'h4';
      };
    const botBlock = bh.length
      ? `<h3 style="font-family:var(--display);font-size:17px;margin:6px 0 0">Bot dry run since 2018 <span class="fine">the Binance bot's exact rules, colour vs Bitcoin core only</span></h3>
      <div class="tbl"><table><thead><tr><th class="l nosort">${usd(bh[0].start || 1000)} from</th><th class="nosort">Bot${bh[0].old ? ' now (v1.5)' : ''}</th><th class="nosort">Worst fall</th>${bh[0].old ? '<th class="nosort">Bot before (v1.4)</th><th class="nosort">Worst fall</th>' : ''}<th class="nosort">Bitcoin core only</th><th class="nosort">Worst fall</th><th class="nosort">Bitcoin</th><th class="nosort">Worst fall</th><th class="nosort">Picks · won · safety stops</th></tr></thead><tbody>
      ${bh.map(x => `<tr><td class="l">${esc(x.label)}</td><td class="${vsCore(x)}"><b>${usd(x.bot.final)}</b></td><td class="${hDD(x.bot.dd)}">${pc(x.bot.dd)}</td>${x.old ? `<td>${usd(x.old.final)}</td><td class="${hDD(x.old.dd)}">${pc(x.old.dd)}</td>` : ''}<td>${usd(x.core.final)}</td><td class="${hDD(x.core.dd)}">${pc(x.core.dd)}</td><td>${usd(x.btc.final)}</td><td class="${hDD(x.btc.dd)}">${pc(x.btc.dd)}</td><td>${x.bot.trades ? `${x.bot.trades} · ${Math.round(x.bot.win * 100)}% won · ${x.bot.safety}` : '—'}</td></tr>`).join('')}</tbody></table></div>
      ${chart({ v11: bh[0].botCurve, core: bh[0].coreCurve, btc: bh[0].btcCurve }, `${usd(bh[0].start || 1000)} from Feb 2018, log scale`, 'Bot dry run')}
      <div class="tbl"><table><thead><tr><th class="l nosort">From Feb 2018</th>${Object.keys(bh[0].bot.years)
        .map(y => `<th class="nosort">${y}</th>`)
        .join('')}</tr></thead><tbody>
      <tr><td class="l">Bot, each year</td>${Object.values(bh[0].bot.years)
        .map(v => `<td class="${hRet(v)}">${pc(v)}</td>`)
        .join('')}</tr>${
        bh[0].old
          ? `<tr><td class="l">Old v1.4 bot</td>${Object.values(bh[0].old.years)
              .map(v => `<td class="${hRet(v)}">${pc(v)}</td>`)
              .join('')}</tr>`
          : ''
      }</tbody></table></div>
      ${
        (r.botGap || []).length
          ? `<div class="tbl"><table><thead><tr><th class="l nosort">What each bot rule costs ($1,000)</th><th class="nosort">From 2019</th><th class="nosort">Worst fall</th><th class="nosort">From 2022</th><th class="nosort">Worst fall</th></tr></thead><tbody>
      ${r.botGap
        .map((x, k) => {
          const c =
            k === 0 || x.model
              ? ''
              : x.s2019 > r.botGap[0].s2019 * 1.02
                ? 'h3'
                : x.s2019 < r.botGap[0].s2019 * 0.98
                  ? 'h1'
                  : 'h2';
          return `<tr class="${k === 0 ? 'hl' : ''}"><td class="l${x.model ? ' muted' : ''}">${esc(x.label)}</td><td class="${c}">${usd(x.s2019)}</td><td class="${hDD(x.dd2019)}">${pc(x.dd2019)}</td><td>${usd(x.s2022)}</td><td class="${hDD(x.dd2022)}">${pc(x.dd2022)}</td></tr>`;
        })
        .join('')}</tbody></table></div>
      <p class="fine">Each row switches one bot rule off. Amber = the bot would have made more without that rule (it costs money in this test); green = the rule paid for itself. The rules are there for safety and bad data, not only for profit.</p>`
          : ''
      }
      ${
        (r.botSizes || []).length
          ? `<div class="tbl"><table><thead><tr><th class="l nosort">Account size</th><th class="nosort">Bot now</th><th class="nosort">Worst fall</th><th class="nosort">Model</th></tr></thead><tbody>
      ${r.botSizes.map(x => `<tr><td class="l">${usd(x.start)} from ${esc(x.label)}</td><td><b>${usd(x.now.final)}</b></td><td class="${hDD(x.now.dd)}">${pc(x.now.dd)}</td><td>${usd(x.model.final)}</td></tr>`).join('')}</tbody></table></div>`
          : ''
      }
      <p class="fine">Fills at the next open, 1% risk per pick, at most 3 buys a day, the 5% price check, large trades split into orders of about $5,000, the 5% core band and the Binance safety stop-loss, as the bot trades. Binance's own prices, trading volume (picks need $2m a day, and are at most 1% of it) and coin list, delisted coins included. Waiting USDT earns no interest. The price impact of large orders is not modelled.</p>`
      : '';
    $('rbBody').innerHTML =
      `${r.fake ? '<div class="rb-warn"><b>Test run on made-up prices.</b> Run the stress test on GitHub for real results.</div>' : ''}${r.warn ? `<div class="rb-warn">${r.warn}</div>` : ''}
      <p class="fine">Run ${dt(r.ranAt)} on ${r.coins} Binance coins, ${r.delisted} of them later delisted (counted as losses), data to ${dt(r.to + 'T00:00:00Z')}. Rebuilt from scratch, so small differences from the October table are normal.</p>
      ${tiles}${chart(r.curve || {})}
      ${botBlock}
      <h3 style="font-family:var(--display);font-size:17px;margin:6px 0 0">Every year</h3>${years}
      <h3 style="font-family:var(--display);font-size:17px;margin:6px 0 0">Nearby settings <span class="fine">from 2019 / from 2022, colour vs Bitcoin core only</span></h3>${grid}
      <h3 style="font-family:var(--display);font-size:17px;margin:6px 0 0">Results</h3>${main}
      <h3 style="font-family:var(--display);font-size:17px;margin:6px 0 0">Position size</h3>${sizing}
      <p class="note"><b>How to read it.</b> Green tiles mean the rules hold up. <b>Every year</b>: picks are a booster, so expect some years where they cost a little; a system that only won in one boom year is fragile. <b>Nearby settings</b>: if most cells are green, Pay Zone works because trend-following works, not because it was fitted to the past. <b>Untouched years</b>: the best setting is chosen on 2019–2022 only, then checked on 2023 onward, which it never saw. If that beats our rules, nothing is wrong; if ours trail the Bitcoin core there, the picks are doubtful. Same costs as the live record (0.2% per trade, 4% a year on cash). Past results, not a forecast.</p>`;
  }
  (async () => {
    const db = await claude.use('db');
    if (!db) return;
    db.doc('robust/latest').onSnapshot(
      s => {
        if (s.exists) {
          const r = s.data();
          if (r && r.verdict) render(r);
        }
      },
      e => console.error('stress test view:', e)
    );
  })();
})();
