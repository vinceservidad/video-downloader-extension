// Popup behavior against the real background.js/offscreen.js (see sw-harness.cjs).
const { createWorld } = require('./sw-harness.cjs');
const { openPopup } = require('./popup-harness.cjs');
const S = '?sig=ok';
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const LOOMID = 'a'.repeat(32), LOOMID2 = 'b'.repeat(32);
const topFrame = () => ({ frameId: 0, url: 'https://www.skool.com/c/classroom?md=abc', documentId: 'doc-top' });
const results = [];
async function test(name, fn) {
  try { await fn(); results.push([name, 'PASS']); console.log('PASS', name); }
  catch (e) { results.push([name, 'FAIL']); console.log('FAIL', name, '-', e.message); }
}
const ok = (c, what) => { if (!c) throw new Error(what); };
const dl = (w, item, extra = {}) => w.popup({ type: 'popup:download', tabId: 1, pageUrl: 'https://www.skool.com/c/classroom?md=abc', quality: 'highest', folder: 'Course', saveAs: false, item: { kind: 'hls', name: '01 - Lesson', ...item }, ...extra });
const jobDone = (w, id) => w.until(async () => { const j = (await w.jobs()).find((x) => x.id === id); return j && ['done', 'error', 'canceled'].includes(j.status) && j; }, 60000, 'job ' + id);
const loomWorld = (opts = {}) => createWorld({ frames: { 1: [topFrame(), { frameId: 5, url: 'https://www.loom.com/embed/' + LOOMID, documentId: 'doc-l1' }] }, loomApi: (ep) => (ep === 'raw-url' ? { url: 'https://cdn.test/direct.mp4?sig=ok' } : null), ...opts });

(async () => {
  await test('click Download (Loom MP4) -> lesson-prefixed name, Saved ✓', async () => {
    const w = loomWorld();
    w.startSW(); await tick();
    w.req(1, 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S, { frameId: 5, documentId: 'doc-l1' });
    await tick();
    const p = openPopup(w);
    await tick(100);
    const c = p.cardInfo(p.cards()[0]);
    ok(c.fname === '03 - M4: Structure Overview', 'fname ' + c.fname); // display keeps ':'; the SW sanitizes on save
    await c.btn.click();
    await tick(300);
    const st = p.cardInfo(p.cards()[0]).status.textContent;
    ok(/^Saved ✓ 03 - M4_ Structure Overview\.mp4/.test(st), 'status ' + st);
  });

  await test('job finishing while the popup opens is not overwritten by the older snapshot', async () => {
    const w = loomWorld({ downloadDelay: 150 });
    w.startSW(); await tick();
    const U = 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S;
    w.req(1, U, { frameId: 5, documentId: 'doc-l1' });
    await tick();
    const res = await dl(w, { url: U });
    await w.until(async () => (await w.jobs()).find((j) => j.id === res.jobId && j.status === 'saving'), 5000, 'saving');
    const p = openPopup(w, { lessonDelay: 400 });
    await jobDone(w, res.jobId);
    await tick(800);
    const c = p.cardInfo(p.cards()[0]);
    ok(/Saved ✓/.test(c.status.textContent), 'status ' + c.status.textContent);
    ok(!c.btn.disabled && c.cancel.style.display === 'none', 'buttons');
  });

  await test("previous lesson's running job still shows (with Cancel) after an SPA lesson change", async () => {
    const w = loomWorld({ downloadDelay: 3000 });
    w.startSW(); await tick();
    const U1 = 'https://luna.loom.com/id/l1/hls/playlist.m3u8' + S;
    w.req(1, U1, { frameId: 5, documentId: 'doc-l1' });
    await tick();
    const res = await dl(w, { url: U1 });
    await w.until(async () => (await w.jobs()).find((j) => j.id === res.jobId && j.status === 'saving'), 5000, 'saving');
    w.events.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, url: 'https://www.skool.com/c/classroom?md=def', timeStamp: Date.now() });
    w.frames[1] = [topFrame(), { frameId: 8, url: 'https://www.loom.com/embed/' + LOOMID2, documentId: 'doc-l2' }];
    w.req(1, 'https://luna.loom.com/id/l2/hls/playlist.m3u8' + S, { frameId: 8, documentId: 'doc-l2' });
    await tick(50);
    const p = openPopup(w);
    await tick(200);
    const infos = p.cards().map((c) => p.cardInfo(c));
    const orphan = infos.find((i) => i.fname === '01 - Lesson');
    ok(orphan, 'no card for the running job: ' + infos.map((i) => i.fname).join(','));
    ok(orphan.cancel.style.display === 'block' && orphan.btn.style.display === 'none', 'orphan buttons');
    ok(infos.some((i) => i.fname.startsWith('03 - ')), 'current lesson card');
  });

  await test('folder typed while an older download runs is kept', async () => {
    const w = loomWorld({ downloadDelay: 300 });
    w.startSW(); await tick();
    const U = 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S;
    w.req(1, U, { frameId: 5, documentId: 'doc-l1' });
    await tick();
    await w.local.set({ folder: 'Module 1', folderEditedAt: Date.now() - 10000 });
    const p1 = openPopup(w);
    await tick(100);
    await p1.cardInfo(p1.cards()[0]).btn.click();
    await tick(50);
    p1.byId.folder.value = 'Module 2';
    for (const fn of p1.byId.folder.listeners.input) fn();
    p1.close();
    await tick(600);
    const p2 = openPopup(w);
    await tick(100);
    ok(p2.byId.folder.value === 'Module 2', 'folder ' + p2.byId.folder.value);
  });

  await test('Save-As folder under Downloads is reused later in auto mode', async () => {
    const w = loomWorld();
    w.startSW(); await tick();
    const U = 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S;
    w.req(1, U, { frameId: 5, documentId: 'doc-l1' });
    await tick();
    const r1 = await dl(w, { url: U }, { folder: '' }); // auto mode teaches the Downloads root
    await jobDone(w, r1.jobId);
    const orig = w.chrome.downloads.download;
    w.chrome.downloads.download = async (o) => orig({ ...o, filename: 'Course B/' + o.filename }); // user picks a subfolder in the dialog
    const r2 = await dl(w, { url: U }, { saveAs: true });
    await jobDone(w, r2.jobId);
    await tick(50);
    await w.local.set({ ask: false });
    const p = openPopup(w);
    await tick(100);
    ok(p.byId.folder.value === 'Course B', 'folder ' + p.byId.folder.value);
  });

  await test('a lone job never claims to wait for a previous download', async () => {
    const w = createWorld({ frames: { 1: [topFrame()] }, server: { delayMs: 150 } });
    w.startSW(); await tick();
    w.req(1, 'https://cdn.test/muxed/master.m3u8' + S);
    await tick();
    const p = openPopup(w);
    await tick(100);
    const seen = new Set();
    p.cardInfo(p.cards()[0]).btn.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 1500) { seen.add(p.cardInfo(p.cards()[0]).status.textContent.replace(/\d+/g, 'N')); await tick(10); }
    ok(![...seen].some((t) => /Waiting for the previous/.test(t)), [...seen].join(' / '));
  });

  await test('an in-flight download poll resolving after the job finished does not overwrite "Saved"', async () => {
    const w = loomWorld({ downloadDelay: 150 });
    w.startSW(); await tick();
    const U = 'https://luna.loom.com/id/zz/hls/playlist.m3u8' + S;
    w.req(1, U, { frameId: 5, documentId: 'doc-l1' });
    await tick();
    const origSearch = w.chrome.downloads.search;
    w.chrome.downloads.search = (q) => new Promise((r) => setTimeout(() => r([{ id: q.id, state: 'in_progress', bytesReceived: 5e6, totalBytes: 1e7 }]), 1500));
    const p = openPopup(w);
    await tick(100);
    await p.cardInfo(p.cards()[0]).btn.click();
    await tick(2500);
    w.chrome.downloads.search = origSearch;
    const c = p.cardInfo(p.cards()[0]);
    ok(/Saved ✓/.test(c.status.textContent), 'status ' + c.status.textContent);
    ok(c.cancel.style.display === 'none', 'cancel still visible');
  });

  await test('service worker unreachable -> "not responding", not "No videos detected"', async () => {
    const w = loomWorld();
    w.startSW(); await tick();
    const orig = w.deliver;
    w.deliver = (from, msg, cb) => {
      if (msg.type !== 'popup:list') return orig(from, msg, cb);
      w.chrome.runtime.lastError = { message: 'Could not establish connection' }; cb(undefined); w.chrome.runtime.lastError = undefined;
    };
    const p = openPopup(w);
    await tick(150);
    const t = p.list.textContent;
    ok(/isn't responding/.test(t) && !/No videos detected/.test(t), 'text ' + t);
  });

  await test('status text never shows a percentage above 100 (done > total)', async () => {
    const w = loomWorld();
    w.startSW(); await tick();
    const p = openPopup(w);
    await tick(100);
    const base = { id: 'j', tabId: 1, url: 'u', kind: 'hls', done: 15, total: 10 };
    for (const status of ['downloading', 'muxing']) {
      for (const route of ['', 'frame']) {
        const t = p.ctx.statusText({ ...base, status, route });
        ok(![...t.matchAll(/(\d+)%/g)].some((m) => +m[1] > 100), `${status}/${route}: ${t}`);
      }
    }
    ok(/Downloading 100% \(15\/10/.test(p.ctx.statusText({ ...base, status: 'downloading', route: '' })), 'clamped to 100');
  });

  await test('equal updatedAt: an active snapshot never replaces the terminal one of the same job', async () => {
    const w = loomWorld();
    w.startSW(); await tick();
    const p = openPopup(w);
    await tick(100);
    const U = 'https://example.test/eq.m3u8';
    const mk = (id, status, at) => ({ id, tabId: 1, url: U, name: 'n', kind: 'hls', status, stage: '', done: 0, total: 0, route: '', updatedAt: at, downloadId: null });
    const shown = () => require('vm').runInContext('jobsByUrl', p.ctx).get(U);
    p.ctx.applyJob(mk('a', 'downloading', 1));
    p.ctx.applyJob(mk('a', 'done', 5));
    p.ctx.applyJob(mk('a', 'saving', 5)); // e.g. the popup:list reply built in the same millisecond
    ok(shown().status === 'done', 'shows ' + shown().status);
    p.ctx.applyJob(mk('b', 'downloading', 5)); // a retry (new job id) in the same millisecond is not "the same job"
    ok(shown().id === 'b', 'retry job should win, shows ' + shown().id);
    p.ctx.applyJob(mk('b', 'downloading', 4)); // strictly older still loses
    ok(shown().updatedAt === 5, 'older snapshot replaced newer');
  });

  const failed = results.filter((r) => r[1] !== 'PASS').length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
