// node dev/invariants/run-invariants.cjs [--full]
// Runs every invariant checker with its bound and compares the violations with the
// baseline of KNOWN counterexamples (found on the current source). Baseline after the
// state-machine fixes (44f17eb) and the follow-up fixes: only C4 stays open (a service
// worker killed while chrome.downloads.download() is in flight can leave an untracked
// Chrome download; it needs a downloads.search by URL after restart, not a small fix).
// Exit code 1 if a NEW violation appears or a known one disappears (update KNOWN when
// a counterexample is fixed). --full uses the deeper bounds that
// were used for the published numbers (about 15 minutes).
const { spawnSync } = require('child_process');
const path = require('path');
const node = process.execPath;
const FULL = process.argv.includes('--full');

const RUNS = [
  { name: 'bg lifecycle, 1 job, no restart (ordered protocol)', file: 'check-bg-lifecycle.cjs', args: ['--jobs=1', '--restarts=0', FULL ? '--depth=9' : '--depth=7'], known: [] },
  { name: 'bg lifecycle, 1 job, 1 worker restart', file: 'check-bg-lifecycle.cjs', args: ['--jobs=1', '--restarts=1', FULL ? '--depth=7' : '--depth=6'], known: ['no-untracked-download'] },
  { name: 'bg lifecycle, 2 jobs (auto + Save-As)', file: 'check-bg-lifecycle.cjs', args: ['--jobs=2', '--restarts=0', FULL ? '--depth=7' : '--depth=6'], known: [] },
  { name: 'bg lifecycle, out-of-protocol offscreen messages', file: 'check-bg-lifecycle.cjs', args: ['--jobs=1', '--restarts=0', '--unordered', FULL ? '--depth=8' : '--depth=6'], known: [] },
  { name: 'offscreen queue (3 jobs)', file: 'check-offscreen-queue.cjs', args: [FULL ? '--depth=12' : '--depth=9'], known: [] },
  { name: 'offscreen queue, SW re-sends assemble', file: 'check-offscreen-queue.cjs', args: ['--dup', FULL ? '--depth=9' : '--depth=7'], known: [] },
  { name: 'ffmpeg host (complete)', file: 'check-ffmpeg-host.cjs', args: ['--depth=14'], known: [] },
  { name: 'detection / stale-fresh lifecycle', file: 'check-detection.cjs', args: [FULL ? '--depth=6' : '--depth=5'], known: [] },
  { name: 'popup card view', file: 'check-popup-card.cjs', args: [], known: [] },
  { name: 'randomised interleavings (real harness)', file: 'fuzz-interleave.cjs', args: [FULL ? '--iters=400' : '--iters=40'], known: [] },
];

let problems = 0;
for (const r of RUNS) {
  const t0 = Date.now();
  const p = spawnSync(node, [path.join(__dirname, r.file), ...r.args], { encoding: 'utf8', maxBuffer: 128 << 20 });
  const out = (p.stdout || '').split('\n').filter((l) => !l.startsWith('['));
  const ids = [...new Set(out.filter((l) => /^(VIOLATION|FAIL) /.test(l)).map((l) => l.replace(/^(VIOLATION|FAIL) /, '').split(/[\s:]/)[0]))];
  const summary = out.find((l) => l.startsWith('{')) || '';
  let info = '';
  try { const j = JSON.parse(summary); info = j.states ? `${j.states} states, ${j.edges} edges, depth ${j.depth}` : j.runs ? `${j.runs} runs` : j.domainSize ? `domain ${j.domainSize}` : ''; } catch {}
  const unexpected = ids.filter((i) => !r.known.some((k) => i.startsWith(k)));
  const missing = r.known.filter((k) => !ids.some((i) => i.startsWith(k)));
  const bad = p.status !== 0 && p.status !== null ? true : unexpected.length > 0 || missing.length > 0;
  if (bad) problems++;
  console.log(`${bad ? 'CHANGED' : 'ok     '} ${r.name.padEnd(52)} ${info.padEnd(40)} ${ids.length ? 'known findings: ' + ids.join(',') : 'no violations'}${unexpected.length ? '  NEW: ' + unexpected : ''}${missing.length ? '  GONE: ' + missing : ''} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
console.log(problems ? `\n${problems} run(s) differ from the baseline` : '\nbaseline unchanged');
process.exit(problems ? 1 : 0);
