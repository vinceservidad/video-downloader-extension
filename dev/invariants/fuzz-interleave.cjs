// node dev/invariants/fuzz-interleave.cjs [--iters=N] [--seed=S] [--only=I]
// Randomised interleaving against the REAL pipeline of the dev harness
// (sw-harness.cjs: real background.js + real offscreen.js + real ffmpeg core).
// Random scripts of: start job (file / hls / dash / failing / slow), cancel, popup:list,
// service-worker kill + wake, offscreen document crash, Chrome-side download
// interrupt, SPA navigation - with random delays. Every job:update broadcast is
// logged and checked online; the world is checked again at quiescence.
// This is sampling, not exhaustive: a clean run means "no violation in N runs".
const { createWorld } = require('../sw-harness.cjs');

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const ITERS = +arg('iters', 60);
const SEED0 = +arg('seed', 1);
const ONLY = arg('only', null);
const S = '?sig=ok';
const RANK = { starting: 0, queued: 1, downloading: 2, muxing: 3, saving: 4, done: 5, error: 5, canceled: 5 };
const TERM = new Set(['done', 'error', 'canceled']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const topFrame = () => ({ frameId: 0, url: 'https://www.skool.com/c/classroom?md=abc', documentId: 'doc-top' });
const ITEMS = [
  { url: 'https://cdn.test/direct.mp4' + S, kind: 'file' },
  { url: 'https://cdn.test/muxed/master.m3u8' + S, kind: 'hls' },
  { url: 'https://cdn.test/split/master.m3u8' + S, kind: 'hls' },
  { url: 'https://cdn.test/fmp4/master.m3u8' + S, kind: 'hls' },
  { url: 'https://cdn.test/dash/template/manifest.mpd' + S, kind: 'dash' },
  { url: 'https://cdn.test/muxed/master.m3u8', kind: 'hls' }, // no signature -> 403 -> in-frame fallback path
  { url: 'https://cdn.test/missing/master.m3u8' + S, kind: 'hls' }, // 404
];
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

async function runOne(seed) {
  const R = rng(seed);
  const pick = (a) => a[Math.floor(R() * a.length)];
  const log = [];
  const viol = [];
  const bad = (id, d) => { if (!viol.some((v) => v.id === id)) viol.push({ id, detail: d }); };
  const w = createWorld({
    frames: { 1: [topFrame(), { frameId: 5, url: 'https://cdn.test/embed', documentId: 'doc-f' }] },
    server: { delayMs: pick([0, 5, 25]), failOnce: R() < 0.3 ? ['split/v/index.m3u8'] : [] },
    downloadDelay: pick([1, 5, 60, 300]),
  });
  w.autoWake = R() < 0.7;
  // Chrome wakes a terminated worker for downloads.onChanged; the dev harness only does that for runtime messages.
  const origFire = w.events.onChanged.fire;
  w.events.onChanged.fire = (...a) => { if (!w.sw && w.autoWake) w.startSW(); return origFire(...a); };
  // broadcast log: every patch() of every job
  const hist = new Map(); // jobId -> {max, term, dl, seq}
  const rows = [];
  w.popupInbox = {
    push: (m) => {
      if (m?.type !== 'job:update') return;
      const j = m.job;
      const h = hist.get(j.id) || { max: -1, term: null, dl: null, n: 0 };
      hist.set(j.id, h);
      h.n++;
      rows.push(`${j.id}:${j.status}${j.downloadId != null ? '#' + j.downloadId : ''}`);
      if (h.term && j.status !== h.term) bad('terminal-sticky', `${j.id} ${h.term} -> ${j.status}`);
      if (RANK[j.status] < h.max) bad('status-forward-only', `${j.id} rank ${h.max} -> ${j.status}`);
      h.max = Math.max(h.max, RANK[j.status]);
      if (TERM.has(j.status)) h.term = j.status;
      if (j.downloadId != null && !(j.status === 'saving' || TERM.has(j.status))) bad('downloadId-implies-saving', `${j.id} dl=${j.downloadId} status=${j.status}`);
      if (h.dl != null && j.downloadId !== h.dl) bad('downloadId-stable', `${j.id} ${h.dl}->${j.downloadId}`);
      if (j.downloadId != null) h.dl = j.downloadId;
    },
  };
  w.startSW();
  await sleep(10);
  const ids = [];
  const nActions = 4 + Math.floor(R() * 8);
  let offCrashes = 0;
  for (let i = 0; i < nActions; i++) {
    const a = R();
    if (a < 0.38) {
      const it = pick(ITEMS);
      log.push(`download ${it.url.slice(15, 45)}${R() < 0.3 ? ' saveAs' : ''}`);
      const saveAs = R() < 0.3;
      try {
        const r = await w.popup({ type: 'popup:download', tabId: 1, pageUrl: 'https://www.skool.com/c/classroom?md=abc', quality: 'highest', folder: pick(['', 'Course']), saveAs, item: { ...it, name: 'Lesson ' + i } });
        if (r?.jobId) ids.push(r.jobId);
      } catch (e) { log.push('  (popup unreachable: ' + e.message.slice(0, 30) + ')'); }
    } else if (a < 0.55 && ids.length) {
      const id = pick(ids); log.push('cancel ' + id);
      try { await w.popup({ type: 'popup:cancel', jobId: id }); } catch {}
    } else if (a < 0.67) {
      log.push('popup:list'); try { await w.popup({ type: 'popup:list', tabId: 1 }); } catch {}
    } else if (a < 0.78 && w.sw) {
      log.push('SW kill' + (w.autoWake ? '' : ' (no auto wake)'));
      // a real worker is only killed after ~30 s without events, i.e. once its debounced persists have landed
      for (let k = 0; k < 100 && require('vm').runInContext('saveTimers.size', w.sw) > 0; k++) await sleep(10);
      w.killSW();
      if (!w.autoWake && R() < 0.7) { await sleep(pick([1, 20, 80])); log.push('SW start'); w.startSW(); }
    } else if (a < 0.84 && w.offscreen && offCrashes < 1) {
      offCrashes++; log.push('offscreen crash'); w.offscreen = null;
    } else if (a < 0.92) {
      const d = w.downloads.filter((x) => x.state === 'in_progress').pop();
      if (d) {
        log.push('chrome interrupts download ' + d.id);
        d.state = 'interrupted'; d.error = 'NETWORK_FAILED';
        w.events.onChanged.fire({ id: d.id, state: { current: 'interrupted' }, error: { current: 'NETWORK_FAILED' } });
      }
    } else {
      log.push('SPA navigation');
      w.events.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, url: 'https://www.skool.com/c/classroom?md=' + i, timeStamp: Date.now() });
    }
    await sleep(Math.floor(R() * R() * 120));
  }
  // drain: wake the worker, let work finish, age idle jobs so reconcile may reap them
  if (!w.sw) { w.startSW(); log.push('final SW start'); }
  await sleep(150); // let a freshly started worker finish loading its stored jobs
  const live = () => (w.sw ? [...require('vm').runInContext('jobs', w.sw).values()] : []);
  const t0 = Date.now();
  while (Date.now() - t0 < 12000 && live().some((j) => !TERM.has(j.status))) await sleep(25);
  if (live().some((j) => !TERM.has(j.status))) {
    require('vm').runInContext('for (const j of jobs.values()) j.updatedAt -= 11*60*1000;', w.sw);
    try { await w.popup({ type: 'popup:list', tabId: 1 }); } catch {}
    const t1 = Date.now();
    while (Date.now() - t1 < 4000 && live().some((j) => !TERM.has(j.status))) await sleep(25);
  }
  await sleep(150);
  const L = live();
  for (const j of L) {
    if (!TERM.has(j.status)) bad('stuck-job-liveness', `${j.id} stuck in ${j.status}/${j.route}/${j.stage} after drain + reconcile`);
    else {
      if (j.uiHold) bad('terminal-no-uiHold', j.id);
      if (j.ruleIds?.length) bad('terminal-no-ruleIds', j.id);
      if (j.blobUrl) bad('terminal-no-blobUrl', j.id);
    }
  }
  if (w.sessionRules.length && !L.some((j) => !TERM.has(j.status))) bad('ruleIds-released', `DNR session rules left behind: ${w.sessionRules.map((r) => r.id)}`);
  if (!L.some((j) => !TERM.has(j.status)) && w.uiOptions.at(-1) === false) bad('uiOptions-matches-holds', 'download UI left disabled with no job running');
  if (w.offscreen && !L.some((j) => !TERM.has(j.status) && j.route === 'offscreen')) {
    await sleep(150);
    if (w.offscreen) bad('offscreen-closed-when-idle', 'offscreen document still open with no active offscreen job');
    else if (w.offscreen?.off.blobs.size) bad('blob-revoked-when-not-delivered', 'live blobs: ' + w.offscreen.off.blobs.size);
  }
  if (w.offscreen && w.offscreen.off.blobs.size && !L.some((j) => !TERM.has(j.status))) bad('blob-revoked-when-not-delivered', `${w.offscreen.off.blobs.size} blob URL(s) still alive in the offscreen document after all jobs ended`);
  // downloads we caused must be tracked by their job (or already stopped)
  const tracked = new Set(L.map((j) => j.downloadId).filter((x) => x != null));
  for (const d of w.downloads) if (d.state === 'in_progress' && !tracked.has(d.id)) bad('no-untracked-download', `chrome download ${d.id} still in_progress and no job owns it`);
  const perJob = {};
  for (const j of L) if (j.downloadId != null) perJob[j.id] = 1;
  if (w.downloads.length > L.filter((j) => j.downloadId != null || j.status === 'canceled' || j.status === 'error').length + 0 && w.downloads.length > Object.keys(perJob).length + L.filter((j) => j.status === 'canceled').length)
    bad('one-download-per-job', `${w.downloads.length} chrome downloads for ${Object.keys(perJob).length} jobs that reached saving`);
  return { seed, viol, log, rows, jobs: L.map((j) => `${j.id}:${j.status}`), downloads: w.downloads.length };
}

(async () => {
  const stats = { runs: 0, violations: new Map() };
  const t0 = Date.now();
  const seeds = ONLY ? [+ONLY] : Array.from({ length: ITERS }, (_, i) => SEED0 + i);
  for (const seed of seeds) {
    const r = await runOne(seed);
    stats.runs++;
    for (const v of r.viol) {
      if (!stats.violations.has(v.id)) stats.violations.set(v.id, { count: 0, first: { seed, detail: v.detail, log: r.log, rows: r.rows } });
      stats.violations.get(v.id).count++;
    }
  }
  console.log(JSON.stringify({ runs: stats.runs, seedsFrom: SEED0, ms: Date.now() - t0, violatingInvariants: stats.violations.size }));
  for (const [id, v] of stats.violations) {
    console.log(`VIOLATION ${id} in ${v.count}/${stats.runs} runs; first seed=${v.first.seed}: ${v.first.detail}`);
    console.log('  script: ' + v.first.log.join(' | '));
    console.log('  broadcasts: ' + v.first.rows.slice(0, 40).join(' '));
  }
  if (!stats.violations.size) console.log('NO VIOLATIONS');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(2); });
