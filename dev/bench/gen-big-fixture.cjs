// Makes a larger HLS fixture (default 120 s, ~2 s segments, muxed TS) in dev/fixtures/big/ (gitignored)
// for the real-ffmpeg benchmark: node dev/bench/gen-big-fixture.cjs [seconds]
const path = require('path');
const fs = require('fs');
const VENDOR = path.join(__dirname, '..', '..', 'vendor');
const OUT = path.join(__dirname, '..', 'fixtures', 'big');
const SECS = +(process.argv[2] || 120);
globalThis.self = globalThis;
const createFFmpegCore = require(path.join(VENDOR, 'ffmpeg-core.js'));
(async () => {
  const core = await createFFmpegCore({
    locateFile: (p) => path.join(VENDOR, p),
    mainScriptUrlOrBlob: path.join(VENDOR, 'ffmpeg-core.js') + '#' + Buffer.from(JSON.stringify({ wasmURL: path.join(VENDOR, 'ffmpeg-core.wasm') })).toString('base64'),
  });
  let log = [];
  core.setLogger((m) => log.push(m.message));
  const run = (args) => { log = []; core.exec(...args); const r = core.ret; core.reset(); if (r !== 0) { console.error(log.slice(-15).join('\n')); throw new Error('ffmpeg ' + r); } };
  const FS = core.FS;
  FS.mkdir('/w'); FS.mkdir('/w/hi');
  const t0 = Date.now();
  // noise-ish content so the bitrate is realistic (~3 Mbit/s), fast preset.
  run(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', String(SECS), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '3000k', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', '/w/src.mp4']);
  run(['-i', '/w/src.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', '/w/hi/s%03d.ts', '/w/hi/index.m3u8']);
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'hi'), { recursive: true });
  for (const n of FS.readdir('/w/hi')) if (n !== '.' && n !== '..') fs.writeFileSync(path.join(OUT, 'hi', n), FS.readFile('/w/hi/' + n));
  fs.writeFileSync(path.join(OUT, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=640x360\nhi/index.m3u8\n');
  console.log('wrote', OUT, ((Date.now() - t0) / 1000).toFixed(1) + 's', fs.readdirSync(path.join(OUT, 'hi')).length - 1, 'segments');
})().catch((e) => { console.error(e); process.exit(1); });
