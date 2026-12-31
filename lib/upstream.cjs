'use strict';

// Request fields and endpoints adapted from mygo-music-bodian 0.3.3 (MIT).
const { HttpError, numericId, webUrl } = require('./contract.cjs');
const { playerCandidate } = require('./mv.cjs');
const API = 'https://bd-api.kuwo.cn/api/';
const LYRIC = 'https://mlyric.kuwo.cn/mobi.s';
const UA = 'Dart/3.3 (dart:io)';
const noStream = new Set([20012, 20018, 20019]);

function createUpstream(fetcher = fetch) {
  async function read(url, init, html = false) {
    let response;
    try { response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(3500) }); }
    catch (error) { throw new HttpError(error.name === 'TimeoutError' ? 504 : 502, '无法连接波点音乐'); }
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const providerCode = Number(body?.code);
      throw new HttpError(response.status, '波点音乐请求失败', { providerCode: Number.isFinite(providerCode) ? providerCode : undefined, retryAfter });
    }
    try { return html ? await response.text() : await response.json(); }
    catch { throw new HttpError(502, '波点音乐返回的数据无效'); }
  }

  // The reference's public song page links to Kuwo's licensed player for the same RID.
  // This is the guest web player. Bodian account credentials belong only at bd-api.
  async function mvFee(vid) {
    const url = new URL('https://m.kuwo.cn/newh5app/wapi/openapi/v1/www/video/payType');
    url.searchParams.set('vid', vid);
    const reply = await read(url);
    const fee = reply?.data?.feeType;
    if (reply?.code !== 200 || !/^\d+$/.test(String(fee))) throw new HttpError(502, '公开播放器未确认 MV 权益', { providerCode: reply?.code });
    return Number(fee);
  }

  async function mvStream(recordingId, vid, duration) {
    const html = await read(`https://m.kuwo.cn/newh5app/mvplay/7/${recordingId}`, {}, true);
    const candidate = playerCandidate(html, recordingId, vid, duration);
    // Check the same guest URL that the TV will receive. Some CDNs return an
    // HTML error page with status 200 after the player URL has expired.
    let reader;
    try {
      const response = await fetcher(candidate.urls[0], { headers: { Range: 'bytes=0-31' }, signal: AbortSignal.timeout(3500) });
      reader = response.body?.getReader();
      if (!response.ok) throw new HttpError(response.status === 401 ? 403 : response.status, `MV 媒体起播失败（CDN HTTP ${response.status}）`,
        { providerCode: response.status, retryAfter: response.headers.get('retry-after') ?? undefined });
      let prefix = Buffer.alloc(0);
      while (reader && prefix.length < 12) {
        const chunk = await reader.read();
        if (chunk.done) break;
        prefix = Buffer.concat([prefix, Buffer.from(chunk.value.subarray(0, 12 - prefix.length))]);
      }
      if (prefix.toString('ascii', 4, 8) !== 'ftyp' || prefix.toString('ascii', 8, 12) === 'M4A ' ||
          /^(audio|text|image)\//i.test(response.headers.get('content-type') ?? '')) throw new HttpError(502, 'MV 媒体首段未返回 MP4 视频');
      const size = Number(/^bytes 0-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]);
      if (Number.isSafeInteger(size) && size > 0) candidate.size = size;
      return candidate;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(error.name === 'TimeoutError' ? 504 : 502, '无法读取 MV 媒体首段');
    } finally { await reader?.cancel().catch(() => {}); }
  }

  async function get(route, query, session, body) {
    const url = new URL(route, API);
    for (const [key, value] of Object.entries(query ?? {})) if (value != null) url.searchParams.set(key, value);
    const headers = { 'User-Agent': UA, plat: 'win', channel: 'W1', ver: '1.1.7', svrver: '13', 'api-ver': 'application/json',
      brand: 'Windows', net: 'wifi', devid: session.device, qimei36: session.device };
    if (session.auth) {
      for (const field of ['uid', 'token']) {
        headers[field] = session.auth[field];
        url.searchParams.set(field, session.auth[field]);
      }
    }
    if (body) headers['Content-Type'] = 'application/json';
    const answer = await read(url, { method: body ? 'POST' : 'GET', headers, ...(body && { body: JSON.stringify(body) }) });
    const code = Number(answer?.code);
    if (code === 200) return answer.data;
    const status = code === -101 || code === 11012 ? 401 : noStream.has(code) ? 403 : code === 429 ? 429 : 502;
    const message = code === 20018 ? '当前会话没有解锁付费歌曲' : noStream.has(code) ? '当前会话无权播放此档' : '波点音乐业务请求失败';
    throw new HttpError(status, message, { providerCode: Number.isFinite(code) ? code : undefined });
  }

  async function lyrics(id, timed = false) {
    const plain = `type=lyric&req=2&lrcx=${timed ? 1 : 0}&rid=${id}&songname=&artist=&corp=kuwo&fromchannel=bodian`;
    const url = new URL(LYRIC);
    url.searchParams.set('f', 'bodian');
    url.searchParams.set('q', Buffer.from(plain).toString('base64'));
    const reply = await read(url, { headers: { 'User-Agent': UA } });
    const content = (reply?.data || reply)?.content;
    return typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8') : '';
  }

  async function loginStart(session) {
    const data = await get('ucenter/login/qrCode', null, session);
    const key = data?.qrCode;
    if (typeof key !== 'string' || !key || key.length > 512) throw new HttpError(502, '缺少波点音乐扫码标识');
    return { key, url: `https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=${encodeURIComponent(key)}` };
  }

  async function loginPoll(session, request) {
    if (!request.scanned) {
      const data = await get('ucenter/login/qrCodeStatus', { qrCode: request.key }, session);
      const code = Number(data?.status);
      if (code === 2) return { state: 'expired' };
      if (code !== 3) {
        if (code !== 1) throw new HttpError(502, '波点音乐扫码状态未知');
        return { state: 'waiting' };
      }
      request.scanned = true;
    }
    const data = await get('ucenter/users/login', null, session, { authType: 10, qrCode: request.key });
    const uid = numericId(data?.id ?? data?.userInfo?.id);
    if (!uid || !data?.token) throw new HttpError(503, '波点音乐正在签发会话，请重试', { retryAfter: '2' });
    return { state: 'confirmed', auth: { uid, token: data.token }, displayName: data.userInfo?.nickname || '波点音乐账号' };
  }

  return { get, lyrics, loginStart, loginPoll, mvFee, mvStream };
}

function cover(value) { return webUrl(value?.replace?.(/\.webp(?=$|[?#])/i, '.jpg')); }

module.exports = { createUpstream, noStream, cover };
