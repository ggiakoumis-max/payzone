// Pay Zone auto-trader: the safety guards. Pure functions, no network. Each returns a reason to stop, or null.
//
// 1. keyCheck   the Binance key itself (its permissions, read from Binance). The bot refuses to trade with a key that could move money
//               out or trade anything but spot: so even a stolen key, or a hacked bot, can't withdraw or transfer funds.
// 2. tripCheck  circuit breaker: a sudden fall in the managed value since the last run pauses the bot until you resume it.
// 3. coreCheck  Bitcoin's trend and the amount to hold, recomputed from Binance's own daily prices: a faked scan can't flip the core.
// 4. telegram commands from YOUR chat only: /stop pauses all trading; /resume, /status, /sellall and /withdraw only from you yourself
//               (in a group chat, anyone in it may /stop, which is always safe, but only you can /resume).
'use strict';

// info: every switch the key has, from Binance · mode: testnet | live. Only these may be on; any other that is on (withdrawal, transfers,
// margin loans, futures, options), or that Binance adds later, makes the bot refuse: it fails closed.
const ALLOWED = ['ipRestrict', 'enableReading', 'enableSpotAndMarginTrading', 'enableFixReadOnly'];
function keyCheck(info, mode) {
  if (info && info.testnet) return mode === 'testnet' ? null : "couldn't read the Binance key's permissions";
  if (!info || typeof info.enableWithdrawals !== 'boolean' || typeof info.enableSpotAndMarginTrading !== 'boolean')
    return "couldn't read the Binance key's permissions";
  const bad = Object.keys(info).filter(k => info[k] === true && !ALLOWED.includes(k));
  if (bad.length)
    return `the Binance key has permissions the bot must never have (${bad.join(', ')}). Make a new key with Spot trading only`;
  if (!info.enableSpotAndMarginTrading) return 'the Binance key is read-only, so it cannot place trades';
  if (info.ipRestrict !== true)
    return "the Binance key isn't locked to your server's IP address. Lock it, so a stolen key is useless anywhere else";
  return null;
}

// closes: Binance's completed daily BTC closes, oldest first · M: the scan's market reading { coreUp, coreShare }. Within `tol` of an
// average the two data sources can honestly disagree, so the scan is trusted there; further away they must agree, and so must the
// amount of Bitcoin. Worked out here on its own, not with engine/rules.js, so a fault there can't hide.
function coreCheck(closes, M, tol = 0.01) {
  const none = "couldn't confirm Bitcoin's trend from Binance's own prices";
  if (!Array.isArray(closes) || closes.length < 150 || !closes.slice(-150).every(x => x > 0) || !M) return none;
  const last = closes[closes.length - 1],
    gap = n => last / (closes.slice(-n).reduce((a, x) => a + x, 0) / n) - 1,
    slow = gap(150),
    fast = gap(50),
    low = Math.min(slow, fast);
  const says = `the scan says ${M.coreUp ? 'hold Bitcoin' : 'stay out of Bitcoin'}, but Binance's own prices put it ${(slow * 100).toFixed(1)}% from its 150-day and ${(fast * 100).toFixed(1)}% from its 50-day average. The scan may be wrong or tampered with`;
  if (Math.abs(low) >= tol && low > 0 !== !!M.coreUp) return says;
  if (!M.coreUp) return null;
  let sum = 0,
    sq = 0;
  for (let i = closes.length - 60; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    sum += r;
    sq += r * r;
  }
  const swing = Math.sqrt(Math.max(0, sq / 60 - (sum / 60) ** 2) * 365),
    want = swing > 0.5 ? 0.5 / swing : 1;
  return Math.abs(want - M.coreShare) <= 0.05
    ? null
    : `the scan wants ${Math.round(M.coreShare * 100)}% of the core in Bitcoin, but Binance's own prices say ${Math.round(want * 100)}%. The scan may be wrong or tampered with`;
}

// state: { lastValue } from the previous run · value: managed value now · maxDrop: share that trips the breaker
function tripCheck(state, value, maxDrop) {
  const last = state && state.lastValue;
  if (!(last > 0) || !(value >= 0) || !(maxDrop > 0)) return null;
  const fall = 1 - value / last;
  return fall > maxDrop
    ? `the managed value fell ${Math.round(fall * 100)}% since the last run (more than the ${Math.round(maxDrop * 100)}% limit). If you moved money out yourself, or the market really fell that much, send /resume`
    : null;
}

// Telegram updates → commands. Only messages from your own chat id count; anyone else is ignored.
// owner: your own Telegram user id (TG_OWNER), only needed if TG_CHAT is a group
// The confirmation, /sellallyes (one tap in Telegram) or "/sellall yes", counts for 30 minutes: Telegram keeps messages for a day, and an old one must never sell by surprise.
// /withdraw 25000 · /withdraw 50% · then /withdrawyes (fresh, like /sellallyes) · /withdrawcancel · /withdraw alone shows how it stands.
// An amount that could be read two ways ("25.000", "25,5") is never guessed at: it comes back as "withdraw ?".
const AMOUNT = /^\$?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(k|%)?\s*(?:usdt?)?$/;
function withdrawCommand(text, fresh) {
  const m = /^\/withdraw(?:al)?(?:(yes|cancel)(?![a-z\d]))?(?:@\w+)?(?:[.!]+(?=\s|$))?(.*)$/s.exec(text); // a missing space is fine: "/withdraw50%"
  if (!m) return null;
  const word = m[1] || (m[2] || '').trim().replace(/[\s.!]+$/, '');
  if (!word) return 'withdraw';
  if (word === 'yes') return fresh ? 'withdraw yes' : 'withdraw late';
  if (word === 'cancel') return 'withdraw cancel';
  const a = AMOUNT.exec(word),
    n = a ? Number(a[1].replace(/,/g, '')) * (a[2] === 'k' ? 1000 : 1) : 0;
  if (!(n > 0) || (a[2] === '%' && n > 100)) return 'withdraw ?';
  return `withdraw ${n}${a[2] === '%' ? '%' : ''}`;
}
// What copying and phone keyboards add: quote marks around it, invisible characters, a space after the slash. A yes has to arrive exactly as written.
const tidy = t => {
  const x = t.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/^[\s`'"‘’“”]+|[\s`'"‘’“”]+$/g, '').replace(/^\/\s+/, '/');
  return /yes/.test(x) ? t : x;
};
// "unknown": a message from you that is no command. It is answered (run.js), so a typing mistake is never met with silence. In a group only
// if it starts with a slash, because people talk there.
function commands(updates, chatId, owner, now = Date.now()) {
  const out = [];
  for (const u of updates || []) {
    const m = u.message || u.edited_message;
    if (!m || !m.chat || String(m.chat.id) !== String(chatId)) continue;
    const text = tidy(
        String(m.text || '')
          .trim()
          .toLowerCase()
      ),
      c = (text.match(/^\/[a-z]+/) || [''])[0],
      yes = /^\/sellall(@\w+)?\s*yes\b/.test(text);
    const you = m.from && (String(m.from.id) === String(chatId) || (owner && String(m.from.id) === String(owner)));
    const fresh = now - m.date * 1000 < 30 * 60000,
      wd = withdrawCommand(text, fresh);
    if (c === '/stop') out.push('stop');
    else if (wd && you) out.push(wd);
    else if ((c === '/resume' || c === '/status') && you) out.push(c.slice(1));
    else if ((c === '/sellall' || yes) && you)
      out.push(!yes ? 'sellall' : fresh ? 'sellall yes' : 'sellall late');
    else if (you && text && (text[0] === '/' || String(m.from.id) === String(chatId)) && !out.includes('unknown')) out.push('unknown');
  }
  return out;
}

module.exports = { keyCheck, tripCheck, coreCheck, commands };
