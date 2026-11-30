// Summarize a --cpu-prof profile: node dev/bench/profsum.cjs <dir|file> [topN]
// Prints self time per function and per source file (offscreen.js / background.js / node internals / ...).
const fs = require('fs');
const p0 = process.argv[2];
const file = fs.statSync(p0).isDirectory() ? p0 + '/' + fs.readdirSync(p0).filter((x) => x.endsWith('.cpuprofile'))[0] : p0;
const p = JSON.parse(fs.readFileSync(file));
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const fn = new Map();
const files = new Map();
let tot = 0;
p.samples.forEach((id, i) => {
  const n = byId.get(id);
  const cf = n.callFrame;
  const f = cf.url ? cf.url.split('/').pop() : '(native/' + cf.functionName + ')';
  const k = (cf.functionName || '(anon)') + ' ' + f + ':' + cf.lineNumber;
  fn.set(k, (fn.get(k) || 0) + p.timeDeltas[i]);
  const fk = /^node:/.test(cf.url) ? 'node:internal' : f;
  files.set(fk, (files.get(fk) || 0) + p.timeDeltas[i]);
  tot += p.timeDeltas[i];
});
const show = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).forEach(([k, v]) => console.log((v / 1000).toFixed(1).padStart(9) + ' ms ' + ((100 * v) / tot).toFixed(1).padStart(5) + '%  ' + k));
console.log('total sampled ms', (tot / 1000).toFixed(0));
console.log('--- by file');
show(files, 8);
console.log('--- top functions (self)');
show(fn, +(process.argv[3] || 18));
