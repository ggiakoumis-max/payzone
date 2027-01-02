#!/usr/bin/env node
// Pay Zone rehearsal: puts the auto-trader's own, unchanged code through every feature on Binance's practice exchange (fake money).
//   node rehearse.js [folder of the bot's code]     default: /opt/payzone/autotrade if it exists, otherwise ../autotrade
// It asks for a practice key (from testnet.binance.vision) and forgets it when it ends. It can't touch the real bot:
//   - every request that isn't for the practice exchange is refused (lock below)
//   - started as root it first becomes "nobody", who can't read the real keys, and it keeps its own memory file in a new temporary folder
//   - Telegram isn't used: commands are typed in by this script, and the bot's messages are only read here
// A practice account comes full of coins. The bot is shown only what it bought itself, plus $500 (view below).
'use strict';
const fs = require('fs'),
  path = require('path'),
  os = require('os');
const HOST = 'https://testnet.binance.vision/',
  START = 500,
  COINS = ['ETH', 'SOL', 'XRP'],
  ME = 42,
  DAY = 864e5;
const pause = ms => new Promise(r => setTimeout(r, ms));

async function rehearse({ botDir, dir, key, secret, fetchFn = fetch, print = console.log, wait = pause, tries = 10 }) {
  const load = f => require(path.join(botDir, f)),
    { main } = load('run.js'),
    { keeper } = load('keeper.js'),
    { client } = load('binance.js'),
    { DEFAULTS } = load('plan.js');
  const results = [],
    sent = [],
    posts = []; // every real (practice) order that went out
  let base = null,
    stateFile = path.join(dir, 'state.json');
  const scanFile = path.join(dir, 'scan.json');

  // ---------- the lock, and the view of the account ----------
  const lock = async (url, opt = {}) => {
    if (!String(url).startsWith(HOST)) throw new Error('REFUSED: only the practice exchange may be used');
    const u = new URL(url);
    if (opt.method === 'POST' && u.pathname === '/api/v3/order')
      posts.push({ symbol: u.searchParams.get('symbol'), side: u.searchParams.get('side'), type: u.searchParams.get('type'), id: u.searchParams.get('newClientOrderId') });
    return fetchFn(url, opt);
  };
  const view = async (url, opt) => {
    const r = await lock(url, opt);
    if (new URL(url).pathname !== '/api/v3/account' || !r.ok) return r;
    const j = await r.json(),
      near = x => (Math.abs(x) < 1e-9 ? 0 : +x.toFixed(10));
    j.balances = ['USDT', 'BTC', ...COINS].map(asset => {
      const b = j.balances.find(x => x.asset === asset) || { free: 0, locked: 0 };
      return { asset, free: String(Math.max(0, near(+b.free - base[asset] + (asset === 'USDT' ? START : 0)))), locked: String(b.locked) };
    });
    j.balances = j.balances.filter(b => +b.free + +b.locked > 0);
    return { ok: true, status: 200, json: async () => j };
  };
  const raw = client({ mode: 'testnet', key, secret, fetchFn: lock }),
    seen = client({ mode: 'testnet', key, secret, fetchFn: view });
  const look = async () => {
    const bal = await seen.balances(),
      px = {},
      stops = {},
      worth = {};
    for (const s of ['BTC', ...COINS]) {
      px[s] = await raw.ticker(s + 'USDT');
      worth[s] = (bal[s] || 0) * px[s];
      if (s !== 'BTC') stops[s] = await raw.openStops(s + 'USDT');
    }
    return { bal, px, stops, worth };
  };

  // ---------- running the bot ----------
  const need = (ok, why) => {
    if (!ok) throw new Error(why);
  };
  const said = (re, from) => sent.slice(from).some(t => re.test(t));
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    change = f => {
      const st = read();
      f(st);
      fs.writeFileSync(stateFile, JSON.stringify(st));
    };
  let updateId = 1;
  const message = (text, { chat = ME, minutesAgo = 0 } = {}) => ({
    update_id: updateId++,
    message: { chat: { id: chat }, from: { id: chat }, text, date: Math.floor(Date.now() / 1000) - minutesAgo * 60 }
  });
  const ENV = {
    AUTOTRADE: 'testnet',
    BINANCE_KEY: key,
    BINANCE_SECRET: secret,
    TG_CHAT: String(ME),
    AT_CAP_USD: String(START),
    AT_MAX_ORDER_USD: '100', // small, so the Bitcoin buy is split into several orders
    AT_MIN_TURNOVER: '100000' // the practice exchange is quieter than the real one
  };
  const morningOf = n => Math.floor(Date.now() / DAY) * DAY + n * DAY + 20 * 60000; // 00:20 UTC of practice day n
  const common = (msgs, { deaf, mute } = {}) => ({
    fetchFn: view,
    wait,
    stateFile,
    scanFile,
    updates: async () => {
      if (deaf) throw new Error('practice outage');
      return msgs;
    },
    send: async t => {
      if (mute) throw new Error('practice outage');
      sent.push(t);
      return 'sent';
    }
  });
  const morning = async (n, scan, { env = {}, msgs = [] } = {}) => {
    fs.writeFileSync(scanFile, JSON.stringify(scan));
    return main(Object.assign(common(msgs), { env: Object.assign({}, ENV, env), now: morningOf(n) }));
  };
  const fiveMinutes = (msgs = [], trouble) => keeper(Object.assign(common(msgs, trouble), { env: ENV }));
  // a scan as the daily scan writes it. held / buy: { coin: safety stop as a share of the price }
  const scanOf = (n, px, { up = true, share = 0.8, held = {}, buy = {}, more = {}, market = {} } = {}) =>
    Object.assign(
      {
        rules: DEFAULTS.rules,
        ranAt: new Date(morningOf(n) - 3 * 60000).toISOString(),
        market: Object.assign({ coreUp: up, coreShare: up ? share : 0, btcPx: px.BTC, btcUp: up, breadthOk: true }, market),
        picks: Object.keys(buy).map(sym => ({ sym, type: 'buy', entry: px[sym], risk: 0.1, size: 1, safety: px[sym] * buy[sym] })),
        coins: [
          ...COINS.map(sym => {
            const s = buy[sym] || held[sym];
            return { sym, status: buy[sym] ? 'buy' : held[sym] ? 'in' : 'out', safety: s ? px[sym] * s : null, top50: true, listed: true };
          }),
          ...Array.from({ length: 60 }, (_, i) => ({ sym: 'FILLER' + i, status: 'out' }))
        ]
      },
      more
    );
  const covered = (a, s) => a.stops[s].reduce((x, o) => x + +o.qty, 0) >= a.bal[s] * 0.97,
    stopAt = (a, s) => (a.stops[s].length ? +a.stops[s][0].triggerPrice / a.px[s] : 0),
    about = (x, y, off) => Math.abs(x / y - 1) <= off;
  const step = async (name, f) => {
    let r;
    try {
      r = { name, ok: true, note: (await f()) || '' };
    } catch (e) {
      r = e.unproven ? { name, ok: null, note: e.message } : { name, ok: false, note: e.message };
    }
    results.push(r);
    print(`${r.ok ? '✅' : r.ok === null ? '⚪' : '❌'} ${name}${r.note ? `: ${r.note}` : ''}`);
    return r.ok;
  };

  // ---------- before anything: the key, and what the practice account already holds ----------
  const connected = await step('Practice key works, clocks agree', async () => {
    const off = Math.abs((await raw.time()) - Date.now());
    need(off < 5000, `the clock is ${Math.round(off / 1000)} seconds off`);
    for (const s of COINS) await raw.cancelStops(s + 'USDT'); // left over from a rehearsal that was cut short
    const free = await raw.freeBalances();
    need((free.USDT || 0) >= START, `the practice account has only $${Math.floor(free.USDT || 0)} left. Make a new key on the practice site`);
    base = {};
    for (const s of ['USDT', 'BTC', ...COINS]) base[s] = free[s] || 0;
  });
  if (!connected) return results;

  try {
    await step('Refuses bad data and bad settings, and trades nothing', async () => {
      const { px } = await look(),
        n = posts.length,
        main1 = stateFile;
      stateFile = path.join(dir, 'refuse.json');
      const cases = [
        ["yesterday's scan", scanOf(0, px, { more: { ranAt: new Date(morningOf(-1)).toISOString() } }), {}, /hasn't run yet/],
        ['a wrong Bitcoin price', scanOf(0, px, { market: { btcPx: px.BTC * 1.2 } }), {}, /from the scan's/],
        ['a broken scan', scanOf(0, px, { more: { coins: [] } }), {}, /looks broken/],
        ['other rules', scanOf(0, px, { more: { rules: 'Pay Zone v0' } }), {}, /is set for/],
        ['a typing mistake in the settings', scanOf(0, px), { AT_MAX_DROP: '30' }, /doesn't make sense/]
      ];
      for (const [what, scan, env, why] of cases) {
        const r = await morning(0, scan, { env });
        need(!r.done && why.test(r.reason || ''), `${what} was not refused (${r.reason})`);
      }
      stateFile = main1;
      need(posts.length === n, 'an order went out');
      return `${cases.length} of ${cases.length} refused`;
    });

    await step('First morning: buys Bitcoin and two coins, each coin with a stop-loss', async () => {
      const { px } = await look(),
        n = posts.length,
        r = await morning(0, scanOf(0, px, { buy: { ETH: 0.9, SOL: 0.7 } })),
        a = await look();
      need(r.done, r.reason);
      need(about(a.worth.BTC, 320, 0.05), `Bitcoin is $${a.worth.BTC.toFixed(0)}, should be about $320`);
      for (const s of ['ETH', 'SOL']) {
        need(about(a.worth[s], 50, 0.05), `${s} is $${a.worth[s].toFixed(0)}, should be about $50`);
        need(a.stops[s].length === 1 && covered(a, s), `${s} has no full stop-loss`);
      }
      need(about(stopAt(a, 'ETH'), 0.9, 0.01), `the ETH stop-loss is at ${(stopAt(a, 'ETH') * 100).toFixed(1)}% of the price, should be 90%`);
      need(about(stopAt(a, 'SOL'), 0.81, 0.01), `the SOL stop-loss is at ${(stopAt(a, 'SOL') * 100).toFixed(1)}% of the price, should be 81%`);
      need(!read().check.red.length, read().check.red.join(' · '));
      const split = posts.slice(n).filter(p => p.symbol === 'BTCUSDT').length;
      need(split >= 3, 'the big order was not split');
      return `Bitcoin $${a.worth.BTC.toFixed(0)} in ${split} orders, ETH $${a.worth.ETH.toFixed(0)}, SOL $${a.worth.SOL.toFixed(0)}`;
    });

    await step('Same morning again: no double trade', async () => {
      const { px } = await look(),
        n = posts.length,
        r = await morning(0, scanOf(0, px, { buy: { ETH: 0.9, SOL: 0.7 } }));
      need(r.done, r.reason);
      need(posts.length === n, `${posts.length - n} order(s) went out`);
    });

    await step("Never sells Bitcoin it didn't buy", async () => {
      const { px } = await look(),
        n = posts.length,
        main1 = stateFile;
      stateFile = path.join(dir, 'cap.json');
      const r = await morning(0, scanOf(0, px, { held: { ETH: 0.9, SOL: 0.7 } }), { env: { AT_CAP_USD: '100' } });
      stateFile = main1;
      need(!r.done && /sell your Bitcoin/.test(r.reason || ''), `not refused (${r.reason})`);
      need(posts.length === n, 'an order went out');
    });

    await step('/status is answered', async () => {
      const n = sent.length;
      await fiveMinutes([message('/status')]);
      need(said(/Running/, n), 'no answer');
    });

    await step('/stop pauses it, stop-losses stay, and a stranger is ignored', async () => {
      const n = posts.length;
      await fiveMinutes([message('/stop')]);
      await fiveMinutes([message('/resume', { chat: 666 }), message('/sellall', { chat: 666 })]);
      const { px } = await look(),
        r = await morning(0, scanOf(0, px, { up: false })), // would sell everything if it weren't paused
        a = await look();
      need(!r.done && /paused/.test(r.reason || ''), `not paused (${r.reason})`);
      need(posts.length === n, 'an order went out while paused');
      need(a.stops.ETH.length && a.stops.SOL.length, 'a stop-loss disappeared');
    });

    await step('A missing stop-loss is put back, even while paused', async () => {
      await raw.cancelStops('SOLUSDT');
      need(!(await look()).stops.SOL.length, 'could not take the stop-loss off for the test');
      const n = sent.length;
      await fiveMinutes();
      const a = await look();
      need(a.stops.SOL.length === 1 && covered(a, 'SOL'), 'it was not put back');
      need(said(/Put back/, n), 'no message about it');
    });

    await step('/resume restarts it', async () => {
      await fiveMinutes([message('/resume')]);
      need(!read().paused, 'still paused');
    });

    await step('Telegram outage: warnings arrive late, not never', async () => {
      let n = sent.length;
      await fiveMinutes([message('/status')], { mute: true });
      await fiveMinutes();
      need(said(/Sent late/, n), 'the message was lost');
      n = sent.length;
      for (let k = 0; k < 3; k++) await fiveMinutes([], { deaf: true });
      need(said(/can't read your Telegram messages/, n), "no warning that /stop doesn't work");
      await fiveMinutes();
      need(said(/can read your Telegram messages again/, n), 'no all-clear');
    });

    await step('The stop-loss follows a rising price up', async () => {
      const { px } = await look(),
        r = await morning(0, scanOf(0, px, { held: { ETH: 0.95, SOL: 0.7 } })),
        a = await look();
      need(r.done, r.reason);
      need(a.stops.ETH.length === 1 && covered(a, 'ETH') && about(stopAt(a, 'ETH'), 0.95, 0.01), `it is at ${(stopAt(a, 'ETH') * 100).toFixed(1)}% of the price, should be 95%`);
    });

    await step('The 5-minute keeper moves a stop-loss down when it must', async () => {
      const { px } = await look();
      change(st => (st.guard.ETH.rule = px.ETH * 0.85));
      await fiveMinutes();
      const a = await look();
      need(a.stops.ETH.length === 1 && covered(a, 'ETH') && about(stopAt(a, 'ETH'), 0.85, 0.01), `it is at ${(stopAt(a, 'ETH') * 100).toFixed(1)}% of the price, should be 85%`);
    });

    await step('A stop-loss really sells when the price hits it', async () => {
      const n = sent.length;
      for (let k = 0; k < tries; k++) {
        await raw.cancelStops('ETHUSDT');
        const { px } = await look(),
          from = posts.length;
        await morning(0, scanOf(0, px, { held: { ETH: 0.9997, SOL: 0.7 } })); // a hair below the price
        const stop = posts.slice(from).filter(p => p.type === 'STOP_LOSS' && p.symbol === 'ETHUSDT').pop();
        for (let i = 0; i < 9; i++) {
          const a = await look();
          if (a.worth.ETH < 2) {
            const o = stop && (await raw.order('ETHUSDT', stop.id));
            need(o && o.status === 'Filled', 'ETH is gone, but not through its stop-loss');
            await fiveMinutes();
            need(said(/ETH is no longer in the account/, n), 'no message about it');
            return `sold $${o.usd.toFixed(0)} of ETH, and you were told`;
          }
          await wait(5000);
        }
      }
      throw Object.assign(new Error("not proven: the price didn't fall to it in time. Run the rehearsal again"), { unproven: true });
    });

    await step('Next morning: sells a coin that is out, buys a new one', async () => {
      const { px } = await look(),
        r = await morning(1, scanOf(1, px, { buy: { XRP: 0.85 } })),
        a = await look();
      need(r.done, r.reason);
      need(a.worth.SOL < 2 && !a.stops.SOL.length, 'SOL was not sold cleanly');
      need(about(a.worth.XRP, 50, 0.05) && covered(a, 'XRP'), 'XRP was not bought with a full stop-loss');
      need(!read().check.red.length, read().check.red.join(' · '));
    });

    await step('/withdraw: shows it first, gets the cash ready, and the money leaving is no alarm', async () => {
      let n = posts.length,
        m = sent.length;
      await fiveMinutes([message('/withdraw 50%')]);
      need(said(/WITHDRAW \$/, m), "it didn't show what it would do");
      need(posts.length === n && !read().wd, 'it acted before the yes');
      await fiveMinutes([message('/withdrawyes', { minutesAgo: 40 })]);
      need(posts.length === n && !read().wd, 'it acted on an old yes');
      await fiveMinutes([message('/withdrawyes')]);
      need(said(/is ready to withdraw/, m), 'the cash was not made ready');
      const amt = read().wd.amt,
        a = await look();
      need(a.bal.USDT >= amt - 0.01, `only $${a.bal.USDT.toFixed(0)} of $${amt.toFixed(0)} is there`);
      need(posts.slice(n).length > 0 && posts.slice(n).every(p => p.symbol === 'BTCUSDT' && p.side === 'SELL'), 'it did more than sell Bitcoin');
      need(a.worth.XRP > 30 && covered(a, 'XRP'), 'the coin pick was touched');
      let r = await morning(1, scanOf(1, a.px, { held: { XRP: 0.85 } }));
      need(r.done && (await look()).bal.USDT >= amt - 0.01, `the morning run spent money set aside (${r.reason || 'done'})`);
      base.USDT += amt; // nothing can really be withdrawn from the practice exchange: hide the money, as if it had left
      try {
        m = sent.length;
        await fiveMinutes();
        need(said(/withdrawal is complete/, m) && !read().wd, 'it did not notice the money leaving');
        r = await morning(1, scanOf(1, a.px, { held: { XRP: 0.85 } }));
        need(r.done && !read().paused, `the withdrawal was taken for a loss (${r.reason})`);
        need(!read().check.red.length, read().check.red.join(' · '));
      } finally {
        base.USDT -= amt; // and back again, for the steps that follow
      }
      return `$${amt.toFixed(0)} made ready`;
    });

    await step('Emergency brake: a sudden 50% loss pauses it', async () => {
      const { px } = await look(),
        n = posts.length;
      change(st => (st.lastValue = START * 2));
      const r = await morning(1, scanOf(1, px, { up: false }));
      need(!r.done && /fell \d+%/.test(r.reason || ''), `not stopped (${r.reason})`);
      need(posts.length === n, 'an order went out');
      need(read().paused, 'not paused');
      await fiveMinutes([message('/resume')]);
    });

    await step('Bitcoin turns down: everything goes to USDT', async () => {
      const { px } = await look(),
        r = await morning(2, scanOf(2, px, { up: false })),
        a = await look();
      need(r.done, r.reason);
      need(a.worth.BTC < 12 && COINS.every(s => a.worth[s] < 2 && !a.stops[s].length), 'something is still held');
      return `$${a.bal.USDT.toFixed(0)} in USDT`;
    });

    await step('/sellall asks first, ignores an old yes, then sells everything', async () => {
      const { px } = await look(),
        r = await morning(3, scanOf(3, px, { buy: { SOL: 0.8 } }));
      need(r.done, r.reason);
      let a = await look();
      need(a.worth.BTC > 100 && a.worth.SOL > 30, 'nothing was bought back to sell');
      const n = posts.length,
        m = sent.length;
      await fiveMinutes([message('/sellall')]);
      need(said(/ARE YOU SURE/, m), "it didn't ask");
      await fiveMinutes([message('/sellallyes', { minutesAgo: 40 })]);
      need(posts.length === n, 'it sold without a fresh yes');
      await fiveMinutes([message('/sellall')]);
      await fiveMinutes([message('/sellallyes')]);
      a = await look();
      need(a.worth.BTC < 12 && COINS.every(s => a.worth[s] < 2 && !a.stops[s].length), 'something is still held');
      need(said(/\/sellall is finished/, m), 'no message about it');
    });

    await step('After /sellall it stays out until /resume', async () => {
      const { px } = await look(),
        n = posts.length,
        r = await morning(4, scanOf(4, px, { buy: { SOL: 0.8 } }));
      need(!r.done && posts.length === n, 'it bought again');
    });

    await step('The money adds up', async () => {
      const a = await look(),
        end = (a.bal.USDT || 0) + ['BTC', ...COINS].reduce((x, s) => x + a.worth[s], 0);
      need(Math.abs(end / START - 1) < 0.03, `$${START} became $${end.toFixed(2)}`);
      return `$${START} became $${end.toFixed(2)} after ${posts.length} practice orders`;
    });
  } finally {
    for (const s of COINS) await raw.cancelStops(s + 'USDT').catch(() => {});
  }
  return results;
}
module.exports = { rehearse };

// Asks for one value without showing it
function ask(question) {
  return new Promise(done => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, x => {
      rl.close();
      process.stdout.write('\n');
      done(x.trim());
    });
    rl._writeToOutput = () => {};
  });
}
if (require.main === module)
  (async () => {
    const own = '/opt/payzone/autotrade',
      botDir = path.resolve(process.argv[2] || (fs.existsSync(own) ? own : path.join(__dirname, '..', 'autotrade')));
    if (process.getuid && process.getuid() === 0) {
      process.setgroups([]);
      process.setgid(65534);
      process.setuid(65534); // nobody
    }
    process.chdir('/');
    console.log('PAY ZONE REHEARSAL (practice exchange, fake money). Your real bot and real account are not touched.\n');
    const key = await ask('Practice API key (nothing shows as you paste): '),
      secret = await ask('Practice secret key: ');
    if (!key || !secret) throw new Error('no key entered');
    console.log(`Got them (${key.length} and ${secret.length} characters). This takes 3 to 12 minutes.\n`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payzone-rehearsal-')),
      log = console.log;
    console.log = () => {}; // the bot's own log lines
    let r;
    try {
      r = await rehearse({ botDir, dir, key, secret, print: log });
    } finally {
      console.log = log;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const bad = r.filter(x => x.ok === false).length,
      open = r.filter(x => x.ok === null).length;
    console.log(`\nRESULT: ${r.filter(x => x.ok).length} of ${r.length} worked${bad ? `, ${bad} FAILED` : ''}${open ? `, ${open} not proven` : ''}.`);
    process.exitCode = bad ? 1 : 0;
  })().catch(e => {
    console.error('The rehearsal stopped: ' + e.message);
    process.exitCode = 1;
  });
