// Controlled-scheduler model checker for the REAL background.js job lifecycle.
//
// The real service-worker source is loaded in a vm against a mock `chrome` whose
// asynchronous, externally-visible operations (messages to the offscreen
// document, chrome.downloads.download, executeScript, download completion,
// offscreen progress/done, worker restart, time) are NOT resolved automatically:
// each one is an *event* that the explorer chooses to fire. Everything else
// (storage, DNR, search, cookies, ...) resolves immediately, and the microtask
// queue is drained between events, so one event = one atomic scheduler step.
//
// The explorer is a stateless (replay-based) BFS: a state is identified by the
// event trace that reaches it; every successor is obtained by re-executing the
// trace in a reset context. States are de-duplicated with a fingerprint of the
// observable state (jobs, pending operations, mock-Chrome world, monitor
// memory). The fingerprint cannot see closure-local variables of suspended
// async functions, so de-duplication is a heuristic (see --noprune and the
// report for what that means for the claim "verified").
const { script, flush, vm } = require('./src.cjs');

const URLS = { 1: 'https://cdn.test/a/master.m3u8', 2: 'https://cdn.test/b/master.m3u8' };
const PAGE = 'https://www.skool.com/c/classroom?md=abc';
const RANK = { starting: 0, queued: 1, downloading: 2, muxing: 3, saving: 4, done: 5, error: 5, canceled: 5 };
const TERM = new Set(['done', 'error', 'canceled']);

function makeRunner(cfg0 = {}) {
  const cfg = {
    jobs: 1, // number of distinct URLs that can be clicked (1 or 2); URL 2 uses Save-As
    maxClicks: 2, // popup:download clicks per URL (2nd click after terminal = retry)
    maxRestarts: 1, // service-worker kills
    maxCrash: 1, // offscreen document crashes
    maxTime: 1, // uses of each time-advance event
    ordered: true, // offscreen->SW messages obey the real protocol (FIFO, one done, no progress after done)
    patches: [],
    ...cfg0,
  };
  const H = { W: null, ctx: null, dirty: true };
  const EV = { onMessage: { ls: [] }, onChanged: { ls: [] } };
  const lastErr = (cb, err, r) => {
    chrome.runtime.lastError = err ? { message: err } : undefined;
    try { cb(r); } finally { chrome.runtime.lastError = undefined; }
  };
  const mkEvent = (e) => ({ addListener: (f) => e.ls.push(f), removeListener: () => {} });
  const noopEvent = { addListener() {}, removeListener() {} };
  const chrome = {
    runtime: {
      id: 'ext',
      lastError: undefined,
      onMessage: mkEvent(EV.onMessage),
      getURL: (p) => 'chrome-extension://ext/' + p,
      getContexts: async () => (H.W.offDoc ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
      sendMessage: (msg, cb) => {
        const W = H.W;
        if (!cb) return Promise.resolve(); // job:update broadcasts
        if (!W.offDoc) {
          Promise.resolve().then(() => lastErr(cb, 'Could not establish connection. Receiving end does not exist.'));
          return;
        }
        if (msg.type === 'offscreen:revoke') W.revokeSent.add(msg.blobUrl);
        if (msg.type === 'offscreen:assemble') W.assembleSent[msg.jobId] = (W.assembleSent[msg.jobId] || 0) + 1;
        W.ops.push({ id: W.nextOp++, kind: 'msg', type: msg.type, jobId: msg.jobId, msg, cb, gen: W.gen });
      },
    },
    storage: {
      session: {
        get: async (k) => {
          const S = H.W.session;
          if (k == null) return structuredClone(S);
          const o = {};
          for (const x of [].concat(k)) if (x in S) o[x] = structuredClone(S[x]);
          return o;
        },
        set: async (o) => { Object.assign(H.W.session, structuredClone(o)); },
        remove: async (k) => { for (const x of [].concat(k)) delete H.W.session[x]; },
      },
      local: { get: async () => ({}), set: async () => {} },
    },
    tabs: { TAB_ID_NONE: -1, onRemoved: noopEvent },
    webRequest: { onBeforeRequest: noopEvent, onHeadersReceived: noopEvent },
    webNavigation: {
      onCommitted: noopEvent,
      onHistoryStateUpdated: noopEvent,
      getAllFrames: async () => [
        { frameId: 0, url: PAGE, documentId: 'd0' },
        { frameId: 1, url: 'https://cdn.test/embed', documentId: 'dF' },
      ],
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    declarativeNetRequest: {
      getDynamicRules: async () => [],
      updateDynamicRules: async () => {},
      getSessionRules: async () => [...H.W.rules.keys()].map((id) => ({ id })),
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
        const R = H.W.rules;
        for (const id of removeRuleIds) R.delete(id);
        for (const r of addRules) if (R.has(r.id)) throw new Error('Rule with id ' + r.id + ' does not have a unique ID.');
        for (const r of addRules) R.set(r.id, r);
      },
    },
    cookies: { getAll: async () => [] },
    offscreen: {
      createDocument: async () => {
        if (H.W.offDoc) throw new Error('Only a single offscreen document may be created.');
        H.W.offDoc = true;
      },
      closeDocument: async () => {
        const W = H.W;
        if (!W.offDoc) throw new Error('No current offscreen document.');
        W.offDoc = false;
        W.off.jobs.clear();
        for (const [u, s] of W.blobs) if (s === 'live') W.blobs.set(u, 'gone');
      },
      hasDocument: async () => H.W.offDoc,
    },
    downloads: {
      download: ({ url, filename, saveAs }) =>
        new Promise((res, rej) => {
          const W = H.W;
          const m = /^blob:(j[^/]+)\//.exec(url);
          W.ops.push({ id: W.nextOp++, kind: 'dl', url, filename, saveAs, jobId: m ? m[1] : null, res, rej, gen: W.gen });
        }),
      search: async ({ id }) => H.W.downloads.filter((d) => d.id === id).map((d) => ({ ...d })),
      cancel: async (id) => {
        const d = H.W.downloads.find((x) => x.id === id);
        if (d && d.state === 'in_progress') {
          d.state = 'interrupted';
          d.error = 'USER_CANCELED';
          Promise.resolve().then(() => fireDl({ id, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } }));
        }
      },
      setUiOptions: async ({ enabled }) => { H.W.uiLog.push(enabled); },
      onChanged: mkEvent(EV.onChanged),
    },
    scripting: {
      executeScript: () =>
        new Promise((res) => {
          const W = H.W;
          W.ops.push({ id: W.nextOp++, kind: 'frame', res, gen: W.gen });
        }),
    },
  };
  function fireDl(delta) {
    for (const f of [...EV.onChanged.ls]) f(delta);
  }
  class FDate extends Date {
    static now() { return H.W ? H.W.now : 0; }
  }

  function newCtx() {
    EV.onMessage.ls.length = 0;
    EV.onChanged.ls.length = 0;
    const c = {
      chrome,
      Date: FDate,
      setTimeout: (fn, ms) => {
        const W = H.W;
        const id = ++W.tid;
        W.timers.set(id, { fn, ms, gen: W.gen });
        return id;
      },
      clearTimeout: (id) => H.W.timers.delete(id),
      setInterval: () => 0,
      clearInterval: () => {},
      console: { log() {}, warn() {}, error() {} },
      Promise, URL, URLSearchParams, TextDecoder, TextEncoder, AbortController, Math, JSON, Error, Map, Set, Array, Object, Number, String, structuredClone,
    };
    c.self = c;
    c.globalThis = c;
    vm.createContext(c);
    script('background.js', cfg.patches).runInContext(c);
    return c;
  }
  const jobsMap = () => vm.runInContext('jobs', H.ctx);
  const runningSet = () => vm.runInContext('running', H.ctx);

  function newWorld() {
    return {
      now: 1_000_000, gen: 0, nextOp: 1, ops: [], session: {}, rules: new Map(), uiLog: [], downloads: [], dlSeq: 0,
      offDoc: false, off: { jobs: new Map() }, offDone: new Set(), blobs: new Map(), blobSeq: 0, timers: new Map(), tid: 0,
      clicks: { 1: 0, 2: 0 }, restarts: 0, crashes: 0, timeUsed: { 61: 0, 660: 0 }, revokeSent: new Set(),
      assembleSent: {}, dlCreated: {}, blobOwner: new Map(), viol: [], M: {}, started: false,
    };
  }

  async function begin() {
    if (H.dirty || !H.ctx) {
      H.W = newWorld();
      H.ctx = newCtx();
      H.dirty = false;
      await flush(3);
    }
    H.W = newWorld();
    vm.runInContext('jobs.clear();running.clear();saveStarted.clear();tabs.clear();meta.seq=0;meta.top={};saveTimers.clear();offscreenOp=Promise.resolve();', H.ctx);
    return H.W;
  }

  // -------------------------------------------------------------- sending to the SW
  const EXT_SENDER = { id: 'ext' };
  function fire(msg, sender = EXT_SENDER) {
    for (const l of [...EV.onMessage.ls]) l(msg, sender, () => {});
  }
  const idxOf = (id) => [...jobsMap().keys()].indexOf(id) + 1;
  const jobByIdx = (i) => [...jobsMap().values()][i - 1];
  const latestFor = (k) => [...jobsMap().values()].filter((j) => j.item.url === URLS[k]).pop();

  // -------------------------------------------------------------- events
  function enabled() {
    const W = H.W;
    const E = [];
    const add = (name, run) => E.push({ name, run });
    const live = [...jobsMap().values()];
    for (let k = 1; k <= cfg.jobs; k++) {
      if (W.clicks[k] < cfg.maxClicks) {
        add(`ui:download:U${k}`, async () => {
          W.clicks[k]++;
          fire({ type: 'popup:download', tabId: 1, pageUrl: PAGE, quality: 'highest', folder: '', saveAs: k === 2, item: { url: URLS[k], kind: 'hls', name: 'v' + k } });
        });
      }
      const j = latestFor(k);
      if (j && !TERM.has(j.status)) add(`ui:cancel:U${k}`, async () => fire({ type: 'popup:cancel', jobId: j.id }));
    }
    if (live.length) add('ui:list(reconcile)', async () => fire({ type: 'popup:list', tabId: 1 }));
    for (const s of [61, 660]) {
      if (live.length && W.timeUsed[s] < cfg.maxTime) add(`time:+${s}s`, async () => { W.timeUsed[s]++; W.now += s * 1000; });
    }
    if (W.timers.size) {
      add('timers:flush', async () => {
        const ts = [...W.timers.entries()];
        W.timers.clear();
        for (const [, t] of ts) if (t.gen === W.gen) t.fn();
      });
    }
    if (W.restarts < cfg.maxRestarts && live.length) {
      add('sw:restart', async () => {
        W.restarts++;
        const ts = [...W.timers.entries()];
        W.timers.clear();
        for (const [, t] of ts) if (t.ms <= 500 && t.gen === W.gen) t.fn(); // debounced persists would have landed
        await flush();
        W.timers.clear();
        W.gen++;
        H.ctx = newCtx();
        H.dirty = true; // contexts after a restart are not reused for the next replay
        await flush(3);
      });
    }
    if (W.crashes < cfg.maxCrash && W.offDoc) {
      add('off:crash', async () => {
        W.crashes++;
        W.offDoc = false;
        W.off.jobs.clear();
        for (const [u, s] of W.blobs) if (s === 'live') W.blobs.set(u, 'gone');
      });
    }
    // pending operations
    for (const op of W.ops) {
      const cur = op.gen === W.gen;
      const jn = op.jobId ? `J${idxOf(op.jobId) || '?'}` : '';
      if (op.kind === 'msg') {
        add(`msg#${op.id}:${op.type}:${jn}:deliver`, async () => {
          W.ops.splice(W.ops.indexOf(op), 1);
          const reply = (r, err) => { if (cur) lastErr(op.cb, err, r); };
          if (!W.offDoc) return reply(undefined, 'Could not establish connection. Receiving end does not exist.');
          const O = W.off;
          if (op.type === 'offscreen:assemble') {
            if (!O.jobs.has(op.jobId)) { O.jobs.set(op.jobId, { stage: 'queued', cancelRecv: false }); W.offDone.delete(op.jobId); }
            reply({ accepted: true });
          } else if (op.type === 'offscreen:cancel') {
            if (O.jobs.has(op.jobId)) O.jobs.get(op.jobId).cancelRecv = true;
            reply({ ok: true });
          } else if (op.type === 'offscreen:revoke') {
            if (W.blobs.get(op.msg.blobUrl) === 'live') W.blobs.set(op.msg.blobUrl, 'revoked');
            reply({ ok: true });
          } else if (op.type === 'offscreen:status') {
            const ids = [...O.jobs.keys()];
            reply({ active: ids[0] || null, queued: ids.slice(1) });
          } else reply({});
        });
      } else if (op.kind === 'dl') {
        if (cur) {
          add(`dl#${op.id}:${jn}:resolve`, async () => {
            W.ops.splice(W.ops.indexOf(op), 1);
            const d = { id: ++W.dlSeq, url: op.url, filename: op.filename, saveAs: op.saveAs, state: 'in_progress', jobId: op.jobId };
            W.downloads.push(d);
            if (op.jobId) W.dlCreated[op.jobId] = (W.dlCreated[op.jobId] || 0) + 1;
            op.res(d.id);
          });
          add(`dl#${op.id}:${jn}:reject`, async () => { W.ops.splice(W.ops.indexOf(op), 1); op.rej(new Error('Invalid filename')); });
        } else {
          // the worker died while chrome.downloads.download() was in flight
          add(`dl#${op.id}:${jn}:orphan-created`, async () => {
            W.ops.splice(W.ops.indexOf(op), 1);
            W.downloads.push({ id: ++W.dlSeq, url: op.url, filename: op.filename, saveAs: op.saveAs, state: 'in_progress', jobId: op.jobId, orphan: true });
            if (op.jobId) W.dlCreated[op.jobId] = (W.dlCreated[op.jobId] || 0) + 1;
          });
          add(`dl#${op.id}:${jn}:orphan-dropped`, async () => { W.ops.splice(W.ops.indexOf(op), 1); });
        }
      } else if (op.kind === 'frame') {
        if (cur) {
          add(`frame#${op.id}:resolve:ok`, async () => { W.ops.splice(W.ops.indexOf(op), 1); op.res([{ result: { ok: true, mode: 'frame', ext: '.mp4' } }]); });
          add(`frame#${op.id}:resolve:fail`, async () => { W.ops.splice(W.ops.indexOf(op), 1); op.res([{ result: { ok: false, error: 'frame failed' } }]); });
        } else add(`frame#${op.id}:orphan-dropped`, async () => { W.ops.splice(W.ops.indexOf(op), 1); });
      }
    }
    // Chrome-side download state changes
    for (const d of W.downloads) {
      if (d.state !== 'in_progress') continue;
      add(`chrome:dl${d.id}:complete`, async () => { d.state = 'complete'; fireDl({ id: d.id, state: { current: 'complete' } }); });
      add(`chrome:dl${d.id}:interrupted`, async () => { d.state = 'interrupted'; d.error = 'NETWORK_FAILED'; fireDl({ id: d.id, state: { current: 'interrupted' }, error: { current: 'NETWORK_FAILED' } }); });
      add(`chrome:dl${d.id}:user-cancel`, async () => { d.state = 'interrupted'; d.error = 'USER_CANCELED'; fireDl({ id: d.id, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } }); });
    }
    // Offscreen document -> SW messages (abstract offscreen)
    const stageRank = { queued: 0, download: 1, mux: 2, finalize: 3 };
    for (const [jid, st] of W.off.jobs) {
      const jn = `J${idxOf(jid)}`;
      for (const stage of ['download', 'mux', 'finalize']) {
        if (cfg.ordered && stageRank[stage] <= stageRank[st.stage]) continue;
        add(`off:progress:${jn}:${stage}`, async () => { if (stageRank[stage] > stageRank[st.stage]) st.stage = stage; // the offscreen document itself never goes back a stage; only the messages may be reordered
           fire({ type: 'offscreen:progress', jobId: jid, stage, done: 1, total: 2 }); });
      }
      const finish = (ok, extra) => async () => {
        W.off.jobs.delete(jid);
        W.offDone.add(jid);
        const msg = { type: 'offscreen:done', jobId: jid, ok, ...extra };
        if (ok) {
          const url = `blob:${jid}/${++W.blobSeq}`;
          W.blobs.set(url, 'live');
          W.blobOwner.set(url, jid);
          msg.blobUrl = url; msg.ext = '.mp4'; msg.mode = 'ffmpeg';
        }
        fire(msg);
      };
      add(`off:done:ok:${jn}`, finish(true, {}));
      add(`off:done:fail:${jn}`, finish(false, { error: 'boom', httpStatus: 500 }));
      if (stageRank[st.stage] < 2) add(`off:done:authfail:${jn}`, finish(false, { error: 'denied', httpStatus: 403 }));
      if (!cfg.ordered || st.cancelRecv) add(`off:done:canceled:${jn}`, finish(false, { canceled: true, error: 'Canceled' }));
    }
    if (!cfg.ordered && W.offDoc) {
      // transport misbehaviour: late progress / duplicated done for a finished job
      for (const jid of W.offDone) {
        if (W.off.jobs.has(jid)) continue;
        const jn = `J${idxOf(jid)}`;
        add(`off:late-progress:${jn}:download`, async () => fire({ type: 'offscreen:progress', jobId: jid, stage: 'download', done: 1, total: 2 }));
        add(`off:dup-done:ok:${jn}`, async () => {
          const url = `blob:${jid}/${++W.blobSeq}`;
          W.blobs.set(url, 'live');
          W.blobOwner.set(url, jid);
          fire({ type: 'offscreen:done', jobId: jid, ok: true, blobUrl: url, ext: '.mp4', mode: 'ffmpeg' });
        });
      }
    }
    // page-side frame:done (in-frame fallback reports itself too)
    for (const j of live) {
      if (j.route === 'frame' && !TERM.has(j.status)) {
        add(`frame:done:ok:J${idxOf(j.id)}`, async () => fire({ type: 'frame:done', jobId: j.id, ok: true, mode: 'frame', ext: '.mp4' }, { id: 'ext', tab: { id: 1 }, frameId: 1 }));
        add(`frame:done:fail:J${idxOf(j.id)}`, async () => fire({ type: 'frame:done', jobId: j.id, ok: false, error: 'nope' }, { id: 'ext', tab: { id: 1 }, frameId: 1 }));
      }
    }
    return E;
  }

  async function apply(name) {
    const e = enabled().find((x) => x.name === name);
    if (!e) throw new Error('event not enabled during replay: ' + name);
    await e.run();
    await flush();
    update();
  }

  // -------------------------------------------------------------- monitor + invariants
  function bad(id, detail) {
    const W = H.W;
    if (!W.viol.some((v) => v.id === id)) W.viol.push({ id, detail });
  }
  function update() {
    const W = H.W;
    const J = jobsMap();
    const R = runningSet();
    for (const j of J.values()) {
      const i = idxOf(j.id);
      const m = (W.M[i] ||= { max: -1, term: null, dl: null });
      const rk = RANK[j.status];
      if (m.term && j.status !== m.term) bad('terminal-sticky', `J${i} was ${m.term}, now ${j.status}`);
      else if (rk < m.max) bad('status-forward-only', `J${i} regressed ${Object.keys(RANK).find((s) => RANK[s] === m.max && s !== 'error' && s !== 'canceled')}(rank ${m.max}) -> ${j.status}`);
      m.max = Math.max(m.max, rk);
      if (TERM.has(j.status)) m.term = j.status;
      if (j.downloadId != null && !(j.status === 'saving' || TERM.has(j.status))) bad('downloadId-implies-saving', `J${i} downloadId=${j.downloadId} but status=${j.status}`);
      if (m.dl != null && j.downloadId !== m.dl) bad('downloadId-stable', `J${i} downloadId ${m.dl} -> ${j.downloadId}`);
      if (j.downloadId != null) m.dl = j.downloadId;
      if ((W.dlCreated[j.id] || 0) > 1) bad('one-download-per-job', `J${i} has ${W.dlCreated[j.id]} chrome downloads`);
      if ((W.assembleSent[j.id] || 0) > 1) bad('one-assemble-per-job', `J${i} sent offscreen:assemble ${W.assembleSent[j.id]}x`);
      if (TERM.has(j.status)) {
        if (j.uiHold) bad('terminal-no-uiHold', `J${i} ${j.status} but uiHold`);
        if (j.ruleIds?.length) bad('terminal-no-ruleIds', `J${i} ${j.status} but ruleIds=${j.ruleIds}`);
        if (j.blobUrl) bad('terminal-no-blobUrl', `J${i} ${j.status} but blobUrl kept`);
      }
    }
    // session rules owned by someone alive
    const owned = new Set();
    for (const j of J.values()) if (!TERM.has(j.status)) for (const id of j.ruleIds || []) owned.add(id);
    for (const id of W.rules.keys()) if (!owned.has(id)) bad('ruleIds-released', `DNR session rule ${id} installed but not owned by a non-terminal job`);
    // blobs
    for (const [u, s] of W.blobs) {
      if (s !== 'live') continue;
      const jid = W.blobOwner.get(u);
      const j = J.get(jid);
      const held = j && !TERM.has(j.status) && j.blobUrl === u;
      if (!held && !W.revokeSent.has(u)) bad('blob-revoked-when-not-delivered', `blob ${u} still live; job ${j ? j.status : 'gone'} blobUrl=${j?.blobUrl ?? null}`);
    }
    // downloads we caused must be tracked by their job (or already stopped)
    for (const d of W.downloads) {
      const j = d.jobId ? J.get(d.jobId) : null;
      if (j && d.state !== 'interrupted' && j.downloadId !== d.id) bad('no-untracked-download', `chrome download ${d.id} (${d.state}${d.orphan ? ', orphan' : ''}) for J${idxOf(j.id)} but job.downloadId=${j.downloadId} status=${j.status}`);
    }
    // download UI: off exactly while an auto-mode download of ours is in flight
    const liveJ = [...J.values()].filter((j) => !TERM.has(j.status));
    const want = !liveJ.some((j) => j.uiHold) || liveJ.some((j) => j.uiShow); // uiShow only exists in the proposed fix
    for (const j of J.values()) if (TERM.has(j.status) && j.uiShow) bad('terminal-no-uiHold', `J${idxOf(j.id)} ${j.status} but uiShow`);
    const have = W.uiLog.length ? W.uiLog[W.uiLog.length - 1] : true;
    if (want !== have) bad('uiOptions-matches-holds', `download UI is ${have ? 'enabled' : 'disabled'} but holds say ${want ? 'enabled' : 'disabled'}`);
    // running set must correspond to something that can still wake it up
    for (const id of R) {
      const j = J.get(id);
      if (j && !TERM.has(j.status) && !W.ops.some((o) => o.gen === W.gen && (o.jobId === id || o.kind === 'frame'))) {
        bad('running-implies-pending-work', `J${idxOf(id)} is in running[] (blocks reconcile) but nothing it awaits can resolve; status=${j.status}`);
      }
    }
  }

  // stuck-job liveness: unbacked non-terminal jobs must be reaped by reconcile
  function orphans() {
    const W = H.W;
    const out = [];
    for (const j of jobsMap().values()) {
      if (TERM.has(j.status)) continue;
      if (runningSet().has(j.id)) continue;
      if (j.status === 'starting') continue; // reconcile re-runs these
      const pending = W.ops.some((o) => o.gen === W.gen && o.jobId === j.id);
      const inOff = W.off.jobs.has(j.id);
      const dlLive = W.downloads.some((d) => d.id === j.downloadId && d.state === 'in_progress');
      if (!pending && !inOff && !dlLive && j.downloadId == null) out.push(j.id);
      else if (!pending && !inOff && !dlLive && j.downloadId != null) out.push(j.id);
    }
    return out;
  }

  function fingerprint() {
    const W = H.W;
    const J = [...jobsMap().values()].map((j) => [
      j.item.url.slice(-14, -12), j.status, j.stage, j.route || '', j.downloadId ?? '', j.blobUrl ? 1 : 0, (j.ruleIds || []).length, j.uiHold ? 1 : 0,
      j.frameTried ? 1 : 0, j.frameSettled ? 1 : 0, j.saveAs ? 1 : 0, j.uiShow ? 1 : 0, Math.min(2, Math.floor((W.now - j.updatedAt) / 60000 > 10 ? 2 : (W.now - j.updatedAt) > 60000 ? 1 : 0)),
    ].join(','));
    const jid = (id) => idxOf(id);
    return JSON.stringify([
      J,
      [...runningSet()].map(jid).sort(),
      W.ops.map((o) => [o.kind, o.type || '', o.jobId ? jid(o.jobId) : 0, o.gen === W.gen ? 1 : 0, o.type === 'offscreen:revoke' ? (W.blobs.get(o.msg.blobUrl) || '') : '']).sort(),
      W.offDoc, [...W.off.jobs].map(([id, s]) => [jid(id), s.stage, s.cancelRecv ? 1 : 0]),
      [...W.offDone].map(jid).sort(),
      W.downloads.map((d) => [d.id, d.state, d.jobId ? jid(d.jobId) : 0, d.orphan ? 1 : 0]),
      W.uiLog[W.uiLog.length - 1] ?? 'init',
      [...W.rules.keys()].sort(),
      [...W.blobs].map(([u, s]) => [W.blobOwner.get(u) ? jid(W.blobOwner.get(u)) : 0, s, W.revokeSent.has(u) ? 1 : 0]),
      W.M, W.dlCreated && Object.entries(W.dlCreated).map(([k, v]) => [jid(k), v]), Object.entries(W.assembleSent).map(([k, v]) => [jid(k), v]),
      W.clicks, W.restarts, W.crashes, W.timeUsed, [...W.timers.values()].map((t) => t.ms).sort(), W.session.jobs ? 1 : 0,
    ]);
  }

  async function replay(trace) {
    await begin();
    for (const name of trace) await apply(name);
    return H.W;
  }

  // Run [time+11min, reconcile] from the current state and report jobs still unbacked.
  async function livenessProbe(trace) {
    const ids = orphans();
    if (!ids.length) return null;
    await replay(trace);
    const W = H.W;
    W.now += 11 * 60_000;
    fire({ type: 'popup:list', tabId: 1 });
    await flush(4);
    for (let i = 0; i < 6; i++) {
      const st = enabled().find((e) => /offscreen:status.*:deliver$/.test(e.name));
      if (!st) break;
      await st.run();
      await flush(4);
    }
    const still = orphans().filter((id) => !TERM.has(jobsMap().get(id)?.status));
    if (still.length) {
      const j = jobsMap().get(still[0]);
      return `J${idxOf(still[0])} (${j.status}/${j.route || '-'}, downloadId=${j.downloadId}) is unbacked (not running, nothing pending, offscreen has no job, no live download) and reconcile 11 min later did not reap it`;
    }
    return null;
  }

  async function explore({ depth, prune = true, onProgress, maxStates = 2_000_000, stop = false }) {
    const t0 = Date.now();
    const seen = new Set();
    const first = new Map(); // invariant id -> {trace, detail}
    const byDepth = [];
    let edges = 0;
    let frontier = [[]];
    {
      await replay([]);
      seen.add(fingerprint());
      byDepth.push(1);
    }
    let truncated = 0;
    for (let d = 0; d < depth; d++) {
      const next = [];
      for (const trace of frontier) {
        await replay(trace);
        const names = enabled().map((e) => e.name);
        for (let ci = 0; ci < names.length; ci++) {
          if (ci > 0) await replay(trace);
          await apply(names[ci]);
          edges++;
          const nt = [...trace, names[ci]];
          const fp = fingerprint();
          for (const v of H.W.viol) if (!first.has(v.id)) first.set(v.id, { trace: nt, detail: v.detail });
          if (stop && first.size) return { states: seen.size, edges, byDepth, frontier: -1, truncated: 0, first, ms: Date.now() - t0, cfg: { ...cfg, patches: cfg.patches.length } };
          if (prune) {
            if (seen.has(fp)) continue;
            seen.add(fp);
          } else seen.add(fp);
          if (!first.has('stuck-job-liveness')) {
            const lv = await livenessProbe(nt);
            if (lv) first.set('stuck-job-liveness', { trace: nt, detail: lv });
          }
          next.push(nt);
          if (seen.size > maxStates) { truncated = 1; break; }
        }
        if (truncated) break;
      }
      byDepth.push(next.length);
      onProgress?.(d + 1, next.length, seen.size, edges);
      frontier = next;
      if (!frontier.length || truncated) break;
    }
    return { states: seen.size, edges, byDepth, frontier: frontier.length, truncated, first, ms: Date.now() - t0, cfg: { ...cfg, patches: cfg.patches.length } };
  }

  return { explore, replay, enabled, fingerprint, cfg, getW: () => H.W };
}

module.exports = { makeRunner, URLS };
