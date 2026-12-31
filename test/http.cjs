'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('../server.cjs');

async function harness(t, provider) {
  const server = createServer(provider);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/call`;
  return async (method, input, handle) => {
    const response = await fetch(endpoint, { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(handle && { Authorization: `Bearer ${handle}` })
    }, body: JSON.stringify({ method, input }) });
    const body = await response.text();
    assert.ok(Buffer.byteLength(body) <= 128 * 1024);
    return { status: response.status, retryAfter: response.headers.get('retry-after'), bytes: Buffer.byteLength(body), data: JSON.parse(body) };
  };
}

const guest = (call, deviceId = 'tv-1', accessPath = 'direct') => call('session', { deviceId, accessPath }).then(result => {
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.data), ['handle']);
  assert.match(result.data.handle, /^[A-Za-z0-9_-]{43}$/);
  return result.data.handle;
});

module.exports = { harness, guest };

