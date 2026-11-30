// Shared helpers for the invariant checkers: load the REAL extension sources
// (optionally with in-memory text patches, to demonstrate that a proposed fix
// removes a counterexample) and a few small utilities.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const EXT = path.join(__dirname, '..', '..');
const readFile = fs.readFileSync.bind(fs); // captured before any caller patches fs.readFileSync

// patches: [[oldText, newText], ...] applied to the source text in memory only.
function source(name, patches = []) {
  let s = readFile(path.join(EXT, name), 'utf8');
  for (const [a, b] of patches) {
    if (s.split(a).length !== 2) throw new Error(`patch anchor not unique/found in ${name}: ${a.slice(0, 60)}`);
    s = s.replace(a, () => b);
  }
  return s;
}
const scriptCache = new Map();
function script(name, patches = []) {
  const key = name + '\0' + JSON.stringify(patches);
  if (!scriptCache.has(key)) scriptCache.set(key, new vm.Script(source(name, patches), { filename: name }));
  return scriptCache.get(key);
}
const flush = async (n = 2) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const lineOf = (name, needle) => {
  const lines = readFile(path.join(EXT, name), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.includes(needle));
  return i < 0 ? '?' : `${name}:${i + 1}`;
};
module.exports = { EXT, source, script, flush, lineOf, vm };
