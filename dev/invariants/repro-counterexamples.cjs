// node dev/invariants/repro-counterexamples.cjs [--patch=fix-dup-done,fix-late-progress]
// Replays the counterexamples found by the model checkers against the REAL
// dev harness (sw-harness.cjs: real background.js + real offscreen.js + ffmpeg).
// They were failing reproductions on the pre-fix source (3124881); since 44f17eb
// they are regression tests and must all PASS (C1 late progress, C2 duplicate done,
// C3 Save-As UI). C5 (ffmpeg load leak) is covered by check-ffmpeg-host.cjs.
const fs = require('fs');
const path = require('path');
const { source, EXT } = require('./src.cjs');
const { PATCHES } = require('./patches.cjs');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const names = (arg('patch', '') || '').split(',').filter(Boolean);
const bgPatches = names.flatMap((n) => PATCHES[n]?.bg || []);
if (bgPatches.length) {
  const orig = fs.readFileSync;
  const bgFile = path.join(EXT, 'background.js');
  fs.readFileSync = function (p, ...a) { return path.resolve(String(p)) === bgFile ? source('background.js', bgPatches) : orig.call(this, p, ...a); };
}
const { createWorld } = require('../sw-harness.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const topFrame = () => ({ frameId: 0, url: 'https://www.skool.com/c/classroom?md=abc', documentId: 'doc-top' });
const PAGE = 'https://www.skool.com/c/classroom?md=abc';
const dl = (w, item, extra = {}) => w.popup({ type: 'popup:download', tabId: 1, pageUrl: PAGE, quality: 'highest', folder: '', saveAs: false, item: { kind: 'file', name: 'Lesson', url: 'https://cdn.test/direct.mp4?sig=ok', ...item }, ...extra });
const liveJobs = (w) => [...require('vm').runInContext('jobs', w.sw).values()];
const results = [];
async function test(name, fn) {
  try { const msg = await fn(); results.push([name, msg ? 'FAIL' : 'PASS']); console.log(msg ? 'FAIL' : 'PASS', name, msg ? ':: ' + msg : ''); }
  catch (e) { results.push([name, 'ERR']); console.log('ERR ', name, e.stack); }
}

(async () => {
  // C1  late offscreen:progress after the blob download started regresses the status and breaks "downloadId => saving"
  await test('C1 late progress after saving (status-forward-only / downloadId-implies-saving)', async () => {
    const w = createWorld({ frames: { 1: [topFrame()] }, downloadDelay: 600 });
    w.startSW(); await sleep(20);
    const seen = [];
    w.popupInbox = { push: (m) => m?.type === 'job:update' && seen.push(m.job.status + (m.job.downloadId != null ? '#' + m.job.downloadId : '')) };
    const r = await dl(w, {});
    await w.until(async () => (await w.jobs()).find((j) => j.id === r.jobId && j.status === 'saving'), 20000, 'saving');
    await w.deliver('offscreen', { type: 'offscreen:progress', jobId: r.jobId, stage: 'download', done: 1, total: 2 }).catch(() => {});
    await sleep(30);
    const j = liveJobs(w).find((x) => x.id === r.jobId);
    if (j.status !== 'saving') return `status ${j.status} with downloadId=${j.downloadId} (broadcasts: ${seen.join(' ')})`;
  });

  // C2  duplicate offscreen:done (e.g. a retried delivery) starts a second chrome download and leaks the first blob URL
  await test('C2 duplicate offscreen:done (one-download-per-job, blob-revoked)', async () => {
    const w = createWorld({ frames: { 1: [topFrame()] }, downloadDelay: 600 });
    w.startSW(); await sleep(20);
    const r = await dl(w, {});
    await w.until(async () => (await w.jobs()).find((j) => j.id === r.jobId && j.status === 'saving'), 20000, 'saving');
    const blobsBefore = w.offscreen.off.blobs.size;
    const url = 'blob:chrome-extension://test/dup1';
    w.offscreen.off.blobs.set(url, { size: 1 });
    await w.deliver('offscreen', { type: 'offscreen:done', jobId: r.jobId, ok: true, blobUrl: url, ext: '.mp4', mode: 'ffmpeg' }).catch(() => {});
    await sleep(60);
    const j = liveJobs(w).find((x) => x.id === r.jobId);
    if (w.downloads.length > 1) return `${w.downloads.length} chrome downloads for one job; job.downloadId=${j.downloadId}; first download state=${w.downloads[0].state}`;
  });

  // C3  Save-As job starting while an auto-mode job holds the download UI off: UI is switched back on
  await test('C3 uiOptions-matches-holds (auto job + Save-As job)', async () => {
    const w = createWorld({ frames: { 1: [topFrame()] }, downloadDelay: 700 });
    w.startSW(); await sleep(20);
    const a = await dl(w, {}, { saveAs: false });
    await w.until(async () => (await w.jobs()).find((j) => j.id === a.jobId && j.status === 'saving'), 20000, 'A saving');
    const b = await dl(w, { url: 'https://cdn.test/direct.mp4?sig=ok&x=2', name: 'B' }, { saveAs: true });
    await w.until(async () => (await w.jobs()).find((j) => j.id === b.jobId && j.status === 'saving'), 20000, 'B saving');
    const A = liveJobs(w).find((x) => x.id === a.jobId);
    const ui = w.uiOptions.at(-1);
    const B = liveJobs(w).find((x) => x.id === b.jobId);
    if (A.uiHold && !['done', 'error', 'canceled'].includes(A.status) && ui === true && !B.uiShow) return `job A still holds the UI off (uiHold=${A.uiHold}, ${A.status}) but chrome.downloads.setUiOptions history ended on enabled=true: ${JSON.stringify(w.uiOptions)}`;
  });

  // (the model-only counterexample 'restart window around chrome.downloads.download' cannot be replayed here:
  //  the harness's killSW() does not stop the dead worker's in-flight continuations)

  const bad = results.filter((r) => r[1] !== 'PASS').length;
  console.log(`${results.length - bad}/${results.length} passed${names.length ? ' (patches: ' + names.join(',') + ')' : ''}`);
  process.exit(0);
})();
