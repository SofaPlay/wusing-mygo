'use strict';
// Installed as tools/build.cjs or scripts/build.cjs in a standalone source project.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.join(__dirname, '..');
const sdk = fs.existsSync(path.join(root, 'vendor/package.cjs'))
  ? require('../vendor/package.cjs')
  : require('@wusing-ktv/song-source-sdk');
function replaceFile(file, bytes) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
function build(keyFile, output, tag) {
  const pkg = require('../package.json');
  const manifest = { ...require('../plugin/manifest.json'), ...(tag ? require('@wusing-ktv/song-source-sdk/market.cjs').taggedVersion(tag) : sdk.releaseVersion(`v${pkg.version}`)) };
  const script = fs.readFileSync(path.join(root, 'plugin/index.js'), 'utf8');
  const key = keyFile || process.env.WUSING_SIGNING_KEY || path.join(root, '.qa/publisher.pem');
  const entries = { 'index.js': script, 'manifest.json': JSON.stringify(manifest) };
  if (manifest.logo) entries[manifest.logo] = fs.readFileSync(path.join(root, 'plugin', manifest.logo));
  const packed = sdk.createPackage(entries, fs.readFileSync(key));
  const verified = sdk.verifyPackage(packed);
  const sha256 = crypto.createHash('sha256').update(packed).digest('hex');
  const keepVersions = path.basename(__dirname) === 'tools';
  const out = output || path.join(root, 'dist', 'direct', keepVersions ? pkg.version : '', `${pkg.name}.ktvsp`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  replaceFile(out, packed);
  replaceFile(out + '.sha256', `${sha256}  ${path.basename(out)}\n`);
  return {
    output: out,
    packageBytes: packed.length,
    scriptBytes: Buffer.byteLength(script),
    publisherFingerprint: verified.fingerprint,
    sha256
  };
}
if (require.main === module) console.log(JSON.stringify(build(process.argv[2], process.argv[3], process.argv[4])));
module.exports = { build };
