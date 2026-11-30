// Offscreen assembly workloads: node dev/bench/offscreen-bench.cjs <workload> [runs] [warmup]
// Synthetic in-memory CDN (no sockets, no disk), NATIVE Blob (references parts like Chrome),
// and a STUB ffmpeg (exec = no-op) so we measure OUR code (fetch/decrypt/Blob assembly/progress),
// not ffmpeg.wasm. Real-ffmpeg time is measured separately (dev/bench/ffmpeg-real.cjs).
// Prints one JSON line: per-run wall/cpu + process peak RSS.
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');
const EXT = path.join(__dirname, '..', '..');

const W = process.argv[2];
const RUNS = +(process.argv[3] || 7);
const WARM = +(process.argv[4] || 2);

const CFG = {
  'hls-ts-500x64k': { kind: 'hls', segs: 500, size: 64 << 10 },
  'hls-ts-2000x16k': { kind: 'hls', segs: 2000, size: 16 << 10 },
  'hls-ts-200x1m': { kind: 'hls', segs: 200, size: 1 << 20 },
  'hls-aes-500x64k': { kind: 'hls', segs: 500, size: 64 << 10, aes: true },
  'hls-split-300x64k': { kind: 'hls', segs: 300, size: 64 << 10, split: true },
  'hls-br-500x64k': { kind: 'hls', segs: 500, size: 64 << 10, byterange: true },
  'dash-template-500x64k': { kind: 'dash', segs: 500, size: 64 << 10 },
  'file-256mb': { kind: 'file', size: 256 << 20, chunk: 64 << 10 },
  // simulated network: 40ms first-byte latency per request (wall is then network-bound)
  'hls-ts-200x64k-lat40': { kind: 'hls', segs: 200, size: 64 << 10, latency: 40 },
};
const cfg = CFG[W];
if (!cfg) { console.error('unknown workload', W, Object.keys(CFG)); process.exit(2); }

const payload = Buffer.alloc(Math.max(cfg.size || 0, 1 << 20));
for (let i = 0; i < payload.length; i += 4) payload.writeUInt32LE((i * 2654435761) >>> 0, i);
// AES-CBC encrypted segments (PKCS7). Every segment shares IV #1 in the playlist, so one ciphertext serves all.
const key = Buffer.from(Array.from({ length: 16 }, (_, i) => i * 7 + 3));
let encOne = null;
if (cfg.aes) {
  const c = require('crypto').createCipheriv('aes-128-cbc', key, Buffer.from('00000000000000000000000000000001', 'hex'));
  encOne = Buffer.concat([c.update(payload.subarray(0, cfg.size)), c.final()]);
}

function playlist() {
  let s = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n';
  if (cfg.aes) s += '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001\n';
  if (cfg.byterange) {
    for (let i = 0; i < cfg.segs; i++) s += `#EXTINF:2.0,\n#EXT-X-BYTERANGE:${cfg.size}@${i * cfg.size}\nall.ts\n`;
  } else for (let i = 0; i < cfg.segs; i++) s += `#EXTINF:2.0,\ns${i}.ts\n`;
  return s + '#EXT-X-ENDLIST\n';
}
function mpd() {
  const seg = (t) => `<SegmentTemplate initialization="${t}/init.mp4" media="${t}/s$Number$.m4s" timescale="1" duration="2" startNumber="0"/>`;
  return `<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT${cfg.segs * 2}S"><Period>
<AdaptationSet contentType="video" mimeType="video/mp4">${seg('v')}<Representation id="v" bandwidth="1200000" width="640" height="360" codecs="avc1.4d401e"/></AdaptationSet>
<AdaptationSet contentType="audio" mimeType="audio/mp4"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>${seg('a')}<Representation id="a" bandwidth="64000" codecs="mp4a.40.2"/></AdaptationSet></Period></MPD>`;
}

// Real networks deliver bodies in many small chunks (not one buffer): stream segments in 32 KB pieces.
const NET_CHUNK = 32 << 10;
function chunked(buf, init) {
  let o = 0;
  const body = new ReadableStream({ pull(c) { if (o >= buf.length) return c.close(); c.enqueue(new Uint8Array(buf.buffer, buf.byteOffset + o, Math.min(NET_CHUNK, buf.length - o))); o += NET_CHUNK; } });
  return new Response(body, init);
}

async function fetchImpl(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  if (cfg.latency) await new Promise((r) => setTimeout(r, cfg.latency));
  const p = url.pathname.slice(1);
  if (p === 'split-master.m3u8') return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="v/index.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,AUDIO="aud"\nv/index.m3u8\n');
  if (p.endsWith('index.m3u8')) return new Response(playlist());
  if (p.endsWith('manifest.mpd')) return new Response(mpd());
  if (p.endsWith('key.bin')) return new Response(key);
  if (p === 'big.mp4') {
    let sent = 0;
    const body = new ReadableStream({ pull(c) { if (sent >= cfg.size) return c.close(); c.enqueue(new Uint8Array(payload.buffer, payload.byteOffset, cfg.chunk)); sent += cfg.chunk; } });
    return new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': String(cfg.size) } });
  }
  if (p.endsWith('init.mp4')) return new Response(payload.subarray(0, 1024));
  if (cfg.byterange && p.endsWith('all.ts')) {
    const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get('range') || '');
    const s = +m[1], e = +m[2];
    return chunked(payload.subarray(0, e - s + 1), { status: 206, headers: { 'content-range': `bytes ${s}-${e}/${cfg.segs * cfg.size}` } });
  }
  if (/\.(ts|m4s)$/.test(p)) return chunked(cfg.aes ? encOne : payload.subarray(0, cfg.size));
  return new Response('nf', { status: 404 });
}

class StubFFmpeg {
  on() {}
  async load() { return true; }
  async mount() { return true; }
  async unmount() { return true; }
  async createDir() { return true; }
  async deleteDir() { return true; }
  async deleteFile() { return true; }
  async writeFile() { return true; }
  async exec() { return 0; }
  async readFile() { return new Uint8Array(1 << 20); }
  terminate() {}
}

function load() {
  const listeners = [];
  const outbox = [];
  const blobs = new Map();
  let seq = 0;
  const URLShim = class extends URL {};
  URLShim.createObjectURL = (b) => { const u = 'blob:x/' + ++seq; blobs.set(u, b); return u; };
  URLShim.revokeObjectURL = (u) => blobs.delete(u);
  const chrome = { runtime: { id: 'test', onMessage: { addListener: (f) => listeners.push(f) }, sendMessage: (m) => { outbox.push(m); return Promise.resolve(); }, getURL: (p) => 'chrome-extension://test/' + p } };
  const ctx = { chrome, fetch: fetchImpl, Response, Headers, Request, AbortController, AbortSignal, Blob, URL: URLShim, URLSearchParams, TextEncoder, TextDecoder, crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, console, Uint8Array, ArrayBuffer, DataView, Promise, Date, Math, JSON, Error, Map, Set, structuredClone, performance, FFmpegWASM: { FFmpeg: StubFFmpeg } };
  ctx.self = ctx; ctx.globalThis = ctx; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT, 'muxjs.min.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(process.env.OFFSCREEN || path.join(EXT, 'offscreen.js'), 'utf8'), ctx, { filename: 'offscreen.js' });
  const send = (msg) => new Promise((resolve) => { for (const fn of listeners) fn(msg, { id: 'test' }, resolve); });
  return { send, outbox, blobs };
}

async function once(i) {
  const off = load();
  const url = cfg.kind === 'file' ? 'https://cdn.test/big.mp4' : cfg.kind === 'dash' ? 'https://cdn.test/d/manifest.mpd' : cfg.split ? 'https://cdn.test/split-master.m3u8' : 'https://cdn.test/v/index.m3u8';
  const t0 = process.hrtime.bigint(); const c0 = process.cpuUsage();
  await off.send({ type: 'offscreen:assemble', jobId: 'j' + i, item: { url, kind: cfg.kind, quality: 'highest' } });
  let done;
  while (!(done = off.outbox.find((m) => m.type === 'offscreen:done'))) await new Promise((r) => setTimeout(r, 1));
  const wall = Number(process.hrtime.bigint() - t0) / 1e6; const c = process.cpuUsage(c0);
  if (!done.ok) throw new Error('job failed: ' + done.error);
  return { wall, cpu: (c.user + c.system) / 1000, size: done.size, progress: off.outbox.filter((m) => m.type === 'offscreen:progress').length };
}

(async () => {
  const runs = [];
  for (let i = 0; i < RUNS + WARM; i++) {
    if (global.gc) global.gc();
    const r = await once(i);
    if (i >= WARM) runs.push(r);
  }
  const ru = process.resourceUsage();
  console.log(JSON.stringify({ workload: W, runs, maxRssMB: ru.maxRSS / 1024 }));
})().catch((e) => { console.error(e); process.exit(1); });
