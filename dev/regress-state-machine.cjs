// Job state machine: forward-only status, duplicate offscreen:done, reconcile
// with a failed offscreen:status query and orphaned jobs.
const { createWorld } = require('./sw-harness.cjs');
const S = '?sig=ok';
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const topFrame = () => ({ frameId: 0, url: 'https://www.skool.com/c/classroom?md=abc', documentId: 'doc-top' });
const dl = (w, item) => w.popup({ type: 'popup:download', tabId: 1, pageUrl: 'https://www.skool.com/c/classroom?md=abc', quality: 'highest', folder: 'Course', saveAs: false, item: { kind: 'hls', name: '01 - Lesson', ...item } });
const getJob = async (w, id) => (await w.jobs()).find((x) => x.id === id);

// Start a job and hold it mid-download (slow server) so we can poke it.
async function slowJob(opts = {}) {
  const w = createWorld({ frames: { 1: [topFrame()] }, server: { delayMs: 400 }, ...opts });
  w.autoWake = true;
  w.startSW(); await tick();
  const res = await dl(w, { url: 'https://cdn.test/muxed/master.m3u8' + S });
  await w.until(() => w.offscreen, 5000, 'offscreen');
  return { w, id: res.jobId };
}
// Rewrite the persisted job, restart the worker (fresh `running`), backdate it.
async function mutateAndRestart(w, id, fn) {
  await tick(700);
  w.killSW();
  const s = await w.session.get('jobs');
  fn(s.jobs.find((j) => j.id === id));
  await w.session.set(s);
  w.startSW(); await tick();
}

(async () => {
  // 1+2: saving can't regress; a duplicate offscreen:done starts no second download.
  {
    const w = createWorld({ frames: { 1: [topFrame()] }, downloadDelay: 1500 });
    w.autoWake = true;
    w.startSW(); await tick();
    const res = await dl(w, { url: 'https://cdn.test/muxed/master.m3u8' + S });
    await w.until(async () => (await getJob(w, res.jobId))?.status === 'saving', 20000, 'saving');
    w.deliver('offscreen', { type: 'offscreen:progress', jobId: res.jobId, stage: 'download', done: 1, total: 5 });
    w.deliver('offscreen', { type: 'offscreen:progress', jobId: res.jobId, stage: 'queued', done: 0, total: 0 });
    w.deliver('offscreen', { type: 'offscreen:done', jobId: res.jobId, ok: true, blobUrl: 'blob:dup', ext: '.mp4', mode: 'x' });
    await tick(300);
    const j = await getJob(w, res.jobId);
    console.log('STATE: late progress kept status', j.status, '| downloads after duplicate done:', w.downloads.length);
  }
  // 3a: offscreen:status query fails -> job must NOT be failed as "lost".
  {
    const { w, id } = await slowJob();
    await mutateAndRestart(w, id, (j) => (j.updatedAt -= 120_000));
    const send = w.chrome.runtime.sendMessage;
    w.chrome.runtime.sendMessage = (m, cb) => (m?.type === 'offscreen:status' ? (cb(undefined), undefined) : send(m, cb));
    await w.popup({ type: 'popup:list', tabId: 1 });
    const j = await getJob(w, id);
    console.log('STATE: status query failed ->', j.status, j.detail || '');
  }
  // 3b: orphaned loom-api/saving job and settled-but-unfinished frame job get failed.
  for (const [label, fn] of [
    ['orphan saving', (j) => { j.route = 'loom-api'; j.status = 'saving'; delete j.downloadId; j.updatedAt -= 120_000; }],
    ['frame settled', (j) => { j.route = 'frame'; j.status = 'downloading'; j.frameSettled = true; j.updatedAt -= 120_000; }],
  ]) {
    const { w, id } = await slowJob();
    await mutateAndRestart(w, id, fn);
    await w.popup({ type: 'popup:list', tabId: 1 });
    const j = await getJob(w, id);
    console.log('STATE: ' + label + ' -> ' + j.status + ' | ' + (j.detail || ''));
  }
  process.exit(0);
})();
