'use strict';
// Pay Zone data layer for the GitHub page. The app (app.js) talks to the same small database interface that
// claude.ai provides (claude.use('db') / claude.use('user')); here it is backed by the scan files in data/ and,
// for your own trades, this browser's storage. The claude.ai copy has no such file: claude.ai supplies the database.
window.PZ_ENV = 'github';
(() => {
  const get = f =>
    fetch('data/' + f + '?t=' + Date.now(), { cache: 'no-store' }).then(r => {
      if (!r.ok) throw new Error(r.status);
      return r.json();
    });
  const KEY = 'payzone-trades-v1';
  const load = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '{}');
    } catch {
      return {};
    }
  };
  const save = o => {
    try {
      localStorage.setItem(KEY, JSON.stringify(o));
      localStorage.setItem(KEY + '-changed', new Date().toISOString());
      setTimeout(() => window.PZ_BACKUP && window.PZ_BACKUP(), 0);
      return true;
    } catch {
      return false;
    }
  };
  const subs = new Set();
  const emit = () => {
    const o = load();
    const q = { docs: Object.keys(o).map(id => ({ id, data: () => o[id] })) };
    subs.forEach(cb => cb(q));
  };
  const tradeDoc = id => ({
    set: async d => {
      const o = load();
      o[id] = d;
      if (!save(o)) throw new Error('storage');
      emit();
    },
    update: async d => {
      const o = load();
      o[id] = Object.assign({}, o[id], d);
      if (!save(o)) throw new Error('storage');
      emit();
    },
    delete: async () => {
      const o = load();
      delete o[id];
      save(o);
      emit();
    }
  });
  const fileDoc = f => ({
    onSnapshot: (cb, err) => {
      const run = () =>
        get(f)
          .then(j => cb({ exists: true, data: () => j }))
          .catch(e => (String(e).includes('404') ? cb({ exists: false }) : err && err(e)));
      run();
      const t = setInterval(run, 30 * 60 * 1000);
      return () => clearInterval(t);
    }
  });
  const db = {
    doc: p =>
      p === 'scan/latest'
        ? fileDoc('scan.json')
        : p === 'backtest/strategy'
          ? fileDoc('strategy.json')
          : p === 'robust/latest'
            ? fileDoc('robust.json')
            : p === 'health/latest'
              ? fileDoc('health.json')
              : p.startsWith('data/users/')
                ? {
                    collection: () => ({
                      onSnapshot: cb => {
                        subs.add(cb);
                        setTimeout(emit, 0);
                        return () => subs.delete(cb);
                      },
                      doc: tradeDoc
                    })
                  }
                : {
                    onSnapshot: cb => {
                      cb({ exists: false });
                      return () => {};
                    }
                  },
    collection: () => ({
      orderBy: () => ({
        limit: n => ({
          onSnapshot: cb => {
            get('history.json')
              .then(a =>
                cb({
                  docs: a
                    .slice()
                    .reverse()
                    .slice(0, n)
                    .map(h => ({ data: () => h }))
                })
              )
              .catch(() => cb({ docs: [] }));
            return () => {};
          }
        })
      })
    })
  };
  window.addEventListener('storage', e => {
    if (e.key === KEY) emit();
  });
  window.PZ_TRADES = { KEY, load, save, emit };
  window.claude = {
    use: async n => (n === 'db' ? db : n === 'user' ? { id: async () => 'device', canEdit: async () => false } : null)
  };
})();
