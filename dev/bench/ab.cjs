// A/B an offscreen.js against another copy, interleaved to cancel machine drift:
//   node dev/bench/ab.cjs <baseline-offscreen.js> [rounds=3] [runs=11] [filter...]
//   (get a baseline with: git show HEAD:offscreen.js > /tmp/base-offscreen.js)
// Reports the median-of-medians wall and CPU for each side and the speedup (baseline / current).
const { spawnSync } = require('child_process');
const path = require('path');
const base = path.resolve(process.argv[2]);
const rounds = +(process.argv[3] || 3);
const runs = +(process.argv[4] || 11);
const filters = process.argv.slice(5);
const W = ['hls-ts-500x64k', 'hls-ts-2000x16k', 'hls-ts-200x1m', 'hls-aes-500x64k', 'hls-split-300x64k', 'hls-br-500x64k', 'dash-template-500x64k', 'file-256mb', 'hls-ts-200x64k-lat40']
  .filter((w) => !filters.length || filters.some((f) => w.includes(f)));
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const one = (w, env) => {
  const r = spawnSync(process.execPath, ['--expose-gc', path.join(__dirname, 'offscreen-bench.cjs'), w, String(runs), '3'], { encoding: 'utf8', env: { ...process.env, ...env } });
  const j = JSON.parse(r.stdout.trim().split('\n').pop());
  return { wall: med(j.runs.map((x) => x.wall)), cpu: med(j.runs.map((x) => x.cpu)), rss: j.maxRssMB };
};
console.log('workload'.padEnd(26), 'base wall/cpu/rss'.padEnd(26), 'now wall/cpu/rss'.padEnd(26), 'speedup wall / cpu');
for (const w of W) {
  const B = [], N = [];
  for (let i = 0; i < rounds; i++) { B.push(one(w, { OFFSCREEN: base })); N.push(one(w, {})); }
  const b = { wall: med(B.map((x) => x.wall)), cpu: med(B.map((x) => x.cpu)), rss: med(B.map((x) => x.rss)) };
  const n = { wall: med(N.map((x) => x.wall)), cpu: med(N.map((x) => x.cpu)), rss: med(N.map((x) => x.rss)) };
  const f = (x) => `${x.wall.toFixed(1)}/${x.cpu.toFixed(0)}/${x.rss.toFixed(0)}`;
  console.log(w.padEnd(26), f(b).padEnd(26), f(n).padEnd(26), `${(b.wall / n.wall).toFixed(2)}x / ${(b.cpu / n.cpu).toFixed(2)}x`);
}
