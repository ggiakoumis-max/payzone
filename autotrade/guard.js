// Pay Zone auto-trader: the safety guards. Pure functions, no network. Each returns a reason to stop, or null.
//
// 1. keyCheck   the Binance key itself (from /v5/user/query-api). The bot refuses to trade with a key that could move money
//               out or trade anything but spot: so even a stolen key, or a hacked bot, can't withdraw or transfer funds.
// 2. tripCheck  circuit breaker: a sudden fall in the managed value since the last run pauses the bot until you resume it.
// 3. coreCheck  Bitcoin's 150-day trend recomputed from Binance's own daily prices: a faked scan can't flip the core.
// 4. telegram commands from YOUR chat only: /stop pauses all trading; /resume and /status only from you yourself
//               (in a group chat, anyone in it may /stop, which is always safe, but only you can /resume).
'use strict';

// Permissions the key may have. Anything else that is switched on (withdrawal, transfers, derivatives, options, convert,
// copy trading, block trades, or a permission Binance adds later) makes the bot refuse: it fails closed.
const ALLOWED = { Spot: ['SpotTrade'], Earn: ['Earn'] };

// info: result of /v5/user/query-api · mode: testnet | live · earn: true if the bot may use Binance Earn
// Binance: every switch the key has. Only these may be on; any other that is on, or that Binance adds later, makes the bot refuse.
const BINANCE_OK = ['ipRestrict', 'enableReading', 'enableSpotAndMarginTrading', 'enableFixReadOnly', 'testnet'];
function binanceKey(info, mode) {
  if (info.testnet) return mode === 'testnet' ? null : "couldn't read the Binance key's permissions";
  if (typeof info.enableWithdrawals !== 'boolean' || typeof info.enableSpotAndMarginTrading !== 'boolean') return "couldn't read the Binance key's permissions";
  const bad = Object.keys(info).filter(k => info[k] === true && !BINANCE_OK.includes(k));
  if (bad.length) return `the Binance key has permissions the bot must never have (${bad.join(', ')}). Make a new key with Spot trading only`;
  if (!info.enableSpotAndMarginTrading) return 'the Binance key is read-only, so it cannot place trades';
  if (info.ipRestrict !== true) return "the Binance key isn't locked to your server's IP address. Lock it, so a stolen key is useless anywhere else";
  return null;
}

function keyCheck(info, { mode, earn }) {
  if (info && info.exchange === 'binance') return binanceKey(info, mode);
  if (!info || typeof info !== 'object' || !info.permissions) return "couldn't read the Binance key's permissions";
  if (+info.readOnly === 1) return 'the Binance key is read-only, so it cannot place trades';
  const bad = [];
  for (const [group, list] of Object.entries(info.permissions)) {
    // whatever shape Binance sends (a list, a single word), anything switched on counts: never fail open
    const on = (Array.isArray(list) ? list : list ? [list] : []).filter(Boolean).map(String);
    const ok = group === 'Earn' && !earn ? [] : (ALLOWED[group] || []);
    on.filter(p => !ok.includes(p)).forEach(p => bad.push(`${group}: ${p}`));
  }
  if (bad.length) return `the Binance key has permissions the bot must never have (${bad.join(', ')}). Make a new key with Spot trading only${earn ? ' (and Earn)' : ''}`;
  if (!(info.permissions.Spot || []).includes('SpotTrade')) return 'the Binance key is missing Spot trading permission';
  const ips = (Array.isArray(info.ips) ? info.ips : String(info.ips || '').split(',')).map(s => String(s).trim()).filter(Boolean);
  if (mode === 'live') {
    if (!ips.length || ips.includes('*')) return "the Binance key isn't locked to your server's IP address. Lock it, so a stolen key is useless anywhere else";
    if (info.isMaster === true) return 'the key belongs to your main Binance account. Use a key from a sub-account that holds only the money to automate';
  }
  return null;
}

// closes: Binance's completed daily BTC closes, oldest first · coreUp: what the scan says. Within `tol` of the average
// the two data sources can honestly disagree, so the scan is trusted there; further away they must agree.
function coreCheck(closes, coreUp, tol = 0.01, n = 150) {
  if (!Array.isArray(closes) || closes.length < n) return "couldn't confirm Bitcoin's trend from Binance's own prices";
  const last = closes[closes.length - 1], avg = closes.slice(-n).reduce((a, x) => a + x, 0) / n, gap = last / avg - 1;
  if (!(last > 0 && avg > 0)) return "couldn't confirm Bitcoin's trend from Binance's own prices";
  if (Math.abs(gap) < tol || (gap > 0) === !!coreUp) return null;
  return `the scan says Bitcoin is ${coreUp ? 'above' : 'below'} its 150-day average, but Binance's own prices say ${gap > 0 ? 'above' : 'below'} (${(gap * 100).toFixed(1)}%). The scan may be wrong or tampered with`;
}

// state: { lastValue } from the previous run · value: managed value now · maxDrop: share that trips the breaker
function tripCheck(state, value, maxDrop) {
  const last = state && state.lastValue;
  if (!(last > 0) || !(value >= 0) || !(maxDrop > 0)) return null;
  const fall = 1 - value / last;
  return fall > maxDrop ? `the managed value fell ${Math.round(fall * 100)}% since the last run (more than the ${Math.round(maxDrop * 100)}% limit). If you moved money out yourself, or the market really fell that much, send /resume` : null;
}

// Telegram updates → commands. Only messages from your own chat id count; anyone else is ignored.
// owner: your own Telegram user id (TG_OWNER), only needed if TG_CHAT is a group
function commands(updates, chatId, owner) {
  const out = [];
  for (const u of updates || []) {
    const m = u.message || u.edited_message; if (!m || !m.chat || String(m.chat.id) !== String(chatId)) continue;
    const c = String(m.text || '').trim().toLowerCase().split(/[\s@]/)[0];
    const you = m.from && (String(m.from.id) === String(chatId) || (owner && String(m.from.id) === String(owner)));
    if (c === '/stop') out.push('stop');
    else if ((c === '/resume' || c === '/status') && you) out.push(c.slice(1));
  }
  return out;
}

module.exports = { keyCheck, tripCheck, coreCheck, commands };
