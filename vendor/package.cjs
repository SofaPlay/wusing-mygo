'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { releaseVersion, developmentVersion } = require('./version.cjs');

const magic = Buffer.from('KTVSP1\n');
const SDK_VERSION = 12;
const sdk11Capabilities = ['cursorPaging', 'chartDirectoryPaging', 'singerSearchCards', 'trackDetails',
  'lyrics', 'mediaCandidates', 'qrImage', 'trustedUpstreams'];
const MAX_BYTES = 5 * 1024 * 1024;
const STANDARD_MAX_BYTES = 4 * 1024 * 1024;
const idPattern = /^[a-z][a-z0-9-]{0,31}(\.[a-z][a-z0-9-]{0,31}){1,5}$/;
const assetPattern = /^assets\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function validateManifest(manifest) {
  function text(value, length, allowEmpty = false) {
    return typeof value === 'string' && (allowEmpty || value.trim().length > 0) && value.length <= length && !/[\p{Cc}\p{Cf}]/u.test(value);
  }
  function integer(value) { return Number.isInteger(value) && value >= 1 && value <= 2147483647; }
  requireThat(text(manifest.id, 128) && idPattern.test(manifest.id), 'Invalid source ID');
  requireThat(text(manifest.name, 80) && text(manifest.publisher, 80), 'Invalid source or publisher name');
  requireThat(integer(manifest.versionCode), 'Invalid versionCode');
  if (manifest.versionName !== undefined) {
    requireThat(typeof manifest.versionName === 'string' && releaseVersion(`v${manifest.versionName}`).versionCode === manifest.versionCode,
      'versionName and versionCode differ');
  }
  if (manifest.buildCommit !== undefined) {
    requireThat(text(manifest.buildCommit, 40) && /^(local|[0-9a-f]{7,40})$/.test(manifest.buildCommit) &&
      (manifest.versionName !== undefined || manifest.versionCode === 1), 'Invalid development build');
  }
  requireThat(integer(manifest.minSdk) && integer(manifest.maxSdk) && manifest.minSdk <= manifest.maxSdk && manifest.minSdk <= SDK_VERSION,
    `Package is incompatible with song source SDK v1–${SDK_VERSION}`);
  requireThat(manifest.entry === 'index.js', 'Invalid entry');
  const caps = manifest.capabilities;
  if (manifest.clientHeaders !== undefined) {
    const reserved = new Set('accept allow authorization cache connection cookie date dnt expect forwarded from host link location origin pragma priority range referer server te trailer upgrade vary via warning'.split(' '));
    const names = manifest.clientHeaders;
    requireThat(manifest.minSdk >= 12 && Array.isArray(names) && names.length <= 8 && new Set(names).size === names.length &&
      names.every(name => typeof name === 'string' && /^[a-z][a-z0-9]{1,30}$/.test(name) && !reserved.has(name)), 'Invalid client headers');
  }
  if (manifest.mediaRetry !== undefined) {
    requireThat(typeof manifest.mediaRetry === 'boolean', 'Invalid media retry declaration');
  }
  if (manifest.mediaStartIntervalSeconds !== undefined) {
    const interval = manifest.mediaStartIntervalSeconds;
    requireThat(Number.isInteger(interval) && interval >= 0 && interval <= 86400, 'Invalid media start interval');
  }
  if (manifest.catalogVariant !== undefined) {
    const variant = manifest.catalogVariant;
    requireThat(['local', 'online', 'combined'].includes(variant) && (variant === 'online') === (manifest.catalogAsset === undefined) &&
      (variant !== 'local' || manifest.minSdk >= 9) && (variant !== 'combined' || manifest.minSdk >= 5) &&
      Array.isArray(caps) && !caps.includes('catalogImport'), 'Invalid catalog variant');
  }
  requireThat(Array.isArray(caps) && new Set(caps).size === caps.length && caps.includes('search') && caps.includes('prepare') &&
    caps.every(cap => ['search', 'prepare', 'settings'].includes(cap) ||
      (manifest.minSdk >= 3 && ['singers', 'charts'].includes(cap)) ||
      (manifest.minSdk >= 7 && ['catalogImport', 'offlineSaving'].includes(cap)) ||
      (manifest.minSdk >= 10 && ['versions', 'trackOfflineSaving', 'localNetwork'].includes(cap)) ||
      (manifest.minSdk >= 11 && sdk11Capabilities.includes(cap))) &&
      (!caps.includes('chartDirectoryPaging') || caps.includes('charts')) &&
      (!caps.includes('singerSearchCards') || caps.includes('singers')) &&
      (!caps.includes('qrImage') || caps.includes('settings')) &&
      (!caps.includes('trustedUpstreams') || manifest.id === 'org.wusing.library') &&
      !(caps.includes('trackOfflineSaving') && caps.includes('offlineSaving')) &&
      (!caps.includes('catalogImport') || caps.includes('settings')), 'Invalid capabilities');
  if (manifest.settingsMenu !== undefined) {
    const menu = manifest.settingsMenu;
    requireThat(caps.includes('settings') && menu && text(menu.title, 40) && text(menu.value, 120, true), 'Invalid settings menu');
  }
  if (manifest.detailMenu !== undefined) {
    const menu = manifest.detailMenu;
    const ids = new Set();
    const key = value => text(value, 48) && /^[A-Za-z0-9_-]+$/.test(value);
    requireThat(manifest.minSdk >= 8 && caps.includes('settings') && manifest.settingsMenu === undefined &&
      menu && menu.version === 1 && Array.isArray(menu.items) && menu.items.length >= 1 && menu.items.length <= 8 &&
      menu.items.every(row => {
        if (!row || !key(row.id) || ids.has(row.id) || !text(row.title, 40) ||
            (row.description !== undefined && !text(row.description, 160, true)) ||
            !['beforeDiscovery', 'afterDiscovery'].includes(row.placement)) return false;
        ids.add(row.id);
        return (row.managementOnly === undefined || row.kind === 'settings' && typeof row.managementOnly === 'boolean') &&
          (row.kind === 'action' ? key(row.action) && row.page === undefined :
          row.kind === 'settings' && row.action === undefined && (row.page === undefined || key(row.page))) &&
          (row.value === undefined || (caps.includes('catalogImport') && row.value &&
            row.value.binding === 'catalog.songCount' && row.value.format === 'songCount'));
      }) && (menu.packageUpdateIn === undefined || menu.items.some(row =>
        row.id === menu.packageUpdateIn && row.kind === 'settings')) &&
        (menu.initialCatalogAction === undefined || menu.items.some(row =>
          row.id === menu.initialCatalogAction && row.kind === 'action' && row.value !== undefined)), 'Invalid detail menu');
  }
  if (manifest.singerSearchOnly !== undefined) {
    requireThat(manifest.minSdk >= 7 && caps.includes('singers') && typeof manifest.singerSearchOnly === 'boolean' &&
      (!manifest.singerCategories || manifest.singerCategories.length === 0), 'Invalid singer search mode');
  }
  if (manifest.singerCategories !== undefined) {
    const rows = manifest.singerCategories;
    requireThat(caps.includes('singers') && Array.isArray(rows) && rows.length <= 24 && rows.every(row =>
      row && text(row.label, 40) && (row.area === undefined || text(row.area, 32)) &&
      (row.type === undefined || text(row.type, 32)) && (row.photoWall === undefined || typeof row.photoWall === 'boolean')),
    'Invalid singer categories');
  }
}

function u32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function block(bytes) { return Buffer.concat([u32(bytes.length), bytes]); }

function entryLimit(name) {
  if (name === 'manifest.json') return 4096;
  if (name === 'index.js') return 128 * 1024;
  if (assetPattern.test(name) && name.length <= 160) return MAX_BYTES;
  throw new Error(`Invalid entry path: ${name}`);
}

function encode(entries) {
  const names = Object.keys(entries).sort();
  requireThat(names.length >= 2 && names.length <= 32, 'Invalid entry count');
  return Buffer.concat([u32(names.length), ...names.flatMap(name => {
    const value = Buffer.from(entries[name]);
    requireThat(value.length > 0 && value.length <= entryLimit(name), `Invalid size: ${name}`);
    return [block(Buffer.from(name)), block(value)];
  })]);
}

class Reader {
  constructor(bytes) { this.bytes = bytes; this.offset = 0; }
  take(count) {
    requireThat(count <= this.bytes.length - this.offset, 'Truncated package');
    const bytes = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return bytes;
  }
  u32() { return this.take(4).readUInt32BE(); }
  block(max) {
    const count = this.u32();
    requireThat(count > 0 && count <= max, 'Invalid package block length');
    return this.take(count);
  }
  end() { requireThat(this.offset === this.bytes.length, 'Trailing bytes in package'); }
}

function fingerprint(der) { return crypto.createHash('sha256').update(der).digest('hex'); }

function verifyPackage(bytes, expectedFingerprint) {
  requireThat(bytes.length <= MAX_BYTES, 'Package is too large');
  bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const envelope = new Reader(bytes);
  requireThat(envelope.take(magic.length).equals(magic), 'Not a KTVSP1 package');
  const der = envelope.block(1024);
  const signature = envelope.block(512);
  const payload = envelope.block(MAX_BYTES);
  envelope.end();
  const key = crypto.createPublicKey({ key: der, type: 'spki', format: 'der' });
  requireThat(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048 &&
    key.asymmetricKeyDetails.modulusLength <= 4096 && key.export({ type: 'spki', format: 'der' }).equals(der), 'Invalid RSA public key');
  requireThat(crypto.verify('RSA-SHA256', payload, key, signature), 'Invalid package signature');
  const publisherFingerprint = fingerprint(der);
  requireThat(!expectedFingerprint || expectedFingerprint.toLowerCase() === publisherFingerprint, 'Publisher fingerprint differs');
  const input = new Reader(payload);
  const count = input.u32();
  requireThat(count >= 2 && count <= 32, 'Invalid entry count');
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    const name = decoder.decode(input.block(160));
    requireThat(!entries.has(name), 'Duplicate entry');
    entries.set(name, input.block(entryLimit(name)));
  }
  input.end();
  requireThat(entries.has('manifest.json') && entries.has('index.js'), 'Missing manifest or JavaScript entry');
  const manifest = JSON.parse(decoder.decode(entries.get('manifest.json')));
  validateManifest(manifest);
  if (manifest.logo !== undefined) {
    const logo = entries.get(manifest.logo);
    const extension = typeof manifest.logo === 'string' ? path.extname(manifest.logo).toLowerCase() : '';
    requireThat(manifest.minSdk >= 11 && logo && logo.length >= 8 && logo.length <= 262144 &&
      (extension === '.png' && logo.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
       ['.jpg', '.jpeg'].includes(extension) && logo.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))),
      'Invalid signed logo');
  }
  if (manifest.catalogAsset !== undefined) {
    const asset = manifest.catalogAsset;
    requireThat(manifest.minSdk >= 4 && typeof asset === 'string' && entries.has(asset) &&
      (asset.endsWith('.json.gz') || manifest.minSdk >= 6 && asset.endsWith('.sqlite.gz')), 'Invalid local catalog asset');
  }
  if (bytes.length > STANDARD_MAX_BYTES) {
    const asset = manifest.catalogAsset;
    requireThat(asset?.endsWith('.sqlite.gz') && bytes.length - entries.get(asset).length <= STANDARD_MAX_BYTES, 'Package is too large');
  }
  decoder.decode(entries.get('index.js'));
  return { manifest, fingerprint: publisherFingerprint, entries };
}

function createPackage(entries, privateKey) {
  const payload = encode(entries);
  const der = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const signature = crypto.sign('RSA-SHA256', payload, privateKey);
  const bytes = Buffer.concat([magic, block(der), block(signature), block(payload)]);
  verifyPackage(bytes);
  return bytes;
}

function packDirectory(projectDirectory, privateKey) {
  const entries = Object.create(null);
  function visit(relative) {
    const absolute = path.join(projectDirectory, relative);
    const stat = fs.lstatSync(absolute);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute)) visit(`${relative}/${name}`);
    } else {
      requireThat(stat.isFile(), 'Plugin packages cannot include symbolic links or special files');
      requireThat(stat.size <= entryLimit(relative), `Entry is too large: ${relative}`);
      entries[relative] = fs.readFileSync(absolute);
    }
  }
  visit('manifest.json');
  visit('index.js');
  if (fs.existsSync(path.join(projectDirectory, 'assets'))) visit('assets');
  return createPackage(entries, privateKey);
}

function generateKeyPair() {
  const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const der = keys.publicKey.export({ type: 'spki', format: 'der' });
  return { pem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), fingerprint: fingerprint(der) };
}

module.exports = { SDK_VERSION, createPackage, generateKeyPair, packDirectory, verifyPackage, releaseVersion, developmentVersion };
