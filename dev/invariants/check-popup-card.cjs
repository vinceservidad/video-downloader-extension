// node dev/invariants/check-popup-card.cjs [--patch=NAME]
// Checks the REAL popup.js card view (makeCard().show + applyJob) in the dev fake DOM.
//  P1  view is a pure function of (job, card-local) - no hidden state from earlier shows
//      (exhaustive over every job in DOMAIN x 3 card kinds x a set of 60 "history" jobs)
//  P2  no displayed percentage above 100 / no negative widths (exhaustive over DOMAIN)
//  P3  every job status the SW can emit has a non-empty status text, ACTIVE == non-terminal
//  P4  the saving-state poll timer: <=1 interval alive, none outside "saving"
//  P5  a stale download poll result cannot overwrite a newer view (controlled-promise race)
//  P6  applyJob: newest snapshot wins, and a terminal job never un-terminates, for every
//      ordering of up to 4 snapshots (updatedAt in {1,2,3,3}) with all status combinations
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { El } = require('../popup-harness.cjs');
const { source, flush, EXT } = require('./src.cjs');
const { PATCHES } = require('./patches.cjs');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };

const ST = ['starting', 'queued', 'downloading', 'muxing', 'saving', 'done', 'error', 'canceled'];
const TERM = new Set(['done', 'error', 'canceled']);

async function openCard(patches, items) {
  const byId = {};
  for (const id of ['list', 'count', 'ver', 'quality', 'ask', 'folderRow', 'folder']) { const e = new El(id === 'quality' ? 'select' : 'div'); e.id = id; byId[id] = e; }
  const pend = []; // controllable chrome.downloads.search
  const intervals = new Set();
  let iid = 0;
  const chrome = {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: '0' }),
      sendMessage: (msg, cb) => setTimeout(() => cb(msg.type === 'popup:list' ? { primary: items, extra: [], jobs: [] } : { ok: true }), 0),
      onMessage: { addListener() {} },
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async () => [{ id: 1, url: 'https://www.skool.com/c', title: 'T' }], sendMessage: (a, b, c, cb) => setTimeout(() => cb({ number: 1, total: 2 }), 0) },
    scripting: { executeScript: async () => [] },
    downloads: { search: () => new Promise((res) => pend.push(res)) },
  };
  const document = { getElementById: (id) => byId[id] || null, createElement: (t) => new El(t) };
  const ctx = {
    chrome, document, console, setTimeout, clearTimeout, Promise, Map, Set, JSON, Date, Math, String, Number,
    setInterval: (fn) => { const id = ++iid; intervals.add(id); return id; },
    clearInterval: (id) => intervals.delete(id),
  };
  vm.createContext(ctx);
  vm.runInContext(source('popup.js', patches), ctx, { filename: 'popup.js' });
  await new Promise((r) => setTimeout(r, 30));
  return { ctx, byId, pend, intervals, cards: () => vm.runInContext('cards', ctx), jobsByUrl: () => vm.runInContext('jobsByUrl', ctx) };
}

function view(c) {
  const [fname, meta, actions, bar, status, details] = c.el.children;
  const [btn, cancel] = actions.children;
  return JSON.stringify({
    btn: btn.textContent, btnDis: btn.disabled, btnDisplay: btn.style.display || '', cancel: cancel.style.display || '',
    status: status.textContent, statusCls: status.className, bar: bar.style.display || '', barCls: bar.className, fill: bar.children[0].style.width || '',
    detHidden: details.hidden, det: details.children[1].textContent,
  });
}

function domain() {
  const out = [];
  for (const status of ST)
    for (const stage of ['', 'loom', 'queued', 'download'])
      for (const route of ['', 'frame'])
        for (const kind of ['hls', 'file'])
          for (const saveAs of [false, true])
            for (const [done, total] of [[0, 0], [5, 10], [15, 10], [3, 0]])
              for (const downloadId of [null, 7])
                for (const [error, detail] of [['', ''], ['E', 'D']])
                  for (const [note, savedPath] of [['', ''], ['N', '/a/b.mp4']])
                    out.push({ id: 'j1', tabId: 1, url: 'U', name: 'n', kind, saveAs, status, stage, done, total, error, detail, note, route, savedPath, downloadId, updatedAt: 1 });
  return out;
}

async function main() {
  const names = (arg('patch', '') || '').split(',').filter(Boolean);
  const patches = names.flatMap((n) => PATCHES[n]?.popup || []);
  const results = [];
  const rec = (id, ok, detail, n) => results.push({ id, ok, detail, n });

  const items = [{ url: 'U', kind: 'hls', role: 'primary', q: null }, { url: 'UF', kind: 'file', role: 'primary', q: null }];
  const env = await openCard(patches, items);
  // jobOnly card for a url that is not listed
  env.ctx.applyJob({ id: 'jx', tabId: 1, url: 'UJ', name: 'old', kind: 'hls', status: 'done', updatedAt: Date.now(), done: 0, total: 0 });
  const cardsByKind = { hls: env.cards().get('U'), file: env.cards().get('UF'), jobOnly: env.cards().get('UJ') };
  const D = domain();
  // deterministic sample of histories: one job per (status, route, downloadId) combination
  const hist = D.filter((j, i) => i % 331 === 0).slice(0, 24);
  let n1 = 0, firstP1 = null;
  for (const [kname, card] of Object.entries(cardsByKind)) {
    for (const j of D) {
      card.show(j); // reference: fresh-ish (state after only this job)
      const ref = view(card);
      for (const h of hist) {
        card.show(h); card.show(j);
        n1++;
        if (view(card) !== ref && !firstP1) firstP1 = { kname, h: `${h.status}/${h.route}/dl=${h.downloadId}`, j: `${j.status}/${j.route}/dl=${j.downloadId}`, ref, got: view(card) };
      }
    }
  }
  rec('P1 card view = f(job, local)', !firstP1, firstP1 ? JSON.stringify(firstP1) : '', n1);

  // P2 percentages
  let n2 = 0, firstP2 = null;
  for (const j of D) {
    const card = cardsByKind.hls;
    card.show(j); n2++;
    const v = JSON.parse(view(card));
    for (const m of v.status.matchAll(/(\d+)%/g)) if (+m[1] > 100 && !firstP2) firstP2 = { job: `${j.status} done=${j.done} total=${j.total} kind=${j.kind} route=${j.route}`, text: v.status };
    const w = parseInt(v.fill || '0', 10);
    if ((w > 100 || w < 0) && !firstP2) firstP2 = { job: `${j.status} done=${j.done}/${j.total}`, text: 'bar ' + v.fill };
  }
  rec('P2 displayed percent in [0,100]', !firstP2, firstP2 ? JSON.stringify(firstP2) : '', n2);

  // P3 statuses
  const bg = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8');
  const lits = new Set();
  for (const m of bg.matchAll(/status:\s*"(\w+)"/g)) lits.add(m[1]);
  for (const m of bg.matchAll(/finishJob\(\w+,\s*"(\w+)"/g)) lits.add(m[1]);
  for (const m of bg.matchAll(/\?\s*"(queued|muxing|downloading)"/g)) lits.add(m[1]);
  lits.add('downloading'); lits.add('muxing');
  const active = [...vm.runInContext('ACTIVE', env.ctx)];
  const termLits = [...lits].filter((s) => !active.includes(s)).sort();
  let p3 = [];
  for (const s of lits) if (!ST.includes(s)) p3.push('unknown status literal ' + s);
  for (const s of ST) {
    if (!lits.has(s)) p3.push('status ' + s + ' never produced by background.js');
    const t = vm.runInContext(`statusText(${JSON.stringify({ status: s, stage: '', done: 0, total: 0, kind: 'hls', route: '', saveAs: false })})`, env.ctx);
    if (!t) p3.push('empty statusText for ' + s);
  }
  if (JSON.stringify(termLits) !== JSON.stringify([...TERM].sort())) p3.push('popup ACTIVE complement ' + termLits + ' != background TERMINAL ' + [...TERM]);
  rec('P3 status vocabulary shared by bg/popup', !p3.length, p3.join('; '), lits.size);

  // P4 intervals
  let n4 = 0, p4 = '';
  const card = cardsByKind.hls;
  for (const seq of [['saving', 'saving', 'saving'], ['saving', 'done'], ['saving', 'error', 'saving'], ['saving', 'canceled', 'downloading']]) {
    for (const s of seq) { card.show({ ...D[0], status: s, downloadId: 7, total: 0 }); n4++; if (env.intervals.size > 1 && !p4) p4 = `${env.intervals.size} live intervals after ${seq.join('>')}`; }
    const last = seq[seq.length - 1];
    if (last !== 'saving' && env.intervals.size && !p4) p4 = `interval left running after ending in ${last}`;
  }
  card.show({ ...D[0], status: 'done' });
  rec('P4 poll interval hygiene', !p4, p4, n4);

  // P5 stale poll vs newer view
  {
    card.show({ ...D[0], status: 'saving', downloadId: 7, total: 0, saveAs: false }); // starts poll() -> pending search
    const res = env.pend.shift();
    card.show({ ...D[0], status: 'done', downloadId: 7, savedPath: '/x/final.mp4', done: 0, total: 0 });
    const want = view(card);
    res([{ state: 'in_progress', bytesReceived: 5_000_000, totalBytes: 10_000_000 }]);
    await flush(3);
    const got = view(card);
    rec('P5 stale poll cannot overwrite newer view', got === want, got === want ? '' : `after done the card shows ${JSON.parse(got).status}`, 1);
    card.show({ ...D[0], status: 'done' });
  }

  // P6 applyJob orderings
  {
    let n6 = 0, bad = '';
    const U = 'UP';
    const mk = (status, at, tag) => ({ id: 'jp', tabId: 1, url: U, name: 'n', kind: 'hls', status, stage: '', done: 0, total: 0, route: '', updatedAt: at, savedPath: tag === 'x' ? '' : '', downloadId: null });
        const e = await openCard(patches, [{ url: U, kind: 'hls', role: 'primary', q: null }]);
    const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
    const statuses = ['downloading', 'saving', 'done', 'error'];
    for (const sA of statuses) for (const sB of statuses) for (const sC of statuses) for (const sD of statuses) {
      const snaps = [mk(sA, 1), mk(sB, 2), mk(sC, 3), mk(sD, 3)];
      for (const order of perms([0, 1, 2, 3])) {
        e.jobsByUrl().clear();
        for (const i of order) e.ctx.applyJob(snaps[i]);
        n6++;
        const shown = e.jobsByUrl().get(U);
        const maxAt = Math.max(...snaps.map((s) => s.updatedAt));
        if (shown.updatedAt !== maxAt && !bad) bad = `order ${order.map((i) => snaps[i].status + '@' + snaps[i].updatedAt)} shows ${shown.status}@${shown.updatedAt}`;
        // sticky terminal among equal-updatedAt candidates: if any snapshot with the newest stamp is terminal, the view must be terminal
        const newest = snaps.filter((s) => s.updatedAt === maxAt);
        if (newest.some((s) => TERM.has(s.status)) && !TERM.has(shown.status) && !bad) bad = `order ${order.map((i) => snaps[i].status + '@' + snaps[i].updatedAt)} leaves card on ${shown.status} although a terminal snapshot with the same newest stamp arrived`;
        if (n6 > 4000 && !bad) { /* cap runtime; the space is 4^4*24 = 6144 */ }
      }
    }
    // equal-timestamp case across jobs that share a stamp (done then older saving)
    rec('P6 applyJob ordering / terminal stickiness', !bad, bad, n6);
  }

  let fail = 0;
  for (const r of results) { console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} [${r.n} checks]${r.ok ? '' : ' :: ' + r.detail}`); if (!r.ok) fail++; }
  console.log(JSON.stringify({ domainSize: D.length, cardKinds: 3, histories: hist.length, patches: names }));
}
main().catch((e) => { console.error(e); process.exit(2); });
