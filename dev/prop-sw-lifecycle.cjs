// End-to-end lifecycle properties: real background.js + real offscreen.js (+ the
// ffmpeg core for HLS jobs) under randomized cancel and worker-restart timing.
const vm = require('vm');
const { createWorld } = require('./sw-harness.cjs');
const { property, finish, sleep } = require('./prop-lib.cjs');

const S = '?sig=ok';
const PAGE = 'https://www.skool.com/c/classroom?md=abc';
const LOOMID = 'a'.repeat(32);
const topFrame = () => ({ frameId: 0, url: PAGE, documentId: 'doc-top' });
const TERM = ['done', 'error', 'canceled'];
const KINDS = {
  file: { url: 'https://cdn.test/direct.mp4' + S, kind: 'file', server: {} },
  hls: { url: 'https://cdn.test/fmp4/master.m3u8' + S, kind: 'hls', server: {} },
};
const download = (w, it) => w.popup({ type: 'popup:download', tabId: 1, pageUrl: PAGE, quality: 'highest', folder: 'Course', saveAs: false, item: { kind: it.kind, name: '01 - Lesson', url: it.url } });
const waitTerminal = (w, id, ms = 60000) => w.until(async () => { const j = (await w.jobs()).find((x) => x.id === id); return j && TERM.includes(j.status) && j; }, ms, 'job to finish');

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: a Cancel at ANY instant of a job's life (before the offscreen handoff,
  // mid-download, mid-mux, while Chrome is starting the save, right after it) ends
  // with the job "canceled" - or "done" if it genuinely finished first - and then:
  // nothing is left running (no auth rules, no live blob, offscreen closed), the
  // browser-wide download UI is restored, and no completed file exists for a job
  // that reports "canceled".
  // Bugs: cancel windows around ensureOffscreen/assemble ack and around
  // chrome.downloads.download; canceled jobs leaving rules/blobs/UI hold behind.
  await property('cancel at any time -> canceled, nothing left behind', {
    n: 40,
    gen: (rng) => ({
      path: rng.pick(['file', 'file', 'loom', 'hls']),
      cancelAt: rng.pick([0, 1, 3, 8, 15, 30, 60, 120, 250, 600, 1500]),
      cookieMs: rng.pick([0, 0, 20]),
      saveMs: rng.pick([0, 40, 200]),
    }),
    check: async (c) => {
      const frames = { 1: [topFrame(), ...(c.path === 'loom' ? [{ frameId: 5, url: 'https://www.loom.com/embed/' + LOOMID, documentId: 'doc-l1' }] : [])] };
      const w = createWorld({
        frames, server: { delayMs: c.path === 'hls' ? 10 : 15 }, downloadDelay: 30,
        loomApi: (ep) => (ep === 'raw-url' ? { url: 'https://cdn.test/direct.mp4' + S } : null),
      });
      if (c.cookieMs) w.chrome.cookies.getAll = async () => { await sleep(c.cookieMs); return []; };
      const origDl = w.chrome.downloads.download;
      w.chrome.downloads.download = async (o) => { await sleep(c.saveMs); return origDl(o); };
      w.startSW();
      await sleep(10);
      const it = c.path === 'loom' ? { url: 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S, kind: 'hls' } : KINDS[c.path];
      if (c.path === 'loom') w.req(1, it.url, { frameId: 5, documentId: 'doc-l1' });
      const res = await download(w, it);
      await sleep(c.cancelAt);
      await w.popup({ type: 'popup:cancel', jobId: res.jobId });
      const j = await waitTerminal(w, res.jobId);
      await sleep(500); // late steps / download events / debounced persists settle
      const fin = (await w.jobs()).find((x) => x.id === res.jobId);
      if (fin.status !== j.status) return `status changed after finishing: ${j.status} -> ${fin.status}`;
      if (!['canceled', 'done'].includes(fin.status)) return `ended ${fin.status}: ${fin.error} | ${fin.detail}`;
      if (w.sessionRules.length) return `${w.sessionRules.length} auth rule(s) left behind after ${fin.status}`;
      if (w.uiOptions.length && w.uiOptions.at(-1) !== true) return 'download UI left disabled';
      if (w.offscreen && w.offscreen.off.blobs.size) return `${w.offscreen.off.blobs.size} blob(s) still alive`;
      if (w.offscreen) {
        const st = await new Promise((r) => w.offscreen.listeners[0]({ type: 'offscreen:status' }, { id: 'ext' }, r));
        if (st.active || st.queued.length) return `offscreen still working on a finished job: ${JSON.stringify(st)}`;
      }
      if (fin.status === 'canceled' && w.downloads.some((d) => d.state === 'complete')) return 'a completed file exists for a canceled job';
      if (fin.status === 'canceled' && w.downloads.some((d) => d.state === 'in_progress')) return 'a download is still in progress for a canceled job';
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: killing the service worker at ANY moment (it is idle-terminated in real
  // Chrome) and waking it - by the offscreen's report, or by the popup polling
  // after a long quiet period - never loses or fails a healthy job, and never
  // saves it twice: the job ends "done" with exactly one saved file.
  // Bugs: startup reconcile with a stale idle failing the very job whose
  // offscreen:done woke the worker; frame fallback/restart paths.
  await property('worker killed at any moment -> job still done, saved exactly once', {
    n: 40,
    gen: (rng) => ({
      path: rng.pick(['file', 'file', 'hls', 'frame']),
      killAt: rng.pick([0, 5, 15, 30, 60, 100, 200, 500, 900]),
      ageS: rng.pick([0, 10, 90, 900]),
      polls: rng.int(0, 2),
    }),
    check: async (c) => {
      const frames = { 1: [topFrame(), ...(c.path === 'frame' ? [{ frameId: 3, url: 'https://player.cdn.test/embed/1', documentId: 'doc-p' }] : [])] };
      const w = createWorld({ frames, downloadDelay: 20, server: { delayMs: 15, forbidOmit: c.path === 'frame' } });
      w.autoWake = true;
      w.startSW();
      await sleep(10);
      const it = c.path === 'frame' ? { url: 'https://cdn.test/muxed/hi/index.m3u8' + S, kind: 'hls' } : KINDS[c.path];
      const res = await download(w, it);
      await sleep(c.killAt);
      if (w.sw) {
        await sleep(20); // debounced persists are "soon"; make sure the last job state is stored
        w.killSW();
        const s = await w.session.get('jobs');
        s.jobs.forEach((j) => (j.updatedAt -= c.ageS * 1000));
        await w.session.set(s);
      }
      for (let i = 0; i < c.polls; i++) {
        await sleep(40);
        if (!w.sw) w.startSW();
        await w.popup({ type: 'popup:list', tabId: 1 });
      }
      const j = await waitTerminal(w, res.jobId, 90000);
      await sleep(300);
      const fin = (await w.jobs()).find((x) => x.id === res.jobId);
      if (fin.status !== 'done') return `ended ${fin.status}: ${fin.error} | ${fin.detail}`;
      const saves = w.downloads.length + w.log.filter((l) => l.startsWith('frame-save')).length;
      if (saves !== 1) return `${saves} files saved for one job`;
      if (w.sessionRules.length) return `${w.sessionRules.length} auth rule(s) left behind`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: once a job is canceled, no further work is done for it - not while it
  // is running, not while it waits in the offscreen queue (and then starts after
  // the job ahead of it) - and the other job is unaffected.
  // Bugs: cancel landing between the offscreen handoff and its ack; cancel of a
  // queued job; canceled work that kept downloading in the background.
  await property('a canceled job never fetches again; the other job still completes', {
    n: 8,
    gen: (rng) => ({ cancelAt: rng.pick([0, 20, 60, 150, 400, 900, 1600]), holdAck: rng.bool(0.4) }),
    check: async (c) => {
      const w = createWorld({ frames: { 1: [topFrame()] }, server: { delayMs: 100 }, downloadDelay: 20 });
      w.startSW();
      await sleep(10);
      const a = await download(w, { kind: 'hls', url: 'https://cdn.test/split/master.m3u8' + S });
      await w.until(() => w.offscreen, 5000, 'offscreen');
      let release;
      if (c.holdAck) {
        // Delay B's assemble hand-off so the cancel can land between hand-off and ack.
        const gate = new Promise((r) => (release = r));
        const send = w.chrome.runtime.sendMessage;
        w.chrome.runtime.sendMessage = (m, cb) => (m.type === 'offscreen:assemble' && m.item.url.includes('muxed') ? void gate.then(() => send(m, cb)) : send(m, cb));
      }
      const b = await download(w, { kind: 'hls', url: 'https://cdn.test/muxed/master.m3u8' + S });
      await sleep(c.cancelAt);
      const already = ((await w.jobs()).find((x) => x.id === b.jobId) || {}).status;
      await w.popup({ type: 'popup:cancel', jobId: b.jobId });
      release?.();
      if (['done', 'error'].includes(already)) return; // finished before the cancel: nothing to check
      await sleep(150); // requests already on the wire may still land
      const hits = () => [...w.server.hits.entries()].filter(([k]) => k.startsWith('muxed')).reduce((n, [, v]) => n + v, 0);
      const h0 = hits();
      const ja = await waitTerminal(w, a.jobId, 90000);
      await sleep(700); // the queue moves on to whatever is behind A
      const jb = (await w.jobs()).find((x) => x.id === b.jobId);
      if (jb.status !== 'canceled') return `B ended ${jb.status} (${jb.error || ''})`;
      if (hits() !== h0) return `canceled job kept fetching: ${hits() - h0} request(s) after its cancel`;
      if (ja.status !== 'done') return `unrelated job A ended ${ja.status}: ${ja.error}`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: the in-page (frame) fallback cannot be interrupted, so it re-asks the
  // service worker before saving; once a Cancel has returned, the page must never
  // save a file afterwards, and the job stays canceled.
  // Bug: a canceled in-page download still wrote its file to Downloads.
  await property('frame fallback: no file is saved after Cancel returned', {
    n: 12,
    gen: (rng) => ({ cancelOn: rng.pick(['time', 'check', 'afterLast', 'afterLast']), cancelAt: rng.pick([0, 30, 100, 250, 500, 900, 1400, 2500]), delay: rng.pick([20, 60]) }),
    check: async (c) => {
      const frames = { 1: [topFrame(), { frameId: 3, url: 'https://player.cdn.test/embed/1', documentId: 'doc-p' }] };
      const w = createWorld({ frames, server: { forbidOmit: true, delayMs: c.delay } });
      const saves = [];
      const push = w.log.push.bind(w.log);
      const lateSaves = [];
      w.log.push = (x) => {
        if (String(x).startsWith('frame-save')) {
          saves.push(Date.now());
          // Ask the worker's own state: was the job already canceled when the page wrote the file?
          const st = vm.runInContext('[...jobs.values()].map((j) => j.status)', w.sw);
          if (st.some((x) => x === 'canceled')) lateSaves.push(x);
        }
        return push(x);
      };
      w.startSW();
      await sleep(10);
      let jobId = null;
      let canceledAt = Infinity;
      let progressSeen = 0;
      // Adversarial timing: the Cancel can also land exactly when the page asks
      // "still wanted?" before saving, or on the first progress report.
      const ls = w.events.onMessage._ls;
      ls.forEach((fn, i) => {
        ls[i] = (msg, sender, respond) => {
          const mine = msg.type === 'frame:progress' && jobId && canceledAt === Infinity;
          if (mine && c.cancelOn === 'check' && msg.check) {
            canceledAt = -1;
            w.popup({ type: 'popup:cancel', jobId }).then(() => { canceledAt = Date.now(); fn(msg, sender, respond); });
            return true;
          }
          if (mine && c.cancelOn === 'afterLast' && !msg.check && msg.total && msg.done === msg.total) {
            // Answer "not canceled" for the last progress report, then cancel in the gap before the page saves.
            const r = fn(msg, sender, respond);
            canceledAt = -1;
            w.popup({ type: 'popup:cancel', jobId }).then(() => { canceledAt = Date.now(); });
            return r;
          }
          return fn(msg, sender, respond);
        };
      });
      const res = await download(w, { kind: 'hls', url: 'https://cdn.test/muxed/hi/index.m3u8' + S });
      jobId = res.jobId;
      if (c.cancelOn === 'time') {
        await sleep(c.cancelAt);
        await w.popup({ type: 'popup:cancel', jobId: res.jobId });
        canceledAt = Date.now();
      }
      const j = await waitTerminal(w, res.jobId, 60000);
      await sleep(2500); // the page may still be mid-download; it must notice the cancel
      const late = saves.filter((t) => t > canceledAt);
      if (lateSaves.length) return `the page saved a file after the job was already canceled: ${lateSaves[0]}`;
      if (canceledAt === Infinity && j.status === 'done') return; // finished before any cancel hook fired
      if (canceledAt === -1) return 'cancel never completed';
      if (late.length) return `the page saved a file ${late[0] - canceledAt}ms after Cancel returned`;
      const fin = (await w.jobs()).find((x) => x.id === res.jobId);
      if (j.status === 'canceled' && fin.status !== 'canceled') return `canceled job turned ${fin.status}`;
    },
  });

  finish();
})();
