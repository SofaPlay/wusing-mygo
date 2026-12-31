'use strict';

const { createHash, randomBytes } = require('node:crypto');

const MAX_BODY = 128 * 1024;
const PAGE_BUDGET = MAX_BODY - 1024;
const token = () => randomBytes(32).toString('base64url');
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const array = value => Array.isArray(value) ? value : [];
const text = (value, max = 240) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
const rowsOf = (value, field) => {
  if (!Array.isArray(value?.[field])) throw new HttpError(502, '上游分页数据缺失');
  return value[field];
};

class HttpError extends Error {
  constructor(status, message, { providerCode, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.providerCode = providerCode;
    this.retryAfter = retryAfter;
  }
}

function webUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Provider supplied no usable web URL. */ }
  return undefined;
}

function numericId(value) {
  const id = String(value ?? '').match(/^(?:MUSIC_)?([1-9]\d{0,19})$/);
  return id?.[1];
}

function trackId(value) {
  if (/^missing:[1-9]\d*:[1-9]\d*$/.test(value)) throw new HttpError(404, '上游榜单条目没有可播放的曲目标识');
  const match = /^(audio|mv):([1-9]\d{0,19})(?::([1-9]\d{0,19}))?$/.exec(String(value ?? ''));
  if (!match || (match[1] === 'mv') !== !!match[3]) throw new HttpError(400, '无效媒体标识');
  return { type: match[1], id: match[2], recordingId: match[3] };
}

function requireId(value, name) {
  const id = numericId(value);
  if (!id) throw new HttpError(400, `无效${name}标识`);
  return id;
}

function requiredText(value, name, max = 240) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HttpError(400, `无效${name}`);
  return value.trim();
}

function accepted(input, format) {
  const allowed = array(input.supportedFormats);
  return !allowed.length || allowed.includes(format);
}

function excluded(input, candidate) {
  return array(input.excludedQualities).includes(candidate.quality);
}

function mergeCandidates(input, candidates, compare) {
  const output = new Map();
  for (const candidate of candidates.filter(Boolean).sort(compare)) {
    if (!accepted(input, candidate.format) || excluded(input, candidate)) continue;
    const key = `${candidate.quality}:${candidate.format}`;
    const first = output.get(key);
    if (!first) output.set(key, candidate);
    else if (first.offline === candidate.offline) first.urls = [...new Set([...first.urls, ...candidate.urls])].slice(0, 4);
  }
  return [...output.values()];
}

function pageRows(rows, limit, initialBytes = 0) {
  let size = initialBytes;
  let count = 0;
  while (count < rows.length && count < limit) {
    const next = bytes(rows[count]) + 1;
    if (size + next > PAGE_BUDGET) {
      if (!count) throw new HttpError(502, '单条上游数据超过响应预算');
      break;
    }
    size += next;
    count++;
  }
  return count;
}

class Pager {
  #pages = new Map();
  #starts = new Map();
  #queries = new Map();
  #ttl = 15 * 60_000;

  #prune() {
    const now = Date.now();
    for (const [key, page] of this.#pages) if (page.expires < now) this.#pages.delete(key);
    for (const [key, page] of this.#starts) if (page.expires < now) this.#starts.delete(key);
    for (const [key, query] of this.#queries) if (query.expires < now) this.#queries.delete(key);
  }

  async page(session, method, params, input, field, advance, options = {}) {
    this.#prune();
    const limit = Math.max(1, Math.min(options.max ?? 64, Number.isInteger(input.limit) ? input.limit : options.limit ?? 30));
    const scope = `${session.key}:${method}:${options.scope ?? ''}`;
    const digest = signature(params);
    const current = this.#queries.get(scope);
    const cursor = input.cursor;
    let page;
    if (cursor !== null && cursor !== undefined) {
      page = this.#pages.get(cursor);
      if (!page || page.scope !== scope || page.digest !== digest || page.generation !== current?.generation) {
        throw new HttpError(409, '分页已失效，请从第一页重试');
      }
      if (options.validate) {
        try { await options.validate(page.state); }
        catch (error) {
          if (error.status === 409 && this.#queries.get(scope) === current) this.#queries.delete(scope);
          throw error;
        }
      }
    } else {
      const key = `${scope}:${digest}:${limit}`;
      if (!current || current.digest !== digest || input.refresh === true) {
        this.#queries.set(scope, { digest, generation: token(), expires: Date.now() + this.#ttl });
      }
      const active = this.#queries.get(scope);
      page = this.#starts.get(key);
      if (page?.generation !== active.generation || (page.done && page.expires <= Date.now())) {
        page = { scope, digest, generation: active.generation, state: null, expires: Date.now() + 5000 };
        this.#starts.set(key, page);
        while (this.#starts.size > 2048) this.#starts.delete(this.#starts.keys().next().value);
      }
    }
    if (this.#queries.get(scope)?.generation !== page.generation) throw new HttpError(409, '分页查询已变更');
    if (!page.promise) {
      page.promise = (async () => {
        const result = await advance(page.state, limit);
        const count = pageRows(result.rows, limit);
        const remainder = result.rows.slice(count);
        const more = remainder.length > 0 || result.more;
        if (this.#queries.get(scope)?.generation !== page.generation) throw new HttpError(409, '分页查询已变更');
        let nextCursor = null;
        if (more) {
          nextCursor = token();
          this.#pages.set(nextCursor, { scope, digest, generation: page.generation,
            state: { ...result.state, remainder }, expires: Date.now() + this.#ttl });
          while (this.#pages.size > 3072) this.#pages.delete(this.#pages.keys().next().value);
        }
        const body = { [field]: result.rows.slice(0, count), hasMore: more, nextCursor };
        if (result.extra) Object.assign(body, result.extra);
        page.done = true;
        return body;
      })().catch(error => {
        delete page.promise;
        throw error;
      });
    }
    return page.promise;
  }
}

function collectUnique(rows, previouslySeen = []) {
  const seen = new Set(previouslySeen);
  const items = [];
  for (const row of rows.filter(Boolean)) {
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    items.push(row);
  }
  return { items, seen: [...seen] };
}

function markProgress(raw, previous = [], done = false) {
  if (!raw.length) return previous;
  const mark = signature(raw.map(row => numericId(row.id ?? row.rid ?? row.artistId) ?? row));
  if (previous.includes(mark) && !done) throw new HttpError(503, '上游分页未前进，请重试', { retryAfter: '2' });
  return [...previous, mark].slice(-32);
}

function pageBatch(state, rows, more, extra) {
  return { state: { ...state, more }, rows, more, extra };
}

function snapshot(state, rows) {
  return pageBatch({}, state ? state.remainder : rows, false);
}

async function gatherSingers(fetchPage, start, map) {
  const unique = new Map();
  let position = start;
  let marks;
  for (let index = 0; index < 48; index++) {
    const { rows, complete, next } = await fetchPage(position);
    marks = markProgress(rows, marks);
    for (const row of rows) {
      const singer = map(row);
      if (singer && !unique.has(singer.singerId)) unique.set(singer.singerId, singer);
    }
    if (!rows.length || complete) return [...unique.values()];
    position = next;
  }
  throw new HttpError(503, '暂无法确认完整歌手列表，请重试', { retryAfter: '2' });
}

function singerPage(items, input) {
  const offset = Number.isInteger(input.offset) ? Math.max(0, input.offset) : 0;
  const limit = Number.isInteger(input.limit) ? Math.min(128, Math.max(0, input.limit)) : 30;
  const singers = items.slice(offset, offset + limit);
  const result = { singers, total: items.length };
  if (bytes(result) <= PAGE_BUDGET) return result;
  return { singers: singers.map(({ image, ...identity }) => identity), total: items.length };
}

function instrumentalNotice(value) {
  return /^(?:(?:此歌曲|本歌曲|此曲|本曲)(?:为|是))?(?:没有填词的)?纯音乐[，,。！\s]*(?:请(?:您)?欣赏)?[。！!~～\s]*$/.test(value.trim());
}

function lrcxWords(value, tags, startMs, text) {
  const words = [];
  let previous = Math.max(0, startMs);
  for (const [index, tag] of tags.entries()) {
    const segment = value.slice(tag.index + tag[0].length, tags[index + 1]?.index);
    const left = Number(tag[1]);
    const right = Number(tag[2]);
    // Kuwo LRCX stores 2 × relative start ± 8 × duration in each tag.
    const start = Math.max(0, startMs + Math.round((left + right) / 4));
    const durationMs = Math.round((left - right) / 16);
    if (start < previous || durationMs < 0 || !Number.isSafeInteger(start + durationMs) ||
      start + durationMs > 0x7fffffff) return;
    if (segment) words.push({ startMs: start, durationMs, text: segment });
    previous = start;
  }
  if (words.length && words.map(word => word.text).join('') === text) return words;
}

function parseLrc(value) {
  const lines = [];
  const source = String(value ?? '');
  const offset = Number(/\[offset:([+-]?\d+)\]/i.exec(source)?.[1] ?? 0);
  for (const line of source.split(/\r?\n/)) {
    const tags = [...line.matchAll(/\[(\d{1,4}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const last = tags.at(-1);
    const body = line.slice(last.index + last[0].length).trim();
    const wordTags = [...body.matchAll(/<(-?\d+),(-?\d+)>/g)];
    const lyric = body.replace(/<-?\d+,-?\d+>/g, '').trim();
    if (!lyric || lyric.length > 1024 || instrumentalNotice(lyric)) continue;
    for (const tag of tags) {
      const time = (Number(tag[1]) * 60 + Number(tag[2])) * 1000 + Number((tag[3] ?? '').padEnd(3, '0')) + offset;
      const words = wordTags[0]?.index === 0 ? lrcxWords(body, wordTags, time, lyric) : undefined;
      lines.push({ startMs: Math.max(0, time), text: lyric, ...(words && { words }) });
    }
  }
  return lines.sort((a, b) => a.startMs - b.startMs);
}

function aligned(left, right, durationMs) {
  function unique(lines) {
    const byText = new Map();
    for (const row of lines) {
      const key = row.text.normalize('NFKC').replace(/[\p{P}\p{Z}]/gu, '').toLowerCase();
      if (key.length < 3) continue;
      byText.set(key, byText.has(key) ? null : row.startMs);
    }
    return byText;
  }
  const a = unique(left);
  const b = unique(right);
  const pairs = [...a].filter(([key, time]) => time !== null && b.get(key) != null).sort((x, y) => x[1] - y[1]);
  return pairs.length >= 5 && pairs[0][1] <= durationMs * .42 && pairs.at(-1)[1] >= durationMs * .60 &&
    pairs.at(-1)[1] - pairs[0][1] >= durationMs * .40 && pairs.every(([key, time]) => Math.abs(time - b.get(key)) <= 750);
}

const accompanimentTag = /(?:\s|[（(\[【《【-])*(?:(?:KTV\s*版|官方版?|原版|纯音乐版)?\s*(?:伴奏|伴唱|instrumental|off[ -]?vocal|karaoke))\s*[）)\]】》]*\s*$/i;
const differentVersion = /acoustic|\blive\b|\bdj\b|现场|演唱会|翻唱|升调|降调|片段|串烧|纯净版|remix/i;
const baseTitle = value => text(value).replace(accompanimentTag, '').normalize('NFKC').trim().toLowerCase();
const isAccompaniment = value => accompanimentTag.test(text(value));

function sameVersion(original, candidate, maxDriftMs) {
  return candidate.id && candidate.id !== original.id && isAccompaniment(candidate.versionTitle) &&
    !differentVersion.test(original.versionTitle) && !differentVersion.test(candidate.versionTitle) &&
    baseTitle(original.versionTitle) === baseTitle(candidate.versionTitle) && original.artistIds.length > 0 &&
    JSON.stringify(original.artistIds) === JSON.stringify(candidate.artistIds) && original.durationMs > 0 &&
    candidate.durationMs > 0 && Math.abs(original.durationMs - candidate.durationMs) <= maxDriftMs &&
    !(original.albumId && candidate.albumId && original.albumId !== candidate.albumId);
}

function keepSong(track, explicitAccompaniment = false) {
  if (!track) return false;
  if (!explicitAccompaniment && isAccompaniment(track.version || track.title)) return false;
  return !['unavailable', 'previewOnly'].includes(track.playability) || track.accompanimentPending ||
    ['full', 'unknown'].includes(track.accompaniment?.playability) || track.relatedMvs?.length > 0;
}

function cacheCall(cache, key, fn, ttl = 60_000, max = 800) {
  const prior = cache.get(key);
  if (prior?.expires > Date.now()) return prior.value;
  const value = Promise.resolve().then(fn).catch(error => {
    if (cache.get(key)?.value === value) cache.delete(key);
    throw error;
  });
  cache.set(key, { value, expires: Date.now() + ttl });
  while (cache.size > max) cache.delete(cache.keys().next().value);
  return value;
}

module.exports = { MAX_BODY, HttpError, Pager, accepted, aligned, array, cacheCall, collectUnique, gatherSingers, singerPage, isAccompaniment,
  instrumentalNotice, keepSong, markProgress, mergeCandidates, numericId, pageBatch, parseLrc, requireId, requiredText, rowsOf,
  sameVersion, signature, snapshot, text, token, trackId, webUrl };
