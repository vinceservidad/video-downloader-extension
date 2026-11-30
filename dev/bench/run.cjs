// Benchmark driver: node dev/bench/run.cjs [--runs N] [--warmup N] [--out file.json] [filter...]
// Each workload runs in its own child process (clean heap, per-process peak RSS).
// Reports median / p95 of wall ms and CPU ms (user+system) over the measured runs (warm-up discarded).
// Set OFFSCREEN=/path/to/other/offscreen.js, BACKGROUND=..., POPUP=... to compare another copy of a file.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = args.splice(i, 2)[1]; return v; };
const RUNS = +opt('--runs', 9);
const WARM = +opt('--warmup', 2);
const OUT = opt('--out', null);
const filters = args;

const OFF = ['hls-ts-500x64k', 'hls-ts-2000x16k', 'hls-ts-200x1m', 'hls-aes-500x64k', 'hls-split-300x64k', 'hls-br-500x64k', 'dash-template-500x64k', 'file-256mb', 'hls-ts-200x64k-lat40'];
const SW = ['sw-popup-list-30jobs-20tabs', 'sw-progress-storm-30jobs', 'sw-detect-burst-60x20', 'popup-render-60cards'];
const jobs = [...OFF.map((w) => ['offscreen-bench.cjs', w]), ...SW.map((w) => ['sw-bench.cjs', w])].filter(([, w]) => !filters.length || filters.some((f) => w.includes(f)));

const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
const med = (a) => pct(a, 0.5);
const rows = [];
for (const [file, w] of jobs) {
  const r = spawnSync(process.execPath, ['--expose-gc', path.join(__dirname, file), w, String(RUNS), String(WARM)], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) { console.error(w, 'FAILED', r.stderr.slice(-400)); continue; }
  const j = JSON.parse(r.stdout.trim().split('\n').pop());
  const wall = j.runs.map((x) => x.wall), cpu = j.runs.map((x) => x.cpu);
  const row = { workload: w, runs: j.runs.length, wallMedian: med(wall), wallP95: pct(wall, 0.95), cpuMedian: med(cpu), cpuP95: pct(cpu, 0.95), maxRssMB: j.maxRssMB, extra: j.extra };
  rows.push(row);
  console.log(`${w.padEnd(34)} wall ${row.wallMedian.toFixed(1).padStart(8)} ms (p95 ${row.wallP95.toFixed(1).padStart(8)})  cpu ${row.cpuMedian.toFixed(1).padStart(8)} ms (p95 ${row.cpuP95.toFixed(1).padStart(8)})  peakRSS ${row.maxRssMB.toFixed(0).padStart(5)} MB${row.extra ? '  ' + JSON.stringify(row.extra) : ''}`);
}
if (OUT) fs.writeFileSync(OUT, JSON.stringify(rows, null, 2));
