// node dev/invariants/check-bg-lifecycle.cjs [--jobs=1|2] [--depth=N] [--unordered] [--noprune] [--restarts=N] [--patch=NAME[,NAME]]
// Bounded exhaustive exploration of the REAL background.js job lifecycle under a
// controlled scheduler (see bg-model.cjs for what is and is not modelled).
const { makeRunner } = require('./bg-model.cjs');
const { PATCHES } = require('./patches.cjs');

const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + k + '='));
  return a ? a.split('=')[1] : d;
};
const flag = (k) => process.argv.includes('--' + k);

async function main() {
  const names = (arg('patch', '') || '').split(',').filter(Boolean);
  const patches = names.flatMap((n) => {
    if (!PATCHES[n]) throw new Error('unknown patch ' + n);
    return PATCHES[n].bg || [];
  });
  const runner = makeRunner({
    jobs: +arg('jobs', 1),
    maxRestarts: +arg('restarts', 1),
    maxCrash: +arg('crash', 1),
    ordered: !flag('unordered'),
    patches,
  });
  const depth = +arg('depth', 8);
  const res = await runner.explore({
    depth,
    prune: !flag('noprune'),
    stop: flag('stop'),
    onProgress: (d, n, s, e) => process.stderr.write(`  depth ${d}: frontier ${n}, unique states ${s}, edges ${e}\n`),
  });
  console.log(JSON.stringify({ cfg: res.cfg, patches: names, depth, states: res.states, edges: res.edges, byDepth: res.byDepth, frontierAtBound: res.frontier, truncated: res.truncated, ms: res.ms }));
  for (const [id, v] of res.first) {
    console.log(`VIOLATION ${id}: ${v.detail}`);
    console.log('  minimal trace (' + v.trace.length + ' events):');
    v.trace.forEach((t, i) => console.log(`    ${i + 1}. ${t}`));
  }
  if (!res.first.size) console.log('NO VIOLATIONS');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(2); });
