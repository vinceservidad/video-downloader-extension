// Runs the randomized property tests (prop-*.cjs). Each prints one
// "PROP <name> | PASS|FAIL | iters=N" line per property; a failure prints the
// seed + shrunk case + a ready-to-paste reproduce command.
//   PROP_SEED=<n>  fixed base seed      PROP_N=<n>  iterations per property
//   PROP_ONLY=<s>  only properties whose name contains <s>
const { spawnSync } = require('child_process');
const path = require('path');
const FILES = ['prop-sw-job.cjs', 'prop-offscreen.cjs', 'prop-popup.cjs', 'prop-content.cjs', 'prop-detection.cjs', 'prop-sw-cookies.cjs', 'prop-frame.cjs', 'prop-sw-lifecycle.cjs'];
const seed = process.env.PROP_SEED || String((Date.now() ^ process.pid) & 0x7fffffff); // one seed for the whole run, printed below
let pass = 0;
let total = 0;
let iterations = 0;
for (const f of FILES) {
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, PROP_SEED: seed } });
  const lines = ((r.stdout || '') + '\n' + (r.stderr || '')).split('\n').filter((l) => l && !l.startsWith('['));
  for (const l of lines) {
    const m = /^PROP .* \| (PASS|FAIL) \| iters=(\d+)/.exec(l);
    if (m) { total++; iterations += +m[2]; if (m[1] === 'PASS') pass++; }
    if (/^PROP |^  (FAIL|reproduce|case)/.test(l)) console.log(l.slice(0, 700));
  }
  if (r.status !== 0 && !lines.some((l) => /^PROP .*FAIL/.test(l))) { console.log(`FAIL ${f} crashed:`, lines.slice(-4).join(' | ').slice(0, 500)); total++; }
}
console.log(`\n${pass}/${total} passed (${iterations} randomized cases, base seed ${seed})`);
process.exit(pass === total ? 0 : 1);
