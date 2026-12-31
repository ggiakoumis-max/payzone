// Builds and sends the daily Pay Zone alert (Telegram and/or email).
'use strict';
const usd = v => '$' + Math.round(v).toLocaleString('en-US');
const pct = (v, d = 0) => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v * 100).toFixed(d) + '%');
const price = v => {
  if (v == null) return '—';
  const a = Math.abs(v);
  if (a >= 1000) return '$' + Math.round(v).toLocaleString('en-US');
  if (a >= 1) return '$' + v.toFixed(2);
  return '$' + Number(v.toPrecision(4));
};
const { cycleLine } = require('../engine/cycle');
const { heatLine } = require('../engine/heat');
const { earnLine } = require('../engine/earn');
// the Bitcoin core in plain words: the light, and what it means
const LIGHT = { up: '🟢 Uptrend', choppy: '🟡 Choppy', down: '🔴 Downtrend' };
const coreHead = M =>
  `${LIGHT[M.light] || '⚪ Trend unknown'}: Bitcoin core ${M.coreUp ? `HOLD ${Math.round(M.coreShare * 100)}%` : 'in USDT'}`;
// The stop-loss to set on Binance: the rule's safety price, or the furthest Binance accepts (it refuses one more than 20% below the price).
// At that limit it follows the price, so it is only worth raising once it is 3% off.
const stopFor = c => c.binanceStop ?? c.safety;
const worthRaising = (c, mine) => stopFor(c) > mine * (stopFor(c) > c.safety * 1.0001 ? 1.03 : 1.005);
const day = s =>
  new Date(s + 'T00:00:00Z').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });

// v2: your own trades, from the MY_TRADES secret: [{"s":"LINK","d":"2026-11-02","p":14.2,"st":11.6}]
// (s coin, d date bought, p buy price, st your Binance stop-loss, optional). Same checks as "My trades" on the page.
function tradeLines(scan, prev, mine) {
  if (!Array.isArray(mine) || !mine.length) return [];
  const coins = scan.coins || [],
    pcoins = (prev && prev.coins) || [];
  const out = [];
  mine.forEach(t => {
    const sym = String(t.s || t.sym || '').toUpperCase(),
      d = String(t.d || t.entryDate || ''),
      bp = +(t.p || t.entryPx) || 0,
      my = +(t.st || t.myStop) || 0;
    if (!/^[A-Z0-9]{1,15}$/.test(sym)) return;
    const c = coins.find(x => x.sym === sym) || (scan.followed || []).find(x => x.sym === sym);
    if (!c) {
      out.push([4, `⚪ ${sym}: not in today's scan, so Pay Zone has no stop for it. Use your own stop.`]);
      return;
    }
    const pl = bp > 0 ? ` (${pct(c.px / bp - 1, 1)})` : '';
    if (c.status === 'sell') {
      out.push([0, `🔴 SELL ${sym}${pl}: the exit stop was hit on the ${day(c.asOf)} close. Sell on Binance.`]);
      return;
    }
    if (c.status === 'out') {
      if (c.lastExit && d && c.lastExit >= d)
        out.push([0, `🔴 SELL ${sym}${pl}: Pay Zone exited on the ${day(c.lastExit)} close. Sell on Binance.`]);
      else
        out.push([
          3,
          `🟡 WAITING ${sym}${pl}: bought before Pay Zone's signal${c.trigger ? ` (buy trigger: a close above ${price(c.trigger)})` : ''}. Use your own stop.`
        ]);
      return;
    }
    if (scan.market && scan.market.coreUp === false) {
      out.push([0, `🔴 SELL ${sym}${pl}: the market light isn't green, so coin picks go to USDT. Sell on Binance.`]);
      return;
    }
    const safe = stopFor(c),
      dist = c.stop ? (c.px - c.stop) / c.px : null;
    const ps = pcoins.find(x => x.sym === sym) || ((prev && prev.followed) || []).find(x => x.sym === sym),
      rose = ps && stopFor(ps) && worthRaising(c, stopFor(ps));
    const raise = safe && (my ? worthRaising(c, my) : rose);
    if (dist != null && dist < 0.05)
      out.push([
        1,
        `🟠 NEAR STOP ${sym}${pl}: only ${(dist * 100).toFixed(1)}% above the exit stop ${price(c.stop)}. Sell if the next daily close is below it.`
      ]);
    else if (raise)
      out.push([
        2,
        `🟡 RAISE STOP ${sym}${pl}: move your Binance stop-loss up to ${price(safe)}${my ? ` (from ${price(my)})` : ''}.`
      ]);
    else out.push([5, `🟢 HOLD ${sym}${pl}: exit stop ${price(c.stop)}, Binance safety stop ${price(safe)}.`]);
  });
  return out.sort((a, b) => a[0] - b[0]).map(x => x[1]);
}

// opts.account: your account size in USD (ACCOUNT secret, default 1,000) for the pick sizes.
// opts.full: always send the full summary (Mondays and manual runs). Otherwise a quiet day sends one short message.
function buildAlert(scan, prev, siteUrl, mine, opts) {
  opts = opts || {};
  const acct = opts.account > 0 ? opts.account : 1000;
  // PLAN (since 8 Dec 2026, after the first stress test): 'core' = the Bitcoin core is the plan and coin picks are optional,
  // sized at 1% risk. 'picks' = the original v1.1 plan with picks at 1.5% risk. Set with the GitHub variable PLAN.
  const core = opts.plan !== 'picks',
    riskK = core ? 0.01 : 0.015;
  const M = scan.market || {},
    c = scan.coins || [];
  // new picks need the market light green, Bitcoin above its 200-day average, and enough top-50 coins above theirs (breadth filter)
  const paused = m => !m.coreUp || m.btcUp === false || m.breadthOk === false,
    off = paused(M),
    P = off ? [] : scan.picks || [];
  const why = !M.coreUp
    ? "the market light isn't green"
    : M.btcUp === false
      ? `Bitcoin below its 200-day average (${price(M.sma200)})`
      : `only ${Math.round((M.breadth || 0) * 100)}% of the top-50 coins above their 200-day average, picks need ${Math.round((M.breadthMin || 0) * 100)}%`;
  const btc = c.find(x => x.sym === 'BTC'),
    L = [];
  const pm = prev && prev.market;
  if (pm && pm.coreUp !== M.coreUp)
    L.push(
      M.coreUp
        ? `🟢 ACTION: Bitcoin is back above both its 50-day and 150-day averages. Move ${Math.round(M.coreShare * 100)}% of the idle cash into Bitcoin.`
        : `${M.light === 'choppy' ? '🟡' : '🔴'} ACTION: Bitcoin closed below its ${M.btcPx <= M.sma50 ? (M.btcPx <= M.sma150 ? '50-day and 150-day averages' : '50-day average') : '150-day average'}. Move the Bitcoin core to USDT, and sell any coin picks.`
    );
  if (pm && pm.coreUp && M.coreUp && paused(pm) !== off)
    L.push(off ? `🔴 No new picks: ${why}.` : '🟢 Picks resume: Bitcoin and enough coins are in uptrends.');
  const TL = tradeLines(scan, prev, mine);
  if (TL.length) L.push('YOUR TRADES', ...TL, '');
  L.push(
    `📅 ${day(btc.asOf)} daily close · ${c.filter(x => x.trend).length}/${c.length} coins in uptrend${M.breadth != null ? ` · breadth ${Math.round(M.breadth * 100)}% (picks need ${Math.round(M.breadthMin * 100)}%)` : ''}`
  );
  L.push(
    `${core ? 'THE PLAN · ' : ''}${coreHead(M)} · BTC ${price(M.btcPx)} (50-day ${price(M.sma50)}, 150-day ${price(M.sma150)})`
  );
  if (core)
    L.push(
      M.coreUp
        ? `Hold ${Math.round(M.coreShare * 100)}% in Bitcoin, the rest in USDT. Move it all to USDT if a daily close is below ${price(Math.max(M.sma50, M.sma150))}.`
        : `Hold USDT. Buy Bitcoin back when a daily close is above both averages, today ${price(Math.max(M.sma50, M.sma150))}.`
    );
  if (off) {
    L.push(
      (core ? 'No optional picks today' : 'No new picks today') +
        ` (${why}).` +
        ((scan.watch || []).length ? ' Watching: ' + scan.watch.join(', ') + '.' : '') +
        (M.coreUp ? ' Open positions follow their own stops.' : '')
    );
  } else if (!P.length) {
    L.push(core ? 'No optional picks today.' : 'No picks today.');
  } else {
    L.push(
      '',
      core
        ? `OPTIONAL PICKS · higher risk, not part of the plan (if you take any: 1% risk, ${usd(acct)} account):`
        : `TOP PICKS (1.5% risk, ${usd(acct)} account):`
    );
    let left = acct;
    P.forEach((k, i) => {
      const amt = Math.max(0, Math.min(0.4 * acct, ((k.size ?? 1) * riskK * acct) / k.risk, left));
      left -= amt;
      const win = k.peer && k.peer.win != null ? k.peer.win : (scan.stats.all || {}).win;
      L.push(
        `${i + 1}. ${k.sym}: ${k.type === 'pending' ? 'wait, buy above ' + price(k.entry) : 'buy now ~' + price(k.entry)} · exit stop ${price(k.stop)} (${pct(-k.risk)}) · Binance safety ${price(stopFor(k))} · similar coins win ${Math.round(win * 100)}% · ${usd(amt)}`
      );
      const src = k.peer && k.peer.n >= 30 && k.peer.r1 != null ? k.peer : (scan.stats || {}).all || {};
      if (k.risk > 0)
        L.push(
          `   milestones (guide, not sell orders): ${[1, 2, 3].map(n => `+${n}R ${price(k.entry * (1 + n * k.risk))}${src['r' + n] != null ? ` (${Math.round(src['r' + n] * 100)}%)` : ''}`).join(' · ')}`
        );
    });
    L.push(
      core
        ? `Anything not in optional picks stays in the Bitcoin core plan.`
        : `${M.coreUp ? `Bitcoin core (${Math.round(M.coreShare * 100)}% in Bitcoin)` : 'USDT'}: ${usd(left)}`
    );
  }
  // every exit, also of a coin that has dropped off the list but is still followed because someone may hold it
  const sells = [...c.filter(x => x.top50), ...(scan.followed || [])].filter(x => x.status === 'sell');
  if (sells.length)
    L.push(
      '',
      'Exits today: ' + sells.map(x => `${x.sym} ${pct(x.sellRet)}`).join(', ') + '. If you hold any, sell on Binance.'
    );
  const lv = scan.live;
  if (lv && lv.eq && lv.eq.length) {
    const e = a => usd(a[a.length - 1]);
    L.push(
      '',
      core
        ? `📈 Live record since ${day(lv.start)} ($1,000): Bitcoin core plan ${e(lv.core)} · with picks ${e(lv.eq)} · Bitcoin ${e(lv.btc)}`
        : `📈 Live record since ${day(lv.start)}: ${e(lv.eq)} vs Bitcoin core ${e(lv.core)} · Bitcoin ${e(lv.btc)}`
    );
  }
  const cyc = cycleLine(new Date(Date.parse(btc.asOf + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10));
  const hl = heatLine(scan.heat);
  const el = earnLine(M.earn);
  const bot =
    scan.live && scan.live.bot && (scan.live.bot.orders || []).length
      ? `🤖 Bot dry run (paper only, no real orders): at the next open it would ${scan.live.bot.orders.map(o => `${o.order.replace(/^./, ch => ch.toLowerCase())} (${Math.round((o.share || 0) * 100)}%)`).join('; ')}`
      : null;
  L.push('', cyc);
  if (hl) L.push(hl);
  if (el) L.push(el);
  if (bot) L.push(bot);
  L.push('', (siteUrl ? `Full page: ${siteUrl}\n` : '') + 'Past results, educational only, not financial advice.');
  const text = `PAY ZONE · ${day(btc.asOf)}\n` + L.join('\n');
  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#131722">${text
    .split('\n')
    .map(x => (x ? x.replace(/&/g, '&amp;').replace(/</g, '&lt;') : '&nbsp;'))
    .join('<br>')}</div>`;
  const sellN = TL.filter(x => x.startsWith('🔴')).length;
  const subject = `${sellN ? `SELL ${sellN} · ` : ''}Pay Zone ${day(btc.asOf)}: ${off ? 'no new picks' : P.length + ' pick' + (P.length === 1 ? '' : 's')} · core ${M.coreUp ? `HOLD ${Math.round(M.coreShare * 100)}%` : 'USDT'}`;

  // Quiet day: nothing to do, so one short line instead of the full summary (you still get a message, so silence means a problem)
  const prevBuys = new Set(((prev && prev.picks) || []).filter(k => k.type !== 'pending').map(k => k.sym));
  const newBuys = P.filter(k => k.type !== 'pending' && !prevBuys.has(k.sym));
  const action =
    !prev ||
    (pm && (pm.coreUp !== M.coreUp || paused(pm) !== off || (pm.earn && M.earn && pm.earn.stage !== M.earn.stage))) ||
    newBuys.length ||
    sells.length ||
    TL.some(x => /^(🔴|🟠|🟡 RAISE)/.test(x));
  if (!opts.full && !action) {
    const holdN = TL.filter(x => x.startsWith('🟢')).length,
      otherN = TL.length - holdN;
    const q = [
      `PAY ZONE · ${day(btc.asOf)} · ✅ no action today`,
      `${coreHead(M)} · BTC ${price(M.btcPx)} (50-day ${price(M.sma50)}, 150-day ${price(M.sma150)})`,
      off
        ? `No ${core ? 'optional ' : 'new '}picks: ${why}.`
        : P.length
          ? `${core ? 'Optional picks' : 'Picks'} unchanged: ${P.map(k => k.sym).join(', ')}.`
          : `No ${core ? 'optional ' : ''}picks today.`
    ];
    q.push(cyc);
    if (hl) q.push(hl);
    if (el) q.push(el);
    if (bot) q.push(bot);
    if (TL.length)
      q.push(
        `Your trades: ${holdN ? holdN + ' on hold' : ''}${holdN && otherN ? ', ' : ''}${otherN ? otherN + ' to check on the page' : ''}.`
      );
    q.push(`Full summary on Mondays${siteUrl ? ' · ' + siteUrl : ''}`);
    const qt = q.join('\n');
    return {
      text: qt,
      html: `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#131722">${q.map(x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;')).join('<br>')}</div>`,
      subject: `Pay Zone ${day(btc.asOf)}: no action · core ${M.coreUp ? `HOLD ${Math.round(M.coreShare * 100)}%` : 'USDT'}`,
      quiet: true
    };
  }
  return { text, html, subject, quiet: false };
}

async function sendTelegram(text) {
  const t = process.env.TG_TOKEN,
    chat = process.env.TG_CHAT;
  if (!t || !chat) return 'skipped (no TG_TOKEN / TG_CHAT)';
  const r = await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('Telegram ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return 'sent';
}
async function sendEmail(subject, text, html) {
  const key = process.env.RESEND_KEY,
    to = process.env.EMAIL_TO;
  if (!key || !to) return 'skipped (no RESEND_KEY / EMAIL_TO)';
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM || 'Pay Zone <onboarding@resend.dev>',
      to: [to],
      subject,
      text,
      html
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return 'sent';
}
module.exports = { buildAlert, tradeLines, sendTelegram, sendEmail };
