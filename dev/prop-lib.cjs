// Tiny property-testing kit (no dependencies): seeded PRNG, case generation,
// greedy shrinking of `ops` arrays, and a uniform report line per property.
//
//   PROP_SEED=123  reproduce a run (every case i uses seed PROP_SEED+i)
//   PROP_N=200     iterations per property (default: each property's own n)
//   PROP_ONLY=str  only run properties whose name contains str
//
// Output: one "PROP <name> | PASS|FAIL | iters=N" line per property and a final
// "x/y passed" summary (the format run-all/regressions expect). On failure the
// seed, the (shrunk) failing case and the violated invariant are printed.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeRng(seed) {
  const r = mulberry32(seed);
  const rng = () => r();
  rng.int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1)); // inclusive
  rng.pick = (arr) => arr[Math.floor(r() * arr.length)];
  rng.bool = (p = 0.5) => r() < p;
  return rng;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE_SEED = process.env.PROP_SEED ? Number(process.env.PROP_SEED) : (Date.now() ^ (process.pid << 8)) & 0x7fffffff;
const results = [];
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('iteration timeout: ' + what)), ms); })]).finally(() => clearTimeout(t));
}

// check(case, rng) resolves to undefined/true when the property holds, or throws
// / returns a string describing the violated invariant.
async function runCase(check, c, seed) {
  try {
    const r = await withTimeout(check(c, makeRng(seed ^ 0x5bd1e995)), 45000, 'check');
    return typeof r === 'string' ? r : null;
  } catch (e) {
    return 'threw: ' + String(e?.stack || e).split('\n').slice(0, 3).join(' / ');
  }
}

async function property(name, { n = 30, gen, check }) {
  if (process.env.PROP_ONLY && !name.includes(process.env.PROP_ONLY)) return;
  const iters = process.env.PROP_N ? Number(process.env.PROP_N) : n;
  let failure = null;
  let ran = 0;
  for (let i = 0; i < iters && !failure; i++) {
    const seed = BASE_SEED + i;
    const c = gen(makeRng(seed));
    ran++;
    const why = await runCase(check, c, seed);
    if (why) failure = { seed, c, why };
  }
  if (failure && Array.isArray(failure.c.ops)) {
    // Greedy shrink: drop ops one at a time while the property still fails.
    let { c, why } = failure;
    for (let pass = 0, changed = true; changed && pass < 3; pass++) {
      changed = false;
      for (let k = c.ops.length - 1; k >= 0; k--) {
        const cand = { ...c, ops: c.ops.filter((_, j) => j !== k) };
        const w = await runCase(check, cand, failure.seed);
        if (w) { c = cand; why = w; changed = true; }
      }
    }
    failure.c = c; failure.why = why;
  }
  results.push({ name, ok: !failure });
  console.log(`PROP ${name} | ${failure ? 'FAIL' : 'PASS'} | iters=${ran}${failure ? ` | seed=${failure.seed}` : ''}`);
  if (failure) {
    console.log(`  FAIL ${name}: ${failure.why}`);
    console.log(`  reproduce: PROP_SEED=${failure.seed} PROP_N=1 PROP_ONLY="${name}" node ${process.argv[1]}`);
    console.log(`  case: ${JSON.stringify(failure.c)}`);
  }
}

function finish() {
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n${pass}/${results.length} passed (base seed ${BASE_SEED})`);
  process.exit(pass === results.length ? 0 : 1);
}
module.exports = { property, finish, makeRng, sleep, BASE_SEED };
