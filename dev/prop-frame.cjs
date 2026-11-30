// Property: the in-page assembler (frameAssembler, serialized into a page frame by
// chrome.scripting) attributes outcomes correctly under random failures, key
// problems, latencies and cancels. The real function is extracted from background.js.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('crypto');
const { property, finish, sleep } = require('./prop-lib.cjs');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const start = SRC.indexOf('async function frameAssembler(');
const end = SRC.indexOf('// --- Filenames', start);
const FN_SRC = SRC.slice(start, end);

const KEY = new Uint8Array(16).map((_, i) => i * 7 + 1);
async function encrypt(plain, seq) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, seq >>> 0, false);
  const k = await webcrypto.subtle.importKey('raw', KEY, 'AES-CBC', false, ['encrypt']);
  return new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-CBC', iv }, k, plain));
}

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: for any mix of failing key/segment fetches, latencies and a cancel
  // observed at any moment: a file is saved iff every fetch succeeded and no cancel
  // was observed; otherwise the result is a failure whose error names the FIRST
  // real problem (a cancel never masks an earlier real error), the page never
  // saves, and the key is retried/not cached after a failure (no hang).
  // Bugs: a "canceled" marker overwriting a real error; a rejected key promise
  // cached for the rest of the run.
  await property('frame assembler: saved iff everything succeeded; real errors are not masked by cancel', {
    n: 60,
    gen: (rng) => {
      const n = rng.int(1, 8);
      return {
        n, encrypted: rng.bool(0.6), keyFails: rng.bool(0.3),
        segFail: Array.from({ length: n }, () => rng.bool(0.12)),
        lat: Array.from({ length: n + 1 }, () => rng.int(0, 8)),
        cancelAfterMs: rng.pick([null, null, 0, 4, 12]),
      };
    },
    check: async (c) => {
      const saved = [];
      const t0 = Date.now();
      const plain = new Uint8Array(32).fill(5);
      const segData = [];
      for (let i = 0; i < c.n; i++) segData.push(c.encrypted ? await encrypt(plain, i) : plain);
      const failures = []; // [time, label] of every real failing fetch
      const fetch = async (u) => {
        const url = new URL(u);
        const i = url.pathname.startsWith('/s') ? parseInt(url.pathname.slice(2), 10) : -1;
        await sleep(c.lat[i >= 0 ? i : c.n]);
        if (url.pathname === '/p.m3u8') {
          const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0'];
          if (c.encrypted) lines.push('#EXT-X-KEY:METHOD=AES-128,URI="key.bin"');
          for (let k = 0; k < c.n; k++) lines.push('#EXTINF:4,', `s${k}.ts`);
          lines.push('#EXT-X-ENDLIST');
          return new Response(lines.join('\n'), { status: 200 });
        }
        if (url.pathname === '/key.bin') {
          if (c.keyFails) { failures.push([Date.now() - t0, 'Key failed']); return new Response('no', { status: 403 }); }
          return new Response(KEY, { status: 200 });
        }
        if (c.segFail[i]) { failures.push([Date.now() - t0, 'Segment']); return new Response('no', { status: 403 }); }
        return new Response(segData[i], { status: 200 });
      };
      let canceledSeen = false;
      const ctx = {
        fetch, Response, Headers, URL, JSON, Promise, setTimeout, Uint8Array, DataView, Blob, crypto: webcrypto, console, Date, Math, Error, Map, Set, Array, Object, Number, String, parseInt,
        location: new URL('https://cdn.test/page'),
        document: { createElement: () => ({ style: {}, click() { saved.push(this.download); }, remove() {} }), body: { appendChild() {} } },
        chrome: {
          runtime: {
            sendMessage: async (m) => {
              if (m.type !== 'frame:progress') return;
              const cancel = c.cancelAfterMs != null && Date.now() - t0 >= c.cancelAfterMs;
              if (cancel) canceledSeen = true;
              return { canceled: cancel };
            },
          },
        },
      };
      ctx.URL.createObjectURL = () => 'blob:frame/1';
      vm.createContext(ctx);
      const fn = vm.runInContext('(' + FN_SRC.trim() + ')', ctx);
      const r = await fn('https://cdn.test/p.m3u8', 'hls', 'out', 'highest', 'J1');
      const real = failures.sort((a, b) => a[0] - b[0])[0];
      const shouldSave = !failures.length && !canceledSeen;
      if (shouldSave && !r.ok) return `all fetches succeeded but result is ${JSON.stringify(r)}`;
      if (r.ok && (failures.length || canceledSeen)) return `saved although ${failures.length ? 'a fetch failed' : 'a cancel was observed'}`;
      if ((r.ok ? 1 : 0) !== saved.length) return `result ok=${r.ok} but ${saved.length} file(s) saved`;
      if (!r.ok && real && !canceledSeen && !failures.some((f) => r.error.includes(f[1]))) return `error "${r.error}" does not name any real failure (${failures.map((f) => f[1])})`;
      if (!r.ok && real && /canceled/.test(r.error) && !canceledSeen) return `reported "canceled" although no cancel was ever observed: ${r.error}`;
      if (!r.ok && !real && !canceledSeen) return `failed without any failing fetch or cancel: ${r.error}`;
    },
  });
  finish();
})();
