// Model-based properties for detection bookkeeping (SPA navigation, "earlier"
// items, Loom placeholders) through the real background.js + popup.js.
const { createWorld } = require('./sw-harness.cjs');
const { openPopup } = require('./popup-harness.cjs');
const { property, finish, sleep } = require('./prop-lib.cjs');

const S = '?sig=ok';
const topUrl = (md) => 'https://www.skool.com/c/classroom?md=' + md;
const topFrame = (md = 'abc') => ({ frameId: 0, url: topUrl(md), documentId: 'doc-top' });
const LOOMID = 'a'.repeat(32);
const LOOM_PLACEHOLDER = 'https://www.loom.com/embed/' + LOOMID;
const LOOM_HLS = 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S;

(async () => {
  // ---------------------------------------------------------------------------
  // RULE (model-based): for any interleaving of detections and SPA lesson changes,
  // an item is offered as "earlier" exactly while it was detected before the last
  // lesson change and not re-detected since; fresh items are never labelled
  // earlier; earlier items are dropped after a second change; and the popup
  // never gives an earlier video the current lesson's name (or saves it under it).
  // Bug: a previous lesson's video was offered/saved under this lesson's title.
  await property('SPA navigation: earlier/fresh labelling matches the model, earlier is never named after this lesson', {
    n: 30,
    gen: (rng) => {
      let md = 0;
      return { ops: Array.from({ length: rng.int(2, 9) }, () => (rng.bool(0.3) ? { k: 'spa', md: ++md } : { k: 'detect', v: rng.int(0, 3) })), click: rng.int(0, 2) };
    },
    check: async (c) => {
      const w = createWorld({ frames: { 1: [topFrame()] } });
      w.startSW();
      await sleep(10);
      const model = new Map(); // url -> { stale, at }
      let lastTop = topUrl('abc');
      let ts = Date.now() - 100_000;
      w.events.onCommitted.fire({ tabId: 1, frameId: 0, url: lastTop, documentId: 'doc-top', timeStamp: ts, documentLifecycle: 'active' });
      await sleep(5);
      for (const op of c.ops) {
        ts += 100;
        if (op.k === 'detect') {
          const url = `https://cdn.test/direct.mp4${S}&v=${op.v}`;
          w.req(1, url, { ct: 'video/mp4', timeStamp: ts });
          const m = model.get(url);
          if (!m) model.set(url, { stale: false, at: ts });
          else if (m.stale && ts > m.at) Object.assign(m, { stale: false, at: ts });
        } else {
          const url = topUrl('md' + op.md);
          w.events.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, url, timeStamp: ts });
          if (url !== lastTop) {
            lastTop = url;
            for (const [u, m] of [...model]) if (m.at < ts) (m.stale ? model.delete(u) : (m.stale = true));
          }
        }
        await sleep(6);
      }
      const reply = await w.popup({ type: 'popup:list', tabId: 1 });
      const listed = [...reply.primary, ...reply.extra];
      const got = Object.fromEntries(listed.map((i) => [i.url, i.role]));
      if (listed.length !== model.size) return `listed ${listed.length} items, model has ${model.size}: ${JSON.stringify(got)}`;
      for (const [u, m] of model) {
        const role = got[u];
        if (!role) return `${u} missing from the list`;
        if (m.stale !== (role === 'earlier')) return `${u}: model stale=${m.stale} but role=${role}`;
      }
      const anyFresh = [...model.values()].some((m) => !m.stale);
      if (anyFresh && reply.primary.some((i) => i.role === 'earlier')) return 'an earlier item is primary although fresh ones exist';
      // The popup: earlier cards are called "Earlier video", never this lesson's name.
      const p = openPopup(w, { tab: { id: 1, url: lastTop, title: 'Lesson Two - Skool' }, lesson: { number: 2, total: 3 } });
      await sleep(120);
      const infos = p.cards().map((k) => p.cardInfo(k));
      const earlierCards = infos.filter((i) => /^Earlier video/.test(i.fname));
      const named = infos.filter((i) => /Lesson Two/.test(i.fname));
      const staleN = [...model.values()].filter((m) => m.stale).length;
      if (earlierCards.length + named.length !== infos.length) return `unexpected card names: ${infos.map((i) => i.fname)}`;
      if (earlierCards.length > staleN) return `${earlierCards.length} "Earlier video" cards for ${staleN} earlier items`;
      if (named.length > model.size - staleN) return `${named.length} cards carry this lesson's name for ${model.size - staleN} fresh items`;
      // And saving an earlier card must not name the file after this lesson.
      const target = earlierCards[c.click % Math.max(1, earlierCards.length)];
      if (target) {
        await target.btn.click();
        await w.until(() => w.downloads.length, 15000, 'download');
        if (/Lesson Two/.test(w.downloads[0].filename)) return `an earlier video was saved as ${w.downloads[0].filename}`;
      }
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: one Loom player is one video: whichever order the placeholder listing,
  // a job started from the placeholder and the real playlist detection happen
  // in, the popup offers at most one startable card for that player (the job's
  // own card stays visible but is not a second download button), and starting it
  // never produces a second concurrent job.
  // Bug: after pressing play mid-download the popup showed two cards/two jobs.
  await property('Loom: one player is one downloadable card, in any event order', {
    n: 20,
    gen: (rng) => ({ ops: Array.from({ length: rng.int(1, 6) }, () => rng.pick(['list', 'startPlaceholder', 'real', 'real', 'cancelJob', 'wait'])), downloadDelay: rng.pick([20, 400, 3000]) }),
    check: async (c) => {
      const w = createWorld({
        frames: { 1: [topFrame(), { frameId: 5, url: LOOM_PLACEHOLDER + '?sid=1', documentId: 'dl1' }] },
        loomApi: (ep) => (ep === 'raw-url' ? { url: 'https://cdn.test/direct.mp4' + S } : null),
        downloadDelay: c.downloadDelay,
      });
      w.startSW();
      await sleep(10);
      let jobId = null;
      for (const op of c.ops) {
        if (op === 'list') await w.popup({ type: 'popup:list', tabId: 1 });
        else if (op === 'startPlaceholder') {
          const lst = await w.popup({ type: 'popup:list', tabId: 1 });
          const ph = lst.primary.find((i) => i.url.startsWith(LOOM_PLACEHOLDER));
          if (ph) jobId = (await w.popup({ type: 'popup:download', tabId: 1, pageUrl: topUrl('abc'), quality: 'highest', folder: '', saveAs: false, item: { kind: 'hls', name: 'L', url: ph.url } })).jobId;
        } else if (op === 'real') w.req(1, LOOM_HLS, { frameId: 5, documentId: 'dl1' });
        else if (op === 'cancelJob' && jobId) await w.popup({ type: 'popup:cancel', jobId });
        await sleep(15);
      }
      const p = openPopup(w, { tab: { id: 1, url: topUrl('abc'), title: 'Lesson One - Skool' }, lesson: { number: 1, total: 3 } });
      await sleep(150);
      const startable = p.cards().map((k) => p.cardInfo(k)).filter((i) => i.btn.style.display !== 'none');
      if (startable.length > 1) return `${startable.length} startable cards for one Loom player: ${startable.map((i) => i.fname)}`;
      const active = (await w.jobs()).filter((j) => !['done', 'error', 'canceled'].includes(j.status));
      if (active.length > 1) return `${active.length} concurrent jobs for one Loom player`;
      if (startable.length === 1 && !startable[0].btn.disabled) {
        await startable[0].btn.click();
        await sleep(100);
        const nowActive = (await w.jobs()).filter((j) => !['done', 'error', 'canceled'].includes(j.status));
        if (nowActive.length > 1) return `starting the card created a second concurrent job (${nowActive.length})`;
      }
    },
  });

  finish();
})();
