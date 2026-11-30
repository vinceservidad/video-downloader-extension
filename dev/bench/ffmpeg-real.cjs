// Real ffmpeg.wasm pipeline (vendored core running in Node, harness fake CDN serving files from disk):
//   node dev/bench/ffmpeg-real.cjs [fixture-url-path] [runs] [warmup]
// Default: big/master.m3u8 (make it with `node dev/bench/gen-big-fixture.cjs`).
// Breaks the end-to-end time into: fetch+assemble (ours), ffmpeg core load (wasm compile), ffmpeg exec (-c copy remux), readFile.
// Caveat: harness SyncBlob copies bytes on every Blob() (a harness artifact Chrome doesn't have), and the
// wasm core runs on Node's main thread here (a worker in Chrome), so absolute numbers are indicative only.
const { makeServer, loadOffscreen } = require('../harness.cjs');
const rel = process.argv[2] || 'big/master.m3u8';
const RUNS = +(process.argv[3] || 3);
const WARM = +(process.argv[4] || 1);

async function once(i) {
  const stats = { loads: 0, execs: [], writes: 0, mounts: 0, terminates: 0 };
  const server = makeServer();
  const off = loadOffscreen({ server, stats });
  const T = { load: 0, exec: 0, read: 0, mount: 0 };
  const F = off.ctx.FFmpegWASM.FFmpeg.prototype;
  for (const [m, k] of [['load', 'load'], ['exec', 'exec'], ['readFile', 'read'], ['mount', 'mount']]) {
    const orig = F[m];
    F[m] = async function (...a) { const t = process.hrtime.bigint(); try { return await orig.apply(this, a); } finally { T[k] += Number(process.hrtime.bigint() - t) / 1e6; } };
  }
  const t0 = process.hrtime.bigint(); const c0 = process.cpuUsage();
  await off.send({ type: 'offscreen:assemble', jobId: 'j' + i, item: { url: 'https://cdn.test/' + rel + '?sig=ok', kind: 'hls', quality: 'highest' } });
  let done;
  while (!(done = off.outbox.find((m) => m.type === 'offscreen:done'))) await new Promise((r) => setTimeout(r, 5));
  const wall = Number(process.hrtime.bigint() - t0) / 1e6; const c = process.cpuUsage(c0);
  if (!done.ok) throw new Error(done.error);
  return { wall, cpu: (c.user + c.system) / 1000, ...T, size: done.size, mode: done.mode };
}
(async () => {
  const runs = [];
  for (let i = 0; i < RUNS + WARM; i++) { if (global.gc) global.gc(); const r = await once(i); if (i >= WARM) runs.push(r); }
  const med = (k) => [...runs.map((r) => r[k])].sort((a, b) => a - b)[Math.floor(runs.length / 2)];
  const out = { wall: med('wall'), cpu: med('cpu'), load: med('load'), mount: med('mount'), exec: med('exec'), read: med('read') };
  console.log(JSON.stringify({ workload: 'ffmpeg-real ' + rel, runs, maxRssMB: process.resourceUsage().maxRSS / 1024, median: out, size: runs[0].size, mode: runs[0].mode }));
})().catch((e) => { console.error(e); process.exit(1); });
