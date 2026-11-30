// Property tests for the service worker's job lifecycle (real background.js +
// real offscreen.js via sw-harness). Each property generates many randomized
// event interleavings (seeded; see prop-lib.cjs) and checks an invariant that a
// past bug violated. Header comment of each property = the general rule.
const { createWorld } = require('./sw-harness.cjs');
const { property, finish, sleep } = require('./prop-lib.cjs');

const S = '?sig=ok';
const PAGE = 'https://www.skool.com/c/classroom?md=abc';
const topFrame = () => ({ frameId: 0, url: PAGE, documentId: 'doc-top' });
const RANK = { starting: 0, queued: 1, downloading: 2, muxing: 3, saving: 4, done: 5, error: 5, canceled: 5 };
const TERM = new Set(['done', 'error', 'canceled']);

// A world whose offscreen assembler hangs forever on the manifest fetch, so the
// job just sits "queued" in the offscreen until we poke it with messages.
function hangWorld(opts = {}) {
  return createWorld({ frames: { 1: [topFrame()] }, server: { delayMs: 600000 }, off: { noFFmpeg: true }, ...opts });
}
const dl = (w, n, extra = {}) =>
  w.popup({ type: 'popup:download', tabId: 1, pageUrl: PAGE, quality: 'highest', folder: 'Course', saveAs: false, item: { kind: 'hls', name: 'Lesson ' + n, url: 'https://cdn.test/muxed/master.m3u8' + S + '&n=' + n }, ...extra });
const getJob = async (w, id) => (await w.jobs()).find((x) => x.id === id);
async function startHung(w, n = 0, extra = {}) {
  const res = await dl(w, n, extra);
  await w.until(async () => (await getJob(w, res.jobId))?.route === 'offscreen' && w.offscreen, 5000, 'job on offscreen route');
  await sleep(15); // let the assemble ack land
  return res.jobId;
}
const statuses = (w, id) => w.popupInbox.filter((m) => m.type === 'job:update' && m.job.id === id).map((m) => m.job.status);
function badSequence(seq) {
  let max = -1;
  let term = null;
  for (const s of seq) {
    if (term && s !== term) return `status changed after terminal ${term}: ${seq.join('>')}`;
    if (RANK[s] < max) return `status went backwards (${s} after rank ${max}): ${seq.join('>')}`;
    max = Math.max(max, RANK[s]);
    if (TERM.has(s)) term = s;
  }
  return null;
}
const progressMsg = (id, o) => ({ type: 'offscreen:progress', jobId: id, stage: o.stage, done: o.done, total: o.total });
const doneMsg = (id, k) => ({ type: 'offscreen:done', jobId: id, ok: true, blobUrl: 'blob:dup' + k, ext: '.mp4', mode: 'x' });

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: whatever order progress ticks, (duplicate / concurrent) offscreen:done
  // deliveries and cancels arrive in, a job's status never moves backwards, a
  // finished job never changes again, and the file is saved at most once.
  // Bugs: late progress regressing "saving"; duplicate offscreen:done starting a
  // second download.
  await property('job status is forward-only & done is idempotent', {
    n: 40,
    gen: (rng) => ({
      downloadDelay: rng.pick([5, 300, 1500]),
      ops: Array.from({ length: rng.int(3, 10) }, () => {
        const k = rng.pick(['progress', 'progress', 'progress', 'done', 'done', 'cancel']);
        return k === 'progress'
          ? { k, gap: rng.int(0, 12), stage: rng.pick(['queued', 'download', 'mux', 'finalize', 'prepare']), done: rng.int(0, 9), total: rng.int(0, 9) }
          : { k, gap: rng.int(0, 12), wait: rng.bool() };
      }),
    }),
    check: async (c) => {
      const w = hangWorld({ downloadDelay: c.downloadDelay });
      w.autoWake = true;
      w.startSW();
      await sleep(10);
      const id = await startHung(w);
      const pend = [];
      let n = 0;
      for (const op of c.ops) {
        await sleep(op.gap);
        if (op.k === 'progress') pend.push(w.deliver('offscreen', progressMsg(id, op)));
        else if (op.k === 'done') {
          const p = w.deliver('offscreen', doneMsg(id, n++));
          if (op.wait) await p; else pend.push(p);
        } else await w.popup({ type: 'popup:cancel', jobId: id });
      }
      await Promise.all(pend.map((p) => p.catch(() => {})));
      await sleep(80);
      const bad = badSequence(statuses(w, id));
      if (bad) return bad;
      if (w.downloads.length > 1) return `${w.downloads.length} downloads started for a single job`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: in-page ("frame:progress") reports may only drive a job that is on the
  // in-page route; for any other job they must not change it at all.
  // Bug: a stray frame:progress dragged an offscreen job back to "downloading".
  await property('frame:progress cannot drive a non-frame job', {
    n: 25,
    gen: (rng) => ({ ops: Array.from({ length: rng.int(1, 6) }, () => ({ gap: rng.int(0, 10), done: rng.int(0, 50), total: rng.int(0, 50), check: rng.bool(0.2) })) }),
    check: async (c) => {
      const w = hangWorld();
      w.startSW();
      await sleep(10);
      const id = await startHung(w);
      const before = statuses(w, id).length;
      const snap = (await getJob(w, id)) || {};
      for (const op of c.ops) {
        await sleep(op.gap);
        await w.deliver({ tabId: 1, frameId: 3, documentId: 'doc-p' }, { type: 'frame:progress', jobId: id, done: op.done, total: op.total, check: op.check });
      }
      await sleep(30);
      const after = statuses(w, id).slice(before);
      if (after.length) return `frame:progress changed an offscreen job: ${after.join('>')}`;
      const j = await getJob(w, id);
      if (j.status !== snap.status || j.done !== snap.done || j.stage !== snap.stage) return `job fields changed ${snap.status}/${snap.stage}/${snap.done} -> ${j.status}/${j.stage}/${j.done}`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: reconcile must not fail a job that is still alive just because it could
  // not LEARN whether it is alive. Query failure (no reply / lastError) is
  // "unknown", never "lost". It must still fail genuinely lost jobs (liveness).
  // Bug: a failed offscreen:status query mass-failed every running job.
  await property('reconcile: failed status query never fails a live job (but lost jobs still fail)', {
    n: 30,
    gen: (rng) => ({
      mode: rng.pick(['undefined-reply', 'last-error', 'ok-lists-job', 'ok-missing-job', 'doc-gone']),
      idleS: rng.pick([0, 20, 59, 61, 120, 900]),
      jobs: rng.int(1, 3),
    }),
    check: async (c) => {
      const w = hangWorld();
      w.autoWake = true;
      w.startSW();
      await sleep(10);
      const ids = [];
      for (let i = 0; i < c.jobs; i++) ids.push(await startHung(w, i));
      w.killSW();
      const s = await w.session.get('jobs');
      s.jobs.forEach((j) => (j.updatedAt -= c.idleS * 1000));
      await w.session.set(s);
      w.startSW();
      await sleep(30);
      const send = w.chrome.runtime.sendMessage;
      if (c.mode === 'undefined-reply') w.chrome.runtime.sendMessage = (m, cb) => (m?.type === 'offscreen:status' ? cb(undefined) : send(m, cb));
      if (c.mode === 'last-error')
        w.chrome.runtime.sendMessage = (m, cb) => {
          if (m?.type !== 'offscreen:status') return send(m, cb);
          w.chrome.runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
          cb(undefined);
          w.chrome.runtime.lastError = undefined;
        };
      if (c.mode === 'ok-missing-job') w.chrome.runtime.sendMessage = (m, cb) => (m?.type === 'offscreen:status' ? cb({ active: null, queued: [] }) : send(m, cb));
      if (c.mode === 'doc-gone') w.offscreen = null; // offscreen document crashed
      await w.popup({ type: 'popup:list', tabId: 1 });
      const lost = c.mode === 'ok-missing-job' || c.mode === 'doc-gone';
      for (const id of ids) {
        const j = await getJob(w, id);
        const failed = j.status === 'error';
        if (!lost && failed) return `live job failed with mode=${c.mode} idle=${c.idleS}s: ${j.detail}`;
        if (lost && c.idleS >= 61 && !failed) return `lost job (mode=${c.mode}, idle ${c.idleS}s) was never failed: ${j.status}`;
        if (lost && c.idleS <= 59 && failed) return `job failed too early (idle ${c.idleS}s)`;
      }
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: a non-terminal job that nothing is driving (no in-flight step, no
  // offscreen job, no Chrome download id, an in-page result already settled) is
  // eventually failed by reconcile; a recently active or genuinely driven one is not.
  // Bug: orphaned loom-api/saving jobs and settled-but-unfinished frame jobs
  // stayed "in progress" forever.
  await property('reconcile: orphaned jobs are eventually failed, driven ones are not', {
    n: 30,
    gen: (rng) => ({
      kind: rng.pick(['loom-saving', 'none-queued', 'frame-settled', 'frame-running', 'loom-with-download']),
      idleS: rng.pick([0, 5, 120, 900]),
    }),
    check: async (c) => {
      const w = hangWorld();
      w.autoWake = true;
      w.startSW();
      await sleep(10);
      const id = await startHung(w);
      w.killSW();
      const s = await w.session.get('jobs');
      const j = s.jobs.find((x) => x.id === id);
      j.updatedAt -= c.idleS * 1000;
      if (c.kind === 'loom-saving') Object.assign(j, { route: 'loom-api', status: 'saving' });
      if (c.kind === 'none-queued') Object.assign(j, { route: undefined, status: 'queued' });
      if (c.kind === 'frame-settled') Object.assign(j, { route: 'frame', status: 'downloading', frameSettled: true });
      if (c.kind === 'frame-running') Object.assign(j, { route: 'frame', status: 'downloading' });
      if (c.kind === 'loom-with-download') Object.assign(j, { route: 'loom-api', status: 'saving', downloadId: 4242 });
      await w.session.set(s);
      w.startSW();
      await sleep(30);
      await w.popup({ type: 'popup:list', tabId: 1 });
      const after = await getJob(w, id);
      const orphan = c.kind === 'loom-saving' || c.kind === 'none-queued' || c.kind === 'frame-settled';
      if (orphan && c.idleS >= 120 && after.status !== 'error') return `orphan (${c.kind}, idle ${c.idleS}s) still ${after.status}`;
      if (orphan && c.idleS <= 5 && TERM.has(after.status)) return `recently active ${c.kind} failed early: ${after.status}`;
      if (c.kind === 'frame-running' && c.idleS < 600 && TERM.has(after.status)) return `running in-page job failed after ${c.idleS}s idle`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: chrome.downloads UI (a browser-wide switch) is a pure function of the
  // live jobs, whatever order they start/finish/cancel in: shown if any live job
  // is Save-As, else hidden if any live job is an auto-mode save, else shown.
  // Bug: last-write-wins (an auto job hid the Save-As dialog/bubble; finishing
  // or canceling one job left the switch wrong for the others).
  await property('download UI is derived from all live jobs', {
    n: 30,
    gen: (rng) => ({
      jobs: Array.from({ length: rng.int(2, 4) }, () => ({ saveAs: rng.bool() })),
      order: rng.int(0, 1e6),
      cancels: Array.from({ length: rng.int(0, 3) }, () => rng.int(0, 3)),
    }),
    check: async (c, rng) => {
      const w = hangWorld({ downloadDelay: 600000 });
      w.autoWake = true;
      w.startSW();
      await sleep(10);
      const ids = [];
      for (let i = 0; i < c.jobs.length; i++) ids.push(await startHung(w, i, { saveAs: c.jobs[i].saveAs }));
      const live = new Set(ids);
      const expect = () => {
        const L = ids.filter((i) => live.has(i));
        const anyShow = L.some((i) => c.jobs[ids.indexOf(i)].saveAs && saving.has(i));
        const anyHold = L.some((i) => !c.jobs[ids.indexOf(i)].saveAs && saving.has(i));
        return anyShow || !anyHold;
      };
      const saving = new Set();
      const shuffled = [...ids].sort(() => rng() - 0.5);
      for (const [k, id] of shuffled.entries()) {
        await w.deliver('offscreen', doneMsg(id, k));
        await w.until(async () => (await getJob(w, id))?.status === 'saving', 3000, 'saving');
        saving.add(id);
        await sleep(10);
        if (w.uiOptions.at(-1) !== expect() && w.uiOptions.length) return `after starting ${k + 1}/${ids.length} saves UI enabled=${w.uiOptions.at(-1)} expected ${expect()}`;
      }
      for (const ci of c.cancels) {
        const id = ids[ci % ids.length];
        if (!live.has(id)) continue;
        await w.popup({ type: 'popup:cancel', jobId: id });
        live.delete(id);
        await sleep(15);
        if (w.uiOptions.at(-1) !== expect()) return `after canceling a job UI enabled=${w.uiOptions.at(-1)} expected ${expect()}`;
      }
    },
  });

  finish();
})();
