'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { harness, guest } = require('./http.cjs');
const { HttpError } = require('../lib/contract.cjs');

test('opaque device/route sessions, login rotation, late polling, logout and transport errors', async t => {
  let release;
  const suspended = new Promise(resolve => { release = resolve; });
  let startPoll;
  const polling = new Promise(resolve => { startPoll = resolve; });
  const provider = {
    sourceId: 'fixture', channel: { id: 'example', title: '扫码' },
    loginStart: async session => ({ url: 'https://example.test/scan', key: session.device }),
    async loginPoll(session, request) {
      assert.equal(session.device, request.key);
      if (request.pending) {
        startPoll();
        await suspended;
      } else if (!request.waited) {
        request.waited = true;
        return { state: 'waiting' };
      }
      return { state: 'confirmed', auth: { uid: '123', privateToken: 'server-side' }, displayName: '测试账号' };
    },
    async call(method, input, session) {
      if (method === 'bad') throw new HttpError(429, '上游限流', { retryAfter: '42', providerCode: 4801 });
      if (method === 'large') return { content: '歌'.repeat(50_000) };
      return { authenticated: !!session.auth, installation: session.installation, device: session.device, path: session.path };
    }
  };
  const call = await harness(t, provider);
  const direct = await guest(call);
  const copy = await guest(call);
  const aggregate = await guest(call, 'tv-1', 'aggregate');
  assert.notEqual(copy, direct);
  assert.notEqual((await call('probe', {}, direct)).data.device, (await call('probe', {}, copy)).data.device);
  assert.equal((await call('probe', {}, aggregate)).data.path, 'aggregate');
  assert.equal((await call('probe', {})).status, 401);
  const started = (await call('loginStart', { channelId: 'example' }, direct)).data;
  assert.equal(started.qr.type, 'text');
  assert.deepEqual((await call('loginPoll', { requestId: started.requestId }, aggregate)).data, { state: 'expired' });
  assert.equal((await call('loginPoll', { requestId: started.requestId }, direct)).data.state, 'waiting');
  const confirmed = (await call('loginPoll', { requestId: started.requestId }, direct)).data;
  assert.equal(confirmed.state, 'confirmed');
  assert.deepEqual((await call('loginPoll', { requestId: started.requestId }, direct)).data, confirmed);
  assert.equal((await call('sessionStatus', {}, direct)).status, 401);
  assert.deepEqual((await call('sessionStatus', {}, confirmed.handle)).data, { authenticated: true, displayName: '测试账号' });
  assert.deepEqual((await call('sessionStatus', {}, copy)).data, { authenticated: false });
  const replacement = (await call('loginStart', { channelId: 'example' }, confirmed.handle)).data;
  await call('loginCancel', { requestId: replacement.requestId }, copy);
  assert.equal((await call('loginPoll', { requestId: replacement.requestId }, confirmed.handle)).data.state, 'waiting');
  assert.deepEqual((await call('loginCancel', { requestId: replacement.requestId }, confirmed.handle)).data, { state: 'expired' });
  assert.deepEqual((await call('loginPoll', { requestId: replacement.requestId }, confirmed.handle)).data, { state: 'expired' });
  assert.equal((await call('sessionStatus', {}, confirmed.handle)).data.authenticated, true);
  const blocked = await call('bad', {}, confirmed.handle);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, '42');
  assert.deepEqual(blocked.data, { message: '上游限流', providerCode: 4801 });
  assert.equal((await call('large', {}, confirmed.handle)).status, 502);
  const next = (await call('logout', {}, confirmed.handle)).data;
  assert.notEqual(next.handle, confirmed.handle);
  assert.deepEqual((await call('sessionStatus', {}, next.handle)).data, { authenticated: false });

  provider.loginStart = async session => ({ url: 'https://example.test/scan', key: session.device, pending: true });
  const late = (await call('loginStart', { channelId: 'example' }, next.handle)).data;
  const inFlight = call('loginPoll', { requestId: late.requestId }, next.handle);
  await polling;
  const rotated = (await call('logout', {}, next.handle)).data;
  release();
  assert.equal((await inFlight).status, 401);
  assert.deepEqual((await call('sessionStatus', {}, rotated.handle)).data, { authenticated: false });
});
