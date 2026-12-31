'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createUpstream } = require('../lib/upstream.cjs');
const { makeProbe, track, qualities, decode } = require('./live-common.cjs');

async function main() {
  const { call } = await makeProbe(process.argv[2] || 'http://127.0.0.1:18742');
  const recording = 'bodian:audio:118990';
  const movie = 'bodian:mv:8108454';
  const upstream = createUpstream();
  const guest = { device: randomBytes(16).toString('hex') };
  for (const [rid, vid] of [['118990', '8108454'], ['228908', '8132306'], ['658820663', '18273053']]) {
    const row = await upstream.get('service/music/info', { musicId: rid }, guest);
    assert.equal(String(row.id), rid);
    assert.equal(String(row.vid), vid);
    console.log(JSON.stringify({ probe: 'recording association and public player rights', id: row.id, songName: row.songName, isMv: row.isMv,
      vid: row.vid, mvduration: row.mvduration, feeType: await upstream.mvFee(vid) }));
  }
  const refs = p => p.songs.map(s => [s.rank, s.id, s.relatedMvs.map(v => v.id)]);
  const chart = await call('hot chart by original rank', 'chartSongs', { chartId: '16', limit: 8 }, p => ({ rows: refs(p) }));
  const ranked = chart.songs.find(s => s.id === recording);
  if (ranked) assert.ok(ranked.relatedMvs.some(s => s.id === movie));
  const search = await call('Snow search', 'search', { text: '发如雪', limit: 8 }, p => ({ rows: refs(p) }));
  assert.ok(search.songs.find(s => s.id === recording)?.relatedMvs.some(s => s.id === movie), 'associated MV in search');
  const versions = await call('Snow source choice', 'versions', { title: '发如雪', singer: '周杰伦', limit: 8 }, p => ({ rows: refs(p) }));
  assert.ok(versions.songs.find(s => s.id === recording)?.relatedMvs.some(s => s.id === movie));
  const snow = await call('Snow details', 'trackDetails', { trackId: 'audio:118990' }, track);
  await call('Snow audio current guest decision', 'prepare', { trackId: snow.trackId, supportedFormats: ['mp3'] }, qualities, [200, 403]);
  const ref = snow.relatedMvs.find(s => s.id === movie);
  assert.ok(ref && ref.mediaType === 'mv');
  const pinned = await call('pinned MV details', 'trackDetails', { trackId: ref.trackId }, track);
  assert.equal(pinned.id, movie);
  const prepared = await call('pinned MP4 prepare', 'prepare', { trackId: ref.trackId, supportedFormats: ['mp4'] }, qualities);
  const candidate = prepared.candidates[0];
  assert.ok(candidate.format === 'mp4' && candidate.offline === false && candidate.durationSeconds > 0);
  const sunny = await call('Sunny rights and independent backing', 'trackDetails', { trackId: 'audio:228908' }, track);
  await call('Sunny audio current guest decision', 'prepare', { trackId: sunny.trackId, supportedFormats: ['mp3'] }, qualities, [200, 403]);
  const paid = sunny.relatedMvs.find(s => s.id === 'bodian:mv:8132306');
  assert.ok(paid);
  await call('Sunny MV current guest decision', 'prepare', { trackId: paid.trackId }, qualities, [200, 403]);
  const dual = await call('Mo Mo audio and linked MV', 'trackDetails', { trackId: 'audio:658820663' }, track);
  const dualRef = dual.relatedMvs.find(s => s.id === 'bodian:mv:18273053');
  assert.ok(dualRef && dual.playability === 'full');
  const dualAudio = await call('Mo Mo pinned audio', 'prepare', { trackId: dual.trackId, supportedFormats: ['mp3'] }, qualities);
  const dualVideo = await call('Mo Mo pinned MV', 'prepare', { trackId: dualRef.trackId, supportedFormats: ['mp4'] }, qualities);
  process.env.FFMPEG ||= 'ffmpeg';
  await decode('Snow MV', candidate.urls[0], candidate.durationSeconds);
  await decode('Mo Mo MV', dualVideo.candidates[0].urls[0], dualVideo.candidates[0].durationSeconds);
  const decodedAudio = await decode('Mo Mo audio', dualAudio.candidates[0].urls[0]);
  assert.ok(decodedAudio.exit === 0 && decodedAudio.ended && decodedAudio.audio && !decodedAudio.video);
  assert.ok(Math.abs(decodedAudio.durationMs / 1000 - dualAudio.candidates[0].durationSeconds) < 3);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
