// Property tests for content.js (real file in a vm with a scripted DOM/chrome).
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { property, finish, sleep } = require('./prop-lib.cjs');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

// A page whose videos we control; timers are manual (tick() = the 3s interval).
function loadContent({ send }) {
  const state = { urls: [], observers: 0, interval: null, runtimeId: 'ext' };
  const doc = {
    documentElement: {},
    querySelectorAll: (sel) => (sel === 'video' ? state.urls.map((u) => ({ currentSrc: u, src: '' })) : []),
  };
  class MO { constructor() { state.observers++; } observe() {} disconnect() {} }
  const chrome = {
    runtime: {
      get id() { return state.runtimeId; },
      sendMessage: (m) => send(m),
      onMessage: { addListener() {} },
    },
  };
  const ctx = {
    chrome, document: doc, MutationObserver: MO, URL, location: { href: 'https://x.test/?md=1', origin: 'https://x.test' }, console, Set, Map, Promise,
    setTimeout: () => 1, clearTimeout() {}, setInterval: (f) => (state.interval = f, 1), clearInterval() {},
  };
  ctx.window = ctx;
  ctx.top = ctx;
  vm.createContext(ctx);
  const inject = () => vm.runInContext(SRC, ctx, { filename: 'content.js' });
  inject();
  return { state, ctx, inject, tick: () => state.interval?.() };
}

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: a detected media URL is "reported" only when its delivery to the service
  // worker succeeded. For any pattern of failed sends (async rejection, sync
  // throw) and slow acks, every URL that stays in the page is eventually
  // delivered, exactly once, and a persistently failing URL is retried only a
  // bounded number of times.
  // Bug: URLs were marked reported before sending, so one send to a sleeping
  // worker lost them for the life of the page.
  await property('content: every detected URL is delivered once, despite failed sends', {
    n: 150,
    gen: (rng) => {
      const urls = Array.from({ length: rng.int(1, 2) }, (_, i) => ({ u: 'https://cdn.test/v' + i + '.mp4', appear: rng.int(0, 4), budget: rng.int(0, 2), mode: rng.pick(['reject', 'throw', 'reject']) }));
      return { urls, lat: rng.pick([0, 0, 2, 7]) };
    },
    check: async (c) => {
      const budget = Object.fromEntries(c.urls.map((x) => [x.u, x.budget]));
      const sends = {};
      const delivered = {};
      const send = (m) => {
        const fail = m.urls.some((u) => budget[u] > 0);
        m.urls.forEach((u) => { sends[u] = (sends[u] || 0) + 1; if (budget[u] > 0 && fail) budget[u]--; });
        if (fail) {
          const throwing = c.urls.find((x) => x.u === m.urls[0])?.mode === 'throw';
          if (throwing) throw new Error('Extension context invalidated');
          return new Promise((_, rej) => setTimeout(() => rej(new Error('Could not establish connection')), c.lat));
        }
        return new Promise((res) => setTimeout(() => { m.urls.forEach((u) => (delivered[u] = (delivered[u] || 0) + 1)); res(); }, c.lat));
      };
      const page = loadContent({ send });
      for (let t = 0; t < 14; t++) {
        for (const x of c.urls) if (x.appear === t && !page.state.urls.includes(x.u)) page.state.urls.push(x.u);
        page.tick();
        await sleep(c.lat + 3);
      }
      for (const x of c.urls) {
        if ((delivered[x.u] || 0) !== 1) return `${x.u} delivered ${delivered[x.u] || 0} times (sends ${sends[x.u] || 0}, budget ${x.budget})`;
        if (sends[x.u] > 1 + c.urls.reduce((n, y) => n + y.budget, 0)) return `${x.u} sent ${sends[x.u]} times`;
      }
    },
  });

  // Bounded retry: a URL whose delivery never succeeds must not be re-sent forever.
  await property('content: a never-delivered URL is retried a bounded number of times', {
    n: 10,
    gen: (rng) => ({ ticks: rng.int(12, 30) }),
    check: async (c) => {
      let sends = 0;
      const page = loadContent({ send: () => { sends++; return Promise.reject(new Error('down')); } });
      page.state.urls.push('https://cdn.test/never.mp4');
      for (let t = 0; t < c.ticks; t++) { page.tick(); await sleep(2); }
      if (sends > 8) return `${sends} sends for one undeliverable URL over ${c.ticks} ticks`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: an orphaned copy (extension reloaded) stops quietly, and a freshly
  // injected copy in the same world always starts up (is not blocked by the
  // dead copy's "already loaded" flag).
  await property('content: a re-injected copy starts after the old one was orphaned', {
    n: 10,
    gen: (rng) => ({ ticksBefore: rng.int(0, 3), ticksAfterDeath: rng.int(1, 3) }),
    check: async (c) => {
      const page = loadContent({ send: () => Promise.resolve() });
      for (let i = 0; i < c.ticksBefore; i++) page.tick();
      page.state.runtimeId = undefined; // extension reloaded: old copy is orphaned
      for (let i = 0; i < c.ticksAfterDeath; i++) page.tick();
      page.state.runtimeId = 'ext'; // the new extension instance injects a fresh copy
      const before = page.state.observers;
      page.inject();
      if (page.state.observers === before) return 'the fresh copy did not start (blocked by the orphan\'s loaded flag)';
    },
  });

  finish();
})();
