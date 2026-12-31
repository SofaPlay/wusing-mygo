'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const { dirname } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { HttpError, requiredText, text, token, webUrl } = require('./contract.cjs');

const digest = value => createHash('sha256').update(value).digest('hex');

class Sessions {
  #db;
  #provider;
  #pending = new Map();
  #rotations = new Map();

  constructor(file, provider) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      key TEXT PRIMARY KEY, installation TEXT NOT NULL, device TEXT NOT NULL,
      path TEXT NOT NULL, auth TEXT, profile TEXT, expires INTEGER NOT NULL
    ) STRICT`);
    this.#provider = provider;
  }

  #issue({ installation, device, path, auth = null, profile = null }) {
    const handle = token();
    this.#db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run(digest(handle), installation, device,
      path, auth && JSON.stringify(auth), profile && JSON.stringify(profile), Date.now() + 90 * 86_400_000);
    return handle;
  }

  #resolve(handle) {
    const key = digest(handle);
    const row = this.#db.prepare('SELECT * FROM sessions WHERE key=? AND expires>?').get(key, Date.now());
    if (!row) throw new HttpError(401, '适配服务会话已失效');
    return { key, installation: row.installation, device: row.device, path: row.path,
      auth: row.auth && JSON.parse(row.auth), profile: row.profile && JSON.parse(row.profile) };
  }

  #rotate(session, auth, profile) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.#db.prepare('DELETE FROM sessions WHERE key=?').run(session.key);
      if (!result.changes) throw new HttpError(401, '适配服务会话已变化');
      const handle = this.#issue({ ...session, auth, profile });
      this.#db.exec('COMMIT');
      return handle;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #prune() {
    const now = Date.now();
    for (const [key, pending] of this.#pending) if (pending.expiresAtMillis <= now) this.#pending.delete(key);
    for (const [key, result] of this.#rotations) if (result.expires <= now) this.#rotations.delete(key);
  }

  async call(method, input, authorization) {
    this.#prune();
    if (method === 'session') {
      if (authorization) throw new HttpError(400, '初始化游客会话不接收已有授权');
      const installation = requiredText(input.deviceId, '设备', 160);
      const path = requiredText(input.accessPath, '接入路径', 160);
      this.#db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
      return { handle: this.#issue({ installation, device: randomBytes(16).toString('hex'), path }) };
    }
    const handle = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
    if (!handle) throw new HttpError(401, '需要适配服务会话');
    const old = this.#rotations.get(digest(handle));
    if (old?.method === method && (method === 'logout' || old.requestId === input.requestId)) {
      this.#resolve(old.result.handle);
      return old.result;
    }
    const session = this.#resolve(handle);
    if (method === 'sessionStatus') {
      return { authenticated: !!session.auth, ...(session.profile?.displayName && { displayName: session.profile.displayName }) };
    }
    if (method === 'loginChannels') return { channels: [this.#provider.channel] };
    if (method === 'loginStart') {
      if (input.channelId !== this.#provider.channel.id) throw new HttpError(400, '无效登录方式');
      const pending = { requestId: token(), expiresAtMillis: Date.now() + 150_000 };
      this.#pending.set(session.key, pending);
      try {
        const started = await this.#provider.loginStart({ ...session, auth: null });
        this.#resolve(handle);
        if (this.#pending.get(session.key) !== pending) throw new HttpError(409, '扫码请求已变更');
        const url = webUrl(started.url);
        if (!url) throw new HttpError(502, '上游没有返回可用的二维码');
        pending.upstream = started;
        pending.qr = { type: 'text', value: url };
        return { requestId: pending.requestId, qr: pending.qr, expiresAtMillis: pending.expiresAtMillis };
      } catch (error) {
        if (this.#pending.get(session.key) === pending) this.#pending.delete(session.key);
        throw error;
      }
    }
    if (method === 'loginCancel') {
      if (this.#pending.get(session.key)?.requestId === input.requestId) this.#pending.delete(session.key);
      return { state: 'expired' };
    }
    if (method === 'loginPoll') {
      const pending = this.#pending.get(session.key);
      if (!pending?.upstream || pending.requestId !== input.requestId) return { state: 'expired' };
      if (!pending.promise) {
        pending.promise = (async () => {
          const result = await this.#provider.loginPoll({ ...session, auth: null }, pending.upstream);
          this.#resolve(handle);
          if (this.#pending.get(session.key) !== pending || pending.expiresAtMillis <= Date.now()) return { state: 'expired' };
          if (result.state === 'expired') this.#pending.delete(session.key);
          if (result.state !== 'confirmed') return { state: result.state, ...(result.state !== 'expired' && { qr: pending.qr }) };
          if (!result.auth) throw new HttpError(502, '上游没有返回授权会话');
          const profile = { displayName: text(result.displayName, 80) };
          const next = { state: 'confirmed', handle: this.#rotate(session, result.auth, profile) };
          this.#pending.delete(session.key);
          this.#rotations.set(session.key, { method, requestId: pending.requestId, result: next, expires: Date.now() + 45_000 });
          return next;
        })().finally(() => { delete pending.promise; });
      }
      return pending.promise;
    }
    if (method === 'logout') {
      const result = { handle: this.#rotate(session, null, null) };
      this.#pending.delete(session.key);
      this.#rotations.set(session.key, { method, result, expires: Date.now() + 45_000 });
      return result;
    }
    try {
      const result = await this.#provider.call(method, input, session);
      this.#resolve(handle);
      return result;
    } catch (error) {
      if (error.status === 401) {
        this.#db.prepare('DELETE FROM sessions WHERE key=?').run(session.key);
        this.#pending.delete(session.key);
      }
      throw error;
    }
  }

  close() { this.#db.close(); }
}

module.exports = { Sessions };
