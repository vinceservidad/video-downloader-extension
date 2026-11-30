// node dev/invariants/run-mutants.cjs [filter]
// Mutation check of the checkers themselves: each mut-* patch injects one bug into an
// in-memory copy of the real source; the matching checker must report one of the
// expected invariants. A surviving mutant means the checker (or its bound) is blind to
// that class of bug.
const { spawnSync } = require('child_process');
const path = require('path');
const { PATCHES } = require('./patches.cjs');
const node = process.execPath;
const filter = process.argv[2];

const checkerFor = (expect, p) => {
  if (p.popup) return ['check-popup-card.cjs', []];
  if (/^D\d/.test(expect)) return ['check-detection.cjs', ['--depth=6', '--stop']];
  if (/^F\d/.test(expect)) return ['check-ffmpeg-host.cjs', ['--depth=14']];
  if (/^O\d/.test(expect)) return ['check-offscreen-queue.cjs', ['--depth=10', '--stop']];
  return ['check-bg-lifecycle.cjs', ['--depth=9', '--restarts=0', '--stop']];
};
let survived = 0;
const rows = [];
for (const [name, p] of Object.entries(PATCHES)) {
  if (!name.startsWith('mut-') || (filter && !name.includes(filter))) continue;
  const [file, args0] = checkerFor(p.expect, p);
  const args = [...args0, ...(p.args || [])];
  const t0 = Date.now();
  const r = spawnSync(node, [path.join(__dirname, file), ...args, '--patch=' + [...(p.with || []), name].join(',')], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const out = (r.stdout || '') + (r.stderr || '');
  const want = p.expect.split('|');
  const hit = [...out.matchAll(/^(?:VIOLATION |FAIL )([^\s:]+)/gm)].map((m) => m[1]);
  const ok = hit.some((h) => want.some((w) => h.startsWith(w)));
  if (!ok && !p.equivalent) survived++;
  rows.push(`${ok ? 'KILLED  ' : p.equivalent ? 'EQUIV?  ' : 'SURVIVED'} ${name.padEnd(36)} by ${file.padEnd(26)} ${hit.length ? 'reported ' + [...new Set(hit)].join(',') : 'reported nothing'} (${((Date.now() - t0) / 1000).toFixed(1)}s)${!ok && p.equivalent ? ' -- ' + p.equivalent : ''}`);
  console.log(rows[rows.length - 1]);
}
console.log(survived ? `\n${survived} mutant(s) survived` : '\nall mutants killed');
process.exit(survived ? 1 : 0);
