// node dev/invariants/check-ffmpeg-host.cjs [--depth=N] [--patch=NAME]
// Exhaustive bounded exploration of the REAL loadFFmpeg()/resetFFmpeg() pair of
// offscreen.js (the ffmpeg.wasm host state machine: _ffmpegPromise, _ffmpeg,
// _ffmpegLoading) against a shim whose load() is a controllable promise and whose
// terminate() is observable. Invariants are about worker presence vs. host state.
const { script, flush, vm } = require('./src.cjs');
const { PATCHES } = require('./patches.cjs');
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + k + '='));
  return a ? a.split('=')[1] : d;
};

function makeRunner(patches, maxCalls) {
  const H = { W: null, ctx: null };
  function newCtx() {
    const c = { console: { log() {}, warn() {}, error() {} }, chrome: { runtime: { id: 'ext', onMessage: { addListener() {} }, getURL: (p) => p } }, Promise, Error, Map, Set, Array, Object, Math, JSON, Date, setTimeout, clearTimeout, URL, AbortController, DOMException, Blob, Uint8Array, TextEncoder, TextDecoder };
    c.self = c;
    c.globalThis = c;
    c.FFmpegWASM = {
      FFmpeg: class {
        constructor() { this.id = ++H.W.seq; this.terminated = false; H.W.inst.push(this); }
        on() {}
        load() { return new Promise((res, rej) => { H.W.loads.push({ ff: this, res: () => res(true), rej: (e) => rej(e) }); }); }
        terminate() { this.terminated = true; }
      },
    };
    vm.createContext(c);
    script('offscreen.js', patches).runInContext(c);
    return c;
  }
  const world = () => ({ seq: 0, inst: [], loads: [], calls: [], viol: [], resets: 0 });
  // offscreen.js keeps the host in one object, ffHost {state, ff, promise, token}.
  // The invariants below were written against the older three variables, so map:
  //   _ffmpeg        = ffHost.ff while ready/busy      _ffmpegLoading = ffHost.ff while loading
  //   _ffmpegPromise = ffHost.promise
  const VARS = {
    _ffmpeg: '(ffHost.state==="ready"||ffHost.state==="busy")?ffHost.ff:null',
    _ffmpegLoading: 'ffHost.state==="loading"?ffHost.ff:null',
    _ffmpegPromise: 'ffHost.promise',
  };
  const g = (n) => vm.runInContext(VARS[n] || n, H.ctx);
  async function begin() {
    if (!H.ctx) { H.W = world(); H.ctx = newCtx(); }
    H.W = world();
    vm.runInContext('ffHost.state="unloaded";ffHost.ff=null;ffHost.promise=null;ffHost.token=null;', H.ctx);
  }
  function enabled() {
    const W = H.W;
    const E = [];
    const add = (name, run) => E.push({ name, run });
    if (W.calls.length < maxCalls) {
      add('call:loadFFmpeg()', async () => {
        const rec = { n: W.calls.length + 1, state: 'pending', value: null };
        W.calls.push(rec);
        H.ctx.loadFFmpeg().then((ff) => { rec.state = 'ok'; rec.value = ff; rec.terminatedAtResolve = ff.terminated; }, (e) => { rec.state = 'err:' + e.message; });
      });
    }
    if (W.resets < 3) add('resetFFmpeg()', async () => { W.resets++; H.ctx.resetFFmpeg(); });
    for (const l of W.loads) {
      add(`ff${l.ff.id}:load-ok`, async () => { W.loads.splice(W.loads.indexOf(l), 1); l.res(); });
      add(`ff${l.ff.id}:load-fail`, async () => { W.loads.splice(W.loads.indexOf(l), 1); l.rej(new Error('load failed')); });
    }
    return E;
  }
  const bad = (id, detail) => { if (!H.W.viol.some((v) => v.id === id)) H.W.viol.push({ id, detail }); };
  function check() {
    const W = H.W;
    const p = g('_ffmpegPromise'), f = g('_ffmpeg'), l = g('_ffmpegLoading');
    const live = W.inst.filter((i) => !i.terminated);
    if (f && !p) bad('F1-instance-implies-promise', '_ffmpeg set but _ffmpegPromise is null');
    if (f && f.terminated) bad('F2-host-points-at-live-worker', '_ffmpeg references a terminated worker #' + f.id);
    if (f && l) bad('F3-loaded-and-loading-exclusive', '_ffmpeg and _ffmpegLoading both set');
    for (const i of live) if (i !== f && i !== l) bad('F4-no-leaked-worker', `worker #${i.id} is alive but referenced by neither _ffmpeg nor _ffmpegLoading`);
    if (live.length > 1) bad('F5-at-most-one-live-worker', `${live.length} live workers: #${live.map((i) => i.id)}`);
    if (!p && (f || l) && live.some((i) => i === f)) bad('F1-instance-implies-promise', 'live _ffmpeg without promise');
    for (const c of W.calls) if (c.state === 'ok' && c.terminatedAtResolve) bad('F6-resolved-load-yields-live-worker', `loadFFmpeg() call #${c.n} resolved with an already-terminated worker`);
    // after a reset nothing may remain referenced
    if (W.lastWasReset && (f || l || p)) bad('F7-reset-clears-state', 'state not cleared by resetFFmpeg()');
  }
  async function apply(name) {
    const e = enabled().find((x) => x.name === name);
    if (!e) throw new Error('not enabled ' + name);
    H.W.lastWasReset = name === 'resetFFmpeg()';
    await e.run();
    await flush();
    check();
  }
  const fp = () => {
    const W = H.W;
    return JSON.stringify([!!g('_ffmpegPromise'), g('_ffmpeg')?.id ?? 0, g('_ffmpegLoading')?.id ?? 0, W.inst.map((i) => [i.id, i.terminated ? 1 : 0]), W.loads.map((l) => l.ff.id), W.calls.map((c) => c.state + (c.terminatedAtResolve ? 'T' : '') + (c.value ? c.value.id : '')), W.resets]);
  };
  async function replay(t) { await begin(); for (const n of t) await apply(n); }
  async function explore(depth) {
    const seen = new Set(), first = new Map();
    let frontier = [[]], edges = 0;
    const byDepth = [1];
    await replay([]);
    seen.add(fp());
    for (let d = 0; d < depth; d++) {
      const next = [];
      for (const t of frontier) {
        await replay(t);
        const names = enabled().map((e) => e.name);
        for (let i = 0; i < names.length; i++) {
          if (i) await replay(t);
          await apply(names[i]);
          edges++;
          const nt = [...t, names[i]];
          for (const v of H.W.viol) if (!first.has(v.id)) first.set(v.id, { trace: nt, detail: v.detail });
          const f = fp();
          if (seen.has(f)) continue;
          seen.add(f);
          next.push(nt);
        }
      }
      byDepth.push(next.length);
      frontier = next;
      if (!frontier.length) break;
    }
    return { states: seen.size, edges, byDepth, frontier: frontier.length, first };
  }
  return { explore };
}

(async () => {
  const names = (arg('patch', '') || '').split(',').filter(Boolean);
  const patches = names.flatMap((n) => PATCHES[n]?.off || []);
  const depth = +arg('depth', 14);
  const res = await makeRunner(patches, +arg('calls', 3)).explore(depth);
  console.log(JSON.stringify({ depth, states: res.states, edges: res.edges, byDepth: res.byDepth, frontierAtBound: res.frontier, complete: res.frontier === 0 }));
  for (const [id, v] of res.first) {
    console.log(`VIOLATION ${id}: ${v.detail}`);
    console.log('  minimal trace (' + v.trace.length + ' events):');
    v.trace.forEach((t, i) => console.log(`    ${i + 1}. ${t}`));
  }
  if (!res.first.size) console.log('NO VIOLATIONS');
})().catch((e) => { console.error(e); process.exit(2); });
