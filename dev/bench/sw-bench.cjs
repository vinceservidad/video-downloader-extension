// Service-worker / popup workloads: node dev/bench/sw-bench.cjs <workload> [runs] [warmup]
// Uses the real background.js / popup.js on the mock-chrome harness (dev/sw-harness.cjs, popup-harness.cjs).
// NOTE: the mock storage structuredClones on every get/set (like Chrome's serialization, roughly) and the
// popup uses a tiny fake DOM, so absolute numbers measure our JS logic, not Chrome's IPC or layout.
const path = require('path');
const { createWorld } = require('./../sw-harness.cjs');
const { openPopup } = require('./../popup-harness.cjs');

const W = process.argv[2];
const RUNS = +(process.argv[3] || 7);
const WARM = +(process.argv[4] || 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = '?sig=ok';

// ---- fixtures
function detections(tabId, n) {
  const items = [];
  for (let i = 0; i < n; i++) {
    const k = i % 4;
    const url = k === 0 ? `https://cdn${tabId}.test/lesson${i}/master.m3u8${S}`
      : k === 1 ? `https://cdn${tabId}.test/lesson${i}/bitrate${800 + i}/index.m3u8${S}`
      : k === 2 ? `https://cdn${tabId}.test/clip${i}.mp4`
      : `https://cdn${tabId}.test/lesson${i}/manifest.mpd`;
    items.push({ url, kind: k === 0 || k === 1 ? 'hls' : k === 2 ? 'file' : 'dash', source: 'network', detectedAt: 1000 + i, frameId: 0, documentId: 'doc-top', stale: i % 7 === 0 });
  }
  return items;
}
function jobList(n, activeN, tabs) {
  const now = Date.now();
  const out = [];
  for (let i = 0; i < n; i++) {
    const active = i < activeN;
    out.push({
      id: 'j' + i, ruleBase: 1000 + i * 10, tabId: 1 + (i % tabs), pageUrl: 'https://www.skool.com/c/x',
      item: { url: `https://cdn${1 + (i % tabs)}.test/lesson${(i * 4) % 60}/master.m3u8${S}`, kind: 'hls', name: 'Lesson ' + i, documentId: 'doc-top', loomFrame: false },
      quality: 'highest', folder: 'Course', saveAs: false,
      status: active ? 'downloading' : i % 5 === 0 ? 'error' : 'done', stage: 'download', done: 10, total: 100, error: '', detail: '', note: '', route: 'offscreen',
      savedPath: active ? '' : '/Users/me/Downloads/Course/Lesson ' + i + '.mp4', downloadId: active ? null : i, notes: ['a', 'b', 'c'], ruleIds: [], createdAt: now - 1000, updatedAt: now - i * 100,
    });
  }
  return out;
}
async function makeWorld({ tabsN, perTab, jobsN, activeN }) {
  const frames = {};
  for (let t = 1; t <= tabsN; t++) frames[t] = [{ frameId: 0, url: 'https://www.skool.com/c/classroom', documentId: 'doc-top' }];
  const w = createWorld({ frames });
  w.popupInbox = { push() {} };
  const pre = { jobs: jobList(jobsN, activeN, tabsN), meta: { seq: 5, top: {} } };
  for (let t = 1; t <= tabsN; t++) pre['det:' + t] = detections(t, perTab);
  await w.session.set(pre);
  return w;
}
const now = () => process.hrtime.bigint();
const ms = (a) => Number(now() - a) / 1e6;

const WORKLOADS = {
  // Cold-start the worker from storage (20 tabs x 60 items, 30 jobs), then 300 popup:list requests.
  async 'sw-popup-list-30jobs-20tabs'() {
    const w = await makeWorld({ tabsN: 20, perTab: 60, jobsN: 30, activeN: 6 });
    const t0 = now(); const c0 = process.cpuUsage();
    w.startSW();
    await w.until(() => w.sw && true, 1000);
    for (let i = 0; i < 300; i++) {
      const r = await w.popup({ type: 'popup:list', tabId: 1 + (i % 20) });
      if (!r || !r.primary || r.error) throw new Error('bad list ' + JSON.stringify(r)?.slice(0, 200));
    }
    const wall = ms(t0); const c = process.cpuUsage(c0);
    return { wall, cpu: (c.user + c.system) / 1000 };
  },
  // 6 active jobs + 24 finished, 20000 offscreen:progress messages (what a long multi-job session produces,
  // un-throttled worst case), then wait until storage writes settle.
  async 'sw-progress-storm-30jobs'() {
    const w = await makeWorld({ tabsN: 20, perTab: 60, jobsN: 30, activeN: 6 });
    w.startSW();
    await sleep(20);
    let writes = 0;
    const origSet = w.session.set;
    w.session.set = async (o) => { writes++; return origSet(o); };
    const t0 = now(); const c0 = process.cpuUsage();
    for (let i = 0; i < 20000; i++) {
      const id = 'j' + (i % 6);
      w.deliver('offscreen', { type: 'offscreen:progress', jobId: id, stage: 'download', done: i % 100, total: 100 });
      if (i % 200 === 0) await sleep(0); // let timers (persist debounce) run, like real time passing
    }
    const wall = ms(t0); const c = process.cpuUsage(c0);
    await sleep(700); // debounce window (500ms) + write (not timed)
    return { wall, cpu: (c.user + c.system) / 1000, extra: { storageWrites: writes } };
  },
  // 1200 requests across 20 tabs fill the 60-item cap, 1200 more force evictions + sibling scans.
  async 'sw-detect-burst-60x20'() {
    const w = await makeWorld({ tabsN: 0, perTab: 0, jobsN: 0, activeN: 0 });
    w.startSW();
    await sleep(20);
    const t0 = now(); const c0 = process.cpuUsage();
    let n = 0;
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 60; i++) {
        for (let t = 1; t <= 20; t++) {
          const k = i % 3;
          const u = k === 0 ? `https://cdn${t}.test/r${round}/l${i}/master.m3u8${S}` : k === 1 ? `https://cdn${t}.test/r${round}/clip${i}.mp4` : `https://cdn${t}.test/r${round}/m${i}/fragment.mp4`;
          w.req(t, u, { ct: k === 0 ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
          n++;
        }
      }
    }
    const wall = ms(t0); const c = process.cpuUsage(c0); // synchronous detection work only
    await sleep(350); // let the persist debounce flush (not timed)
    return { wall, cpu: (c.user + c.system) / 1000, extra: { requests: n } };
  },
  // popup.js: render 60 primary cards (+60 extra), then apply 3000 job:update messages round-robin.
  async 'popup-render-60cards'() {
    const w = await makeWorld({ tabsN: 1, perTab: 0, jobsN: 0, activeN: 0 });
    w.startSW();
    await sleep(20);
    const tabItems = [];
    for (let i = 0; i < 120; i++) {
      tabItems.push({ url: i < 60 ? `https://cdn1.test/l${i}/master.m3u8${S}` : `https://cdn1.test/l${i}/clip.mp4`, kind: i < 60 ? 'hls' : 'file', source: 'network', detectedAt: 1000 + i, frameId: 0, documentId: 'doc-top' });
    }
    // bypass MAX_ITEMS_PER_TAB (60) by answering popup:list ourselves
    const real = w.chrome.runtime.sendMessage;
    const groups = { primary: tabItems.slice(0, 60).map((i) => ({ url: i.url, kind: i.kind, role: 'primary', q: 'x' })), extra: tabItems.slice(60).map((i) => ({ url: i.url, kind: i.kind, role: 'extra', q: null })), jobs: [] };
    const origDeliver = w.deliver;
    w.deliver = (from, msg, cb) => (msg?.type === 'popup:list' ? Promise.resolve().then(() => { cb(groups); }) : origDeliver(from, msg, cb));
    const t0 = now(); const c0 = process.cpuUsage();
    const p = openPopup(w);
    let waited = 0;
    while (!p.list.children.length || p.list.children.length < 2) { await sleep(1); if (++waited > 5000) throw new Error('popup did not render'); }
    const renderMs = ms(t0);
    const urls = tabItems.map((i) => i.url);
    for (let i = 0; i < 3000; i++) {
      const job = { id: 'j' + (i % 120), tabId: 1, url: urls[i % 120], name: 'n', kind: 'hls', saveAs: false, status: 'downloading', stage: 'download', done: i % 100, total: 100, error: '', detail: '', note: '', route: 'offscreen', savedPath: '', downloadId: null, updatedAt: 5000 + i };
      for (const f of p.listeners) f({ type: 'job:update', job }, { id: 'ext' }, () => {});
    }
    const wall = ms(t0); const c = process.cpuUsage(c0);
    return { wall, cpu: (c.user + c.system) / 1000, extra: { renderMs: +renderMs.toFixed(1), cards: p.cards().length } };
  },
};

(async () => {
  const f = WORKLOADS[W];
  if (!f) { console.error('unknown workload', W, Object.keys(WORKLOADS)); process.exit(2); }
  const runs = [];
  let extra;
  for (let i = 0; i < RUNS + WARM; i++) {
    if (global.gc) global.gc();
    const r = await f();
    if (i >= WARM) { runs.push({ wall: r.wall, cpu: r.cpu }); extra = r.extra; }
  }
  console.log(JSON.stringify({ workload: W, runs, maxRssMB: process.resourceUsage().maxRSS / 1024, extra }));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
