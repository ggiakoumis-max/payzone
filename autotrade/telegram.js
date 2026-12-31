// Telegram for the auto-trader: reports to your chat, and reads your /stop, /resume and /status commands.
// TG_TOKEN = your bot's token, TG_CHAT = your own chat id. Messages from any other chat are ignored (autotrade/guard.js).
'use strict';

function telegram(env = process.env, fetchFn = fetch) {
  const t = env.TG_TOKEN,
    chat = env.TG_CHAT,
    on = !!(t && chat);
  const api = (method, body) =>
    fetchFn(`https://api.telegram.org/bot${t}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000)
    }).then(async r => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error('Telegram ' + (j.description || r.status));
      return j.result;
    });
  return {
    on,
    chat,
    send: text =>
      on
        ? api('sendMessage', { chat_id: chat, text, disable_web_page_preview: true }).then(() => 'sent')
        : Promise.resolve('skipped (no TG_TOKEN / TG_CHAT)'),
    // new messages since `offset` (Telegram keeps them for 24 hours); returns [] when Telegram isn't set up
    updates: offset =>
      on
        ? api('getUpdates', { offset, timeout: 0, allowed_updates: ['message', 'edited_message'] })
        : Promise.resolve([])
  };
}

module.exports = { telegram };
