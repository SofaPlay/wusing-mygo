'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

async function makeProbe(base) {
  let handle;
  const report = [];
  const endpoint = new URL(`${base.replace(/\/+$/, '')}/v1/call`);
  async function call(label, method, input, summarize, allowed = [200]) {
    const start = performance.now();
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(handle && { Authorization: `Bearer ${handle}` }) }, body: JSON.stringify({ method, input }), signal: AbortSignal.timeout(15_000) });
    const data = await response.text();
    const elapsedMs = Math.round(performance.now() - start);
    const bytes = Buffer.byteLength(data);
    const result = JSON.parse(data);
    const row = { probe: label, status: response.status, elapsedMs, bytes,
      ...(response.ok ? summarize?.(result) : { message: result.message, providerCode: result.providerCode, retryAfter: response.headers.get('retry-after') }) };
    report.push(row);
    console.log(JSON.stringify(row));
    assert.ok(allowed.includes(response.status), label);
    assert.ok(bytes <= 128 * 1024, label);
    return result;
  }
  const init = await call('new guest', 'session', { deviceId: randomUUID(), accessPath: 'live-probe' });
  handle = init.handle;
  assert.match(handle, /^[A-Za-z0-9_-]{43}$/);
  return { call, report };
}

function songs(result) {
  return { count: result.songs.length, ids: result.songs.slice(0, 12).map(row => row.trackId), more: result.hasMore };
}
function singers(result) {
  return { count: result.singers.length, total: result.total, ids: result.singers.slice(0, 4).map(row => row.singerId) };
}
function track(result) {
  return { trackId: result.trackId, playability: result.playability, offline: result.offline, pending: result.accompanimentPending,
    accompaniment: result.accompaniment ? { trackId: result.accompaniment.trackId, playability: result.accompaniment.playability } : null,
    relatedMvs: result.relatedMvs?.map(row => row.trackId) };
}
function lyrics(result) {
  return { count: result.lines.length, wordTimed: result.lines.filter(row => row.words?.length).length, more: !!result.nextCursor };
}
function qualities(result) {
  return { candidates: result.candidates.map(({ quality, format, bitrate, height, offline, durationSeconds }) =>
    ({ quality, format, bitrate, height, offline, durationSeconds })) };
}

async function range(url) {
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-8191' }, signal: AbortSignal.timeout(8000) });
    await r.body?.cancel();
    return { status: r.status, contentRange: r.headers.get('content-range'), contentType: r.headers.get('content-type') };
  } catch (error) { return { error: error.name }; }
}

async function decode(label, url, expectedVideoSeconds) {
  if (!url) return;
  const partial = await range(url);
  console.log(JSON.stringify({ probe: `${label} range`, ...partial }));
  if (expectedVideoSeconds) {
    assert.equal(partial.status, 206, 'MV Range request');
    assert.match(partial.contentRange ?? '', /^bytes 0-8191\/\d+$/);
    assert.match(partial.contentType ?? '', /^video\/mp4/i);
  }
  if (!process.env.FFMPEG) return;
  const args = ['-nostdin', '-hide_banner', '-nostats', '-xerror', '-rw_timeout', '11000000', '-i', url];
  if (expectedVideoSeconds) args.push('-map', '0:v:0', '-map', '0:a:0');
  args.push('-progress', 'pipe:1', '-f', 'null', '-');
  if (expectedVideoSeconds) args.push('-map', '0:v:0', '-an', '-vf', 'select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,20),scale=96:-2',
    '-vsync', 'vfr', '-f', 'framemd5', 'pipe:1');
  const summary = await new Promise((resolve, reject) => {
    const ff = spawn(process.env.FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => ff.kill(), 95_000);
    ff.stdout.on('data', data => { stdout = (stdout + data).slice(-8192); });
    ff.stderr.on('data', data => { stderr = (stderr + data).slice(-32768); });
    ff.on('error', error => { clearTimeout(timer); reject(error); });
    ff.on('close', (exit, signal) => {
      clearTimeout(timer);
      const durationMs = Number([...stdout.matchAll(/out_time_us=(\d+)/g)].at(-1)?.[1] ?? 0) / 1000;
      resolve({ exit, signal, ended: stdout.includes('progress=end'), durationMs,
        video: stderr.match(/Video: (\w+).*?(\d{3,4}x\d{3,4})/)?.slice(1), audio: stderr.match(/Audio: (\w+)/)?.[1],
        ...(expectedVideoSeconds && { frames: Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]),
          distinctSamples: new Set([...stdout.matchAll(/^0,.*?,\s*([a-f\d]{32})\s*$/gmi)].map(m => m[1])).size }),
        frameSyncError: /frame sync|decode_frame|error while decoding|invalid data found/i.test(stderr) });
    });
  });
  console.log(JSON.stringify({ probe: `${label} decode`, ...summary }));
  if (expectedVideoSeconds) {
    assert.equal(summary.exit, 0, 'full MV decode');
    assert.ok(summary.ended && !summary.frameSyncError && summary.video && summary.audio, 'both media streams reached EOF');
    assert.ok(summary.frames > 1 && summary.distinctSamples > 1, 'distinct decoded video frames');
    assert.ok(Math.abs(summary.durationMs / 1000 - expectedVideoSeconds) < 3, 'complete MV duration');
  }
  return summary;
}

module.exports = { makeProbe, songs, singers, track, lyrics, qualities, decode };
