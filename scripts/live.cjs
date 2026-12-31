'use strict';

const { makeProbe, songs, singers, track, lyrics, qualities, decode } = require('./live-common.cjs');

async function main() {
  const { call, report } = await makeProbe(process.argv[2] || 'http://127.0.0.1:18742');
  await call('chart directory', 'charts', { limit: 64 }, p => ({ count: p.charts.length, more: p.hasMore }));
  const chart = await call('hot chart 1', 'chartSongs', { chartId: '16', limit: 3 }, songs);
  if (chart.nextCursor) await call('hot chart 2', 'chartSongs', { chartId: '16', limit: 3, cursor: chart.nextCursor }, songs);
  const options = { query: '周杰伦', purpose: 'searchCards' };
  const cards = await call('search cards 128', 'singers', { ...options, offset: 0, limit: 128 }, singers);
  await call('search cards offset', 'singers', { ...options, offset: 2, limit: 3 }, singers);
  await call('search cards nonempty last page', 'singers', { ...options, offset: Math.max(0, cards.total - 2), limit: 5 }, singers);
  await call('search cards beyond end', 'singers', { ...options, offset: cards.total + 4, limit: 128 }, singers);
  await call('no singer wall', 'singers', { query: options.query, limit: 128 }, singers);
  await call('Jay Chou recordings by ID', 'singerSongs', { singerId: '336', limit: 3 }, songs);
  const search = await call('Sunny search 1', 'search', { text: '晴天', limit: 3 }, songs);
  if (search.nextCursor) await call('Sunny search 2', 'search', { text: '晴天', limit: 3, cursor: search.nextCursor }, songs);
  const sunny = await call('Sunny rights and verified pairing', 'trackDetails', { trackId: 'audio:228908' }, track);
  let backing;
  if (sunny.accompaniment?.playability === 'full') backing = await call('Sunny prepare selected accompaniment', 'prepare', { trackId: sunny.accompaniment.trackId }, qualities);
  await call('Sunny original lyrics', 'lyrics', { trackId: 'audio:228908' }, lyrics);
  await call('Sunny accompaniment lyrics', 'lyrics', { trackId: 'audio:51685512' }, lyrics);
  await call('Wind track details', 'trackDetails', { trackId: 'audio:82239887' }, track);
  const wind = await call('Wind prepare with FLAC support', 'prepare', { trackId: 'audio:82239887', supportedFormats: ['flac', 'mp3'] }, qualities, [200, 403, 404]);
  const highest = wind.candidates?.[0];
  const fallback = highest && await call('Wind prepare after quality exclusion', 'prepare', { trackId: 'audio:82239887', supportedFormats: ['flac', 'mp3'],
    excludedQualities: [highest.quality] }, qualities, [200, 403, 404]);
  await call('login channels', 'loginChannels', {}, p => ({ ids: p.channels.map(row => row.id) }));
  const qr = await call('login QR issued', 'loginStart', { channelId: 'bodian' }, p => ({ qrType: p.qr.type }));
  await call('login poll without mobile confirmation', 'loginPoll', { requestId: qr.requestId }, p => ({ state: p.state }));
  await Promise.all([['Sunny accompaniment', backing], ['Wind first quality', wind], ['Wind fallback', fallback]]
    .map(([label, data]) => decode(label, data?.candidates?.[0]?.urls[0])));
  console.log(JSON.stringify({ maxResponseBytes: Math.max(...report.map(row => row.bytes)) }));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
