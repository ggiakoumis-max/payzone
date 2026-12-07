// Builds and sends the daily Pay Zone alert (Telegram and/or email).
'use strict';
const usd = v => '$' + Math.round(v).toLocaleString('en-US');
const pct = (v, d = 0) => v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v * 100).toFixed(d) + '%';
const price = v => { if (v == null) return '—'; const a = Math.abs(v); if (a >= 1000) return '$' + Math.round(v).toLocaleString('en-US'); if (a >= 1) return '$' + v.toFixed(2); return '$' + Number(v.toPrecision(4)); };
const day = s => new Date(s + 'T00:00:00Z').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });

function buildAlert(scan, prev, siteUrl) {
  const M = scan.market || {}, P = M.btcUp === false ? [] : (scan.picks || []), c = scan.coins || [];
  const btc = c.find(x => x.sym === 'BTC'), L = [];
  const pm = prev && prev.market;
  if (pm && pm.coreUp !== M.coreUp) L.push(M.coreUp ? '🟢 ACTION: Bitcoin closed back above its 150-day average. Move idle cash into Bitcoin.' : '🔴 ACTION: Bitcoin closed below its 150-day average. Move the Bitcoin core to cash (Bybit Earn).');
  if (pm && pm.btcUp !== M.btcUp) L.push(M.btcUp ? '🟢 Picks resume: Bitcoin closed back above its 200-day average.' : '🔴 No new picks: Bitcoin closed below its 200-day average.');
  L.push(`📅 ${day(btc.asOf)} daily close · ${c.filter(x => x.trend).length}/${c.length} coins in uptrend`);
  L.push(`${M.coreUp ? '🟢 Bitcoin core: HOLD' : '🟡 Bitcoin core: CASH (Bybit Earn)'} · BTC ${price(M.btcPx)} vs 150-day ${price(M.sma150)}`);
  if (M.btcUp === false) {
    L.push('No new picks today.' + ((scan.watch || []).length ? ' Watching: ' + scan.watch.join(', ') + '.' : '') + ' Open positions follow their own stops.');
  } else if (!P.length) {
    L.push('No picks today.');
  } else {
    L.push('', `TOP PICKS (1.5% risk, $1,000 account):`);
    let left = 1000;
    P.forEach((k, i) => { const amt = Math.max(0, Math.min(400, 15 / k.risk, left)); left -= amt;
      const win = (k.peer && k.peer.win != null ? k.peer.win : (scan.stats.all || {}).win);
      L.push(`${i + 1}. ${k.sym}: ${k.type === 'pending' ? 'wait, buy above ' + price(k.entry) : 'buy now ~' + price(k.entry)} · exit stop ${price(k.stop)} (${pct(-k.risk)}) · Bybit safety ${price(k.safety)} · similar coins win ${Math.round(win * 100)}% · ${usd(amt)}`); });
    L.push(`${M.coreUp ? 'Bitcoin core' : 'Cash in Bybit Earn'}: ${usd(left)}`);
  }
  const sells = c.filter(x => x.status === 'sell' && x.top50);
  if (sells.length) L.push('', 'Exits today: ' + sells.map(x => `${x.sym} ${pct(x.sellRet)}`).join(', ') + '. If you hold any, sell on Bybit.');
  const lv = scan.live;
  if (lv && lv.eq && lv.eq.length) { const e = a => usd(a[a.length - 1]); L.push('', `📈 Live record since ${day(lv.start)}: ${e(lv.eq)} vs Bitcoin core ${e(lv.core)} · Bitcoin ${e(lv.btc)}`); }
  L.push('', (siteUrl ? `Full page: ${siteUrl}\n` : '') + 'Past results, educational only, not financial advice.');
  const text = `PAY ZONE · ${day(btc.asOf)}\n` + L.join('\n');
  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#131722">${text.split('\n').map(x => x ? x.replace(/&/g, '&amp;').replace(/</g, '&lt;') : '&nbsp;').join('<br>')}</div>`;
  const subject = `Pay Zone ${day(btc.asOf)}: ${M.btcUp === false ? 'no new picks' : P.length + ' pick' + (P.length === 1 ? '' : 's')} · core ${M.coreUp ? 'HOLD' : 'CASH'}`;
  return { text, html, subject };
}

async function sendTelegram(text) {
  const t = process.env.TG_TOKEN, chat = process.env.TG_CHAT;
  if (!t || !chat) return 'skipped (no TG_TOKEN / TG_CHAT)';
  const r = await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }) });
  if (!r.ok) throw new Error('Telegram ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return 'sent';
}
async function sendEmail(subject, text, html) {
  const key = process.env.RESEND_KEY, to = process.env.EMAIL_TO;
  if (!key || !to) return 'skipped (no RESEND_KEY / EMAIL_TO)';
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Pay Zone <onboarding@resend.dev>', to: [to], subject, text, html }) });
  if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return 'sent';
}
module.exports = { buildAlert, sendTelegram, sendEmail };
