/* Shared by the four standalone signed TV packages. Rhino is synchronous. */
function text(value, limit) {
  return String(value == null ? '' : value)
    .trim()
    .slice(0, limit || 200);
}
function array(value) {
  return Array.isArray(value) ? value : [];
}
function numberId(value) {
  return /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : '';
}
function fail(status, message, userMessage) {
  var error = new Error(message);
  error.httpError = status;
  error.userMessage = userMessage;
  throw error;
}
function parameters(values) {
  return Object.keys(values || {})
    .filter(function (key) {
      return values[key] != null;
    })
    .map(function (key) {
      return encodeURIComponent(key) + '=' + encodeURIComponent(values[key]);
    })
    .join('&');
}
function request(api, url, params, options) {
  options = options || {};
  var query = parameters(params);
  var input = {
    url: url + (query ? '?' + query : ''),
    httpsOnly: url.indexOf('https://') === 0,
    headers: options.headers || {},
    followRedirects: false,
    reportTransientErrors: true
  };
  if (options.maxBytes) input.maxResponseBytes = options.maxBytes;
  if (options.body) {
    input.method = 'POST';
    input.bodyFormat = 'json';
    input.body = JSON.stringify(options.body);
  }
  var reply = JSON.parse(api.request(JSON.stringify(input)));
  if (reply.transientError) {
    var error = new Error('上游连接中断');
    error.transientError = true;
    throw error;
  }
  if (reply.status !== 200) {
    var http = new Error('上游返回 HTTP ' + reply.status);
    http.httpError = reply.status >= 400 && reply.status < 600 ? reply.status : 502;
    http.retryAfter = reply.retryAfter;
    throw http;
  }
  return reply;
}
function json(api, url, params, options) {
  return JSON.parse(request(api, url, params, options).body);
}
function guarded(operation) {
  try {
    return operation();
  } catch (e) {
    if (e.transientError) return { transientError: true };
    if (e.httpError) return { httpError: e.httpError, retryAfter: e.retryAfter, message: text(e.message), userMessage: e.userMessage };
    throw e;
  }
}
function web(value) {
  return typeof value === 'string' &&
    /^https?:\/\/[a-z0-9.-]+(?::\d+)?\//i.test(value) &&
    value.length <= 2048
    ? value
    : undefined;
}
function unique(rows, key) {
  var seen = {};
  return rows.filter(function (row) {
    if (!row) return false;
    var id = row[key];
    if (!id) return true;
    if (seen['_' + id]) return false;
    seen['_' + id] = true;
    return true;
  });
}
function names(list) {
  return array(list)
    .map(function (item) {
      return item.name;
    })
    .filter(Boolean)
    .join('、');
}
function cursor(input) {
  if (input.cursor == null) return [0, 0];
  var m = /^(\d{1,7}):(\d{1,4})(?::([A-Za-z0-9_.%~-]{1,180}))?$/.exec(input.cursor);
  if (!m) fail(400, '无效分页位置');
  return [Number(m[1]), Number(m[2]), m[3] || ''];
}
function windowPage(rows, offset, limit, key) {
  var result = { total: rows.length };
  result[key] = rows.slice(offset, offset + limit);
  return result;
}
function page(input, key, load) {
  var pos = cursor(input),
    limit = Math.max(1, Math.min(Number(input.limit) || 20, 128));
  var upstream = load(pos[0]),
    rows = upstream.rows,
    end = pos[1] + limit;
  var next = end < rows.length ? pos[0] + ':' + end : upstream.more ? pos[0] + 1 + ':0' : null;
  var period = upstream.period ? encodeURIComponent(text(upstream.period, 40)) : '';
  if (pos[2] && period !== pos[2]) fail(409, '榜单期次已更新，请重新打开');
  if (next && period) next += ':' + period;
  var result = { hasMore: next !== null, nextCursor: next };
  result[key] = rows.slice(pos[1], end);
  return result;
}
function singerWindow(input, batchSize, load) {
  var start = Math.max(0, Number(input.offset) || 0),
    limit = Math.max(0, Math.min(Number(input.limit) || 0, 128));
  var pos = Math.floor(start / batchSize),
    skip = start % batchSize,
    batch = load(pos),
    total = batch.total;
  if (start >= total) return { singers: [], total: total };
  var rows = batch.rows.slice(skip, skip + limit);
  while (rows.length < Math.min(limit, total - start)) {
    batch = load(++pos);
    if (!batch.rows.length) fail(502, '歌手目录返回不完整');
    rows = rows.concat(batch.rows.slice(0, limit - rows.length));
  }
  return { singers: rows, total: total };
}
function track(kind, id, locator, title, singer) {
  return {
    id: id ? source.namespace + ':' + kind + ':' + id : null,
    trackId: locator,
    mediaType: kind,
    title: text(title),
    singer: text(singer, 160),
    playability: 'unknown',
    offline: false
  };
}
function trackPage(method, input, api) {
  return guarded(function () {
    return page(input, 'songs', function (p) {
      var raw = source.records(method, input, p, api),
        rows = [];
      raw.rows.forEach(function (item, i) {
        var t = source.map(item);
        if (!t || !t.title) return;
        var title = text(t.matchingTitle || t.title).toLowerCase(),
          singer = t.singer.toLowerCase();
        if (input.exactTitle && title !== text(input.text).toLowerCase()) return;
        if (input.singerOnly && singer.indexOf(text(input.text).toLowerCase()) < 0) return;
        if (input.language && t.language && input.language !== t.language) return;
        if (method === 'chartSongs') t.rank = raw.start + i + 1;
        rows.push(t);
        if (method === 'search' || method === 'versions') rows = rows.concat(array(t.relatedMvs));
      });
      return {
        rows: method === 'chartSongs' ? rows : unique(rows, 'trackId'),
        more: raw.more,
        period: raw.period
      };
    });
  });
}
function search(i, a) {
  return trackPage('search', i, a);
}
function versions(i, a) {
  return trackPage('versions', i, a);
}
function singerSongs(i, a) {
  return guarded(function () {
    if (!i.singerId) {
      var matched = source
        .singers({ purpose: 'searchCards', query: i.name, offset: 0, limit: 20 }, a)
        .singers.filter(function (row) {
          return row.name === i.name;
        });
      if (matched.length !== 1)
        return { songs: [], singerChoices: matched, nextCursor: null, hasMore: false };
      i.singerId = matched[0].singerId;
    }
    return trackPage('singerSongs', i, a);
  });
}
function chartSongs(i, a) {
  return trackPage('chartSongs', i, a);
}
function singers(i, a) {
  return guarded(function () {
    return source.singers(i, a);
  });
}
function charts(i, a) {
  return guarded(function () {
    return page(i, 'charts', function () {
      return { rows: source.charts(a), more: false };
    });
  });
}
function trackDetails(i, a) {
  return guarded(function () {
    return source.details(i.trackId, a, i);
  });
}
function lyrics(i, a) {
  return guarded(function () {
    if (source.lyricPage) return source.lyricPage(i, a);
    return { lines: i.cursor ? [] : source.lyrics(i.trackId, a), nextCursor: null };
  });
}
function prepare(i, a) {
  return guarded(function () {
    var accepted = array(i.supportedFormats),
      excluded = array(i.excludedQualities);
    var rows = source.media(i.trackId, a, i).filter(function (c) {
      return (
        c &&
        c.urls.length &&
        (!accepted.length || accepted.indexOf(c.format) >= 0) &&
        excluded.indexOf(c.quality) < 0
      );
    });
    if (!rows.length) fail(403, '当前账号或游客未获此媒体的完整播放地址');
    return { candidates: unique(rows, 'quality') };
  });
}
function candidate(quality, format, urls) {
  return {
    quality: String(quality),
    format: String(format).toLowerCase(),
    urls: array(urls).map(web).filter(Boolean).slice(0, 8),
    offline: false
  };
}
var backingSuffix =
  /\s*[(（\[【-]?\s*(?:KTV\s*版|官方版?|原版)?\s*(?:伴奏|伴唱|instrumental|off[ -]?vocal|karaoke)\s*[)）\]】]?\s*$/i;
function setBackingCandidates(track, rows, api, input) {
  if (input.accompanimentMode === 'candidates') {
    track.accompanimentCandidates = unique(rows.filter(function (row) {
      return row && row.trackId !== track.trackId && row.artistIds && row.artistIds === track.artistIds &&
        /伴奏|伴唱|instrumental|karaoke|off[ -]?vocal/i.test(row.title + ' ' + (row.version || ''));
    }), 'trackId').slice(0, 24);
  } else {
    track.accompaniment = paired(track, rows, api);
  }
}
function paired(original, choices, api) {
  if (!original.artistIds || !original.durationSeconds || backingSuffix.test(original.title)) return null;
  var variants = /acoustic|\blive\b|\bdj\b|现场|演唱会|翻唱|升调|降调|片段|串烧|remix/i;
  var matches = unique(
    choices.filter(function (row) {
      return (
        row &&
        original.trackId !== row.trackId &&
        backingSuffix.test(row.title) &&
        !variants.test(original.title + row.title) &&
        original.artistIds === row.artistIds &&
        row.title.replace(backingSuffix, '').toLowerCase() === original.title.toLowerCase() &&
        Math.abs(row.durationSeconds - original.durationSeconds) <= 2
      );
    }),
    'trackId'
  );
  if (matches.length !== 1) return null;
  function times(lines) {
    var result = {};
    lines.forEach(function (line) {
      var k = '_' + line.text.replace(/[\s，。！？、,.!?]/g, '').toLowerCase();
      if (k.length >= 4) result[k] = Object.prototype.hasOwnProperty.call(result, k) ? -1 : line.startMs;
    });
    return result;
  }
  var left = times(source.lyrics(original.trackId, api)),
    right = times(source.lyrics(matches[0].trackId, api));
  var shared = Object.keys(left).filter(function (k) {
    return left[k] >= 0 && right[k] >= 0;
  });
  var stamps = shared
    .map(function (k) {
      return left[k];
    })
    .sort(function (a, b) {
      return a - b;
    });
  var duration = original.durationSeconds * 1000;
  return shared.length >= 5 &&
    stamps[0] <= duration * 0.42 &&
    stamps[stamps.length - 1] >= duration * 0.6 &&
    stamps[stamps.length - 1] - stamps[0] >= duration * 0.4 &&
    shared.every(function (k) {
      return Math.abs(left[k] - right[k]) <= 750;
    })
    ? matches[0]
    : null;
}
function lrc(raw, api, encoding) {
  if (api && typeof api.parseLrc === 'function') return api.parseLrc(String(raw || ''), encoding || 'utf8');
  if (encoding === 'base64') raw = fromBase64(raw);
  var lines = [];
  String(raw || '')
    .split(/\r?\n/)
    .forEach(function (line) {
      var words = text(line.replace(/^(?:\[\d+:\d+(?:[.:]\d+)?\])+/, ''), 512),
        match;
      var times = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
      while (words && (match = times.exec(line)) && lines.length < 1500)
        lines.push({
          startMs:
            (Number(match[1]) * 60 + Number(match[2])) * 1000 +
            Number(((match[3] || '') + '000').slice(0, 3)),
          text: words
        });
    });
  return lines.sort(function (a, b) {
    return a.startMs - b.startMs;
  });
}
var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function fromBase64(value) {
  var encoded = String(value || '').replace(/[^A-Za-z0-9+/]/g, '');
  if (encoded.length % 4 === 1) encoded = encoded.slice(0, -1);
  if (!encoded) return '';
  var digits = {}, escaped = [], hex = '0123456789abcdef';
  for (var i = 0; i < alphabet.length; i++) digits[alphabet[i]] = i;
  for (var j = 0; j < 256; j++) escaped[j] = '%' + hex[j >> 4] + hex[j & 15];

  // Decode three bytes at a time to keep lyrics within Rhino's instruction budget.
  var bytes = encoded.replace(/(.)(.)(.?)(.?)/g, function (_, first, second, third, fourth) {
    var block = (digits[first] << 18) | (digits[second] << 12) | (digits[third] << 6) | digits[fourth];
    var high = escaped[block >> 16];
    if (!third) return high;
    var middle = escaped[(block >> 8) & 255];
    return fourth ? high + middle + escaped[block & 255] : high + middle;
  });
  try {
    return decodeURIComponent(bytes);
  } catch (e) {
    return '';
  }
}
function toBase64Ascii(raw) {
  var out = '',
    i;
  for (i = 0; i < raw.length; i += 3) {
    var n = (raw.charCodeAt(i) << 16) | ((raw.charCodeAt(i + 1) || 0) << 8) | (raw.charCodeAt(i + 2) || 0);
    out +=
      alphabet[n >>> 18] +
      alphabet[(n >>> 12) & 63] +
      (i + 1 < raw.length ? alphabet[(n >>> 6) & 63] : '=') +
      (i + 2 < raw.length ? alphabet[n & 63] : '=');
  }
  return out;
}
function readState(api) {
  var state;
  try {
    state = JSON.parse(api.getSession() || 'null');
  } catch (ignored) {}
  return state && state.source === source.namespace ? state : { source: source.namespace };
}
function device(api) {
  var value = api.get('directDevice');
  if (!value) {
    value =
      Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
    api.set('directDevice', value);
  }
  return value;
}
function accountButton(action, label) {
  return { type: 'button', key: action, action: action, text: label };
}
function loginQr(method, value) {
  var caption = method + (/[A-Za-z0-9]$/.test(method) ? ' 扫码' : '扫码');
  return { type: 'qr', text: caption, caption: caption, value: value };
}
function accountName(value) {
  return typeof value === 'string' ? text(value.replace(/[\x00-\x1f\x7f-\x9f]/g, ''), 48) : '';
}
function getAccount(input, api) {
  var auth = readState(api).auth;
  if (!auth) return { account: null };
  var name = accountName(auth.name);
  if (!name && source.lookupAccountName) {
    try { name = source.lookupAccountName(api, auth); }
    catch (error) { if (error.httpError === 401) return { account: null }; }
  }
  return { account: { name: name } };
}
function settings(i, api) {
  if (source.accountSettings) return source.accountSettings(i, api);
  var state = readState(api),
    event = i.event || '',
    feedback = '',
    outcome, pollAction, closeAction = '',
    changed = false;
  if (state.pending && state.pending.until <= Date.now()) {
    delete state.pending;
    changed = true;
    feedback = '二维码已过期，请重新生成';
  }
  try {
    if (event === 'start' && source.start && !state.pending) {
      var pending = source.start(api);
      pending.until = Date.now() + 120000;
      pending.attempt = Math.random().toString(36).slice(2, 14);
      state.pending = pending;
      changed = true;
    } else if (state.pending && event === 'poll-' + state.pending.attempt) {
      var polled = source.poll(api, state.pending);
      if (polled.auth) {
        state.auth = polled.auth;
        delete state.pending;
        feedback = '已登录';
      } else if (polled.expired) {
        delete state.pending;
        feedback = '二维码已过期，请重新生成';
      }
      changed = true;
    } else if (state.pending && event === 'cancel-' + state.pending.attempt) {
      delete state.pending;
      changed = true;
      if (!i.closing) feedback = '已取消扫码';
    } else if (state.auth && !state.pending && event === 'logout') {
      delete state.auth;
      delete state.pending;
      changed = true;
      feedback = '本机已退出账号';
    }
  } catch (err) {
    outcome = { status: 'failed', message: text(err.httpError ? err.message : '暂时无法联系平台，请重试') };
  }
  if (changed) {
    var next = state.auth || state.pending ? JSON.stringify(state) : null;
    if (api.getSession() !== next) api.setSession(next);
  }
  var controls = [], method = source.name + ' App';
  if (state.pending) {
    controls.push(loginQr(method, state.pending.url));
    if (outcome) controls.push({ type: 'label', text: outcome.message });
    pollAction = 'poll-' + state.pending.attempt;
    controls.push(accountButton(pollAction, '检查扫码结果'));
    closeAction = 'cancel-' + state.pending.attempt;
    controls.push(accountButton(closeAction, '取消扫码'));
  } else {
    var name = state.auth && accountName(state.auth.name);
    controls.push({ type: 'label', text: state.auth ? (name ? '已登录 · ' + name : '已登录') : '游客 · 未登录' });
    if (state.auth && source.signedInNotice) controls.push({ type: 'label', text: source.signedInNotice });
    if (source.start) controls.push(accountButton('start', method + (state.auth ? '扫码换号' : '扫码')));
    else controls.push({ type: 'label', text: source.accountNotice });
    if (state.auth) controls.push(accountButton('logout', '退出登录'));
  }
  if (outcome && !state.pending) feedback = outcome.message;
  if (feedback) controls.push({ type: 'label', text: feedback });
  var result = { type: 'column', children: controls };
  if (pollAction) result.pollAction = pollAction;
  else if (!event && !state.auth && source.start) result.openAction = 'start';
  if (source.start) result.closeAction = closeAction;
  if (outcome) result.actionResult = outcome;
  return result;
}

function bd(api, route, params, body, large) {
  var state = readState(api),
    headers = { plat: 'android', ver: '1.1.0', channel: 'WuSing', devid: device(api) };
  if (state.auth && route.indexOf('ucenter/') !== 0) {
    headers.uid = state.auth.uid;
    headers.token = state.auth.token;
  }
  return bdData(json(api, 'https://bd-api.kuwo.cn/api/' + route, params, {
    headers: headers,
    body: body,
    maxBytes: large ? 512 * 1024 : null
  }));
}
function bdData(wire) {
  if (wire.code === 200) return wire.data;
  var code = Number(wire.code),
    error = new Error('波点音乐返回 ' + code);
  error.providerCode = code;
  error.httpError = code === 429 ? 429 : code === -101 || code === 11012 ? 401 :
    [20012, 20018, 20019].indexOf(code) >= 0 ? 403 : 502;
  if (code === 20012) error.userMessage = '波点音乐当前渠道已下线该录音';
  throw error;
}
function bdDesktop(api, route, params, options) {
  options = options || {};
  var auth = !options.catalogOnly && readState(api).auth,
    headers = { plat: 'win', ver: '1.1.7', channel: 'W1', devid: device(api) };
  if (auth) {
    headers.uid = auth.uid;
    headers.token = auth.token;
  }
  params.uid = auth ? auth.uid : '-1';
  params.token = auth ? auth.token : '';
  if (options.signed) {
    params.timestamp = Date.now();
    var chars = parameters(params).replace(/[^a-z0-9]/gi, '').split('').sort().join('');
    params.sign = api.md5('kuwotest' + chars + '/api/' + route);
  }
  return bdData(json(api, 'https://bd-api.kuwo.cn/api/' + route, params, { headers: headers }));
}
function bdAuditionSeconds(api, id) {
  try {
    var right = bdDesktop(api, 'play/music/v2/checkRight', { musicId: id, freeSign: '' }, { signed: true }),
      clip = right.audition,
      seconds = clip && Number(clip.end) - Number(clip.start);
    if (clip && numberId(clip.id) === id && isFinite(seconds) && seconds > 0 && (web(clip.https) || web(clip.url))) {
      return Math.round(seconds);
    }
  } catch (ignored) {
    // Keep the full-playback entitlement error if the optional audition check fails.
  }
  return 0;
}
function bdSong(r) {
  var id = numberId(r.id || r.rid || r.musicId);
  if (!id) return null;
  var t = track('audio', id, 'audio:' + id, r.songName || r.name, names(r.artists) || r.artist);
  t.artistIds =
    array(r.artists)
      .map(function (v) {
        return v.artistId || v.id;
      })
      .sort()
      .join(',') || numberId(r.artistId);
  t.album = text(r.album, 160);
  t.albumId = numberId(r.albumId);
  t.cover = web(r.albumPic || r.albumPic120);
  t.language = text(r.language, 32);
  t.durationSeconds = Number(r.duration) || 0;
  t.relatedMvs = [];
  array(r.mvs)
    .concat(r.vid || [])
    .forEach(function (v) {
      var vid = numberId(v.vid || v.id || v);
      if (!vid) return;
      var mv = track('mv', vid, 'mv:' + vid + ':' + id, v.name || t.title, t.singer);
      mv.durationSeconds = Number(v.mvduration || r.mvduration) || 0;
      mv.cover = web(v.mvPic || r.mvPic);
      t.relatedMvs.push(mv);
    });
  t.relatedMvs = unique(t.relatedMvs, 'id');
  t.accompanimentPending = !backingSuffix.test(t.title);
  if (Number(r.online) === 0 || Number((r.payInfo || {}).cannotOnlinePlay) === 1)
    t.playability = 'unavailable';
  return t;
}
function bdInfo(api, id, forVideo) {
  var route = 'service/music/info', params = { musicId: id }, r, desktop = false;
  try {
    r = bd(api, route, params);
  } catch (error) {
    if (error.providerCode !== 20012) throw error;
    // The desktop service may still list the recording and report its current rights.
    r = bdDesktop(api, route, params, { catalogOnly: forVideo });
    desktop = true;
  }
  if (!r || numberId(r.id) !== id) fail(404, '录音已下架');
  return { record: r, desktop: desktop };
}
function bdSearch(api, query, p, n) {
  return bd(api, 'search/music/list', { keyword: query, correct: 1, pn: p, rn: n });
}
function bdParts(id) {
  var m = /^(?:audio:([1-9]\d{0,17})|mv:([1-9]\d{0,17}):([1-9]\d{0,17}))$/.exec(id);
  if (!m) fail(400, '无效的波点媒体编号');
  return m;
}

// The public player publishes Nuxt data literals. Only read its VideoInfo object and literal aliases.
function bdVideoInfo(html) {
  var script = /<script\b[^>]*>\s*window\.__NUXT__\s*=\s*([\s\S]*?)<\/script>/i.exec(html),
    invalid = function () {
      fail(502, '公开播放器的视频数据格式已变化');
    };
  if (!script || script[1].length > 96000) invalid();
  var s = script[1],
    start = /^\(function\(([\w,]*)\)\{return /.exec(s),
    end = /\}\(([^()]*)\)\);?\s*$/.exec(s),
    index = s.indexOf('VideoInfo:{');
  if (!start || !end || index < 0) invalid();
  var args = JSON.parse('[' + end[1] + ']'),
    aliases = Object.create(null);
  start[1].split(',').forEach(function (name, i) {
    aliases[name] = args[i];
  });
  index += 10;
  function stringLiteral() {
    var pos = index++;
    while (index < s.length) {
      var c = s.charAt(index++);
      if (c === '\\') index++;
      else if (c === '"') return JSON.parse(s.slice(pos, index));
    }
    invalid();
  }
  function atom() {
    var m = /^[\w$.-]+/.exec(s.slice(index));
    if (!m) invalid();
    index += m[0].length;
    return m[0];
  }
  function value(depth) {
    if (depth > 12 || index >= s.length) invalid();
    var c = s.charAt(index);
    if (c === '"') return stringLiteral();
    if (c === '{' || c === '[') {
      var obj = c === '{',
        result = obj ? Object.create(null) : [],
        close = obj ? '}' : ']';
      index++;
      while (s.charAt(index) !== close) {
        if (obj) {
          var key = s.charAt(index) === '"' ? stringLiteral() : atom();
          if (s.charAt(index++) !== ':') invalid();
          result[key] = value(depth + 1);
        } else result.push(value(depth + 1));
        if (s.charAt(index) !== ',') break;
        index++;
      }
      if (s.charAt(index++) !== close) invalid();
      return result;
    }
    var name = atom();
    if (Object.prototype.hasOwnProperty.call(aliases, name)) return aliases[name];
    if (/^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(name)) return JSON.parse(name);
    invalid();
  }
  return value(0);
}
function bdVideo(api, vid, rid) {
  var recording = bdSong(bdInfo(api, rid, true).record),
    expected = recording.relatedMvs.filter(function (mv) {
      return mv.trackId === 'mv:' + vid + ':' + rid;
    })[0];
  if (!expected) fail(404, '波点未列出此关联视频');
  var rights = json(api, 'https://m.kuwo.cn/newh5app/wapi/openapi/v1/www/video/payType', { vid: vid });
  if (rights.code !== 200 || String((rights.data || {}).feeType) !== '0') fail(403, '公开播放器未授权此 MV');
  var info = bdVideoInfo(request(api, 'https://m.kuwo.cn/newh5app/mvplay/7/' + rid).body),
    pay = info.mv_pay_info || {};
  if (numberId(info.id) !== rid || numberId(pay.vid) !== vid || String(info.source) !== '7')
    fail(404, '平台返回了其他视频');
  if (
    String(info.mv_is_offline) !== '0' ||
    (info.disable != null && String(info.disable) !== '0') ||
    String(pay.fee_type) !== '0' ||
    String(pay.play) !== '0' ||
    info.freeTrialInfo ||
    Number(info.isAudition) === 1 ||
    !(+info.duration > 0) ||
    expected.durationSeconds - +info.duration > 4
  )
    return [];
  return web(info.url) && /\.mp4(?:$|\?)/i.test(info.url) ? [candidate('mp4', 'mp4', [info.url])] : [];
}
function bdLyricContent(api, rid, timed) {
  var r = json(api, 'https://mlyric.kuwo.cn/mobi.s', {
    f: 'bodian',
    q: toBase64Ascii(
      'type=lyric&req=2&lrcx=' + (timed ? '1' : '0') + '&rid=' + rid + '&songname=&artist=&corp=kuwo&fromchannel=bodian'
    )
  });
  return (r.data || r).content;
}
function bdLrcxWords(body, time, lyric) {
  var matcher = /<(-?\d+),(-?\d+)>/g;
  var tag = matcher.exec(body);
  if (!tag || tag.index !== 0) return;
  var words = [], combined = '', previous = Math.max(0, time);
  while (tag) {
    var next = matcher.exec(body);
    var segment = body.slice(tag.index + tag[0].length, next ? next.index : body.length);
    var left = Number(tag[1]), right = Number(tag[2]);
    // Kuwo LRCX stores 2 × relative start ± 8 × duration in each tag.
    var start = Math.max(0, time + Math.round((left + right) / 4));
    var duration = Math.round((left - right) / 16);
    if (!isFinite(start + duration) || start < previous || duration < 0 || start + duration > 0x7fffffff) return;
    if (segment) words.push({ startMs: start, durationMs: duration, text: segment });
    combined += segment;
    previous = start;
    tag = next;
  }
  if (words.length && combined === lyric) return words;
}
function bdTimedLyrics(content, api) {
  var raw = fromBase64(content);
  if (!/<-?\d+,-?\d+>/.test(raw)) return lrc(raw, api);
  var offsetTag = /\[offset:([+-]?\d+)\]/i.exec(raw), offset = offsetTag ? Number(offsetTag[1]) : 0;
  if (!isFinite(offset)) offset = 0;
  var lines = [];
  raw.split(/\r?\n/).forEach(function (value) {
    var line = value.trim(), stamp, end = 0;
    var times = [], stamps = /\[(\d{1,4}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    while (times.length + lines.length < 1500 && (stamp = stamps.exec(line)) && stamp.index === end) {
      times.push((Number(stamp[1]) * 60 + Number(stamp[2])) * 1000 + Number(((stamp[3] || '') + '000').slice(0, 3)) + offset);
      end = stamps.lastIndex;
    }
    if (!times.length) return;
    var body = line.slice(end).trim();
    var lyric = text(body.replace(/<-?\d+,-?\d+>/g, ''), 512);
    if (!lyric) return;
    times.forEach(function (time) {
      if (!isFinite(time) || time > 0x7fffffff) return;
      lines.push({ startMs: Math.max(0, time), text: lyric, body: body, time: time });
    });
  });
  return lines.sort(function (a, b) { return a.startMs - b.startMs; });
}
function bdLyricPage(input, api) {
  var rid = bdParts(input.trackId)[1];
  if (!rid) return { lines: [], nextCursor: null };
  var pos = cursor(input);
  if (input.cursor != null && (pos[0] !== 0 || pos[2] !== rid)) fail(400, '无效歌词分页位置');
  var rows;
  try {
    rows = bdTimedLyrics(bdLyricContent(api, rid, true), api);
  } catch (error) {
    rows = [];
  }
  if (!rows.length) rows = lrc(bdLyricContent(api, rid, false), api, 'base64');
  var end = pos[1], bytes = 0, wordCount = 0, lines = [];
  while (end < rows.length) {
    var row = rows[end], line = { startMs: row.startMs, text: row.text };
    var words = row.body ? bdLrcxWords(row.body, row.time, row.text) : undefined;
    if (words) {
      // Bound per-page parsing and serialization work for the Rhino interpreter.
      if (wordCount + words.length > 1200) break;
      wordCount += words.length;
      line.words = words;
    }
    // Reserve space for JSON metadata and count each non-ASCII UTF-16 code unit as up to three bytes.
    var size = JSON.stringify(line).replace(/[^\x00-\x7F]/g, '   ').length + 1;
    if (bytes + size > 127 * 1024) break;
    bytes += size;
    lines.push(line);
    end++;
  }
  return { lines: lines, nextCursor: end < rows.length ? '0:' + end + ':' + rid : null };
}
var source = {
  name: '波点音乐',
  namespace: 'bodian',
  map: bdSong,
  records: function (method, i, p, api) {
    var size = 10,
      d,
      rows;
    if (method === 'chartSongs' || method === 'singerSongs') {
      var id = numberId(method === 'chartSongs' ? i.chartId : i.singerId);
      if (!id) return { rows: [], more: false };
      d = bd(api, method === 'chartSongs' ? 'service/bang/' + id + '/musics' : 'service/artist/music/' + id, {
        pn: p + 1,
        rn: size
      });
      rows = array(d.musics || d.resultList || d.musicList);
      if (method === 'singerSongs' && !rows.length && d.total == null && i.name) {
        d = bdSearch(api, i.name, p, size);
        rows = array(d.resultList).filter(function (r) {
          return (
            numberId(r.artistId) === id ||
            array(r.artists).some(function (v) {
              return numberId(v.artistId || v.id) === id;
            })
          );
        });
        return {
          rows: rows,
          start: p * size,
          more: array(d.resultList).length > 0 && (p + 1) * size < Number(d.total)
        };
      }
    } else {
      d = bdSearch(api, method === 'versions' ? i.title + ' ' + i.singer : i.text, p, size);
      rows = array(d.resultList);
    }
    return {
      rows: rows,
      start: p * size,
      period: method === 'chartSongs' ? d.pub : null,
      more: rows.length > 0 && (d.total != null ? (p + 1) * size < Number(d.total) : rows.length === size)
    };
  },
  singers: function (i, api) {
    if (!i.query || i.purpose !== 'searchCards') return { singers: [], total: 0 };
    return singerWindow(i, 50, function (p) {
      var d = bd(api, 'search/artist/list', { keyword: i.query, correct: 1, pn: p, rn: 50 });
      return {
        rows: array(d.resultList).map(function (v) {
          return { singerId: String(v.artistId), name: text(v.name, 160), image: web(v.pic) };
        }),
        total: Number(d.total) || 0
      };
    });
  },
  charts: function (api) {
    var rows = [];
    array(bd(api, 'service/home/bangNew', {}, null, true)).forEach(function (group) {
      array(group.bangList).forEach(function (r) {
        if (numberId(r.id))
          rows.push({
            chartId: String(r.id),
            title: text(r.name),
            cover: web(r.pic),
            hot: /热歌/.test(r.name)
          });
      });
    });
    return unique(rows, 'chartId');
  },
  details: function (id, api, input) {
    var m = bdParts(id);
    if (!m[1]) return { trackId: id, offline: false };
    var t = bdSong(bdInfo(api, m[1]).record);
    if (t.accompanimentPending && input.accompanimentMode !== 'embedded') {
      try {
        var title = text(input.accompanimentTitle, 200) || t.title;
        var d = bdSearch(api, title + ' ' + t.singer + ' 伴奏', 0, 15);
        setBackingCandidates(t, array(d.resultList).map(bdSong), api, input);
      } catch (err) {
        if (err.httpError === 401) throw err;
        if (input.accompanimentMode === 'candidates') return t;
      }
    }
    t.accompanimentPending = false;
    return t;
  },
  lyrics: function (id, api) {
    var m = bdParts(id);
    if (!m[1]) return [];
    return lrc(bdLyricContent(api, m[1], false), api, 'base64');
  },
  lyricPage: bdLyricPage,
  media: function (id, api, i) {
    var m = bdParts(id);
    if (m[2]) return bdVideo(api, m[2], m[3]);
    var info = bdInfo(api, m[1]),
      rec = info.record,
      out = [],
      allowed = array(i.supportedFormats),
      excluded = array(i.excludedQualities),
      flac = !allowed.length || allowed.indexOf('flac') >= 0,
      vipMessage = '完整音频需要波点音乐会员或解锁',
      vipDenied = false;
    // A desktop fallback has already used two of the four prepare requests.
    var tiers = info.desktop
      ? [128, flac && excluded.indexOf('lossless') < 0 ? 2000 : 320]
      : flac ? [2000, 20000, 128] : [20000, 128];
    tiers.forEach(function (br) {
      var v, route = 'play/music/v2/audioUrl', params = { devId: device(api), musicId: m[1], br: br };
      try {
        if (info.desktop) {
          params.format = br === 2000 ? 'flac' : 'mp3';
          params.freeSign = '';
          v = bdDesktop(api, route, params);
        } else v = bd(api, route, params);
      } catch (e) {
        if (e.providerCode === 20018) {
          if (info.desktop && br === 128) {
            var seconds = bdAuditionSeconds(api, m[1]),
              message = vipMessage + (seconds ? '，平台提供 ' + seconds + ' 秒试听' : '');
            fail(403, message, message);
          }
          vipDenied = true;
        }
        if (e.httpError === 403) return;
        throw e;
      }
      if (
        (v.respCode != null && Number(v.respCode) !== 200) ||
        (v.musicId != null && String(v.musicId) !== m[1]) ||
        v.freeTrialInfo ||
        Number(v.isAudition) === 1 ||
        Number(v.audition) === 1 ||
        Number(v.encrypted) === 1 ||
        !(Number(v.duration) > 0 && Number(rec.duration) > 0) ||
        Math.abs(+v.duration - +rec.duration) > 4
      )
        return;
      if (!/^(flac|mp3)$/.test(v.format)) return;
      var c = candidate(v.format === 'flac' ? 'lossless' : Number(v.bitrate) + 'k', v.format, [
        v.audioHttpsUrl,
        v.audioUrl
      ]);
      if (c.urls.length && (!allowed.length || allowed.indexOf(c.format) >= 0) && excluded.indexOf(c.quality) < 0)
        out.push(c);
    });
    if (!out.length && vipDenied) fail(403, vipMessage, vipMessage);
    return out.sort(function (a, b) {
      return (
        (b.format === 'flac' ? 9999 : parseInt(b.quality, 10)) -
        (a.format === 'flac' ? 9999 : parseInt(a.quality, 10))
      );
    });
  },
  lookupAccountName: function (api, auth) {
    var uid = numberId(auth.uid);
    if (!uid) return '';
    var profile = bd(api, 'ucenter/users/pub/' + uid, { fromUid: uid, platform: 'ios' }) || {};
    var user = profile.userInfo || profile;
    return accountName(user.nickname) || accountName(user.name);
  },
  start: function (api) {
    var key = bd(api, 'ucenter/login/qrCode').qrCode;
    if (typeof key !== 'string' || !key || key.length > 256) fail(502, '平台未签发二维码');
    return {
      key: key,
      url:
        'https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=' + encodeURIComponent(key)
    };
  },
  poll: function (api, p) {
    var d = bd(api, 'ucenter/login/qrCodeStatus', { qrCode: p.key });
    if (+d.status === 1) return { scanned: false };
    if (+d.status === 2) return { expired: true };
    if (+d.status !== 3) fail(502, '平台尚未确认扫码');
    d = bd(api, 'ucenter/users/login', {}, { authType: 10, qrCode: p.key });
    var uid = numberId(d.id || (d.userInfo || {}).id);
    if (!uid || typeof d.token !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(d.token))
      fail(502, '平台尚未签发本机会话');
    return { auth: { uid: uid, token: d.token, name: accountName((d.userInfo || {}).nickname) } };
  }
};
