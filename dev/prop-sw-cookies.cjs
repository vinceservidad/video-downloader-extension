// Property: which cookies the service worker attaches (via DNR rules) to the
// offscreen's media requests.
const { createWorld } = require('./sw-harness.cjs');
const { property, finish, sleep } = require('./prop-lib.cjs');

// Independent oracle: hosts that are NOT a single site (a public suffix or a
// multi-tenant host). Cookies must never be pooled across their tenants.
const SUFFIXES = new Set(['co.uk', 'com.au', 'cloudfront.net', 'b-cdn.net', 'github.io']);
const MEDIA = ['media.example.co.uk', 'd222.cloudfront.net', 'cdn.test', 'a.b-cdn.net', 'v.skool.com', 'video.example.com.au', 'x.github.io', 'plain.example.org', 'player.loom.com'];
const PAGES = [['https://www.skool.com/c/x?md=abc', 'https://skool.com'], ['https://app.example.co.uk/lesson', 'https://example.co.uk'], ['https://school.example.org/a', 'https://example.org']];
const JAR_DOMAINS = ['.bank.co.uk', 'media.example.co.uk', '.example.co.uk', 'd111.cloudfront.net', 'd222.cloudfront.net', '.cloudfront.net', 'cdn.test', '.b-cdn.net', '.skool.com', 'evil.com', '.example.com.au', 'other.example.com.au', 'x.github.io', 'y.github.io', '.example.org', '.loom.com'];
const matches = (cookieDomain, d) => { const c = cookieDomain.replace(/^\./, ''); return c === d || c.endsWith('.' + d); };

(async () => {
  // ---------------------------------------------------------------------------
  // RULE: the Cookie header attached for a domain contains exactly the cookies of
  // THAT site (plus partitioned cookies of the page's own top-level site) - never
  // cookies of another site, even one sharing a public suffix (co.uk,
  // cloudfront.net, github.io, ...); and a shared suffix gets no cookies at all.
  // Bug: a naive registrable-domain made "co.uk"/"cloudfront.net" one site and
  // leaked a bank's session cookie to an unrelated media host.
  await property('cookies attached to a domain belong to that site only', {
    n: 60,
    gen: (rng) => ({
      media: rng.pick(MEDIA),
      page: rng.int(0, PAGES.length - 1),
      jar: Array.from({ length: rng.int(2, 9) }, (_, i) => ({ name: 'c' + i, value: 'v' + i, domain: rng.pick(JAR_DOMAINS), partition: rng.bool(0.2) ? rng.pick(PAGES)[1] : null })),
    }),
    check: async (c) => {
      const [pageUrl, topSite] = PAGES[c.page];
      const w = createWorld({ frames: { 1: [{ frameId: 0, url: pageUrl, documentId: 'doc-top' }] }, server: { delayMs: 600000 }, off: { noFFmpeg: true } });
      w.chrome.cookies.getAll = async (q) =>
        c.jar.filter((k) => matches(k.domain, q.domain) && (q.partitionKey ? k.partition === q.partitionKey.topLevelSite : !k.partition)).map((k) => ({ ...k }));
      const added = [];
      const orig = w.chrome.declarativeNetRequest.updateSessionRules;
      w.chrome.declarativeNetRequest.updateSessionRules = async (o) => { added.push(...(o.addRules || [])); return orig(o); };
      w.startSW();
      await sleep(10);
      const res = await w.popup({ type: 'popup:download', tabId: 1, pageUrl, quality: 'highest', folder: '', saveAs: false, item: { kind: 'hls', name: 'x', url: `https://${c.media}/v/master.m3u8?sig=ok` } });
      if (!res.ok) return 'download refused: ' + res.error;
      await w.until(async () => (await w.jobs()).find((j) => j.id === res.jobId)?.route === 'offscreen' && added.length >= 0, 5000, 'rules');
      await sleep(30);
      for (const r of added) {
        const D = r.condition.requestDomains[0];
        const header = r.action.requestHeaders.find((h) => h.header === 'cookie')?.value || '';
        const got = header ? header.split('; ').map((x) => x.split('=')[0]).sort() : [];
        const want = SUFFIXES.has(D) ? [] : c.jar.filter((k) => matches(k.domain, D) && (!k.partition || k.partition === topSite)).map((k) => k.name).sort();
        if (JSON.stringify(got) !== JSON.stringify(want)) return `rule for ${D}: attached cookies ${JSON.stringify(got)} but only ${JSON.stringify(want)} belong to that site (jar: ${JSON.stringify(c.jar.map((k) => k.name + '@' + k.domain))})`;
      }
    },
  });
  finish();
})();
