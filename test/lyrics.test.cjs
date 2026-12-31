'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { parseLrc } = require('../lib/contract.cjs');
const { createProvider } = require('../lib/provider.cjs');
const { createUpstream } = require('../lib/upstream.cjs');

const script = readFileSync(join(__dirname, '../plugin/index.js'), 'utf8');

function fixture(replies) {
  const requests = [];
  const reply = url => {
    const query = Buffer.from(new URL(url).searchParams.get('q'), 'base64').toString('utf8');
    const params = new URLSearchParams(query);
    const key = `${params.get('rid')}:${params.get('lrcx')}`;
    requests.push(key);
    assert.ok(Object.hasOwn(replies, key), `Unexpected lyrics request ${key}`);
    const value = replies[key];
    return typeof value === 'number' ? { status: value, body: '{}' } :
      { status: 200, body: JSON.stringify({ data: { content: Buffer.from(value).toString('base64') } }) };
  };
  const scope = vm.createContext({});
  vm.runInContext(script, scope);
  const api = {
    request: raw => JSON.stringify(reply(JSON.parse(raw).url)),
    parseLrc: (raw, encoding) => parseLrc(encoding === 'base64' ? Buffer.from(raw, 'base64').toString('utf8') : raw)
  };
  const provider = createProvider(createUpstream(async url => {
    const { status, body } = reply(url);
    return new Response(body, { status });
  }));
  return {
    requests,
    direct: input => JSON.parse(JSON.stringify(scope.lyrics(input, api))),
    adapter: input => provider.call('lyrics', input, { key: 'lyrics-test' })
  };
}

test('both paths prefer the recording’s timed lyrics and can fall back to line timing', async () => {
  const { requests, direct, adapter } = fixture({
    '1:1': '[offset:-100]\n[00:02.300]<1600,-1600>天<2000,-1200>空\n[00:03.00]<20,40>夜色',
    '2:1': '[00:02.300]<800,-800>天<1000,-600>空',
    '3:1': 404,
    '3:0': '[00:02.00]回退到逐行',
    '4:1': '[00:02.00]接口直接提供逐行'
  });
  for (const call of [direct, adapter]) {
    const original = await call({ trackId: 'audio:1' });
    assert.deepEqual(original.lines, [
      { startMs: 2200, text: '天空', words: [
        { startMs: 2200, durationMs: 200, text: '天' },
        { startMs: 2400, durationMs: 200, text: '空' }
      ] },
      { startMs: 2900, text: '夜色' }
    ]);
    const backing = await call({ trackId: 'audio:2' });
    assert.equal(backing.lines[0].words[1].startMs, 2400);
    assert.equal(backing.lines[0].words[1].durationMs, 100);
    assert.deepEqual((await call({ trackId: 'audio:3' })).lines, [{ startMs: 2000, text: '回退到逐行' }]);
    assert.deepEqual((await call({ trackId: 'audio:4' })).lines, [{ startMs: 2000, text: '接口直接提供逐行' }]);
    assert.deepEqual((await call({ trackId: 'mv:7:1' })).lines, []);
  }
  const expected = ['1:1', '2:1', '3:1', '3:0', '4:1'];
  assert.deepEqual(requests, [...expected, ...expected]);
});

test('large timed lyrics stay within the response budget and retain all words across pages', async () => {
  const line = Array.from({ length: 40 }, (_, i) => `<${160 + 20 * i},${20 * i - 160}>歌`).join('');
  const content = Array.from({ length: 90 }, (_, i) =>
    `[${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}.00]${line}`).join('\n');
  const { direct, adapter } = fixture({ '1:1': content });
  for (const call of [direct, adapter]) {
    let cursor = null;
    const rows = [];
    let pages = 0;
    do {
      const page = await call({ trackId: 'audio:1', cursor });
      assert.ok(++pages <= 3);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 128 * 1024);
      assert.ok(page.lines.length);
      rows.push(...page.lines);
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(pages > 1);
    assert.equal(rows.length, 90);
    for (const [i, row] of rows.entries()) {
      assert.equal(row.startMs, i * 1000);
      assert.equal(row.words.length, 40);
      assert.equal(row.words.at(-1).startMs, row.startMs + 390);
    }
  }
});

test('a later playback can recover after the adapter gets an empty lyric response', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const replies = { '1:1': '', '1:0': '' };
  const { requests, adapter } = fixture(replies);
  assert.deepEqual((await adapter({ trackId: 'audio:1' })).lines, []);
  replies['1:1'] = '[00:01.00]<800,-800>词';
  now += 5_250;
  assert.equal((await adapter({ trackId: 'audio:1' })).lines[0].words[0].text, '词');
  assert.deepEqual(requests, ['1:1', '1:0', '1:1']);
});
