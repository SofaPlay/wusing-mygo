'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { playerCandidate } = require('../lib/mv.cjs');
const { createUpstream } = require('../lib/upstream.cjs');

function page(changes = {}) {
  const info = { id: 118990, source: '7', url: 'https://media.example.test/mv.mp4', duration: '298',
    mv_pay_info: { vid: '8108454', fee_type: 0, play: '0' }, mv_is_offline: 0, ...changes };
  const data = JSON.stringify(info).replace('"source":"7"', '"source":a').replaceAll('"0"', 'b');
  return `<script>window.__NUXT__=(function(a,b){return {data:[{VideoInfo:${data},VideoRelist:[{url:"https://media.example.test/unrelated.mp4"}]}]}}("7","0"));</script>`;
}

test('only the explicitly free official player for the matching RID and VID can supply a complete MP4', async () => {
  const candidate = html => playerCandidate(html, '118990', '8108454', 298);
  assert.deepEqual(candidate(page()), { quality: 'mp4', format: 'mp4', urls: ['https://media.example.test/mv.mp4'], durationSeconds: 298, offline: false });
  for (const [changes, status] of [
    [{ id: 228908 }, 404], [{ mv_pay_info: { vid: 8132306, play: 0, fee_type: 0 } }, 404],
    [{ mv_pay_info: { vid: 8108454, play: 1, fee_type: 2 } }, 403], [{ mv_pay_info: { vid: 8108454, play: 0 } }, 502],
    [{ disable: 1 }, 403], [{ mv_is_offline: 1 }, 403], [{ duration: '30' }, 403], [{ isAudition: true }, 403],
    [{ url: 'https://media.example.test/cover.jpg' }, 404], [{ url: '' }, 404]
  ]) assert.throws(() => candidate(page(changes)), error => error.status === status);
  assert.throws(() => candidate('<script>window.__NUXT__=globalThis.untrusted();</script>'), error => error.status === 502);

  const calls = [];
  let cdnStatus = 206;
  const upstream = createUpstream(async (url, init) => {
    calls.push({ url: new URL(url), headers: init.headers });
    if (new URL(url).hostname === 'media.example.test') {
      if (cdnStatus === 200) return new Response('<html>expired</html>', { headers: { 'content-type': 'text/html' } });
      return new Response(Buffer.from('0000ftypisom'), { status: cdnStatus, headers: { 'content-range': 'bytes 0-31/65536', 'content-type': 'video/mp4' } });
    }
    return String(url).includes('/payType') ? Response.json({ code: 200, data: { feeType: 2 } }) : new Response(page());
  });
  assert.equal(await upstream.mvFee('8132306'), 2);
  const player = await upstream.mvStream('118990', '8108454', 298);
  assert.deepEqual(player.urls, ['https://media.example.test/mv.mp4']);
  assert.equal(player.size, 65536);
  assert.deepEqual(calls.map(c => c.url.hostname), ['m.kuwo.cn', 'm.kuwo.cn', 'media.example.test']);
  assert.deepEqual(calls.map(c => c.headers), [undefined, undefined, { Range: 'bytes=0-31' }]);
  cdnStatus = 403;
  await assert.rejects(upstream.mvStream('118990', '8108454', 298), error => error.status === 403 && error.providerCode === 403);
  cdnStatus = 200;
  await assert.rejects(upstream.mvStream('118990', '8108454', 298), error => error.status === 502);
});
