'use strict';

const { createUpstream, noStream, cover } = require('./upstream.cjs');
const { HttpError, Pager, accepted, aligned, array, cacheCall, collectUnique, gatherSingers, singerPage, isAccompaniment, keepSong, markProgress,
  mergeCandidates, numericId, pageBatch, parseLrc, requiredText, requireId, rowsOf, sameVersion, snapshot, text,
  trackId, webUrl } = require('./contract.cjs');

const defaultPort = 18742;
const sourceId = 'org.wusing.mygo';
const channel = { id: 'bodian', title: '波点音乐 App 扫码' };
const filterText = value => text(value).normalize('NFKC').toLowerCase();

function artistIds(row) {
  const ids = array(row.artists).map(a => numericId(a.artistId ?? a.id)).filter(Boolean);
  return [...new Set(ids.length ? ids : [numericId(row.artistId)].filter(Boolean))].sort();
}

function videoReferences(row, recordingId, title, singer) {
  if (!recordingId) return [];
  const videos = new Map();
  for (const entry of [array(row.mvs), row.vid].flat()) {
    const id = numericId(entry?.vid ?? entry?.id ?? entry);
    if (!id || videos.has(id)) continue;
    const primary = id === numericId(row.vid);
    videos.set(id, { id: `bodian:mv:${id}`, trackId: `mv:${id}:${recordingId}`, mediaType: 'mv',
      title: text(entry?.name, 200) || title, singer, cover: cover(entry?.mvPic || (primary && row.mvPic)),
      durationSeconds: Math.max(0, Number(entry?.mvduration ?? (primary ? row.mvduration : 0)) || 0),
      playability: 'unknown', offline: false });
  }
  return [...videos.values()];
}

function recording(row) {
  const id = numericId(row.id) ?? numericId(row.rid) ?? numericId(row.musicRid);
  const locator = id ?? numericId(row.musicId) ?? /^audio:([1-9]\d{0,19})$/.exec(String(row.trackId ?? ''))?.[1];
  const names = array(row.artists).map(a => text(a.name)).filter(Boolean);
  const title = text(row.songName || row.name, 200);
  const singer = text(names.join('、') || row.artist, 160);
  return { id, locator, title, versionTitle: title, albumId: numericId(row.albumId), artistIds: artistIds(row),
    singer, album: text(row.album, 160), cover: cover(row.albumPic || row.albumPic120),
    language: text(row.language, 32), durationMs: Math.max(0, Number(row.duration) || 0) * 1000,
    relatedMvs: videoReferences(row, locator, title, singer), audios: array(row.audios), pay: row.payInfo,
    unavailable: Number(row.online) === 0 || Number(row.payInfo?.cannotOnlinePlay) === 1 };
}

function audio(track, rights, accompaniment, pending = !isAccompaniment(track.versionTitle)) {
  return { id: track.id ? `bodian:audio:${track.id}` : null, trackId: track.locator ? `audio:${track.locator}` : '',
    mediaType: 'audio', title: track.title, singer: track.singer, album: track.album, cover: track.cover, language: track.language,
    durationSeconds: Math.round(track.durationMs / 1000), playability: rights?.playability || (track.unavailable ? 'unavailable' : 'unknown'),
    offline: false, accompaniment: accompaniment ?? null, accompanimentPending: pending, relatedMvs: track.relatedMvs };
}

function card(row) {
  const singerId = numericId(row.artistId) ?? numericId(row.id);
  const name = text(row.name || row.artist, 160);
  return singerId && name ? { singerId, name, image: cover(row.pic || row.artistPic)?.slice(0, 750) } : null;
}

function createProvider(upstream = createUpstream()) {
  const pager = new Pager();
  const metadata = new Map();
  const lyricsCache = new Map();
  const rights = new Map();
  const pairs = new Map();
  const singerCache = new Map();
  const mvFees = new Map();
  const sessionKey = (session, id) => `${session.key}:${id}`;
  function cachedLyrics(key, load) {
    const pending = cacheCall(lyricsCache, key, load, 180_000);
    return pending.then(lines => {
      if (!lines.length && lyricsCache.get(key)?.value === pending) lyricsCache.delete(key);
      return lines;
    });
  }
  const lrc = id => cachedLyrics(id, async () => parseLrc(await upstream.lyrics(id)));
  const timedLrc = id => cachedLyrics(`timed:${id}`, async () => {
    const timed = await upstream.lyrics(id, true).catch(() => '');
    const lines = parseLrc(timed);
    return lines.length ? lines : lrc(id);
  });

  function detail(session, id) {
    return cacheCall(metadata, sessionKey(session, id), async () => {
      const wire = await upstream.get('service/music/info', { musicId: id }, session);
      const row = recording(wire ?? {});
      if (row.id !== id) throw new HttpError(404, '波点音乐未返回此曲目的详情');
      return row;
    });
  }

  function searchRaw(query, pn, rn, session, artists = false) {
    return upstream.get(artists ? 'search/artist/list' : 'search/music/list', { keyword: query, correct: 1, pn, rn }, session);
  }

  async function songsPage(method, input, session, params, load, options = {}) {
    return pager.page(session, method, params, input, 'songs', async (state, limit) => {
      if (state?.remainder.length || state?.more === false) return pageBatch(state, state.remainder, state.more);
      const first = options.first ?? 0;
      const { rn = Math.min(32, limit), pn = first, consumed = 0, seen, marks } = state ?? {};
      const response = await load(pn, rn);
      const raw = rowsOf(response, options.field ?? 'resultList');
      const total = Number(response.total);
      const period = text(response.pub, 100);
      if (state && options.chart && state.period !== period) throw new HttpError(409, '榜单期次已变更');
      const more = raw.length > 0 && ![false, 0].includes(response.hasMore) && ![false, 0].includes(response.more) &&
        !(options.chart && total > 0 && consumed + raw.length >= total);
      if (options.chart && response.pn != null && Number(response.pn) !== pn) throw new HttpError(503, '上游榜单页码未前进', { retryAfter: '2' });
      const nextMarks = options.chart ? undefined : markProgress(raw, marks);
      const rows = raw.map((wire, index) => {
        const track = recording(wire ?? {});
        const song = audio(track);
        if (options.chart) {
          const position = consumed + index + 1;
          song.rank = Number.isSafeInteger(wire?.rank) && wire.rank > 0 ? wire.rank : position;
          song.title ||= track.locator ? `曲目 ${track.locator}` : '未提供曲名';
          if (!track.locator) Object.assign(song, { trackId: `missing:${options.chart}:${position}`, playability: 'unavailable', accompanimentPending: false });
          return song;
        }
        if (!track.locator || !track.title) return null;
        if (params.language && track.language && params.language !== track.language) return null;
        if (params.title && filterText(track.title) !== filterText(params.title)) return null;
        if (params.singer && !track.singer.split('、').some(name => filterText(name) === filterText(params.singer))) return null;
        if (!keepSong(song, options.explicit)) return null;
        return song;
      });
      if (options.chart) return pageBatch({ rn, pn: pn + 1, consumed: consumed + raw.length, period }, rows, more);
      const unique = collectUnique(rows, seen);
      return pageBatch({ rn, pn: pn + 1, consumed: consumed + raw.length, period, seen: unique.seen, marks: nextMarks }, unique.items, more);
    }, { scope: options.chart ?? options.scope, validate: options.validate });
  }

  async function search(input, session, method) {
    const versions = method === 'versions';
    const query = requiredText(versions ? `${input.title ?? ''} ${input.singer ?? ''}` : input.text, '搜索关键词');
    const params = { query, language: text(input.language, 32), title: versions ? text(input.title) : '',
      singer: versions ? text(input.singer) : '', exact: input.exactTitle === true, singerOnly: input.singerOnly === true };
    if (params.exact) params.title ||= query;
    if (params.singerOnly) params.singer ||= query;
    return songsPage(method, input, session, params, (pn, rn) => searchRaw(query, pn, rn, session),
      { explicit: /伴奏|伴唱|instrumental|off[ -]?vocal/i.test(query) });
  }

  async function singers(input, session) {
    const query = text(input.query || input.text);
    if (input.purpose !== 'searchCards' || !query) return { singers: [], total: 0 };
    const items = await cacheCall(singerCache, sessionKey(session, query), () => gatherSingers(async pn => {
      const response = await searchRaw(query, pn, 100, session, true);
      const rows = rowsOf(response, 'resultList');
      return { rows, next: pn + 1, complete: response.more === false || response.hasMore === false };
    }, 0, card), 180_000, 72);
    return singerPage(items, input);
  }

  async function singerSongs(input, session) {
    let id = numericId(input.singerId);
    if (!id) {
      if (input.singerId) throw new HttpError(400, '无效歌手标识');
      const name = requiredText(input.name, '歌手名');
      const choices = (await singers({ purpose: 'searchCards', query: name, limit: 50 }, session)).singers.filter(singer => filterText(singer.name) === filterText(name));
      if (choices.length !== 1) return { songs: [], hasMore: false, nextCursor: null, ...(choices.length && { singerChoices: choices }) };
      id = choices[0].singerId;
    }
    return songsPage('singerSongs', input, session, { id }, (pn, rn) => upstream.get(`service/artist/music/${id}`, { pn, rn }, session), { first: 1, scope: id });
  }

  async function charts(input, session) {
    return pager.page(session, 'charts', {}, input, 'charts', async state => {
      if (state) return snapshot(state);
      const groups = await upstream.get('service/home/bangNew', null, session);
      if (!Array.isArray(groups)) throw new HttpError(502, '波点音乐未返回排行榜');
      const charts = groups.flatMap(group => array(group.bangList)).map(row => {
        const chartId = numericId(row.id);
        return chartId && { chartId, visibilityId: chartId, title: text(row.name, 200), cover: cover(row.pic), hot: /热歌榜/.test(row.name) };
      }).filter(Boolean);
      return snapshot(null, [...new Map(charts.map(row => [row.chartId, row])).values()]);
    });
  }

  function chartSongs(input, session) {
    const id = requireId(input.chartId, '榜单');
    const load = (pn, rn) => upstream.get(`service/bang/${id}/musics`, { pn, rn }, session);
    return songsPage('chartSongs', input, session, { id }, load, { first: 1, chart: id, field: 'musics',
      validate: async state => {
        const page = await load(1, 1);
        if (text(page.pub, 100) !== state.period) throw new HttpError(409, '榜单期次已变更，请从首页重试');
      } });
  }

  async function accompaniment(session, original) {
    if (!original.artistIds.length || !original.durationMs || isAccompaniment(original.versionTitle)) return null;
    const findMatches = (rows, drift) => [...new Map(rows.map(recording).filter(row => sameVersion(original, row, drift))
      .map(row => [row.id, row])).values()];
    let matches = [];
    if (original.albumId) {
      const result = await upstream.get(`service/album/music/${original.albumId}`, { pn: 1, rn: 100 }, session);
      matches = findMatches(rowsOf(result, 'resultList'), 4500);
    }
    if (!matches.length) {
      const query = `${original.title} ${original.singer} 伴奏`;
      const pages = await Promise.all([0, 1].map(pn => searchRaw(query, pn, 30, session)));
      matches = findMatches(pages.flatMap(page => rowsOf(page, 'resultList')), 1700);
    }
    if (!matches.length || matches.length > 8) return null;
    const [base, ...lines] = await Promise.all([original, ...matches].map(row => lrc(row.id)));
    const confirmed = matches.filter((candidate, index) => aligned(base, lines[index], original.durationMs));
    return confirmed.length === 1 ? confirmed[0] : null;
  }

  async function resolveMedia(session, track, input = {}) {
    const formats = [ 'flac', 'mp3' ].filter(format => accepted(input, format));
    if (!formats.length) return { candidates: [], playability: 'unknown' };
    const flacPossible = !track.audios.length || track.audios.some(item => item.format === 'flac');
    const tierCodes = [...(formats.includes('flac') && flacPossible ? [2000] : []), 20000, 320, 128];
    const outcomes = await Promise.allSettled(tierCodes.map(br => upstream.get('play/music/v2/audioUrl',
      { devId: session.device, musicId: track.id, br, freeSign: '' }, session)));
    let preview = 0;
    let denied = 0;
    let failure;
    let providerCode;
    const options = [];
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        const error = outcome.reason;
        if (noStream.has(Number(error.providerCode))) { denied++; providerCode ||= error.providerCode; }
        else if (error.status === 401) throw error;
        else failure ||= error;
        continue;
      }
      const row = outcome.value;
      if (noStream.has(Number(row?.respCode))) { denied++; providerCode ||= Number(row.respCode); continue; }
      if (row?.respCode !== undefined && Number(row.respCode) !== 200) continue;
      const urls = [...new Set([webUrl(row?.audioHttpsUrl), webUrl(row?.audioUrl)].filter(Boolean))];
      if (!urls.length || (row.musicId != null && numericId(row.musicId) !== track.id)) continue;
      const durationMs = Number(row.duration) * 1000;
      if (row.freeTrialInfo || row.isAudition === true || Number(row.audition) === 1 ||
          (durationMs > 0 && track.durationMs > 0 && track.durationMs - durationMs > 4000)) { preview++; continue; }
      if (!(durationMs > 0 && track.durationMs > 0) || Math.abs(track.durationMs - durationMs) > 4000) continue;
      const format = text(row.format, 20).toLowerCase();
      if (!['mp3', 'flac'].includes(format) || [true, 1, '1'].includes(row.encrypted)) continue;
      const bitrate = format === 'mp3' && Number(row.bitrate) > 0 && Number(row.bitrate) <= 640 ? Math.round(Number(row.bitrate)) : undefined;
      const quality = format === 'flac' ? 'lossless' : bitrate ? `${bitrate}k` : 'mp3';
      options.push({ quality, format, urls, offline: false, bitrate, durationSeconds: Math.round(durationMs / 1000) });
    }
    const candidates = mergeCandidates(input, options, (a, b) => Number(b.format === 'flac') - Number(a.format === 'flac') || (b.bitrate ?? 0) - (a.bitrate ?? 0));
    let playability = 'unknown';
    if (options.length) playability = 'full';
    else if (preview && preview + denied === outcomes.length) playability = 'previewOnly';
    else if (denied === outcomes.length) playability = 'unavailable';
    return { candidates, playability, providerCode, failure };
  }

  async function playability(session, track) {
    const key = sessionKey(session, track.id);
    return cacheCall(rights, key, async () => {
      const observed = await resolveMedia(session, track);
      if (observed.playability === 'unknown' && observed.failure) throw observed.failure;
      return { playability: observed.playability };
    }, 35_000).catch(error => ({ playability: 'unknown', error }));
  }

  function mvFee(id) {
    return cacheCall(mvFees, id, () => upstream.mvFee(id), 35_000);
  }

  async function checkedVideo(ref) {
    const { id } = trackId(ref.trackId);
    try { return { ...ref, playability: await mvFee(id) === 0 ? 'unknown' : 'unavailable' }; }
    catch { return ref; }
  }

  async function associatedVideo(session, id, recordingId) {
    const original = await detail(session, recordingId);
    const ref = original.relatedMvs.find(row => row.id === `bodian:mv:${id}`);
    if (!ref) throw new HttpError(404, '波点音乐未确认该录音与 MV 的关联');
    return ref;
  }

  async function trackDetails(input, session) {
    const { type, id, recordingId } = trackId(input.trackId);
    if (type === 'mv') return checkedVideo(await associatedVideo(session, id, recordingId));
    const original = await detail(session, id);
    const linked = Promise.all(original.relatedMvs.map(checkedVideo));
    const checked = playability(session, original);
    try {
      const partner = await cacheCall(pairs, sessionKey(session, id), () => accompaniment(session, original), 120_000);
      const [originalRights, partnerRights] = await Promise.all([checked, partner && playability(session, partner)]);
      if (originalRights.error?.status === 401 || partnerRights?.error?.status === 401) {
        throw (originalRights.error?.status === 401 ? originalRights.error : partnerRights.error);
      }
      if (originalRights.error && (!partnerRights || partnerRights.error) && !original.relatedMvs.length) throw originalRights.error;
      return { ...audio(original, originalRights, partner && audio(partner, partnerRights, null, false), !!partnerRights?.error || !!originalRights.error), relatedMvs: await linked };
    } catch (error) {
      const originalRights = await checked;
      if (error.status === 401 || originalRights.error?.status === 401 || (originalRights.error && !original.relatedMvs.length)) throw (originalRights.error?.status === 401 ? originalRights.error : error);
      return { ...audio(original, originalRights, null, true), relatedMvs: await linked };
    }
  }

  async function prepare(input, session) {
    const { type, id, recordingId } = trackId(input.trackId);
    if (type === 'mv') {
      const ref = await associatedVideo(session, id, recordingId);
      if (!accepted(input, 'mp4') || array(input.excludedQualities).includes('mp4')) throw new HttpError(404, '没有其它可用的波点 MV 档位');
      const fee = await mvFee(id);
      if (fee !== 0) throw new HttpError(403, `公开播放器未授权完整播放该 MV（权益类型 ${fee}）`);
      const candidate = await upstream.mvStream(recordingId, id, ref.durationSeconds);
      return { candidates: [candidate] };
    }
    const track = await detail(session, id);
    const result = await resolveMedia(session, track, input);
    if (result.candidates.length) return { candidates: result.candidates };
    if (result.failure) throw result.failure;
    if (result.playability === 'previewOnly' || result.playability === 'unavailable') {
      throw new HttpError(403, result.playability === 'previewOnly' ? '当前会话仅可试听' : '当前会话无法完整播放', { providerCode: result.providerCode });
    }
    throw new HttpError(404, '没有可用的波点音乐档位');
  }

  function lyrics(input, session) {
    const { type, id } = trackId(input.trackId);
    return pager.page(session, 'lyrics', { id, type }, input, 'lines', async state => snapshot(state, state || type === 'mv' ? [] : await timedLrc(id)), { scope: `${type}:${id}`, limit: 128, max: 512 });
  }

  const methods = { search: (input, session) => search(input, session, 'search'),
    versions: (input, session) => search(input, session, 'versions'), singers, singerSongs, charts, chartSongs, trackDetails, prepare, lyrics };
  return { sourceId, channel, loginStart: upstream.loginStart, loginPoll: upstream.loginPoll,
    call(method, input, session) {
      if (!Object.hasOwn(methods, method)) throw new HttpError(404, '此歌源不支持该入口');
      return methods[method](input, session);
    } };
}

module.exports = { createProvider, defaultPort };
