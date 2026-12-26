// Pay Zone auto-trader: the safety guards. Pure functions, no network. Each returns a reason to stop, or null.
//
// 1. keyCheck   the Bybit key itself (from /v5/user/query-api). The bot refuses to trade with a key that could move money
//               out or trade anything but spot: so even a stolen key, or a hacked bot, can't withdraw or transfer funds.
// 2. tripCheck  circuit breaker: a sudden fall in the managed value since the last run pauses the bot until you resume it.
// 3. telegram commands from YOUR chat only: /stop pauses all trading, /resume restarts it, /status replies with the state.
'use strict';

// Permissions the key may have. Anything else that is switched on (withdrawal, transfers, derivatives, options, convert,
// copy trading, block trades, or a permission Bybit adds later) makes the bot refuse: it fails closed.
const ALLOWED = { Spot: ['SpotTrade'], Earn: ['Earn'] };

// info: result of /v5/user/query-api · mode: testnet | live · earn: true if the bot may use Bybit Earn
function keyCheck(info, { mode, earn }) {
  if (!info || typeof info !== 'object' || !info.permissions) return "couldn't read the Bybit key's permissions";
  if (+info.readOnly === 1) return 'the Bybit key is read-only, so it cannot place trades';
  const bad = [];
  for (const [group, list] of Object.entries(info.permissions)) {
    const on = Array.isArray(list) ? list.filter(Boolean) : [];
    const ok = group === 'Earn' && !earn ? [] : (ALLOWED[group] || []);
    on.filter(p => !ok.includes(p)).forEach(p => bad.push(`${group}: ${p}`));
  }
  if (bad.length) return `the Bybit key has permissions the bot must never have (${bad.join(', ')}). Make a new key with Spot trading only${earn ? ' (and Earn)' : ''}`;
  if (!(info.permissions.Spot || []).includes('SpotTrade')) return 'the Bybit key is missing Spot trading permission';
  const ips = (Array.isArray(info.ips) ? info.ips : String(info.ips || '').split(',')).map(s => String(s).trim()).filter(Boolean);
  if (mode === 'live') {
    if (!ips.length || ips.includes('*')) return "the Bybit key isn't locked to your server's IP address. Lock it, so a stolen key is useless anywhere else";
    if (info.isMaster === true) return 'the key belongs to your main Bybit account. Use a key from a sub-account that holds only the money to automate';
  }
  return null;
}

// state: { lastValue } from the previous run · value: managed value now · maxDrop: share that trips the breaker
function tripCheck(state, value, maxDrop) {
  const last = state && state.lastValue;
  if (!(last > 0) || !(value >= 0) || !(maxDrop > 0)) return null;
  const fall = 1 - value / last;
  return fall > maxDrop ? `the managed value fell ${Math.round(fall * 100)}% since the last run (more than the ${Math.round(maxDrop * 100)}% limit). If you moved money out yourself, or the market really fell that much, send /resume` : null;
}

// Telegram updates → commands. Only messages from your own chat id count; anyone else is ignored.
function commands(updates, chatId) {
  const out = [];
  for (const u of updates || []) {
    const m = u.message || u.edited_message; if (!m || !m.chat || String(m.chat.id) !== String(chatId)) continue;
    const c = String(m.text || '').trim().toLowerCase().split(/[\s@]/)[0];
    if (c === '/stop' || c === '/resume' || c === '/status') out.push(c.slice(1));
  }
  return out;
}

module.exports = { keyCheck, tripCheck, commands, ALLOWED };
