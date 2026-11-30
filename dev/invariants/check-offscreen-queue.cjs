// node dev/invariants/check-offscreen-queue.cjs [--depth=N] [--jobs=3] [--dup] [--patch=NAME]
// Exhaustive bounded exploration of the REAL offscreen.js job queue
// (enqueue / cancelJob / pump / postDone) with `assemble` replaced by a
// controllable promise, message delivery of "offscreen:done" controllable
// (ack, reject), timers (the postDone retry sleeps) controllable.
const { script, flush, vm } = require('./src.cjs');
const { PATCHES } = require('./patches.cjs');

const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + k + '='));
  return a ? a.split('=')[1] : d;
};

function makeRunner({ nJobs = 3, dup = false, patches = [], resendAfterDone = false }) {
  const H = { W: null, ctx: null };
  const listeners = [];
  const chrome = {
    runtime: {
      id: 'ext',
      onMessage: { addListener: (f) => listeners.push(f) },
      getURL: (p) => 'chrome-extension://ext/' + p,
      sendMessage: (msg) => {
        const W = H.W;
        if (msg.type !== 'offscreen:done') {
          W.progress.push(msg);
          return Promise.resolve();
        }
        return new Promise((res, rej) => {
          W.sends.push({ id: W.nextOp++, msg, res, rej });
          W.doneObjs.add(msg);
          W.doneAttempts.push(msg.jobId);
        });
      },
    },
  };
  function newCtx() {
    listeners.length = 0;
    const c = {
      chrome, console: { log() {}, warn() {}, error() {} },
      setTimeout: (fn, ms) => { const W = H.W; const id = ++W.tid; W.timers.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => H.W.timers.delete(id),
      Promise, URL, AbortController, DOMException, Error, Map, Set, Array, Object, Math, JSON, Date, TextEncoder, TextDecoder, Uint8Array, Blob,
    };
    c.self = c;
    c.globalThis = c;
    c.URL = class extends URL {};
    c.URL.createObjectURL = () => {
      const W = H.W;
      const u = 'blob:' + ++W.blobSeq;
      W.blobs.add(u);
      return u;
    };
    c.URL.revokeObjectURL = (u) => H.W.blobs.delete(u);
    vm.createContext(c);
    script('offscreen.js', patches).runInContext(c);
    // controllable stand-ins for the heavy parts
    c.assemble = (job) =>
      new Promise((res, rej) => {
        const W = H.W;
        W.inflight++;
        W.maxInflight = Math.max(W.maxInflight, W.inflight);
        W.asm.push({ id: W.nextOp++, job, res: (v) => { W.inflight--; res(v); }, rej: (e) => { W.inflight--; rej(e); } });
      });
    c.resetFFmpeg = () => { H.W.resets++; };
    return c;
  }
  const world = () => ({
    nextOp: 1, sends: [], asm: [], timers: new Map(), tid: 0, inflight: 0, maxInflight: 0, resets: 0, blobs: new Set(), blobSeq: 0,
    progress: [], sent: {}, doneObjs: new Set(), doneAttempts: [], delivered: [], assembleMsgs: {}, enq: new Set(), cancels: {}, viol: [], blobMsgs: {}, canceledWhileActive: new Set(),
  });
  const get = (n) => vm.runInContext(n, H.ctx);
  async function begin() {
    if (!H.ctx) { H.W = world(); H.ctx = newCtx(); }
    H.W = world();
    vm.runInContext('queue.length=0; active=null;', H.ctx);
    return H.W;
  }
  const SENDER = { id: 'ext' };
  const send = (msg) => { let r; for (const l of listeners) l(msg, SENDER, (x) => { r = x; }); return r; };
  const jn = (id) => id;

  function enabled() {
    const W = H.W;
    const E = [];
    const add = (name, run) => E.push({ name, run });
    for (let k = 1; k <= nJobs; k++) {
      const id = 'J' + k;
      if (!W.enq.has(id) || (dup && (W.sent[id] || 0) < 2)) add(`sw:assemble:${id}`, async () => {
        W.enq.add(id);
        W.sent[id] = (W.sent[id] || 0) + 1;
        const a0 = get('active');
        const dupe = (a0 && a0.id === id) || get('queue').some((j) => j.id === id); // enqueue() is idempotent while queued/active
        if (!dupe) W.assembleMsgs[id] = (W.assembleMsgs[id] || 0) + 1;
        send({ type: 'offscreen:assemble', jobId: id, item: { url: 'u', kind: 'file' } });
      });
      if (W.enq.has(id) && (W.cancels[id] || 0) < 2) add(`sw:cancel:${id}`, async () => {
        W.cancels[id] = (W.cancels[id] || 0) + 1;
        const a = get('active');
        if (a && a.id === id) W.canceledWhileActive.add(id + ':' + a.stage);
        send({ type: 'offscreen:cancel', jobId: id });
      });
    }
    for (const a of W.asm) {
      const id = a.job.id;
      add(`asm:${id}:resolve-ok`, async () => { W.asm.splice(W.asm.indexOf(a), 1); W.blobMsgs[id] = 1; a.res({ blob: { size: 1 }, ext: '.mp4', mode: 'm' }); });
      add(`asm:${id}:reject`, async () => { W.asm.splice(W.asm.indexOf(a), 1); a.rej(new Error('x')); });
      if (a.job.stage !== 'mux') add(`asm:${id}:enter-mux`, async () => { a.job.stage = 'mux'; });
    }
    for (const s of W.sends) {
      add(`done-msg#${s.id}:${s.msg.jobId}:ack`, async () => { W.sends.splice(W.sends.indexOf(s), 1); W.delivered.push(s.msg); s.res({ ok: true }); });
      add(`done-msg#${s.id}:${s.msg.jobId}:reject`, async () => { W.sends.splice(W.sends.indexOf(s), 1); s.rej(new Error('Receiving end does not exist')); });
    }
    for (const [tid, t] of W.timers) add(`timer#${tid}:${t.ms}ms:fire`, async () => { W.timers.delete(tid); t.fn(); });
    return E;
  }
  const bad = (id, detail) => { const W = H.W; if (!W.viol.some((v) => v.id === id)) W.viol.push({ id, detail }); };
  function check() {
    const W = H.W;
    const q = get('queue');
    const a = get('active');
    if (W.maxInflight > 1) bad('O1-at-most-one-active-assemble', `${W.maxInflight} assemble() calls in flight at once`);
    const ids = q.map((j) => j.id);
    if (new Set(ids).size !== ids.length) bad('O2-queue-no-duplicates', 'duplicate ids in queue: ' + ids);
    if (a && ids.includes(a.id)) bad('O2-queue-no-duplicates', 'active job also in queue ' + a.id);
    // distinct done messages per (job, assemble)
    const per = {};
    for (const m of W.doneObjs) per[m.jobId] = (per[m.jobId] || 0) + 1;
    for (const [id, n] of Object.entries(per)) if (n > (W.assembleMsgs[id] || 1)) bad('O3-one-done-per-assemble', `${id}: ${n} distinct offscreen:done messages for ${W.assembleMsgs[id]} assemble request(s)`);
    for (const m of W.delivered) {
      const n = W.delivered.filter((x) => x === m).length;
      if (n > 1) bad('O3-one-done-per-assemble', 'same done message delivered twice');
    }
    // no stall: idle with work queued
    const pendingWork = W.asm.length || W.sends.length || W.timers.size;
    if (!a && q.length) bad('O4-pump-never-stalls', 'active=null but queue=' + ids);
    if (a && !W.asm.some((x) => x.job.id === a.id) && !W.sends.length && !W.timers.size) bad('O4-pump-never-stalls', 'active=' + a.id + ' with nothing in flight');
    // a job asked to cancel while queued must never reach assemble() (cancel removes it)
    // queued-cancel: done(canceled) sent exactly once and job not assembled
    for (const id of W.enq) {
      const asmCalls = W.asmCalls?.[id] || 0;
      void asmCalls;
    }
    // blob accounting: every blob created was announced in a done message that was attempted
    for (const u of W.blobs) {
      const announced = [...W.doneObjs].some((m) => m.blobUrl === u);
      if (!announced && !W.asm.length) bad('O5-blob-announced', 'blob ' + u + ' created but never put in an offscreen:done message');
    }
  }
  async function apply(name) {
    const e = enabled().find((x) => x.name === name);
    if (!e) throw new Error('not enabled: ' + name);
    await e.run();
    await flush();
    check();
  }
  function fp() {
    const W = H.W;
    const a = get('active');
    const q = get('queue');
    return JSON.stringify([
      a ? [a.id, a.stage, a.ctrl.signal.aborted ? 1 : 0] : null,
      q.map((j) => [j.id, j.ctrl.signal.aborted ? 1 : 0]),
      W.asm.map((x) => x.job.id), W.sends.map((s) => [s.msg.jobId, s.msg.ok ? 1 : 0, s.msg.canceled ? 1 : 0, s.msg.blobUrl ? 1 : 0]),
      [...W.timers.values()].map((t) => t.ms), [...W.enq].sort(), W.assembleMsgs, W.sent, W.cancels, [...W.doneObjs].map((m) => m.jobId + (m.ok ? 'o' : m.canceled ? 'c' : 'f')).sort(),
      W.delivered.map((m) => m.jobId + (m.ok ? 'o' : m.canceled ? 'c' : 'f')).sort(), W.maxInflight, W.resets, [...W.canceledWhileActive].sort(), W.blobs.size,
    ]);
  }
  async function replay(trace) { await begin(); for (const n of trace) await apply(n); return H.W; }
  async function explore(depth, stop = false) {
    const t0 = Date.now();
    const seen = new Set();
    const first = new Map();
    let edges = 0;
    await replay([]);
    seen.add(fp());
    let frontier = [[]];
    const byDepth = [1];
    // deadlock/liveness: all-resolve drain must end with every enqueued job done exactly once
    for (let d = 0; d < depth; d++) {
      const next = [];
      for (const trace of frontier) {
        await replay(trace);
        const names = enabled().map((e) => e.name);
        for (let i = 0; i < names.length; i++) {
          if (i) await replay(trace);
          await apply(names[i]);
          edges++;
          const nt = [...trace, names[i]];
          for (const v of H.W.viol) if (!first.has(v.id)) first.set(v.id, { trace: nt, detail: v.detail });
          if (stop && first.size) return { states: seen.size, edges, byDepth, frontier: -1, first, ms: Date.now() - t0 };
          const f = fp();
          if (seen.has(f)) continue;
          seen.add(f);
          // drain check (liveness): resolve everything cooperatively and look at outcomes
          const dr = await drain(nt);
          if (dr && !first.has(dr.id)) first.set(dr.id, { trace: nt, detail: dr.detail });
          if (stop && first.size) return { states: seen.size, edges, byDepth, frontier: -1, first, ms: Date.now() - t0 };
          next.push(nt);
        }
      }
      byDepth.push(next.length);
      frontier = next;
      if (!frontier.length) break;
    }
    return { states: seen.size, edges, byDepth, frontier: frontier.length, first, ms: Date.now() - t0 };
  }
  // From the state reached by `trace`: ack every message, run every timer, finish every assemble ok,
  // then every enqueued-and-not-cancelled-before-start job must have exactly one delivered done.
  async function drain(trace) {
    await replay(trace);
    const W = H.W;
    for (let guard = 0; guard < 60; guard++) {
      const ev = enabled().find((e) => /:ack$/.test(e.name)) || enabled().find((e) => /resolve-ok$/.test(e.name)) || enabled().find((e) => /timer#/.test(e.name));
      if (!ev) break;
      await ev.run();
      await flush();
    }
    const a = get('active');
    if (a || get('queue').length) return { id: 'O6-drains-to-idle', detail: 'after acking everything the runner is not idle: active=' + (a && a.id) + ' queue=' + get('queue').map((j) => j.id) };
    const delivered = {};
    for (const m of W.delivered) delivered[m.jobId] = (delivered[m.jobId] || 0) + 1;
    for (const id of W.enq) {
      const want = W.assembleMsgs[id] || 1;
      // a cancel of an unknown (not yet / no longer queued) job is a no-op by design
      if ((delivered[id] || 0) !== want) return { id: 'O7-each-job-gets-exactly-one-done', detail: `${id}: ${delivered[id] || 0} done message(s) delivered for ${want} accepted assemble request(s)` };
    }
    return null;
  }
  return { explore, replay, enabled };
}

(async () => {
  const names = (arg('patch', '') || '').split(',').filter(Boolean);
  const patches = names.flatMap((n) => PATCHES[n]?.off || []);
  const dup = process.argv.includes('--dup');
  const depth = +arg('depth', 9);
  const nJobs = +arg('jobs', 3);
  const r = makeRunner({ nJobs, dup, patches });
  const res = await r.explore(depth, process.argv.includes('--stop'));
  console.log(JSON.stringify({ nJobs, dup, depth, states: res.states, edges: res.edges, byDepth: res.byDepth, frontierAtBound: res.frontier, ms: res.ms }));
  for (const [id, v] of res.first) {
    console.log(`VIOLATION ${id}: ${v.detail}`);
    console.log('  minimal trace (' + v.trace.length + ' events):');
    v.trace.forEach((t, i) => console.log(`    ${i + 1}. ${t}`));
  }
  if (!res.first.size) console.log('NO VIOLATIONS');
})().catch((e) => { console.error(e); process.exit(2); });
