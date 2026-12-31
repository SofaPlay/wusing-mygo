'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createProvider } = require('../lib/provider.cjs');
const { HttpError } = require('../lib/contract.cjs');
const { harness, guest } = require('./http.cjs');

const song = (id, songName, extra = {}) => ({ id, songName, name: songName.split(' (')[0], artistId: 336,
  artists: [{ id: 336, name: '歌手' }], duration: 269, albumId: 91, online: 1, ...extra });
const original = song(228908, '晴天', { vid: 8132306, isMv: 1 });
const snow = song(118990, '发如雪', { vid: 8108454, isMv: 1, mvduration: 298 });
const backing = song(51685512, '晴天 (KTV版伴奏)', { albumId: 0 });
const old = song(231243, '晴天 (降调伴奏)', { duration: 253, albumId: 0 });
const wind = song(82239887, '起风了', { albumId: 92, duration: 325, audios: [{ format: 'flac' }] });
const preview = song(99, '试听', { duration: 200 });
const alignedLyrics = '[00:15.00]清晨站在此处\n[00:50.00]向着远方行走\n[01:32.00]星星落在海上\n[02:14.00]听见风的回声\n[03:35.00]黄昏照亮山间';

function fixture() {
  const log = [];
  const flags = { period: 'week1', repeated: false };
  const data = new Map([original, snow, backing, old, wind, preview].map(row => [row.id, row]));
  const upstream = {
    async mvFee(id) { log.push({ route: 'mvFee', id }); return id === '8132306' ? 2 : 0; },
    async mvStream(rid, id, durationSeconds) {
      log.push({ route: 'mvStream', rid, id });
      return { quality: 'mp4', format: 'mp4', urls: [`https://media.example.test/${id}.mp4`], durationSeconds, offline: false };
    },
    async lyrics(id) {
      log.push({ route: 'lyrics', id });
      if (id === '99') return '';
      if (id === '90') return Array.from({ length: 140 }, (_, i) =>
        `[${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}.00]${'歌'.repeat(850)}`).join('\n');
      return id === '51685512' ? `${alignedLyrics}\n[04:00.00]独立伴奏的最后一句` : alignedLyrics;
    },
    async get(route, q) {
      log.push({ route, ...q });
      if (route === 'search/music/list') {
        if (q.keyword === '重复') return { total: 1, resultList: [original] };
        if (q.keyword === '切换') return { total: 0, resultList: [] };
        if (q.keyword.includes('歌手 伴奏')) return { resultList: q.pn === 0 ? [backing, old] : [] };
        if (q.keyword === '伴奏') return { resultList: q.pn === 0 ? [backing] : [] };
        const elements = [[backing, old], [original], [wind, wind],
          [{ ...original, id: '', trackId: 'audio:228908' }, { ...original, id: ' ', trackId: 'audio:228908' }]][q.pn] || [];
        return { total: q.rn, resultList: elements };
      }
      if (route === 'search/artist/list') {
        const rows = q.keyword === '歌手' ? [[{ id: '336', name: '歌手' }], [{ artistId: '888', name: '歌手' }], []] : [[]];
        return { resultList: rows[q.pn] || [], total: 1 };
      }
      if (route === 'service/artist/music/336') return { total: q.rn, resultList: q.pn === 1 ? [original] : [] };
      if (route === 'service/artist/music/888') return { total: q.rn, resultList: q.pn === 1 ? [wind] : [] };
      if (route === 'service/home/bangNew') return [{ bangList: [{ id: 16, name: '热歌榜' }, { name: '没有榜号的活动' }, { id: 17, name: '另一榜' }] }];
      if (route.startsWith('service/bang/')) {
        const id = Number(route.split('/')[2]);
        if (flags.chartRows) return { musics: flags.chartRows.slice((q.pn - 1) * q.rn, q.pn * q.rn), pub: flags.period, total: flags.chartRows.length };
        const songs = id === 16 ? [[original], [wind], [preview]] : [[wind], [original], [preview]];
        return { musics: songs[q.pn - 1] || [], pub: flags.period, total: 3 };
      }
      if (route === 'service/music/info') return data.get(Number(q.musicId));
      if (route.startsWith('service/album/music/')) return { resultList: [original] };
      if (route === 'play/music/v2/audioUrl') {
        const row = data.get(Number(q.musicId));
        if (q.musicId === '228908') throw new HttpError(403, '没有解锁付费歌曲', { providerCode: 20018 });
        if (q.musicId === '82239887' && q.br === 2000) return { audioUrl: 'https://media.example.test/82239887.flac', format: 'flac', duration: 325, bitrate: 2000 };
        return { audioUrl: `https://media.example.test/${q.musicId}.mp3`, format: 'mp3',
          bitrate: q.br === 20000 ? 320 : 128, duration: q.musicId === '99' ? 30 : row.duration };
      }
      throw new Error(`Unexpected ${route}`);
    }
  };
  return { upstream, flags, log };
}

test('search starts at zero, preserves empty and short pages, and keeps true offsets across retries', async t => {
  const { upstream, log } = fixture();
  const call = await harness(t, createProvider(upstream));
  const handle = await guest(call);
  const search = (text, cursor) => call('search', { text, limit: 2, cursor }, handle);
  const a = (await search('晴天', null)).data;
  assert.deepEqual(a.songs, []);
  assert.equal(a.hasMore, true);
  const b = (await search('晴天', a.nextCursor)).data;
  assert.equal(b.songs[0].trackId, 'audio:228908');
  assert.deepEqual(b.songs[0].relatedMvs.map(row => [row.id, row.trackId, row.mediaType]), [['bodian:mv:8132306', 'mv:8132306:228908', 'mv']]);
  assert.equal(b.hasMore, true);
  assert.deepEqual((await search('晴天', a.nextCursor)).data, b);
  const c = (await search('晴天', b.nextCursor)).data;
  assert.deepEqual(c.songs.map(row => row.id), ['bodian:audio:82239887']);
  const d = (await search('晴天', c.nextCursor)).data;
  assert.deepEqual(d.songs.map(row => row.id), [null, null]);
  assert.equal(d.songs[0].trackId, 'audio:228908');
  assert.equal((await search('晴天', d.nextCursor)).data.hasMore, false);
  assert.deepEqual(log.filter(row => row.route === 'search/music/list').map(row => row.pn), [0, 1, 2, 3, 4]);
  const duplicate = (await search('重复', null)).data;
  const stuck = await search('重复', duplicate.nextCursor);
  assert.equal(stuck.status, 503);
  assert.equal(stuck.retryAfter, '2');
  assert.equal((await search('晴天', a.nextCursor)).status, 409);
  assert.equal((await search('伴奏', null)).data.songs[0].trackId, 'audio:51685512');
});

test('search-only cards retain real totals past the end and names never replace selected artistId', async t => {
  const { upstream, log } = fixture();
  const call = await harness(t, createProvider(upstream));
  const handle = await guest(call);
  const cards = input => call('singers', { query: '歌手', ...input }, handle).then(r => r.data);
  assert.deepEqual(await cards({ limit: 128 }), { singers: [], total: 0 });
  const found = await cards({ purpose: 'searchCards', limit: 128 });
  assert.deepEqual(found.singers.map(row => row.singerId), ['336', '888']);
  assert.equal(found.total, 2);
  assert.deepEqual((await cards({ purpose: 'searchCards', offset: 1, limit: 128 })).singers.map(row => row.singerId), ['888']);
  assert.deepEqual(await cards({ purpose: 'searchCards', offset: 100, limit: 128 }), { singers: [], total: 2 });
  const ambiguity = await call('singerSongs', { name: '歌手' }, handle);
  assert.deepEqual(ambiguity.data.singerChoices.map(row => row.singerId), ['336', '888']);
  const performer = await call('singerSongs', { singerId: '888', name: '歌手', limit: 2 }, handle);
  assert.equal(performer.data.songs[0].trackId, 'audio:82239887');
  assert.equal(log.find(row => row.route === 'service/artist/music/888').pn, 1);
});

test('chart IDs are stable, independent and invalidated on changed publication date', async t => {
  const { upstream, flags, log } = fixture();
  const call = await harness(t, createProvider(upstream));
  const handle = await guest(call);
  const chart = (id, cursor) => call('chartSongs', { chartId: id, cursor, limit: 2 }, handle);
  const directory = (await call('charts', { limit: 64 }, handle)).data;
  assert.deepEqual(directory.charts.map(row => [row.chartId, row.visibilityId]), [['16', '16'], ['17', '17']]);
  const first = (await chart('16', null)).data;
  const second = (await chart('17', null)).data;
  assert.deepEqual([first.songs[0].trackId, second.songs[0].trackId], ['audio:228908', 'audio:82239887']);
  const next = await chart('16', first.nextCursor);
  assert.equal(next.data.songs[0].rank, 2);
  assert.deepEqual((await chart('16', first.nextCursor)).data, next.data);
  assert.equal(log.find(row => row.route === 'service/bang/16/musics').pn, 1);
  assert.equal(log.some(row => row.route === 'service/bang/16/musics' && row.pn === 2), true);
  flags.period = 'week2';
  assert.equal((await chart('16', first.nextCursor)).status, 409);
  assert.equal((await chart('17', second.nextCursor)).status, 409);
});

test('charts preserve repeated recordings across pages, accompaniment entries and ordered nested MV identities', async t => {
  const { upstream, flags, log } = fixture();
  const multi = { ...snow, mvs: [{ vid: 51, name: '测试关联甲' }, { vid: 8108454 }, { vid: 51, height: 480 }] };
  flags.chartRows = [multi, multi, multi, multi, backing, { songName: '暂缺曲号' }];
  const call = await harness(t, createProvider(upstream));
  const handle = await guest(call);
  const chart = cursor => call('chartSongs', { chartId: '16', limit: 2, cursor }, handle).then(r => r.data);
  const first = await chart(null);
  const second = await chart(first.nextCursor);
  assert.deepEqual(await chart(first.nextCursor), second);
  const last = await chart(second.nextCursor);
  const all = [...first.songs, ...second.songs, ...last.songs];
  assert.deepEqual(all.map(s => s.rank), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(all.map(s => s.id), [...Array(4).fill('bodian:audio:118990'), 'bodian:audio:51685512', null]);
  assert.deepEqual(all[2].relatedMvs.map(s => s.id), ['bodian:mv:51', 'bodian:mv:8108454']);
  assert.equal(last.hasMore, false);
  assert.equal((await call('prepare', { trackId: all[5].trackId }, handle)).status, 404);
  assert.equal(log.some(row => ['mvStream', 'mvFee'].includes(row.route)), false);
});

test('audio, backing and linked MVs retain individual playback rights and routes', async t => {
  const { upstream, log } = fixture();
  const call = await harness(t, createProvider(upstream));
  const handle = await guest(call);
  const sunny = (await call('trackDetails', { trackId: 'audio:228908' }, handle)).data;
  assert.equal(sunny.playability, 'unavailable');
  assert.equal(sunny.accompaniment.trackId, 'audio:51685512');
  assert.equal(sunny.accompaniment.playability, 'full');
  assert.deepEqual(sunny.relatedMvs.map(row => [row.id, row.playability]), [['bodian:mv:8132306', 'unavailable']]);
  assert.equal(log.some(row => row.route === 'mvStream'), false);
  const denied = await call('prepare', { trackId: 'audio:228908' }, handle);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.providerCode, 20018);
  const karaoke = await call('prepare', { trackId: sunny.accompaniment.trackId }, handle);
  assert.equal(karaoke.data.candidates[0].quality, '320k');
  assert.equal(karaoke.data.candidates.every(row => row.offline === false), true);
  const windOpts = (await call('prepare', { trackId: 'audio:82239887', supportedFormats: ['mp3', 'flac'] }, handle)).data;
  const first = windOpts.candidates[0];
  assert.equal(first.format, 'flac');
  const retry = (await call('prepare', { trackId: 'audio:82239887', supportedFormats: ['mp3', 'flac'], excludedQualities: [first.quality] }, handle)).data;
  assert.equal(retry.candidates[0].format, 'mp3');
  assert.ok(retry.candidates[0].urls[0].includes('/82239887.mp3'));
  assert.equal(log.some(row => row.route === 'play/music/v2/audioUrl' && row.musicId === '51685512'), true);
  const trial = await call('prepare', { trackId: 'audio:99' }, handle);
  assert.equal(trial.status, 403);
  assert.match(trial.data.message, /试听/);
  const restricted = await call('prepare', { trackId: sunny.relatedMvs[0].trackId }, handle);
  assert.equal(restricted.status, 403);
  assert.match(restricted.data.message, /权益类型 2/);
  const movie = 'mv:8108454:118990';
  const direct = await guest(call, 'cold-tv');
  const detail = await call('trackDetails', { trackId: movie }, direct);
  assert.equal(detail.data.id, 'bodian:mv:8108454');
  assert.equal((await call('prepare', { trackId: 'mv:8108454:228908' }, direct)).status, 404);
  assert.equal((await call('prepare', { trackId: movie, supportedFormats: ['mp3'] }, direct)).status, 404);
  assert.equal((await call('prepare', { trackId: movie, excludedQualities: ['mp4'] }, direct)).status, 404);
  assert.equal(log.some(row => row.route === 'mvStream'), false);
  assert.equal((await call('prepare', { trackId: movie, supportedFormats: ['mp4'] }, direct)).data.candidates[0].format, 'mp4');
  assert.deepEqual(log.filter(row => row.route === 'mvStream'), [{ route: 'mvStream', rid: '118990', id: '8108454' }]);
  assert.deepEqual((await call('lyrics', { trackId: movie }, direct)).data.lines, []);
  const ownLyric = (await call('lyrics', { trackId: 'audio:228908' }, handle)).data;
  const backingLyric = (await call('lyrics', { trackId: 'audio:51685512' }, handle)).data;
  assert.notDeepEqual(ownLyric, backingLyric);
  assert.equal(backingLyric.lines.at(-1).text, '独立伴奏的最后一句');
  assert.equal((await call('lyrics', { trackId: 'audio:99' }, handle)).data.lines.length, 0);
  const lengths = [];
  let total = 0;
  let cursor = null;
  do {
    const page = await call('lyrics', { trackId: 'audio:90', limit: 300, cursor }, handle);
    assert.equal(page.status, 200);
    assert.ok(page.bytes < 131072);
    total += page.data.lines.length;
    lengths.push(page.bytes);
    cursor = page.data.nextCursor;
  } while (cursor);
  assert.equal(total, 140);
  assert.ok(lengths[0] > 100_000);
  t.diagnostic(`Largest bounded lyrics response: ${Math.max(...lengths)} bytes`);
});
