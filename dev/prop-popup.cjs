// Property tests for popup.js (real popup in the fake DOM) on top of the real
// background.js / offscreen.js world.
const { createWorld } = require('./sw-harness.cjs');
const { openPopup } = require('./popup-harness.cjs');
const { property, finish, sleep } = require('./prop-lib.cjs');

const S = '?sig=ok';
const PAGE = 'https://www.skool.com/c/classroom?md=abc';
const LOOMID = 'a'.repeat(32);
const LOOM_HLS = 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S;
const topFrame = () => ({ frameId: 0, url: PAGE, documentId: 'doc-top' });
const loomWorld = (opts = {}) =>
  createWorld({ frames: { 1: [topFrame(), { frameId: 5, url: 'https://www.loom.com/embed/' + LOOMID, documentId: 'doc-l1' }] }, loomApi: (ep) => (ep === 'raw-url' ? { url: 'https://cdn.test/direct.mp4?sig=ok' } : null), ...opts });
const push = (p, job) => p.listeners.forEach((f) => f({ type: 'job:update', job }, { id: 'ext' }, () => {}));

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: once a job has finished, no slow/in-flight Chrome-download progress
  // lookup may repaint the card with "Downloading..." or bring Cancel back; the
  // final card state is a function of the final job only, whatever the lookup
  // latency was relative to the save.
  // Bug: a poll that resolved after the job finished overwrote "Saved".
  await property('popup: stale download-progress poll never overwrites a finished card', {
    n: 12,
    gen: (rng) => ({ downloadDelay: rng.pick([100, 200, 300]), latency: rng.pick([0, 50, 400, 900, 1500]) }),
    check: async (c) => {
      const w = loomWorld({ downloadDelay: c.downloadDelay });
      w.startSW();
      await sleep(20);
      w.req(1, LOOM_HLS, { frameId: 5, documentId: 'doc-l1' });
      await sleep(20);
      w.chrome.downloads.search = (q) => new Promise((r) => setTimeout(() => r([{ id: q.id, state: 'in_progress', bytesReceived: 5e6, totalBytes: 1e7 }]), c.latency));
      const p = openPopup(w);
      await sleep(80);
      const card = p.cards()[0];
      if (!card) return 'no card';
      await p.cardInfo(card).btn.click();
      await w.until(async () => (await w.jobs()).some((j) => j.status === 'done'), 10000, 'job done');
      await sleep(c.latency + 1200); // every in-flight poll has now resolved
      const i = p.cardInfo(p.cards()[0]);
      if (!/Saved ✓/.test(i.status.textContent)) return `finished card shows "${i.status.textContent}"`;
      if (i.cancel.style.display !== 'none') return 'Cancel visible on a finished card';
      if (i.btn.disabled) return 'button still disabled on a finished card';
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: whenever the popup's list request fails or is slow, (1) an unanswered
  // request is never presented as "nothing detected", and (2) job updates that
  // arrive during boot - before or after the reply - are never lost: an active
  // job always ends up on screen with its Cancel button.
  // Bugs: SW unreachable rendered "No videos detected"; updates received while
  // booting for a URL the list does not show were dropped.
  await property('popup: boot never loses a job update or mislabels an unreachable worker', {
    n: 30,
    gen: (rng) => ({
      listFails: rng.bool(0.4),
      listDelay: rng.pick([0, 40, 120, 250]),
      updateAt: rng.pick([0, 10, 60, 200, 400]),
      listedUrl: rng.bool(),
    }),
    check: async (c) => {
      const w = loomWorld();
      w.startSW();
      await sleep(15);
      w.req(1, LOOM_HLS, { frameId: 5, documentId: 'doc-l1' });
      await sleep(15);
      const orig = w.deliver;
      w.deliver = (from, msg, cb) => {
        if (msg.type !== 'popup:list') return orig(from, msg, cb);
        setTimeout(() => {
          if (c.listFails) { w.chrome.runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' }; cb(undefined); w.chrome.runtime.lastError = undefined; }
          else orig(from, msg, cb);
        }, c.listDelay);
      };
      const p = openPopup(w);
      const job = { id: 'jsyn', tabId: 1, url: c.listedUrl ? LOOM_HLS : 'https://cdn.test/other/master.m3u8' + S, kind: 'hls', name: 'x', status: 'downloading', stage: 'download', done: 3, total: 10, updatedAt: Date.now() };
      setTimeout(() => push(p, job), c.updateAt);
      await sleep(Math.max(c.listDelay, c.updateAt) + 250);
      const text = p.list.textContent;
      if (c.listFails && (!/isn't responding/.test(text) || /No videos detected/.test(text))) return `unreachable worker shown as: ${text.slice(0, 80)}`;
      const shown = p.cards().map((k) => p.cardInfo(k)).some((i) => i.cancel.style.display === 'block');
      if (!shown) return `active job update (at ${c.updateAt}ms, reply at ${c.listDelay}ms) is not on screen: ${text.slice(0, 80)}`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: with no usable active tab (no tab at all, or one without an id such as a
  // restricted page) the popup asks the worker nothing, says so, and never claims
  // a lesson was scanned.
  await property('popup: no active tab -> hint, no list request', {
    n: 6,
    gen: (rng) => ({ tab: rng.pick(['null', 'no-id']) }),
    check: async (c) => {
      const w = loomWorld();
      w.startSW();
      await sleep(10);
      let lists = 0;
      const orig = w.deliver;
      w.deliver = (from, msg, cb) => { if (msg.type === 'popup:list') lists++; return orig(from, msg, cb); };
      const p = openPopup(w, { tab: c.tab === 'null' ? null : { url: 'chrome://extensions', title: 'Extensions' } });
      await sleep(120);
      if (lists) return `${lists} popup:list request(s) sent without a tab id`;
      if (/No videos detected/.test(p.list.textContent) || !/tab/i.test(p.list.textContent)) return `popup says: ${p.list.textContent.slice(0, 80)}`;
    },
  });

  finish();
})();
