// Property tests for offscreen.js (the real file, in the harness VM).
const { makeServer, loadOffscreen } = require('./harness.cjs');
const { property, finish, sleep } = require('./prop-lib.cjs');

const S = '?sig=ok';
const FILE = { url: 'https://cdn.test/direct.mp4' + S, kind: 'file', quality: 'highest' };
const newStats = () => ({ loads: 0, execs: [], writes: 0, mounts: 0, terminates: 0 });
const dones = (off, id) => off.outbox.filter((m) => m.type === 'offscreen:done' && m.jobId === id);
const until = async (pred, ms, what) => {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for ' + what);
    await sleep(5);
  }
};

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: a stage CHANGE is always reported to the service worker; only repeats of
  // the same stage at the same percentage are throttled.
  // Bug: the throttle compared only pct/time, so a new stage (e.g. "mux" 0%)
  // arriving right after "download" at 0% was swallowed and the popup kept
  // showing the old stage.
  await property('progress reporter never swallows a stage change', {
    n: 200,
    gen: (rng) => ({
      ops: Array.from({ length: rng.int(2, 14) }, () => ({
        stage: rng.pick(['prepare', 'download', 'mux', 'finalize']),
        done: rng.int(0, 4), total: rng.pick([0, 4, 100]), dt: rng.pick([0, 1, 50, 999, 1000, 2500]),
      })),
    }),
    check: async (c) => {
      const off = loadOffscreen({ server: makeServer(), stats: newStats(), noFFmpeg: true });
      let t = 1_000_000;
      off.ctx.Date = { now: () => t };
      const job = { id: 'J', ctrl: new AbortController(), state: 'downloading', stage: '' };
      const rep = off.ctx.reporter(job);
      let prev = null;
      let lastPct = null, lastT = -Infinity;
      for (const [i, op] of c.ops.entries()) {
        t += op.dt;
        const n = off.outbox.length;
        rep(op.stage, op.done, op.total);
        const posted = off.outbox.length > n;
        if (op.stage !== prev && !posted) return `op#${i}: stage ${prev} -> ${op.stage} was not reported (throttled)`;
        const pct = op.total ? Math.floor((op.done / op.total) * 100) : 0;
        if (op.stage === prev && pct === lastPct && t - lastT < 1000 && posted) return `op#${i}: identical same-stage tick inside 1s was not throttled`;
        if (posted) { lastPct = pct; lastT = t; }
        prev = op.stage;
      }
      const last = off.outbox.filter((m) => m.type === 'offscreen:progress').at(-1);
      if (last?.stage !== c.ops.at(-1).stage) return `last stage reported ${last?.stage}, real stage ${c.ops.at(-1).stage}`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: however cancels interleave with the queue (queued, active, or landing in
  // the instant after assembly finished) every job gets exactly one terminal
  // report; a job canceled before its report went out is never reported ok, and
  // no blob outlives a canceled job; uncanceled jobs still succeed.
  // Bug: "cancel after assemble" - a cancel arriving after the last await of
  // assemble() was ignored and the canceled job was delivered as a success.
  await property('offscreen: cancel at any moment -> one report, never ok after cancel', {
    n: 60,
    gen: (rng) => ({
      delay: rng.int(0, 12),
      jobs: rng.int(1, 3),
      cancels: Array.from({ length: rng.int(0, 3) }, () => ({ job: rng.int(0, 2), at: rng.pick([0, 0, 5, 15, 30, 60, 120]) })),
      lateCancel: rng.pick([-1, 0, 1, 2]), // cancel this job exactly as its assemble() resolves
    }),
    check: async (c) => {
      const off = loadOffscreen({ server: makeServer({ delayMs: c.delay }), stats: newStats(), noFFmpeg: true });
      const ids = Array.from({ length: c.jobs }, (_, i) => 'J' + i);
      const canceledBeforeReport = new Set();
      const cancel = (id) => {
        if (!dones(off, id).length) canceledBeforeReport.add(id);
        return off.send({ type: 'offscreen:cancel', jobId: id });
      };
      if (c.lateCancel >= 0) {
        const real = off.ctx.assemble;
        off.ctx.assemble = async (job) => {
          const r = await real(job);
          if (job.id === 'J' + c.lateCancel) cancel(job.id); // lands in the window between assemble() and the report
          return r;
        };
      }
      for (const id of ids) await off.send({ type: 'offscreen:assemble', jobId: id, item: FILE });
      const timers = c.cancels.filter((x) => x.job < c.jobs).map((x) => setTimeout(() => cancel('J' + x.job), x.at));
      await until(() => ids.every((id) => dones(off, id).length), 15000, 'all jobs to report');
      timers.forEach(clearTimeout);
      await sleep(60); // let any duplicate report show up
      let okBlobs = 0;
      for (const id of ids) {
        const d = dones(off, id);
        if (d.length !== 1) return `${id}: ${d.length} terminal reports`;
        if (canceledBeforeReport.has(id) && (d[0].ok || !d[0].canceled)) return `${id} was canceled before its report but reported ${JSON.stringify({ ok: d[0].ok, canceled: d[0].canceled })}`;
        if (!canceledBeforeReport.has(id) && !d[0].ok) return `${id} was never canceled but reported ${JSON.stringify(d[0])}`;
        if (d[0].ok) okBlobs++;
      }
      if (off.blobs.size !== okBlobs) return `${off.blobs.size} blobs alive for ${okBlobs} successful jobs (leak)`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: a cancel is prompt wherever the job is in its retry cycle: the terminal
  // "canceled" report arrives well before the current backoff would have expired.
  // Bug: retry sleeps (up to Retry-After 10s) were not abortable, so Cancel
  // looked frozen and the queue stayed blocked.
  await property('offscreen: cancel interrupts retry backoff promptly', {
    n: 12,
    gen: (rng) => ({ retryAfter: rng.pick([0, 3, 10]), cancelAt: rng.int(20, 1200) }),
    check: async (c) => {
      const server = { fetch: async (u, init) => { if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }); return new Response('busy', { status: 503, headers: c.retryAfter ? { 'retry-after': String(c.retryAfter) } : {} }); }, hits: new Map() };
      const off = loadOffscreen({ server, stats: newStats(), noFFmpeg: true });
      await off.send({ type: 'offscreen:assemble', jobId: 'R', item: FILE });
      await sleep(c.cancelAt);
      const t0 = Date.now();
      await off.send({ type: 'offscreen:cancel', jobId: 'R' });
      if (!dones(off, 'R').length) await until(() => dones(off, 'R').length, 15000, 'report');
      const took = Date.now() - t0;
      const d = dones(off, 'R');
      // Done may legitimately have arrived before the cancel when all retries were exhausted (not in this window).
      if (d[0].ok) return 'a job against a 503-only server reported ok';
      if (!d[0].canceled && took > 0) return `reported as failure not cancel: ${d[0].error}`;
      if (took > 350) return `cancel took ${took}ms to take effect (retryAfter=${c.retryAfter}s, cancelAt=${c.cancelAt}ms)`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: if the service worker never acknowledges the completion report, the
  // offscreen document must not leak the blob it created for it.
  // Bug: the blob URL stayed alive forever after a failed delivery.
  await property('offscreen: undeliverable result does not leak its blob', {
    n: 8,
    gen: (rng) => ({ failures: rng.pick([0, 9, 9, 1]) }),
    check: async (c) => {
      const off = loadOffscreen({ server: makeServer(), stats: newStats(), noFFmpeg: true });
      let fails = c.failures;
      const orig = off.ctx.chrome.runtime.sendMessage;
      let attempts = 0;
      off.ctx.chrome.runtime.sendMessage = (m) => {
        if (m.type === 'offscreen:done') { attempts++; if (fails-- > 0) return Promise.reject(new Error('Receiving end does not exist')); }
        return orig(m);
      };
      await off.send({ type: 'offscreen:assemble', jobId: 'L', item: FILE });
      await until(() => off.outbox.some((m) => m.type === 'offscreen:done') || attempts >= 4, 20000, 'delivery attempts');
      if (attempts >= 4) await sleep(2300); // postDone sleeps after its last failed attempt too
      await sleep(100);
      const delivered = off.outbox.some((m) => m.type === 'offscreen:done' && m.ok);
      if (delivered && off.blobs.size !== 1) return `delivered but ${off.blobs.size} blobs`;
      if (!delivered && off.blobs.size !== 0) return `never delivered yet ${off.blobs.size} blob(s) leaked`;
    },
  });

  // ---------------------------------------------------------------------------
  // RULE: whatever mix of load / load-failure / reset the ffmpeg host sees, at
  // quiescence at most one wasm worker is alive and it is the one currently
  // "ready" (none if the last load failed or was reset).
  // Bug: a load that failed halfway (or was reset mid-load) left its worker running.
  await property('ffmpeg host never leaks a worker', {
    n: 80,
    gen: (rng) => ({
      ops: Array.from({ length: rng.int(2, 10) }, () => ({ k: rng.pick(['load', 'load', 'reset']), gap: rng.pick([0, 0, 2, 8]), loadMs: rng.pick([0, 3, 10]), fail: rng.bool(0.35) })),
    }),
    check: async (c) => {
      const off = loadOffscreen({ server: makeServer(), stats: newStats(), noFFmpeg: true });
      const live = new Set();
      let spec = { loadMs: 0, fail: false };
      class FF {
        constructor() { live.add(this); this.s = spec; }
        on() {}
        async load() { await sleep(this.s.loadMs); if (this.s.fail) throw new Error('load failed'); }
        terminate() { live.delete(this); }
        async exec() { return 0; }
      }
      off.ctx.FFmpegWASM = { FFmpeg: FF };
      const ps = [];
      for (const op of c.ops) {
        await sleep(op.gap);
        spec = { loadMs: op.loadMs, fail: op.fail };
        if (op.k === 'load') ps.push(off.ctx.loadFFmpeg().catch(() => {}));
        else off.ctx.resetFFmpeg('test reset');
      }
      await Promise.all(ps);
      await sleep(30);
      if (live.size > 1) return `${live.size} ffmpeg workers alive`;
      if (c.ops.at(-1).k === 'reset' && live.size) return 'a worker survives the final reset';
    },
  });

  finish();
})();
