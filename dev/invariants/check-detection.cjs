// node dev/invariants/check-detection.cjs [--depth=N]
// State-hashed BFS over the REAL detection/lifecycle code of background.js
// (webRequest sniffing, onCommitted, onHistoryStateUpdated, content:detections,
// popup:list -> liveItems/groupItems, tab removal, persistence). Events enter
// through the real chrome.* listeners; state is plain data (tab maps), so it is
// restored by re-driving a reset context and hashed (timestamps normalised to
// their relative order).
const { script, flush, vm } = require('./src.cjs');
const { PATCHES } = require('./patches.cjs');
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + k + '='));
  return a ? a.split('=')[1] : d;
};

const URLS = {
  A: 'https://v.test/a/master.m3u8', // HLS master
  B: 'https://v.test/b/master.m3u8', // another HLS master
  F: 'https://v.test/f/clip.mp4', // stand-alone file
  S: 'https://v.test/a/part.mp4', // file next to A's playlist (sibling, dropped while A is fresh)
};
const DOCS = { d0: { frame: 0 }, d1: { frame: 1 }, d2: { frame: 0 }, d3: { frame: 1 } };

function makeRunner(patches) {
  const H = { W: null, ctx: null };
  const ev = () => ({ ls: [], addListener(f) { this.ls.push(f); }, removeListener() {} });
  const E = { onBeforeRequest: ev(), onHeadersReceived: ev(), onCommitted: ev(), onHistoryStateUpdated: ev(), onRemoved: ev(), onMessage: ev(), onChanged: ev() };
  const chrome = {
    runtime: { id: 'ext', onMessage: E.onMessage, getURL: (p) => p, sendMessage: () => Promise.resolve(), lastError: undefined },
    storage: {
      session: {
        get: async (k) => { const S = H.W.session; if (k == null) return structuredClone(S); const o = {}; for (const x of [].concat(k)) if (x in S) o[x] = structuredClone(S[x]); return o; },
        set: async (o) => { Object.assign(H.W.session, structuredClone(o)); },
        remove: async (k) => { for (const x of [].concat(k)) delete H.W.session[x]; },
      },
      local: { get: async () => ({}), set: async () => {} },
    },
    tabs: { TAB_ID_NONE: -1, onRemoved: E.onRemoved },
    webRequest: { onBeforeRequest: E.onBeforeRequest, onHeadersReceived: E.onHeadersReceived },
    webNavigation: {
      onCommitted: E.onCommitted, onHistoryStateUpdated: E.onHistoryStateUpdated,
      getAllFrames: async () => H.W.frames.map((d) => ({ frameId: DOCS[d].frame, documentId: d, url: 'https://p.test/frame/' + d })),
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    declarativeNetRequest: { getDynamicRules: async () => [], updateDynamicRules: async () => {}, getSessionRules: async () => [], updateSessionRules: async () => {} },
    downloads: { onChanged: E.onChanged, setUiOptions: async () => {}, search: async () => [] },
    cookies: { getAll: async () => [] },
    offscreen: { hasDocument: async () => false },
  };
  function newCtx() {
    for (const e of Object.values(E)) e.ls.length = 0;
    const c = {
      chrome,
      setTimeout: (fn, ms) => { if (ms >= 1000) H.W.slow.push(fn); else queueMicrotask(fn); return ++H.W.tid; },
      clearTimeout: () => {},
      console: { log() {}, warn() {}, error() {} },
      Date: class extends Date { static now() { return H.W.t; } },
      Promise, URL, URLSearchParams, TextDecoder, TextEncoder, AbortController, Math, JSON, Error, Map, Set, Array, Object, Number, String, structuredClone,
    };
    c.self = c; c.globalThis = c;
    vm.createContext(c);
    script('background.js', patches).runInContext(c);
    return c;
  }
  const world = () => ({ t: 1000, session: {}, frames: ['d0'], slow: [], tid: 0, viol: [], last: null, nav: 0, pushes: 0, commits: 0, topDoc: 'd0', iframeDoc: null, counts: {}, prev: null, removed: false });
  const tabs = () => vm.runInContext('tabs', H.ctx);
  const meta = () => vm.runInContext('meta', H.ctx);
  async function begin() {
    if (!H.ctx) { H.W = world(); H.ctx = newCtx(); await flush(3); }
    H.W = world();
    vm.runInContext('jobs.clear();running.clear();tabs.clear();meta.seq=0;meta.top={};saveTimers.clear();', H.ctx);
    meta().top[1] = 'https://p.test/L0';
  }
  const call = (e, ...a) => { for (const f of [...e.ls]) f(...a); };
  const snap = () => { const m = tabs().get(1); return m ? [...m.values()].map((i) => ({ ...i })) : []; };
  const caps = { req: 4, dom: 1, push: 2, commit: 1, list: 2, forget: 1, rm: 1, ifr: 2 };

  function enabled() {
    const W = H.W;
    const out = [];
    const add = (name, run, cap) => { if (!cap || (W.counts[cap] || 0) < caps[cap]) out.push({ name, cap, run }); };
    const ts = () => (W.t += 10);
    // network requests, from the top document or from the current iframe document
    for (const u of ['A', 'F', 'S']) {
      for (const d of [W.topDoc, W.iframeDoc].filter(Boolean)) {
        add(`net:${u}@${d}`, () => {
          const t = ts();
          const D = { tabId: 1, url: URLS[u], frameId: DOCS[d].frame, documentId: d, timeStamp: t, type: 'xmlhttprequest' };
          call(E.onBeforeRequest, D);
          call(E.onHeadersReceived, { ...D, statusCode: 200, responseHeaders: u === 'F' || u === 'S' ? [{ name: 'Content-Type', value: 'video/mp4' }] : [] });
          return { type: 'record', url: URLS[u], at: t, doc: d };
        }, 'req');
      }
    }
    add('dom:F@top', () => { const t = ts(); call(E.onMessage, { type: 'content:detections', urls: [URLS.F] }, { id: 'ext', tab: { id: 1 }, frameId: 0, documentId: W.topDoc }, () => {}); return { type: 'record', url: URLS.F, at: t, doc: W.topDoc }; }, 'dom');
    add('forget:A(403)', () => { const t = ts(); call(E.onHeadersReceived, { tabId: 1, url: URLS.A, frameId: 0, documentId: W.topDoc, timeStamp: t, statusCode: 403, type: 'xmlhttprequest', responseHeaders: [] }); return { type: 'forget', url: URLS.A }; }, 'forget');
    add('nav:pushState', () => {
      const t = ts(); W.pushes++; const url = 'https://p.test/L' + (++W.nav);
      call(E.onHistoryStateUpdated, { tabId: 1, frameId: 0, url, timeStamp: t });
      return { type: 'push', ts: t, url };
    }, 'push');
    add('nav:commit(new top doc)', () => {
      const t = ts(); W.commits++; const url = 'https://p.test/L' + (++W.nav);
      W.topDoc = W.topDoc === 'd0' ? 'd2' : 'd0'; // alternate between two top documents
      W.frames = [W.topDoc, ...(W.iframeDoc && W.commits === 0 ? [W.iframeDoc] : [])]; // an old iframe dies with its parent
      W.iframeDoc = null;
      call(E.onCommitted, { tabId: 1, frameId: 0, url, timeStamp: t, documentId: W.topDoc, documentLifecycle: 'active' });
      return { type: 'commit', ts: t, doc: W.topDoc, url };
    }, 'commit');
    add('iframe:appear', () => { W.iframeDoc = W.iframeDoc === 'd1' ? 'd3' : 'd1'; W.frames = [W.topDoc, W.iframeDoc]; return { type: 'frames' }; }, 'ifr');
    add('iframe:gone', () => { if (!W.iframeDoc) return { type: 'frames' }; W.iframeDoc = null; W.frames = [W.topDoc]; return { type: 'frames' }; }, 'ifr');
    add('popup:list', async () => {
      const before = JSON.stringify(snap());
      let res = null;
      call(E.onMessage, { type: 'popup:list', tabId: 1 }, { id: 'ext' }, (r) => { res = r; });
      await flush(3);
      W.listRes = res;
      return { type: 'list', before };
    }, 'list');
    if (W.slow.length) add('timers:run-slow(1.5s recount)', () => { const s = W.slow.splice(0); s.forEach((f) => f()); return { type: 'timers' }; });
    add('tab:removed', () => { call(E.onRemoved, 1); return { type: 'removed' }; }, 'rm');
    return out;
  }

  const bad = (id, d) => { if (!H.W.viol.some((v) => v.id === id)) H.W.viol.push({ id, detail: d }); };
  function check(evt, pre) {
    const W = H.W;
    const now = snap();
    const nowMap = new Map(now.map((i) => [i.url, i]));
    const preMap = new Map(pre.map((i) => [i.url, i]));
    for (const i of now) if (!['hls', 'dash', 'file'].includes(i.kind)) bad('D1-item-wellformed', 'bad kind ' + i.kind);
    // D2 staleness lifecycle
    for (const i of now) {
      const p = preMap.get(i.url);
      if (!p) { if (i.stale) bad('D2-new-items-are-fresh', i.url + ' created stale'); continue; }
      if (!p.stale && i.stale && evt.type !== 'push') bad('D3-fresh-to-stale-only-on-spa-navigation', `${i.url} became stale on ${evt.type}`);
      if (p.stale && !i.stale && !(evt.type === 'record' && evt.url === i.url && evt.at > p.detectedAt) && !(evt.type === 'record' && evt.url === i.url && evt.doc !== p.documentId)) bad('D4-stale-to-fresh-only-by-newer-sighting', `${i.url} became fresh on ${evt.type}`);
      if (!i.stale && i.detectedAt < p.detectedAt) bad('D5-detectedAt-monotone', i.url + ' detectedAt moved back');
    }
    if (evt.type === 'record') {
      const p = preMap.get(evt.url), it = nowMap.get(evt.url);
      // a re-sighting after a navigation brings a stale item back to the current page
      if (p && it && p.stale && evt.at > p.detectedAt && (it.stale || it.detectedAt !== evt.at)) bad('D15-resighting-refreshes-item', `${evt.url} re-requested @${evt.at} but stale=${!!it.stale} detectedAt=${it.detectedAt}`);
    }
    if (evt.type === 'push') {
      for (const i of now) {
        const p = preMap.get(i.url);
        if ((i.frameId == null || i.frameId <= 0) && i.detectedAt < evt.ts) {
          if (!i.stale) bad('D6-spa-nav-stales-old-top-frame-items', `${i.url} still fresh after pushState`);
          if (p?.stale) bad('D7-one-generation-of-earlier', `${i.url} was already stale before this pushState and survived`);
        }
      }
      if (meta().top[1] !== evt.url) bad('D8-meta-top-tracks-url', 'meta.top=' + meta().top[1]);
    }
    if (evt.type === 'commit') {
      for (const i of now) if (!(i.detectedAt >= evt.ts || (i.documentId && i.documentId === evt.doc))) bad('D9-commit-drops-old-page-items', `${i.url} (doc ${i.documentId}, @${i.detectedAt}) survived commit @${evt.ts} doc ${evt.doc}`);
      if (meta().top[1] !== evt.url) bad('D8-meta-top-tracks-url', 'meta.top=' + meta().top[1]);
    }
    if (evt.type === 'removed') {
      if (now.length || meta().top[1] !== undefined) bad('D10-tab-removal-clears-state', `items=${now.length} meta.top=${meta().top[1]}`);
      if (W.session['det:1']) bad('D10-tab-removal-clears-state', 'det:1 still persisted');
      if (tabs().has(1)) bad('D10-tab-removal-clears-state', 'tabs map entry kept');
    }
    if (evt.type === 'list' && W.listRes) {
      const r = W.listRes;
      // liveItems may only drop items / add loom placeholders, never change staleness
      const after = snap();
      for (const i of after) { const p = preMap.get(i.url); if (p && p.stale !== i.stale) bad('D3-fresh-to-stale-only-on-spa-navigation', 'popup:list flipped staleness of ' + i.url); }
      const all = [...r.primary, ...r.extra];
      const urls = all.map((c) => c.url);
      if (new Set(urls).size !== urls.length) bad('D11-grouping-partitions', 'an item appears twice in primary/extra: ' + urls);
      for (const c of all) {
        const it = nowMap.get(c.url) || after.find((x) => x.url === c.url);
        if (!it) { bad('D11-grouping-partitions', 'card for unknown item ' + c.url); continue; }
        if ((c.role === 'earlier') !== !!it.stale) bad('D12-earlier-role-iff-stale', `${c.url} role=${c.role} stale=${!!it.stale}`);
      }
      for (const it of after) if (!urls.includes(it.url) && !it.loom) bad('D11-grouping-partitions', 'item missing from primary/extra: ' + it.url);
      if (r.primary.some((c) => c.role === 'earlier') && r.primary.some((c) => c.role === 'primary')) bad('D13-no-earlier-among-fresh-primary', 'primary mixes fresh and earlier');
      if (r.primary.some((c) => c.role === 'earlier') && after.some((it) => !it.stale && it.kind !== 'file' && urls.includes(it.url) === false)) bad('D13-no-earlier-among-fresh-primary', 'earlier shown as primary while a fresh stream exists');
    }
    // persistence mirrors memory (the debounced writes are executed as microtasks in this model)
    const stored = W.session['det:1'] || [];
    const a = JSON.stringify(stored.map((i) => [i.url, !!i.stale, i.detectedAt]).sort());
    const b = JSON.stringify(now.map((i) => [i.url, !!i.stale, i.detectedAt]).sort());
    if (a !== b) bad('D14-persisted-equals-memory', `storage ${a} vs memory ${b}`);
  }

  async function apply(name) {
    const e = enabled().find((x) => x.name === name);
    if (!e) throw new Error('not enabled ' + name);
    const pre = snap();
    const W = H.W;
    W.counts[e.cap] = (W.counts[e.cap] || 0) + (e.cap ? 1 : 0);
    const evt = (await e.run()) || {};
    await flush(3);
    check(evt, pre);
  }
  function fp() {
    const W = H.W;
    const items = snap();
    const stamps = [...new Set([...items.map((i) => i.detectedAt), ...(W.last?.ts ? [W.last.ts] : [])])].sort((x, y) => x - y);
    const rk = (x) => stamps.indexOf(x);
    return JSON.stringify([
      items.map((i) => [i.url.slice(-14), !!i.stale, rk(i.detectedAt), i.documentId, i.frameId, i.source]).sort(),
      W.topDoc, W.iframeDoc, W.frames, W.counts, W.slow.length, meta().top[1], tabs().has(1),
    ]);
  }
  async function replay(t) { await begin(); for (const n of t) await apply(n); }
  async function explore(depth, stop = false) {
    const seen = new Set(), first = new Map();
    let frontier = [[]], edges = 0; const byDepth = [1];
    await replay([]); seen.add(fp());
    for (let d = 0; d < depth; d++) {
      const next = [];
      for (const t of frontier) {
        await replay(t);
        const names = enabled().map((e) => e.name);
        for (let i = 0; i < names.length; i++) {
          if (i) await replay(t);
          await apply(names[i]); edges++;
          const nt = [...t, names[i]];
          for (const v of H.W.viol) if (!first.has(v.id)) first.set(v.id, { trace: nt, detail: v.detail });
          if (stop && first.size) return { states: seen.size, edges, byDepth, frontier: -1, first };
          const f = fp();
          if (seen.has(f)) continue;
          seen.add(f); next.push(nt);
        }
      }
      byDepth.push(next.length); frontier = next;
      process.stderr.write(`  depth ${d + 1}: frontier ${next.length}, states ${seen.size}, edges ${edges}\n`);
      if (!frontier.length) break;
    }
    return { states: seen.size, edges, byDepth, frontier: frontier.length, first };
  }
  return { explore };
}

(async () => {
  const names = (arg('patch', '') || '').split(',').filter(Boolean);
  const patches = names.flatMap((n) => PATCHES[n]?.bg || []);
  const depth = +arg('depth', 9);
  const res = await makeRunner(patches).explore(depth, process.argv.includes('--stop'));
  console.log(JSON.stringify({ depth, states: res.states, edges: res.edges, byDepth: res.byDepth, frontierAtBound: res.frontier, complete: res.frontier === 0, caps: 'req<=4 dom<=1 push<=2 commit<=1 list<=2 forget<=1 rm<=1 iframe<=2; urls A(hls master) F(file) S(file beside A); docs d0,d2 top, d1,d3 iframe' }));
  for (const [id, v] of res.first) {
    console.log(`VIOLATION ${id}: ${v.detail}`);
    console.log('  minimal trace (' + v.trace.length + ' events):');
    v.trace.forEach((t, i) => console.log(`    ${i + 1}. ${t}`));
  }
  if (!res.first.size) console.log('NO VIOLATIONS');
})().catch((e) => { console.error(e); process.exit(2); });
