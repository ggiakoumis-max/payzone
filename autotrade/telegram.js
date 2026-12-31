// Telegram for the auto-trader: reports to your chat, and reads your /stop, /resume and /status commands.
// TG_TOKEN = your bot's token, TG_CHAT = your own chat id. Messages from any other chat are ignored (autotrade/guard.js).
'use strict';

// Telegram refuses a message over 4,096 characters, so a longer one goes out in parts, split between lines
function parts(text, most = 4000) {
  const out = [''];
  for (const line of String(text).split('\n')) {
    const last = out[out.length - 1],
      next = last ? last + '\n' + line : line;
    if (next.length <= most) out[out.length - 1] = next;
    else out.push(line.slice(0, most));
  }
  return out.filter(Boolean);
}

// Messages that couldn't be sent are kept in the bot's memory file (st.unsent) and go out, in order, on a later run: a warning must never
// be lost because Telegram was down at that moment. After one failure the rest of this run's messages are kept without trying, so an
// outage can't hold up the stop-losses. Kept for a day, at most 20.
function reliable(st, send, now = Date.now()) {
  let down = false;
  const keep = text => {
    down = true;
    st.unsent = [...(st.unsent || []), { at: now, text }].slice(-20);
    return 'kept for later';
  };
  return {
    send: async text => {
      if (down) return keep(text);
      try {
        return await send(text);
      } catch {
        return keep(text);
      }
    },
    // the messages an earlier run couldn't send
    late: async () => {
      const waiting = (st.unsent || []).filter(m => now - m.at < 24 * 3600000);
      while (waiting.length) {
        const m = waiting[0],
          at = new Date(m.at).toISOString().slice(0, 16).replace('T', ' ');
        try {
          await send(`🕗 Sent late: Telegram couldn't be reached at ${at} UTC\n${m.text}`);
        } catch {
          down = true;
          break;
        }
        waiting.shift();
      }
      if (waiting.length) st.unsent = waiting;
      else delete st.unsent;
    }
  };
}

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
    send: async text => {
      if (!on) return 'skipped (no TG_TOKEN / TG_CHAT)';
      for (const part of parts(text)) await api('sendMessage', { chat_id: chat, text: part, disable_web_page_preview: true });
      return 'sent';
    },
    // new messages since `offset` (Telegram keeps them for 24 hours); returns [] when Telegram isn't set up
    updates: offset =>
      on
        ? api('getUpdates', { offset, timeout: 0, allowed_updates: ['message', 'edited_message'] })
        : Promise.resolve([])
  };
}

module.exports = { telegram, reliable, parts };
