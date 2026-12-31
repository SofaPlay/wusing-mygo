'use strict';

const http = require('node:http');
const { resolve } = require('node:path');
const { HttpError, MAX_BODY } = require('./lib/contract.cjs');
const { Sessions } = require('./lib/sessions.cjs');

async function requestBody(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length <= 32_768) chunks.push(chunk);
  }
  if (length > 32_768) throw new HttpError(413, '请求过大');
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, '请求必须为 JSON'); }
  if (!data || !/^[a-zA-Z][a-zA-Z0-9]{0,47}$/.test(data.method) || typeof data.method !== 'string' ||
      !data.input || typeof data.input !== 'object' || Array.isArray(data.input)) {
    throw new HttpError(400, '需要 method 和 input');
  }
  return data;
}

function send(response, status, data, retryAfter) {
  const bytes = Buffer.from(JSON.stringify(data));
  if (bytes.length > MAX_BODY) throw new HttpError(502, '适配响应超过 128 KiB');
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': bytes.length };
  if (typeof retryAfter === 'string' && retryAfter.length < 120 && /^[\x20-\x7e]+$/.test(retryAfter)) headers['Retry-After'] = retryAfter;
  response.writeHead(status, headers).end(bytes);
}

function createServer(provider, { stateFile = ':memory:' } = {}) {
  const sessions = new Sessions(stateFile, provider);
  const server = http.createServer({ requestTimeout: 15_000 }, async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/health') return send(response, 200, { sourceId: provider.sourceId });
      if (request.url !== '/v1/call') throw new HttpError(404, '入口不存在');
      if (request.method !== 'POST') throw new HttpError(405, '请使用 POST');
      const { method, input } = await requestBody(request);
      const result = await sessions.call(method, input, request.headers.authorization);
      send(response, 200, result);
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      if (error instanceof HttpError) {
        send(response, error.status, { message: error.message, ...(error.providerCode !== undefined && { providerCode: error.providerCode }) }, error.retryAfter);
      } else {
        console.error(`Unhandled adapter failure (${error.name})`);
        send(response, 500, { message: '适配服务内部错误' });
      }
    }
  });
  server.on('close', () => sessions.close());
  return server;
}

async function main() {
  const { createProvider, defaultPort } = require('./lib/provider.cjs');
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const stateFile = resolve(process.env.WUSING_STATE_FILE || 'data/sessions.sqlite');
  const server = createServer(await createProvider(), { stateFile });
  server.listen(port, host, () => console.log(`WuSing adapter listening on ${host}:${port}`));
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { createServer };
